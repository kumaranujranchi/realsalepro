/**
 * Startup check of server environment variables.
 *
 * Secrets come only from the server environment (or the DB, for settings an admin manages in the
 * UI); there are no hardcoded fallbacks in code. This check makes a misconfigured deploy obvious:
 * missing required values stop a production start, missing optional ones are listed once at boot.
 * Values are never printed.
 */

import fs from 'fs';
import { isVaultEnabled, vaultMode } from '../services/credentialVault.js';
import { DEFAULT_PRODUCTION_ENV_FILE, loadedEnvFiles } from './loadEnv.js';

const isProduction = () => process.env.NODE_ENV === 'production';

// Without these the server cannot run safely.
const REQUIRED_IN_PRODUCTION = [
  { name: 'JWT_SECRET', why: 'signs session tokens' },
];

// Features that switch themselves off (or fall back) when these are missing.
const OPTIONAL = [
  { name: 'FACEBOOK_APP_SECRET', why: 'Facebook login for Meta lead pages; WhatsApp webhook signature checks' },
  { name: 'DEEPSEEK_API_KEY', why: 'AI assistant (local fallback replies are used without it)' },
  { name: 'EMAIL_HOST', why: 'security-code and notification emails' },
  { name: 'EMAIL_USER', why: 'security-code and notification emails' },
  { name: 'EMAIL_PASS', why: 'security-code and notification emails' },
  { name: 'RAZORPAY_KEY_ID', why: 'subscription payments' },
  { name: 'RAZORPAY_KEY_SECRET', why: 'subscription payments' },
  { name: 'APP_URL', why: 'webhook URLs shown to admins (defaults to https://realsalepro.com)' },
  { name: 'CORS_MODE', why: 'browser origin allowlist is only reported, not enforced (set CORS_MODE=enforce)' },
  { name: 'CREDENTIALS_MASTER_KEY', why: 'encrypted storage of tenant integration credentials (stored in plaintext without it)' },
];

// Old names still read by the code; prefer the canonical name.
const DEPRECATED_ALIASES = [
  { alias: 'WHATSAPP_ACCESS_TOKEN', canonical: 'META_WA_ACCESS_TOKEN' },
  { alias: 'WHATSAPP_PHONE_NUMBER_ID', canonical: 'META_PHONE_NUMBER_ID' },
  { alias: 'WHATSAPP_WABA_ID', canonical: 'META_WABA_ID' },
  { alias: 'WHATSAPP_VERIFY_TOKEN', canonical: 'META_WA_VERIFY_TOKEN' },
  { alias: 'VITE_FACEBOOK_APP_ID', canonical: 'FACEBOOK_APP_ID (server side)' },
  { alias: 'VITE_RAZORPAY_KEY_ID', canonical: 'RAZORPAY_KEY_ID (server side)' },
];

const isSet = (name) => typeof process.env[name] === 'string' && process.env[name].trim() !== '';

export function validateEnv() {
  const problems = [];

  for (const { name, why } of REQUIRED_IN_PRODUCTION) {
    if (isProduction() && !isSet(name)) problems.push(`${name} (${why})`);
  }
  // The code used to fall back to a hardcoded database password; it no longer does.
  if (isProduction() && !isSet('DATABASE_URL') && !isSet('PGPASSWORD')) {
    problems.push('DATABASE_URL, or PGPASSWORD (+ PGHOST/PGUSER/PGDATABASE if not the defaults) for the database connection');
  }
  if (problems.length > 0) {
    throw new Error(`Missing required environment variables for production:\n  - ${problems.join('\n  - ')}`);
  }

  const missingOptional = OPTIONAL.filter(({ name }) => !isSet(name));
  if (missingOptional.length > 0) {
    console.warn(
      `⚠️  Optional environment variables not set; these features are limited:\n${missingOptional
        .map(({ name, why }) => `   - ${name}: ${why}`)
        .join('\n')}`
    );
  }

  for (const { alias, canonical } of DEPRECATED_ALIASES) {
    if (isSet(alias)) console.warn(`⚠️  ${alias} is deprecated; use ${canonical}.`);
  }

  // Throws on a malformed key, so a bad value stops the start instead of failing on first use.
  if (isVaultEnabled()) {
    console.log(`🔐 Credential vault enabled (mode: ${vaultMode()}).`);
  }

  checkProductionHosting();

  if (isProduction() && process.env.ENABLE_DEV_ROLE_SWITCH === 'true') {
    console.warn('⚠️  ENABLE_DEV_ROLE_SWITCH=true is ignored in production. Remove it from the server env.');
  }
}

/** Production-only warnings about where secrets live and how the server reaches its database. */
function checkProductionHosting() {
  if (!isProduction()) return;
  const sources = loadedEnvFiles.map((f) => f.path);
  console.log(`🔧 Env files loaded: ${sources.length ? sources.join(', ') : 'none (process environment only)'}`);

  const inRepo = loadedEnvFiles.filter((f) => f.inRepo);
  if (inRepo.length > 0) {
    console.warn(
      `⚠️  Secrets are loaded from inside the code checkout (${inRepo.map((f) => f.path).join(', ')}). ` +
        `Move them to ${DEFAULT_PRODUCTION_ENV_FILE} (chmod 600) and delete the checkout copy.`
    );
  }
  for (const f of loadedEnvFiles.filter((x) => !x.inRepo)) {
    try {
      const mode = fs.statSync(f.path).mode & 0o777;
      if (process.platform !== 'win32' && (mode & 0o077) !== 0) {
        console.warn(`⚠️  ${f.path} is readable by other users (mode ${mode.toString(8)}). Run: chmod 600 ${f.path}`);
      }
    } catch {
      // permission check is best effort
    }
  }

  const ssl = String(process.env.DATABASE_SSL || '').toLowerCase();
  const url = process.env.DATABASE_URL || '';
  const remoteDb = url && !url.includes('localhost') && !url.includes('127.0.0.1');
  if (remoteDb && ssl !== 'verify-full' && !process.env.DATABASE_SSL_CA) {
    console.warn('⚠️  The database is remote but its TLS certificate is not verified. Set DATABASE_SSL=verify-full (and DATABASE_SSL_CA for RDS).');
  }
}
