/**
 * Helpers for keeping tenant credentials out of API responses.
 *
 * Tenant integration credentials currently live in tenants.settings (JSONB). Until they move to the
 * encrypted vault (SECURITY.md, Phase 3), every response that carries tenant settings must pass
 * through redactSettings(), and every write that accepts settings must pass through
 * mergeSettingsPreservingSecrets() so a masked value echoed back by the UI never overwrites the real one.
 */

// Keys whose values are credentials, wherever they appear inside tenant settings.
const SECRET_KEYS = new Set([
  'accesstoken',
  'access_token',
  'appsecret',
  'app_secret',
  'aiapikey',
  'deepseekapikey',
  'apikey',
  'api_key',
  'bspapikey',
  'webhookverifytoken',
  'webhooksecret',
  'googlekey',
  'clientsecret',
  'client_secret',
  'secret',
  'password',
]);

// Secrets a tenant admin chose themselves and must be able to read back to paste into a third-party
// console (the Google Ads lead-form passphrase). Shown to tenant admins only; masked for everyone else.
const ADMIN_READABLE_KEYS = new Set(['googlekey']);

const MASK = '••••••••';

export function isSecretKey(key) {
  return SECRET_KEYS.has(String(key).toLowerCase());
}

/**
 * A value the UI got back from us in masked form (or a legacy *** mask). U+FFFD is what the mask
 * becomes when a client re-sends it in the wrong encoding; no real credential contains it, so a
 * mangled mask must never overwrite the stored value.
 */
export function isMaskedSecret(value) {
  return typeof value === 'string' && (value.includes('••') || value.includes('***') || value.includes('�'));
}

/** "••••••••1234": enough for a human to recognise which credential is configured. */
export function maskSecret(value) {
  if (value === null || value === undefined || value === '') return value;
  const str = String(value);
  return str.length > 8 ? `${MASK}${str.slice(-4)}` : MASK;
}

/** Treat a masked or blank value as "not supplied". */
export function suppliedSecret(value) {
  if (typeof value !== 'string') return value || null;
  const trimmed = value.trim();
  if (!trimmed || isMaskedSecret(trimmed)) return null;
  return trimmed;
}

/**
 * Deep copy of `settings` with every credential replaced by its mask.
 * @param {object} settings tenant settings
 * @param {{ adminReadable?: boolean }} opts adminReadable lets tenant admins see ADMIN_READABLE_KEYS
 */
export function redactSettings(settings, { adminReadable = false } = {}) {
  if (settings === null || settings === undefined) return settings;
  if (typeof settings === 'string') {
    try {
      return redactSettings(JSON.parse(settings), { adminReadable });
    } catch {
      return settings;
    }
  }
  return redactValue(settings, adminReadable);
}

function redactValue(value, adminReadable) {
  if (Array.isArray(value)) return value.map((v) => redactValue(v, adminReadable));
  if (!value || typeof value !== 'object') return value;
  const out = {};
  for (const [key, v] of Object.entries(value)) {
    const lower = key.toLowerCase();
    if (SECRET_KEYS.has(lower) && (typeof v === 'string' || typeof v === 'number')) {
      out[key] = adminReadable && ADMIN_READABLE_KEYS.has(lower) ? v : maskSecret(v);
    } else {
      out[key] = redactValue(v, adminReadable);
    }
  }
  return out;
}

/**
 * Merge incoming settings over existing ones for a write.
 * For credential keys: a masked value, or a key the client left out, keeps the stored credential;
 * an explicit empty string clears it; anything else replaces it.
 * Arrays of objects with an `id` (e.g. connected Meta pages) are matched by id.
 */
export function mergeSettingsPreservingSecrets(incoming, existing) {
  if (incoming === undefined) return existing;
  return mergeValue(incoming, existing);
}

function mergeValue(incoming, existing) {
  if (Array.isArray(incoming)) {
    if (!Array.isArray(existing)) return incoming.map((v) => mergeValue(v, undefined));
    const byId = new Map(
      existing.filter((e) => e && typeof e === 'object' && e.id !== undefined).map((e) => [String(e.id), e])
    );
    return incoming.map((item, i) => {
      if (item && typeof item === 'object' && item.id !== undefined) {
        return mergeValue(item, byId.get(String(item.id)));
      }
      return mergeValue(item, existing[i]);
    });
  }

  if (!incoming || typeof incoming !== 'object') return incoming;
  const prev = existing && typeof existing === 'object' && !Array.isArray(existing) ? existing : {};
  const out = { ...incoming };

  for (const [key, value] of Object.entries(incoming)) {
    if (isSecretKey(key)) {
      if (isMaskedSecret(value)) out[key] = prev[key];
    } else if (value && typeof value === 'object') {
      out[key] = mergeValue(value, prev[key]);
    }
  }

  // Credential keys the client did not send at all stay as stored.
  for (const [key, value] of Object.entries(prev)) {
    if (isSecretKey(key) && !(key in incoming) && value !== undefined) out[key] = value;
  }

  return out;
}
