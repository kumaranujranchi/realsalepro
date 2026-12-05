import { Router } from 'express';
import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import { query } from '../db/index.js';
import { isPlatformRole, requirePlatformAdmin, requireRole, requireTenantAccess } from '../middleware/auth.js';
import { handleRegistrationLearning } from '../services/leadIntelligenceService.js';
import { mergeSettingsPreservingSecrets, redactSettings } from '../utils/secrets.js';
import { getTenantSettings, hydrateTenantSettings, updateTenantSettings } from '../services/tenantSettingsService.js';

const TENANT_ADMIN_ROLES = ['super_admin', 'admin'];
const canReadAdminSecrets = (user) => isPlatformRole(user) || TENANT_ADMIN_ROLES.includes(user?.role);

const router = Router();

// Get all tenants (for platform admin)
router.get('/', requirePlatformAdmin, async (req, res) => {
  try {
    const result = await query(
      `SELECT t.*, 
        COALESCE(
          t.last_login_at,
          (SELECT MAX(last_login_at) FROM profiles WHERE tenant_id = t.id),
          (SELECT MAX(created_at) FROM leads WHERE tenant_id = t.id),
          t.created_at
        ) AS effective_last_login_at,
        COALESCE(
          (SELECT email FROM profiles WHERE tenant_id = t.id AND role IN ('super_admin', 'admin') AND email IS NOT NULL AND email != '' ORDER BY created_at ASC LIMIT 1),
          (SELECT email FROM profiles WHERE tenant_id = t.id AND email IS NOT NULL AND email != '' ORDER BY created_at ASC LIMIT 1)
        ) AS contact_email,
        COALESCE(
          (SELECT phone FROM profiles WHERE tenant_id = t.id AND role IN ('super_admin', 'admin') AND phone IS NOT NULL AND phone != '' ORDER BY created_at ASC LIMIT 1),
          (SELECT phone FROM profiles WHERE tenant_id = t.id AND phone IS NOT NULL AND phone != '' ORDER BY created_at ASC LIMIT 1)
        ) AS contact_phone,
        COALESCE(
          (SELECT full_name FROM profiles WHERE tenant_id = t.id AND role IN ('super_admin', 'admin') ORDER BY created_at ASC LIMIT 1),
          (SELECT full_name FROM profiles WHERE tenant_id = t.id ORDER BY created_at ASC LIMIT 1)
        ) AS admin_name,
        COALESCE(
          (SELECT user_id FROM profiles WHERE tenant_id = t.id AND role IN ('super_admin', 'admin') ORDER BY created_at ASC LIMIT 1),
          (SELECT user_id FROM profiles WHERE tenant_id = t.id ORDER BY created_at ASC LIMIT 1)
        ) AS owner_id,
        (SELECT COUNT(*) FROM profiles WHERE tenant_id = t.id) as users_count,
        (SELECT COUNT(*) FROM leads WHERE tenant_id = t.id) as leads_count,
        (SELECT COUNT(*) FROM sales WHERE tenant_id = t.id) as sales_count,
        (SELECT COUNT(*) FROM projects WHERE tenant_id = t.id) as projects_count
       FROM tenants t ORDER BY created_at DESC`
    );
    return res.json(result.rows.map(r => ({
      ...r,
      settings: redactSettings(r.settings),
      _id: r.id,
      _creationTime: r.created_at ? new Date(r.created_at).getTime() : Date.now(),
      last_login_at: r.effective_last_login_at || r.last_login_at || r.created_at,
      contact_email: r.contact_email || null,
      contact_phone: r.contact_phone || null,
      admin_name: r.admin_name || null,
      owner_id: r.owner_id || null,
      stats: {
        activeUsers: parseInt(r.users_count || 0),
        leadsCount: parseInt(r.leads_count || 0),
        salesCount: parseInt(r.sales_count || 0),
        projectsCount: parseInt(r.projects_count || 0),
      }
    })));
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

// Register new Tenant & Super Admin profile
export async function registerTenantHandler(req, res) {
  try {
    const {
      company_name,
      company_slug,
      user_full_name,
      contact_email,
      contact_phone,
      referral_code,
      userId,
      password,
    } = req.body;

    if (!company_name || !company_slug || !contact_email) {
      return res.status(400).json({ error: 'Company name, slug, and email are required' });
    }

    const cleanSlug = company_slug.toLowerCase().trim().replace(/[^a-z0-9-]/g, '-');
    const existing = await query('SELECT id FROM tenants WHERE LOWER(slug) = $1 LIMIT 1', [cleanSlug]);
    if (existing.rows.length > 0) {
      return res.status(400).json({ error: 'A company with this URL slug already exists' });
    }

    const profileEmail = contact_email.toLowerCase().trim();
    const existingProfile = await query('SELECT id FROM profiles WHERE LOWER(email) = $1 LIMIT 1', [profileEmail]);
    if (existingProfile.rows.length > 0) {
      return res.status(409).json({ error: 'This email is already registered. Please sign in to your existing workspace.' });
    }

    // 1. Create Tenant
    const tenantRes = await query(
      `INSERT INTO tenants (name, slug, settings, subscription_status, plan_tier, is_active, last_login_at)
       VALUES ($1, $2, '{"general": {"target_model": "area"}, "branding": {"primary_color": "#3B82F6"}}'::jsonb, 'active', 'free', true, CURRENT_TIMESTAMP)
       RETURNING *`,
      [company_name.trim(), cleanSlug]
    );
    const tenant = tenantRes.rows[0];

    // 2. Create Super Admin Profile
    // Never fall back to a shared, publicly known default password. Without one, generate a random
    // password; the owner signs in through the emailed security code and sets their own.
    const rawPass = (typeof password === 'string' && password.trim()) ? password : crypto.randomBytes(12).toString('base64url');
    const passwordHash = await bcrypt.hash(rawPass, 10);
    const profileUserId = userId ? String(userId).trim() : profileEmail;

    await query(
      `INSERT INTO profiles (user_id, email, password, temp_login_password, password_hash, full_name, employee_id, phone, role, tenant_id, is_active, force_password_change, last_login_at)
       VALUES ($1, $2, NULL, $3, $4, $5, 'ADMIN-001', $6, 'super_admin', $7, true, false, CURRENT_TIMESTAMP)`,
      [profileUserId, profileEmail, rawPass, passwordHash, user_full_name || 'Admin', contact_phone || null, tenant.id]
    );

    // 3. Handle referral if present
    if (referral_code) {
      const camp = await query('SELECT * FROM referral_campaigns WHERE code = $1 LIMIT 1', [referral_code.trim()]);
      if (camp.rows.length > 0) {
        await query(
          `INSERT INTO user_referrals (tenant_id, campaign_id, referred_tenant_id, status, metadata)
           VALUES ($1, $2, $3, 'pending', jsonb_build_object('registered_at', CURRENT_TIMESTAMP))`,
          [camp.rows[0].tenant_id, camp.rows[0].id, tenant.id]
        );
      }
    }

    // Trigger automated positive reinforcement learning if phone matches a WhatsApp conversation
    if (contact_phone) {
      handleRegistrationLearning({
        phone: contact_phone,
        company_name: company_name.trim(),
        email: contact_email.trim(),
      }).catch((e) => console.warn('[Lead Intelligence] Registration hook notice:', e.message));
    }

    return res.json({ success: true, tenant_id: tenant.id, tenant: { ...tenant, _id: tenant.id } });
  } catch (err) {
    console.error('Tenant register error:', err);
    return res.status(500).json({ error: err.message });
  }
}

router.post('/register', registerTenantHandler);

// Delete Tenant (platform admin only)
router.delete('/:id', requirePlatformAdmin, async (req, res) => {
  try {
    const { id } = req.params;
    await query('DELETE FROM profiles WHERE tenant_id = $1', [id]);
    await query('DELETE FROM departments WHERE tenant_id = $1', [id]);
    await query('DELETE FROM tenants WHERE id = $1', [id]);
    return res.json({ success: true });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

// Admin reset user password (Platform Admin OR Tenant Admin: super_admin, admin, director)
router.post('/reset-user-password', requireRole('platform_admin', 'super_admin', 'admin', 'director'), async (req, res) => {
  try {
    const { userId, newPassword } = req.body;
    if (!userId || !newPassword) {
      return res.status(400).json({ error: 'userId and newPassword are required' });
    }

    const trimmedPassword = String(newPassword).trim();
    if (trimmedPassword.length < 6) {
      return res.status(400).json({ error: 'New password must be at least 6 characters long' });
    }

    const target = String(userId).trim().toLowerCase();

    // Find target profile
    let sql = `
      SELECT id, email, role, tenant_id, full_name
      FROM profiles
      WHERE (LOWER(email) = $1 OR LOWER(user_id) = $1 OR id::text = $1)
    `;
    const params = [target];

    // If caller is NOT platform admin, restrict strictly to their own tenant
    if (!isPlatformRole(req.user)) {
      params.push(req.user.tenant_id);
      sql += ` AND tenant_id = $2`;
    }
    sql += ` LIMIT 1`;

    const profileRes = await query(sql, params);
    if (profileRes.rows.length === 0) {
      return res.status(404).json({ error: 'User not found in your organization' });
    }

    const targetUser = profileRes.rows[0];

    // Prevent tenant admin from resetting platform admin credentials
    if (targetUser.role === 'platform_admin' && !isPlatformRole(req.user)) {
      return res.status(403).json({ error: 'Cannot reset credentials for a platform administrator' });
    }

    const passwordHash = await bcrypt.hash(trimmedPassword, 10);
    await query(
      `UPDATE profiles
       SET password = NULL, password_hash = $1, force_password_change = false, updated_at = CURRENT_TIMESTAMP
       WHERE id = $2`,
      [passwordHash, targetUser.id]
    );

    return res.json({
      success: true,
      message: `Password for ${targetUser.full_name || targetUser.email} updated successfully.`
    });
  } catch (err) {
    console.error('Reset user password error:', err);
    return res.status(500).json({ error: err.message });
  }
});

// Get Tenant by ID
router.get('/:id', requireTenantAccess, async (req, res) => {
  try {
    const result = await query(
      `SELECT t.*,
        COALESCE(
          (SELECT email FROM profiles WHERE tenant_id = t.id AND role IN ('super_admin', 'admin') AND email IS NOT NULL AND email != '' ORDER BY created_at ASC LIMIT 1),
          (SELECT email FROM profiles WHERE tenant_id = t.id AND email IS NOT NULL AND email != '' ORDER BY created_at ASC LIMIT 1)
        ) AS contact_email,
        COALESCE(
          (SELECT phone FROM profiles WHERE tenant_id = t.id AND role IN ('super_admin', 'admin') AND phone IS NOT NULL AND phone != '' ORDER BY created_at ASC LIMIT 1),
          (SELECT phone FROM profiles WHERE tenant_id = t.id AND phone IS NOT NULL AND phone != '' ORDER BY created_at ASC LIMIT 1)
        ) AS contact_phone,
        COALESCE(
          (SELECT full_name FROM profiles WHERE tenant_id = t.id AND role IN ('super_admin', 'admin') ORDER BY created_at ASC LIMIT 1),
          (SELECT full_name FROM profiles WHERE tenant_id = t.id ORDER BY created_at ASC LIMIT 1)
        ) AS admin_name,
        COALESCE(
          (SELECT user_id FROM profiles WHERE tenant_id = t.id AND role IN ('super_admin', 'admin') ORDER BY created_at ASC LIMIT 1),
          (SELECT user_id FROM profiles WHERE tenant_id = t.id ORDER BY created_at ASC LIMIT 1)
        ) AS owner_id
       FROM tenants t WHERE t.id = $1`,
      [req.params.id]
    );
    if (result.rows.length === 0) return res.json(null);
    const t = result.rows[0];
    const adminReadable = canReadAdminSecrets(req.user);
    const settings = adminReadable ? await hydrateTenantSettings(t.id, t.settings) : t.settings;
    return res.json({
      ...t,
      settings: redactSettings(settings, { adminReadable }),
      _id: t.id,
    });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

// Update Tenant
router.patch('/:id', requireTenantAccess, requireRole('super_admin', 'admin'), async (req, res) => {
  try {
    const { id } = req.params;
    const { name, settings, subscription_status, plan_tier, is_active } = req.body;

    // Billing fields belong to the platform (and to verified payments, routes/subscriptions.js).
    // A workspace's own admins may only move to the free plan or cancel; anything else is refused,
    // otherwise any workspace could give itself Pro, or reactivate itself, with one request.
    if (!isPlatformRole(req.user) && (subscription_status !== undefined || plan_tier !== undefined || is_active !== undefined)) {
      const cur = (await query('SELECT plan_tier, subscription_status, is_active FROM tenants WHERE id = $1', [id])).rows[0];
      if (!cur) return res.status(404).json({ error: 'Tenant not found' });
      const movingToFree = plan_tier === 'free';
      const planOk = plan_tier === undefined || plan_tier === cur.plan_tier || movingToFree;
      const statusOk = subscription_status === undefined || subscription_status === cur.subscription_status
        || subscription_status === 'cancelled' || (movingToFree && subscription_status === 'active');
      const activeOk = is_active === undefined || is_active === cur.is_active;
      if (!planOk || !statusOk || !activeOk) {
        return res.status(403).json({ error: 'Plan and account status can only be changed through billing or by the platform team' });
      }
    }

    const fields = [];
    const values = [];
    let idx = 1;

    if (name !== undefined) { fields.push(`name = $${idx++}`); values.push(name); }
    if (settings !== undefined) {
      // Clients only ever see masked credentials; never let a masked echo overwrite the stored value.
      // Credentials are written to the encrypted vault (tenantSettingsService).
      const saved = await updateTenantSettings(
        id,
        (current) => mergeSettingsPreservingSecrets(settings, current),
        { actor: req.user?.id }
      );
      if (!saved) return res.status(404).json({ error: 'Tenant not found' });
    }
    if (subscription_status !== undefined) { fields.push(`subscription_status = $${idx++}`); values.push(subscription_status); }
    if (plan_tier !== undefined) { fields.push(`plan_tier = $${idx++}`); values.push(plan_tier); }
    if (is_active !== undefined) { 
      fields.push(`is_active = $${idx++}`); 
      values.push(is_active); 
      if (is_active === true) {
        fields.push(`deactivation_reason = NULL`);
        fields.push(`inactivity_warning_count = 0`);
        fields.push(`last_login_at = CURRENT_TIMESTAMP`);
      }
    }

    if (fields.length === 0) return res.json({ success: true });

    fields.push(`updated_at = CURRENT_TIMESTAMP`);
    values.push(id);

    await query(`UPDATE tenants SET ${fields.join(', ')} WHERE id = $${idx}`, values);

    // If activating tenant, reactivate staff profiles as well
    if (is_active === true) {
      await query(`UPDATE profiles SET is_active = true WHERE tenant_id = $1`, [id]);
    }
    return res.json({ success: true });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

// Get (or lazily create) the per-tenant token used by lead-capture webhooks.
// Keeping it separate from the tenant id means URLs cannot be guessed from an id.
router.get('/:id/webhook-secret', requireTenantAccess, requireRole('super_admin'), async (req, res) => {
  try {
    const { id } = req.params;
    const current = await getTenantSettings(id);
    if (!current) return res.status(404).json({ error: 'Tenant not found' });
    if (current.integrations?.webhookSecret) return res.json({ secret: current.integrations.webhookSecret });

    // Created under a row lock, so two admins opening the page never end up with two tokens.
    const candidate = `whsec_${crypto.randomBytes(24).toString('hex')}`;
    const saved = await updateTenantSettings(id, (stored) => {
      if (stored.integrations?.webhookSecret) return stored;
      return { ...stored, integrations: { ...(stored.integrations || {}), webhookSecret: candidate } };
    }, { actor: req.user?.id });
    return res.json({ secret: saved?.integrations?.webhookSecret || candidate });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

// List Billing History
router.get('/:id/billing-history', requireTenantAccess, async (req, res) => {
  try {
    const result = await query(
      'SELECT * FROM billing_history WHERE tenant_id = $1 ORDER BY created_at DESC',
      [req.params.id]
    );
    return res.json(result.rows.map(r => ({
      ...r,
      _id: r.id,
      _creationTime: r.created_at ? new Date(r.created_at).getTime() : Date.now()
    })));
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

export default router;
