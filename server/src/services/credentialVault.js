/**
 * Encrypted credential vault (SECURITY.md, Phase 3).
 *
 * One row per credential in `tenant_credentials`, encrypted with AES-256-GCM under a master key
 * from server env. The additional authenticated data binds each ciphertext to its tenant and
 * setting path, so a ciphertext copied to another tenant's row (or another path) fails to decrypt.
 *
 * Env:
 *   CREDENTIALS_MASTER_KEY          32 random bytes, base64 or hex (openssl rand -base64 32)
 *   CREDENTIALS_MASTER_KEY_VERSION  integer version of that key (default 1)
 *   CREDENTIALS_MASTER_KEY_V<n>     older keys, kept only until `npm run vault:rotate` has re-encrypted
 *   CREDENTIAL_VAULT_MODE           dual (default): vault + legacy plaintext copy
 *                                   vault: legacy locations keep only a masked placeholder
 *
 * Without a master key the vault is disabled and callers fall back to legacy behaviour.
 * Values are never logged.
 */
import crypto from 'crypto';
import { query, pool } from '../db/index.js';

export const PLATFORM_SCOPE = '__platform__';

// Paths whose values must be findable by value (lead-webhook token). Stored with a keyed hash.
const LOOKUP_PATHS = new Set(['integrations.webhookSecret']);

let schemaReady = null;
let keyring = null;

function parseKey(raw, label) {
  const value = String(raw || '').trim();
  if (!value) return null;
  let buf = null;
  if (/^[0-9a-fA-F]{64}$/.test(value)) buf = Buffer.from(value, 'hex');
  else {
    try {
      buf = Buffer.from(value, 'base64');
    } catch {
      buf = null;
    }
  }
  if (!buf || buf.length !== 32) {
    throw new Error(`${label} must be 32 bytes, base64 or hex encoded (generate with: openssl rand -base64 32)`);
  }
  return buf;
}

function loadKeyring() {
  if (keyring) return keyring;
  const current = parseKey(process.env.CREDENTIALS_MASTER_KEY, 'CREDENTIALS_MASTER_KEY');
  if (!current) {
    keyring = { enabled: false, keys: new Map(), version: 0 };
    return keyring;
  }
  const version = parseInt(process.env.CREDENTIALS_MASTER_KEY_VERSION || '1', 10);
  if (!Number.isInteger(version) || version < 1) throw new Error('CREDENTIALS_MASTER_KEY_VERSION must be a positive integer');
  const keys = new Map([[version, current]]);
  for (const [name, value] of Object.entries(process.env)) {
    const m = name.match(/^CREDENTIALS_MASTER_KEY_V(\d+)$/);
    if (m && Number(m[1]) !== version) keys.set(Number(m[1]), parseKey(value, name));
  }
  keyring = { enabled: true, keys, version };
  return keyring;
}

/** For tests and key rotation: forget cached keys so env changes take effect. */
export function resetVaultKeysForTests() {
  keyring = null;
}

export function isVaultEnabled() {
  return loadKeyring().enabled;
}

/** 'off' (no master key), 'dual' or 'vault'. */
export function vaultMode() {
  if (!isVaultEnabled()) return 'off';
  return (process.env.CREDENTIAL_VAULT_MODE || 'dual').toLowerCase() === 'vault' ? 'vault' : 'dual';
}

const scopeOf = (tenantId) => (tenantId ? String(tenantId) : PLATFORM_SCOPE);
const aadOf = (tenantId, path) => Buffer.from(`rsp-vault:v1|${scopeOf(tenantId)}|${path}`);

function lookupKey(version) {
  const key = loadKeyring().keys.get(version);
  return Buffer.from(crypto.hkdfSync('sha256', key, Buffer.alloc(0), Buffer.from('rsp-vault-lookup'), 32));
}

function lookupHash(path, value, version) {
  return crypto.createHmac('sha256', lookupKey(version)).update(`${path}|${value}`).digest('hex');
}

export function encryptValue(tenantId, path, value) {
  const { keys, version } = loadKeyring();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', keys.get(version), iv);
  cipher.setAAD(aadOf(tenantId, path));
  const ciphertext = Buffer.concat([cipher.update(String(value), 'utf8'), cipher.final()]);
  return { ciphertext, iv, authTag: cipher.getAuthTag(), keyVersion: version };
}

export function decryptValue(tenantId, path, row) {
  const key = loadKeyring().keys.get(Number(row.key_version));
  if (!key) throw new Error(`Credential encrypted with key version ${row.key_version}, which is not configured`);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, row.iv);
  decipher.setAAD(aadOf(tenantId, path));
  decipher.setAuthTag(row.auth_tag);
  return Buffer.concat([decipher.update(row.ciphertext), decipher.final()]).toString('utf8');
}

export async function initCredentialVaultSchema() {
  if (!schemaReady) {
    schemaReady = query(`
      CREATE TABLE IF NOT EXISTS tenant_credentials (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id VARCHAR(255) REFERENCES tenants(id) ON DELETE CASCADE,
        scope VARCHAR(255) NOT NULL,
        path TEXT NOT NULL,
        ciphertext BYTEA NOT NULL,
        iv BYTEA NOT NULL,
        auth_tag BYTEA NOT NULL,
        key_version INT NOT NULL,
        last4 VARCHAR(8),
        lookup_hash VARCHAR(64),
        created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
        updated_by VARCHAR(255),
        UNIQUE (scope, path)
      );
      CREATE INDEX IF NOT EXISTS idx_tenant_credentials_tenant ON tenant_credentials(tenant_id);
      CREATE INDEX IF NOT EXISTS idx_tenant_credentials_lookup ON tenant_credentials(lookup_hash) WHERE lookup_hash IS NOT NULL;

      CREATE TABLE IF NOT EXISTS credential_audit_log (
        id BIGSERIAL PRIMARY KEY,
        tenant_id VARCHAR(255),
        scope VARCHAR(255) NOT NULL,
        path TEXT NOT NULL,
        action VARCHAR(32) NOT NULL,
        actor VARCHAR(255),
        created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS idx_credential_audit_scope ON credential_audit_log(scope, created_at DESC);
    `).catch((err) => {
      schemaReady = null;
      throw err;
    });
  }
  return schemaReady;
}

const run = (client, text, params) => (client ? client.query(text, params) : query(text, params));

async function audit(client, tenantId, path, action, actor) {
  await run(
    client,
    'INSERT INTO credential_audit_log (tenant_id, scope, path, action, actor) VALUES ($1, $2, $3, $4, $5)',
    [tenantId || null, scopeOf(tenantId), path, action, actor ? String(actor) : null]
  );
}

/** All decrypted credentials of one scope as Map(path -> value). Rows that fail to decrypt are skipped and logged. */
export async function getScopeCredentials(tenantId, { client } = {}) {
  if (!isVaultEnabled()) return new Map();
  await initCredentialVaultSchema();
  const res = await run(client, 'SELECT path, ciphertext, iv, auth_tag, key_version FROM tenant_credentials WHERE scope = $1', [scopeOf(tenantId)]);
  const out = new Map();
  for (const row of res.rows) {
    try {
      out.set(row.path, decryptValue(tenantId, row.path, row));
    } catch (err) {
      console.error(`[vault] Could not decrypt credential ${row.path} for ${scopeOf(tenantId)}: ${err.message}`);
    }
  }
  return out;
}

export async function getCredential(tenantId, path, opts = {}) {
  return (await getScopeCredentials(tenantId, opts)).get(path) ?? null;
}

/** Insert or replace a credential. Skips the write (and the audit entry) when the value is unchanged. */
export async function setCredential(tenantId, path, value, { client, actor, action = 'set' } = {}) {
  if (!isVaultEnabled()) return false;
  if (typeof value !== 'string' || value === '') throw new Error('Credential value must be a non-empty string');
  await initCredentialVaultSchema();
  const existing = await run(client, 'SELECT ciphertext, iv, auth_tag, key_version FROM tenant_credentials WHERE scope = $1 AND path = $2', [scopeOf(tenantId), path]);
  if (existing.rows[0]) {
    try {
      if (decryptValue(tenantId, path, existing.rows[0]) === value && Number(existing.rows[0].key_version) === loadKeyring().version) return false;
    } catch {
      // unreadable row: overwrite it
    }
  }
  const enc = encryptValue(tenantId, path, value);
  const last4 = value.length > 8 ? value.slice(-4) : '';
  const hash = LOOKUP_PATHS.has(path) ? lookupHash(path, value, enc.keyVersion) : null;
  await run(
    client,
    `INSERT INTO tenant_credentials (tenant_id, scope, path, ciphertext, iv, auth_tag, key_version, last4, lookup_hash, updated_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
     ON CONFLICT (scope, path) DO UPDATE SET
       ciphertext = EXCLUDED.ciphertext, iv = EXCLUDED.iv, auth_tag = EXCLUDED.auth_tag,
       key_version = EXCLUDED.key_version, last4 = EXCLUDED.last4, lookup_hash = EXCLUDED.lookup_hash,
       updated_by = EXCLUDED.updated_by, updated_at = CURRENT_TIMESTAMP`,
    [tenantId || null, scopeOf(tenantId), path, enc.ciphertext, enc.iv, enc.authTag, enc.keyVersion, last4, hash, actor ? String(actor) : null]
  );
  await audit(client, tenantId, path, action, actor);
  return true;
}

export async function deleteCredential(tenantId, path, { client, actor } = {}) {
  if (!isVaultEnabled()) return false;
  await initCredentialVaultSchema();
  const res = await run(client, 'DELETE FROM tenant_credentials WHERE scope = $1 AND path = $2', [scopeOf(tenantId), path]);
  if (res.rowCount > 0) await audit(client, tenantId, path, 'delete', actor);
  return res.rowCount > 0;
}

/** Tenant ids whose credential at `path` equals `value` (only for LOOKUP_PATHS). */
export async function findTenantsByCredential(path, value) {
  if (!isVaultEnabled() || !LOOKUP_PATHS.has(path) || !value) return [];
  await initCredentialVaultSchema();
  const hashes = [...loadKeyring().keys.keys()].map((v) => lookupHash(path, String(value), v));
  const res = await query('SELECT tenant_id FROM tenant_credentials WHERE path = $1 AND lookup_hash = ANY($2::text[]) AND tenant_id IS NOT NULL', [path, hashes]);
  return res.rows.map((r) => r.tenant_id);
}

/** Re-encrypt every row not under the current key version. Returns the number of rows rotated. */
export async function rotateAllCredentials({ actor = 'vault:rotate', dryRun = true } = {}) {
  const { version } = loadKeyring();
  await initCredentialVaultSchema();
  const res = await query('SELECT tenant_id, path, ciphertext, iv, auth_tag, key_version FROM tenant_credentials WHERE key_version <> $1', [version]);
  if (dryRun) return res.rows.length;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    for (const row of res.rows) {
      const value = decryptValue(row.tenant_id, row.path, row);
      await setCredential(row.tenant_id, row.path, value, { client, actor, action: 'rotate' });
    }
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
  return res.rows.length;
}
