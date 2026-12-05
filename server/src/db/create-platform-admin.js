/**
 * One-off: create (or promote) the platform admin account.
 *
 *   PLATFORM_ADMIN_EMAIL=you@example.com PLATFORM_ADMIN_PASSWORD='long random password' npm run create-platform-admin
 *
 * Replaces the old behaviour where logging in as admin@realsalepro.com with a hardcoded default
 * password created a platform_admin on any database that lacked one. The password is taken from the
 * environment, stored only as a bcrypt hash, and never printed.
 */
import bcrypt from 'bcryptjs';
import { pool, query } from './index.js';

const MIN_PASSWORD_LENGTH = 12;

async function main() {
  const email = String(process.env.PLATFORM_ADMIN_EMAIL || '').trim().toLowerCase();
  const password = String(process.env.PLATFORM_ADMIN_PASSWORD || '');

  if (!email || !email.includes('@')) {
    throw new Error('Set PLATFORM_ADMIN_EMAIL to the admin email address.');
  }
  if (password.length < MIN_PASSWORD_LENGTH) {
    throw new Error(`Set PLATFORM_ADMIN_PASSWORD (at least ${MIN_PASSWORD_LENGTH} characters).`);
  }

  const passwordHash = await bcrypt.hash(password, 10);

  const existing = await query('SELECT id FROM profiles WHERE LOWER(email) = $1 LIMIT 1', [email]);
  if (existing.rows.length > 0) {
    await query(
      `UPDATE profiles
          SET role = 'platform_admin', password = NULL, temp_login_password = NULL,
              password_hash = $2, is_active = true, updated_at = CURRENT_TIMESTAMP
        WHERE id = $1`,
      [existing.rows[0].id, passwordHash]
    );
    console.log(`✔ Existing profile ${email} is now platform_admin with the new password.`);
    return;
  }

  let tenantId = (await query(`SELECT id FROM tenants WHERE slug = 'default-tenant' LIMIT 1`)).rows[0]?.id;
  if (!tenantId) {
    tenantId = (
      await query(
        `INSERT INTO tenants (name, slug, settings, subscription_status, plan_tier, is_active)
         VALUES ('SalesPro Core', 'default-tenant', '{}'::jsonb, 'active', 'enterprise', true)
         RETURNING id`
      )
    ).rows[0].id;
  }

  await query(
    `INSERT INTO profiles (user_id, email, password_hash, full_name, employee_id, role, tenant_id, is_active, force_password_change)
     VALUES ($1, $1, $2, 'Platform Admin', 'ADM-001', 'platform_admin', $3, true, false)`,
    [email, passwordHash, tenantId]
  );
  console.log(`✔ Created platform_admin ${email}.`);
}

main()
  .catch((err) => {
    console.error('❌', err.message);
    process.exitCode = 1;
  })
  .finally(() => pool.end());
