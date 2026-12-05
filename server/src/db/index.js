import '../config/loadEnv.js'; // must stay first: loads env files before anything reads process.env
import pg from 'pg';
import fs from 'fs';

const { Pool } = pg;

const connectionString = process.env.DATABASE_URL;
const isLocalDb = !connectionString || connectionString.includes('localhost') || connectionString.includes('127.0.0.1');

/**
 * TLS for the database connection. DATABASE_SSL:
 *   disable      no TLS
 *   require      TLS without certificate verification (encrypts, but a man in the middle is not detected)
 *   verify-full  TLS, certificate and host name verified against DATABASE_SSL_CA (PEM file, e.g. the
 *                AWS RDS bundle) or the system CAs
 * Unset: the previous behaviour (local: off; production or sslmode=require: require).
 */
export function databaseSslMode() {
  const explicit = String(process.env.DATABASE_SSL || '').trim().toLowerCase();
  if (explicit) {
    if (!['disable', 'require', 'verify-full'].includes(explicit)) {
      throw new Error('DATABASE_SSL must be disable, require or verify-full');
    }
    return explicit;
  }
  if (process.env.DATABASE_SSL_CA) return 'verify-full';
  if (isLocalDb) return 'disable';
  return process.env.NODE_ENV === 'production' || connectionString.includes('sslmode=require') ? 'require' : 'disable';
}

function sslOptions() {
  const mode = databaseSslMode();
  if (mode === 'disable') return false;
  if (mode === 'require') return { rejectUnauthorized: false };
  const caFile = process.env.DATABASE_SSL_CA;
  return caFile ? { rejectUnauthorized: true, ca: fs.readFileSync(caFile, 'utf8') } : { rejectUnauthorized: true };
}

export const pool = new Pool(
  connectionString
    ? {
        connectionString,
        ssl: sslOptions(),
        max: 20, // Max concurrent connections
        idleTimeoutMillis: 30000,
        connectionTimeoutMillis: 5000,
      }
    : {
        host: process.env.PGHOST || 'localhost',
        port: parseInt(process.env.PGPORT || '5432', 10),
        user: process.env.PGUSER || 'salesprouser',
        password: process.env.PGPASSWORD,
        database: process.env.PGDATABASE || 'salespro',
        ssl: sslOptions(),
        max: 20,
        idleTimeoutMillis: 30000,
      }
);

pool.on('error', (err) => {
  console.error('Unexpected error on idle PostgreSQL client:', err);
});

export const query = (text, params) => pool.query(text, params);
