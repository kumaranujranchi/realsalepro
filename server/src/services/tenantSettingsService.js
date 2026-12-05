/**
 * Tenant settings with credentials kept in the encrypted vault.
 *
 * tenants.settings (JSONB) remains the source for everything that is not a credential, and marks
 * where a credential exists. The credential itself lives in tenant_credentials:
 *   - mode 'dual'  : JSONB still holds the plaintext too (safe rollout; vault wins on read)
 *   - mode 'vault' : JSONB holds only a masked placeholder (••••1234)
 *   - mode 'off'   : no master key; JSONB plaintext only (legacy behaviour)
 *
 * Read credentials only through getTenantSettings()/hydrateTenantSettings(); write settings only
 * through updateTenantSettings(). Never log values.
 */
import { pool, query } from '../db/index.js';
import { isMaskedSecret, isSecretKey, maskSecret } from '../utils/secrets.js';
import {
  deleteCredential,
  getScopeCredentials,
  initCredentialVaultSchema,
  setCredential,
  vaultMode,
} from './credentialVault.js';

/**
 * Calls fn(path, value, set) for every credential-valued key in settings.
 * Path segments: object keys joined by '.', array items as [id=<id>] (or [<index>] without an id),
 * e.g. integrations.meta.pages[id=123].accessToken
 */
export function forEachSecret(settings, fn, prefix = '') {
  if (!settings || typeof settings !== 'object') return;
  if (Array.isArray(settings)) {
    settings.forEach((item, i) => {
      const seg = item && typeof item === 'object' && item.id !== undefined && item.id !== null ? `[id=${item.id}]` : `[${i}]`;
      forEachSecret(item, fn, `${prefix}${seg}`);
    });
    return;
  }
  for (const [key, value] of Object.entries(settings)) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (isSecretKey(key) && (typeof value === 'string' || typeof value === 'number')) {
      fn(path, String(value), (v) => { settings[key] = v; });
    } else if (value && typeof value === 'object') {
      forEachSecret(value, fn, path);
    }
  }
}

const parseSettings = (raw) => {
  if (!raw) return {};
  if (typeof raw === 'string') {
    try { return JSON.parse(raw); } catch { return {}; }
  }
  return structuredClone(raw);
};

const warnedFallback = new Set();
const warnedMissing = new Set();

/**
 * Fill credentials into a settings object from the vault. A credential is only filled where the
 * JSONB still marks it (plaintext or mask); a cleared value stays cleared.
 */
export async function hydrateTenantSettings(tenantId, rawSettings, { client } = {}) {
  const settings = parseSettings(rawSettings);
  if (vaultMode() === 'off' || !tenantId) return settings;
  const vault = await getScopeCredentials(tenantId, { client });
  forEachSecret(settings, (path, value, set) => {
    if (!value) return;
    if (vault.has(path)) {
      set(vault.get(path));
    } else if (isMaskedSecret(value)) {
      const k = `${tenantId}|${path}`;
      if (!warnedMissing.has(k)) {
        warnedMissing.add(k);
        console.error(`[vault] Credential ${path} of tenant ${tenantId} is masked in settings but missing from the vault`);
      }
      set('');
    } else {
      // Plaintext not yet in the vault (before backfill). Used as-is; counted for the rollout check.
      const k = `${tenantId}|${path}`;
      if (!warnedFallback.has(k)) {
        warnedFallback.add(k);
        console.warn(`[vault] Fallback to plaintext settings for tenant ${tenantId}, ${path} (run: npm run vault:backfill)`);
      }
    }
  });
  return settings;
}

/** Hydrated settings of one tenant, or null when the tenant does not exist. */
export async function getTenantSettings(tenantId) {
  if (!tenantId) return null;
  const res = await query('SELECT settings FROM tenants WHERE id = $1', [tenantId]);
  if (res.rows.length === 0) return null;
  return hydrateTenantSettings(tenantId, res.rows[0].settings);
}

/**
 * Persist the credentials of `settings` into the vault and return the JSONB to store.
 * - masked value  -> unchanged; JSONB keeps the stored mask/plaintext
 * - new value     -> vault upsert; JSONB gets plaintext (dual) or mask (vault)
 * - removed/empty -> vault row deleted
 */
async function persistSecrets(client, tenantId, settings, previousPaths, actor) {
  const mode = vaultMode();
  const stored = structuredClone(settings);
  if (mode === 'off') return stored;

  const currentPaths = new Set();
  const writes = [];
  forEachSecret(stored, (path, value, set) => {
    if (!value) return;
    currentPaths.add(path);
    if (isMaskedSecret(value)) return;
    writes.push([path, value]);
    if (mode === 'vault') set(maskSecret(value));
  });

  for (const [path, value] of writes) {
    await setCredential(tenantId, path, value, { client, actor });
  }
  for (const path of previousPaths) {
    if (!currentPaths.has(path)) await deleteCredential(tenantId, path, { client, actor });
  }
  return stored;
}

/**
 * Locked read-modify-write of a tenant's settings.
 * mutate(current) receives the stored JSONB (credentials may be masked) and returns the new
 * settings; masked values in the result keep the stored credential.
 * Returns the hydrated new settings, or null if the tenant does not exist.
 */
export async function updateTenantSettings(tenantId, mutate, { actor } = {}) {
  if (vaultMode() !== 'off') await initCredentialVaultSchema();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const res = await client.query('SELECT settings FROM tenants WHERE id = $1 FOR UPDATE', [tenantId]);
    if (res.rows.length === 0) {
      await client.query('ROLLBACK');
      return null;
    }
    const current = parseSettings(res.rows[0].settings);
    const previousPaths = new Set();
    forEachSecret(current, (path, value) => { if (value) previousPaths.add(path); });

    const next = await mutate(structuredClone(current));
    const stored = await persistSecrets(client, tenantId, next ?? current, previousPaths, actor);
    await client.query('UPDATE tenants SET settings = $2, updated_at = CURRENT_TIMESTAMP WHERE id = $1', [tenantId, JSON.stringify(stored)]);
    await client.query('COMMIT');
    return hydrateTenantSettings(tenantId, stored);
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/** Store one platform-level credential (tenant scope NULL). Returns what the legacy column should hold. */
export async function storePlatformSecret(path, value, { actor } = {}) {
  const mode = vaultMode();
  if (mode === 'off' || !value || isMaskedSecret(value)) return value;
  await setCredential(null, path, value, { actor });
  return mode === 'vault' ? maskSecret(value) : value;
}

/** Read a platform credential: vault first, then the legacy value (ignored if it is only a mask). */
export async function readPlatformSecret(path, legacyValue) {
  if (vaultMode() !== 'off') {
    const vault = await getScopeCredentials(null);
    if (vault.has(path)) return vault.get(path);
  }
  return legacyValue && !isMaskedSecret(legacyValue) ? legacyValue : '';
}

/** Replace row.settings (from a tenants query) with the hydrated settings. Returns the row. */
export async function hydrateTenantRow(row, tenantId = row?.id) {
  if (row && tenantId) row.settings = await hydrateTenantSettings(tenantId, row.settings);
  return row;
}
