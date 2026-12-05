/**
 * Credential vault maintenance (SECURITY.md, Phase 3). Needs CREDENTIALS_MASTER_KEY in the env.
 *
 *   npm run vault -- status            what is encrypted, what is still plaintext
 *   npm run vault -- backfill          dry run: what backfill would encrypt
 *   npm run vault -- backfill --apply  encrypt every stored credential into the vault. With
 *                                      CREDENTIAL_VAULT_MODE=vault it also replaces the plaintext
 *                                      copies with masks.
 *   npm run vault -- rotate [--apply]  re-encrypt rows still under an older CREDENTIALS_MASTER_KEY_V<n>
 *
 * Prints counts and setting paths only, never values. Idempotent: safe to run again.
 */
import { pool, query } from './index.js';
import {
  initCredentialVaultSchema,
  isVaultEnabled,
  rotateAllCredentials,
  vaultMode,
} from '../services/credentialVault.js';
import {
  forEachSecret,
  hydrateTenantSettings,
  readPlatformSecret,
  storePlatformSecret,
  updateTenantSettings,
} from '../services/tenantSettingsService.js';
import { isMaskedSecret } from '../utils/secrets.js';

const PLATFORM_COLUMNS = [
  ['access_token', 'whatsapp.accessToken'],
  ['webhook_verify_token', 'whatsapp.webhookVerifyToken'],
  ['deepseek_api_key', 'whatsapp.deepseekApiKey'],
];

async function tableExists(name) {
  const r = await query('SELECT to_regclass($1) AS t', [name]);
  return Boolean(r.rows[0].t);
}

/** Every credential stored outside the vault, as { where, path, state } with state plaintext|masked. */
async function scan() {
  const found = [];
  const vaultRows = await query('SELECT scope, path FROM tenant_credentials');
  const inVault = new Set(vaultRows.rows.map((r) => `${r.scope}|${r.path}`));

  const tenants = await query('SELECT id, name, settings FROM tenants ORDER BY name');
  for (const t of tenants.rows) {
    forEachSecret(t.settings || {}, (path, value) => {
      if (!value) return;
      const masked = isMaskedSecret(value);
      found.push({ where: `tenant ${t.id}`, path, plaintext: !masked, inVault: inVault.has(`${t.id}|${path}`) });
    });
  }
  if (await tableExists('whatsapp_platform_config')) {
    const row = (await query(`SELECT * FROM whatsapp_platform_config WHERE id = 'default'`)).rows[0] || {};
    for (const [col, path] of PLATFORM_COLUMNS) {
      if (!row[col]) continue;
      found.push({ where: 'platform', path, plaintext: !isMaskedSecret(row[col]), inVault: inVault.has(`__platform__|${path}`) });
    }
  }
  if (await tableExists('system_settings')) {
    const row = (await query(`SELECT value FROM system_settings WHERE key = 'razorpay_credentials'`)).rows[0];
    const secret = row?.value?.key_secret;
    if (secret) found.push({ where: 'platform', path: 'razorpay.key_secret', plaintext: !isMaskedSecret(secret), inVault: inVault.has('__platform__|razorpay.key_secret') });
  }
  return { found, vaultCount: vaultRows.rows.length };
}

async function status() {
  const { found, vaultCount } = await scan();
  const byVersion = await query('SELECT key_version, COUNT(*)::int AS n FROM tenant_credentials GROUP BY key_version ORDER BY key_version');
  console.log(`Mode: ${vaultMode()}   Encrypted credentials: ${vaultCount} (${byVersion.rows.map((r) => `key v${r.key_version}: ${r.n}`).join(', ') || 'none'})`);
  const notInVault = found.filter((f) => !f.inVault);
  const plaintext = found.filter((f) => f.plaintext);
  const lost = found.filter((f) => !f.plaintext && !f.inVault);
  console.log(`Stored outside the vault: ${found.length} (plaintext ${plaintext.length}, masked ${found.length - plaintext.length})`);
  console.log(`Not yet encrypted: ${notInVault.length}`);
  for (const f of notInVault) console.log(`   - ${f.where}  ${f.path}${f.plaintext ? '' : '  (MASKED, value missing: re-enter it in the UI)'}`);
  if (lost.length === 0 && notInVault.length === 0) {
    console.log(plaintext.length === 0
      ? '✅ All credentials are encrypted and no plaintext copies remain.'
      : '✅ All credentials are encrypted. Plaintext copies remain (dual mode); set CREDENTIAL_VAULT_MODE=vault and run backfill --apply to remove them.');
  }
  return notInVault.length === 0;
}

async function backfill(apply) {
  const { found } = await scan();
  const todo = found.filter((f) => f.plaintext && (!f.inVault || vaultMode() === 'vault'));
  console.log(`${apply ? 'Backfilling' : 'Dry run:'} ${todo.length} credential(s) (mode ${vaultMode()})`);
  for (const f of todo) console.log(`   - ${f.where}  ${f.path}`);
  if (!apply) {
    console.log('Nothing written. Re-run with --apply.');
    return;
  }

  const tenantIds = [...new Set(todo.filter((f) => f.where.startsWith('tenant ')).map((f) => f.where.slice(7)))];
  for (const id of tenantIds) {
    // A no-op mutation: persisting the settings encrypts every plaintext credential (and masks it in vault mode).
    await updateTenantSettings(id, (s) => s, { actor: 'vault:backfill' });
    // Read back to prove each value decrypts.
    await hydrateTenantSettings(id, (await query('SELECT settings FROM tenants WHERE id = $1', [id])).rows[0].settings);
  }

  if (todo.some((f) => f.where === 'platform' && f.path.startsWith('whatsapp.'))) {
    const row = (await query(`SELECT * FROM whatsapp_platform_config WHERE id = 'default'`)).rows[0];
    for (const [col, path] of PLATFORM_COLUMNS) {
      if (!row[col] || isMaskedSecret(row[col])) continue;
      const stored = await storePlatformSecret(path, row[col], { actor: 'vault:backfill' });
      if ((await readPlatformSecret(path, '')) !== row[col]) throw new Error(`Verification failed for platform ${path}`);
      if (stored !== row[col]) await query(`UPDATE whatsapp_platform_config SET ${col} = $1 WHERE id = 'default'`, [stored]);
    }
  }

  if (todo.some((f) => f.path === 'razorpay.key_secret')) {
    const row = (await query(`SELECT value FROM system_settings WHERE key = 'razorpay_credentials'`)).rows[0];
    const secret = row.value.key_secret;
    const stored = await storePlatformSecret('razorpay.key_secret', secret, { actor: 'vault:backfill' });
    if ((await readPlatformSecret('razorpay.key_secret', '')) !== secret) throw new Error('Verification failed for razorpay.key_secret');
    if (stored !== secret) {
      await query(`UPDATE system_settings SET value = jsonb_set(value, '{key_secret}', to_jsonb($1::text)), updated_at = CURRENT_TIMESTAMP WHERE key = 'razorpay_credentials'`, [stored]);
    }
  }
  console.log('Done.');
}

async function main() {
  const [command = 'status', ...flags] = process.argv.slice(2);
  const apply = flags.includes('--apply');
  if (!isVaultEnabled()) throw new Error('CREDENTIALS_MASTER_KEY is not set. Generate one with: openssl rand -base64 32');
  await initCredentialVaultSchema();

  if (command === 'status') {
    if (!(await status())) process.exitCode = 2;
  } else if (command === 'backfill') {
    await backfill(apply);
    console.log('');
    await status();
  } else if (command === 'rotate') {
    const n = await rotateAllCredentials({ dryRun: !apply });
    console.log(apply ? `Re-encrypted ${n} credential(s) under the current key.` : `${n} credential(s) use an older key. Re-run with --apply.`);
  } else {
    throw new Error(`Unknown command "${command}". Use status, backfill or rotate.`);
  }
}

main()
  .catch((err) => {
    console.error(`❌ ${err.message}`);
    process.exitCode = 1;
  })
  .finally(() => pool.end());
