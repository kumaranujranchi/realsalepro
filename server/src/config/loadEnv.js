/**
 * Loads environment files. Import this module first: it must run before anything reads process.env.
 *
 * Order (the first file to define a variable wins; real environment variables always win):
 *   1. APP_ENV_FILE, if set (it is an error if it is set but unreadable)
 *   2. /etc/realsalepro/api.env, the production location outside the git checkout
 *   3. legacy files inside the checkout: server/.env, ./.env, ./server/.env
 *
 * Production should use (2) only: a file in the checkout can be served by a misconfigured web server,
 * copied into backups and images of the repo, or committed by mistake. validateEnv() warns when (3) is used.
 * Only paths are recorded, never values.
 */
import dotenv from 'dotenv';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

export const DEFAULT_PRODUCTION_ENV_FILE = '/etc/realsalepro/api.env';

const here = path.dirname(fileURLToPath(import.meta.url));
const serverDir = path.resolve(here, '../..');

/** [{ path, inRepo }] of the files that were loaded, in order. */
export const loadedEnvFiles = [];

function load(file, { inRepo, required = false }) {
  const resolved = path.resolve(file);
  if (loadedEnvFiles.some((f) => f.path === resolved)) return;
  if (!fs.existsSync(resolved)) {
    if (required) throw new Error(`APP_ENV_FILE points to ${resolved}, which does not exist or is not readable`);
    return;
  }
  const result = dotenv.config({ path: resolved, quiet: true });
  if (result.error) {
    if (required) throw new Error(`Could not read APP_ENV_FILE ${resolved}: ${result.error.message}`);
    console.error(`⚠️  Could not read env file ${resolved}: ${result.error.message}`);
    return;
  }
  loadedEnvFiles.push({ path: resolved, inRepo });
}

if (process.env.APP_ENV_FILE) load(process.env.APP_ENV_FILE, { inRepo: false, required: true });
load(DEFAULT_PRODUCTION_ENV_FILE, { inRepo: false });
load(path.join(serverDir, '.env'), { inRepo: true });
load(path.join(process.cwd(), '.env'), { inRepo: true });
load(path.join(process.cwd(), 'server', '.env'), { inRepo: true });
