import { Router } from 'express';
import Razorpay from 'razorpay';
import { query } from '../db/index.js';
import { createHmac, timingSafeEqual } from 'crypto';
import { requireAuth, isPlatformRole } from '../middleware/auth.js';
import { readPlatformSecret, storePlatformSecret } from '../services/tenantSettingsService.js';

const router = Router();

// Prices live on the server only: the client picks a plan type, never an amount or a tier.
const PLAN_CONFIGS = {
  monthly: { period: 'monthly', interval: 1, name: 'RealSalePro Monthly', amount: 150000, currency: 'INR', description: 'Monthly Pro Subscription', months: 1 },
  semi_annual: { period: 'monthly', interval: 6, name: 'RealSalePro Semi-Annual', amount: 720000, currency: 'INR', description: '6-Month Pro Subscription', months: 6 },
  yearly: { period: 'yearly', interval: 1, name: 'RealSalePro Yearly', amount: 1200000, currency: 'INR', description: 'Yearly Pro Subscription', months: 12 },
};
const cycleForPlanName = (name) => Object.keys(PLAN_CONFIGS).find((k) => PLAN_CONFIGS[k].name === name) || null;

function nextBillingDateFor(cycle) {
  const d = new Date();
  d.setMonth(d.getMonth() + (PLAN_CONFIGS[cycle]?.months || 1));
  return d;
}

/** Tenant a billing call acts on: platform users may name any tenant, everyone else only their own. */
function billingTenant(req, requested) {
  if (isPlatformRole(req.user)) return { tenantId: requested || req.user?.tenant_id || null };
  const own = req.user?.tenant_id || null;
  if (requested && String(requested) !== String(own)) return { error: 'You can only manage billing for your own workspace' };
  return { tenantId: own };
}

/** Constant-time check of Razorpay's subscription checkout signature: HMAC-SHA256(payment_id|subscription_id). */
function validSubscriptionSignature(keySecret, paymentId, subscriptionId, signature) {
  if (!keySecret || typeof signature !== 'string' || !/^[0-9a-f]{64}$/i.test(signature)) return false;
  const expected = createHmac('sha256', keySecret).update(`${paymentId}|${subscriptionId}`).digest();
  return timingSafeEqual(expected, Buffer.from(signature, 'hex'));
}

/**
 * Retrieve active Razorpay credentials:
 * Priority 1: process.env (RAZORPAY_KEY_ID & RAZORPAY_KEY_SECRET)
 * Priority 2: PostgreSQL system_settings table (key = 'razorpay_credentials')
 */
export async function getRazorpayCredentials() {
  let key_id = process.env.RAZORPAY_KEY_ID || process.env.VITE_RAZORPAY_KEY_ID || null;
  let key_secret = process.env.RAZORPAY_KEY_SECRET || null;

  if (key_id) key_id = String(key_id).trim();
  if (key_secret) key_secret = String(key_secret).trim();

  try {
    await query(`
      CREATE TABLE IF NOT EXISTS system_settings (
        key VARCHAR(255) PRIMARY KEY,
        value JSONB NOT NULL,
        updated_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
      )
    `);
    const res = await query(`SELECT value FROM system_settings WHERE key = 'razorpay_credentials' LIMIT 1`);
    if (res.rows[0]?.value) {
      const val = typeof res.rows[0].value === 'string' ? JSON.parse(res.rows[0].value) : res.rows[0].value;
      if (val?.key_id) key_id = String(val.key_id).trim();
      const storedSecret = await readPlatformSecret('razorpay.key_secret', val?.key_secret);
      if (storedSecret) key_secret = String(storedSecret).trim();
    } else if (key_id && key_secret) {
      const toStore = await storePlatformSecret('razorpay.key_secret', key_secret, { actor: 'env' });
      await query(`
        INSERT INTO system_settings (key, value, updated_at)
        VALUES ('razorpay_credentials', $1, CURRENT_TIMESTAMP)
        ON CONFLICT (key) DO NOTHING
      `, [JSON.stringify({ key_id, key_secret: toStore })]);
    }
  } catch (e) {
    console.warn('System settings query note:', e.message);
  }

  return { key_id, key_secret };
}

// 1. Get Payment Gateway Configuration Status
router.get('/config', async (req, res) => {
  try {
    const { key_id, key_secret } = await getRazorpayCredentials();
    return res.json({
      configured: Boolean(key_id && key_secret),
      keyId: key_id ? `${key_id.slice(0, 8)}••••••••` : null,
      fullKeyId: key_id || null,
    });
  } catch (error) {
    return res.status(500).json({ error: error.message });
  }
});

// 2. Save Payment Gateway Credentials (Super Admin or Platform Admin)
router.post('/config', requireAuth, async (req, res) => {
  try {
    // These are the platform's own Razorpay keys (every workspace pays into them): platform admins only.
    if (!isPlatformRole(req.user)) {
      return res.status(403).json({ error: 'Only a platform administrator can configure payment gateway credentials' });
    }

    const { key_id, key_secret } = req.body;
    if (!key_id || !key_secret) {
      return res.status(400).json({ error: 'Both Razorpay Key ID and Key Secret are required' });
    }

    const cleanKeyId = String(key_id).trim();
    const cleanKeySecret = String(key_secret).trim();

    await query(`
      CREATE TABLE IF NOT EXISTS system_settings (
        key VARCHAR(255) PRIMARY KEY,
        value JSONB NOT NULL,
        updated_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
      )
    `);

    await query(`
      INSERT INTO system_settings (key, value, updated_at)
      VALUES ('razorpay_credentials', $1, CURRENT_TIMESTAMP)
      ON CONFLICT (key) DO UPDATE
      SET value = EXCLUDED.value, updated_at = CURRENT_TIMESTAMP
    `, [JSON.stringify({
      key_id: cleanKeyId,
      key_secret: await storePlatformSecret('razorpay.key_secret', cleanKeySecret, { actor: req.user?.id }),
    })]);

    process.env.RAZORPAY_KEY_ID = cleanKeyId;
    process.env.RAZORPAY_KEY_SECRET = cleanKeySecret;

    return res.json({
      success: true,
      message: 'Razorpay payment gateway configured successfully',
      keyId: `${cleanKeyId.slice(0, 8)}••••••••`
    });
  } catch (error) {
    console.error('Error saving Razorpay credentials:', error);
    return res.status(500).json({ error: error.message });
  }
});

// 3. Instant Demo / Test Mode Activation for Admins
router.post('/activate-test-mode', requireAuth, async (req, res) => {
  try {
    // Grants a paid plan without payment: platform admins only (workspace owners included it before).
    if (!isPlatformRole(req.user)) {
      return res.status(403).json({ error: 'Only a platform administrator can activate a plan without payment' });
    }

    const { tenantId, planTier = 'pro', billingCycle = 'monthly' } = req.body;
    const targetTenantId = tenantId || req.user?.tenant_id;
    if (!targetTenantId) {
      return res.status(400).json({ error: 'tenantId is required' });
    }
    if (!['free', 'pro'].includes(planTier)) return res.status(400).json({ error: 'Invalid plan tier' });
    if (!PLAN_CONFIGS[billingCycle]) return res.status(400).json({ error: 'Invalid billing cycle' });

    const nextBillingDate = nextBillingDateFor(billingCycle);

    await query(`
      UPDATE tenants
      SET plan_tier = $1,
          subscription_status = 'active',
          billing_cycle = $2,
          next_billing_date = $3,
          updated_at = CURRENT_TIMESTAMP
      WHERE id = $4
    `, [planTier, billingCycle, nextBillingDate.toISOString(), targetTenantId]);

    // Optional: insert into billing history if table exists
    try {
      await query(`
        INSERT INTO billing_history (tenant_id, amount, status, razorpay_payment_id, description, created_at)
        VALUES ($1, 0, 'test', $2, $3, CURRENT_TIMESTAMP)
      `, [targetTenantId, `test_${Date.now()}`, `Pro Plan (${billingCycle}) - activated in test mode by a platform admin, no payment`]);
    } catch (_) {
      // Ignore if billing_history schema differs
    }

    return res.json({
      success: true,
      message: `Pro Plan activated successfully in Test Mode!`,
      planTier,
      billingCycle,
      nextBillingDate: nextBillingDate.toISOString()
    });
  } catch (error) {
    console.error('Error activating test plan:', error);
    return res.status(500).json({ error: error.message });
  }
});

// 4. Create Razorpay Subscription
router.post('/create', async (req, res) => {
  try {
    const { tenantName, customerEmail, customerContact, planType } = req.body;
    const { tenantId, error: scopeError } = billingTenant(req, req.body.tenantId);
    if (scopeError) return res.status(403).json({ error: scopeError });
    if (!tenantId) return res.status(400).json({ error: 'tenantId is required' });

    const { key_id, key_secret } = await getRazorpayCredentials();

    if (!key_id || !key_secret) {
      return res.status(400).json({
        error: 'Razorpay keys are not configured. Please configure your Razorpay Key ID and Secret in Admin Settings or contact your administrator.',
        code: 'MISSING_RAZORPAY_KEYS'
      });
    }

    const instance = new Razorpay({ key_id, key_secret });

    const config = PLAN_CONFIGS[planType];
    if (!config) return res.status(400).json({ error: 'Invalid plan type' });

    // Fetch existing plans to check for duplicates
    let planId = null;
    try {
      const existingPlans = await instance.plans.all();
      const found = existingPlans?.items?.find(p => p.item?.name === config.name);
      if (found) planId = found.id;
    } catch (e) {
      console.warn('Could not query existing Razorpay plans:', e.message);
    }

    if (!planId) {
      const newPlan = await instance.plans.create({
        period: config.period,
        interval: config.interval,
        item: {
          name: config.name,
          amount: config.amount,
          currency: config.currency,
          description: config.description
        }
      });
      planId = newPlan.id;
    }

    let customerId = null;
    try {
      const existingCustomers = await instance.customers.all({ email: customerEmail });
      if (existingCustomers?.items && existingCustomers.items.length > 0) {
        customerId = existingCustomers.items[0].id;
      } else {
        const customer = await instance.customers.create({
          name: tenantName || 'RealSalePro User',
          email: customerEmail,
          contact: customerContact,
          notes: { tenant_id: tenantId }
        });
        customerId = customer.id;
      }
    } catch (custError) {
      console.error('Customer handling failed:', custError);
    }

    const totalCount = planType === 'yearly' ? 10 : 120;
    const subscription = await instance.subscriptions.create({
      plan_id: planId,
      customer_id: customerId,
      total_count: totalCount,
      quantity: 1,
      customer_notify: 1,
      notes: { tenant_id: tenantId }
    });

    return res.json({
      subscriptionId: subscription.id,
      shortUrl: subscription.short_url,
      planId: planId,
      customerId: customerId,
      keyId: key_id
    });
  } catch (error) {
    console.error('Create Subscription Error:', error);
    return res.status(500).json({ error: error.message });
  }
});

// 5. Create Razorpay Order
router.post('/create-payment-order', async (req, res) => {
  try {
    // Not used by the app; an order for any amount only makes sense for platform staff.
    if (!isPlatformRole(req.user)) {
      return res.status(403).json({ error: 'Only a platform administrator can create payment orders' });
    }
    const { amount, currency = 'INR', receipt } = req.body;
    if (!(Number(amount) > 0)) return res.status(400).json({ error: 'A positive amount is required' });

    const { key_id, key_secret } = await getRazorpayCredentials();
    if (!key_id || !key_secret) {
      return res.status(400).json({
        error: 'Razorpay keys are not configured.',
        code: 'MISSING_RAZORPAY_KEYS'
      });
    }

    const instance = new Razorpay({
      key_id,
      key_secret,
    });

    const order = await instance.orders.create({
      amount: Math.round(Number(amount) * 100),
      currency,
      receipt,
    });

    return res.json({
      ...order,
      keyId: key_id
    });
  } catch (error) {
    console.error('Create Payment Order Error:', error);
    return res.status(500).json({ error: error.message });
  }
});

// 6. Verify and Confirm Subscription Payment
router.post('/verify', requireAuth, async (req, res) => {
  try {
    const { subscriptionId, paymentId, signature } = req.body;
    const { tenantId: targetTenantId, error: scopeError } = billingTenant(req, req.body.tenantId);
    if (scopeError) return res.status(403).json({ error: scopeError });
    if (!targetTenantId) {
      return res.status(400).json({ error: 'tenantId is required' });
    }
    if (!subscriptionId || !paymentId || !signature) {
      return res.status(400).json({ error: 'subscriptionId, paymentId and signature are required' });
    }

    const { key_id, key_secret } = await getRazorpayCredentials();
    if (!key_id || !key_secret) {
      return res.status(503).json({ error: 'Payment gateway is not configured', code: 'MISSING_RAZORPAY_KEYS' });
    }

    // Only Razorpay can produce this signature: without it nothing proves a payment happened.
    if (!validSubscriptionSignature(key_secret, paymentId, subscriptionId, signature)) {
      console.warn('[billing] rejected subscription verification with an invalid signature', { tenantId: targetTenantId, subscriptionId });
      return res.status(400).json({ error: 'Payment could not be verified' });
    }

    // Plan and tenant come from Razorpay's record of the subscription, not from the request.
    let billingCycle;
    try {
      const instance = new Razorpay({ key_id, key_secret });
      const subscription = await instance.subscriptions.fetch(subscriptionId);
      const ownerTenant = subscription?.notes?.tenant_id;
      if (ownerTenant && String(ownerTenant) !== String(targetTenantId)) {
        return res.status(403).json({ error: 'This subscription belongs to another workspace' });
      }
      const plan = await instance.plans.fetch(subscription.plan_id);
      billingCycle = cycleForPlanName(plan?.item?.name);
    } catch (rzErr) {
      console.error('[billing] could not fetch the subscription from Razorpay:', rzErr?.error?.description || rzErr?.message || rzErr?.statusCode || 'unknown error');
      return res.status(502).json({ error: 'Could not confirm the subscription with the payment gateway. Please contact support.' });
    }
    if (!billingCycle) {
      return res.status(400).json({ error: 'Unknown subscription plan' });
    }

    const planTier = 'pro';
    const nextBillingDate = nextBillingDateFor(billingCycle);
    const amountInPaise = PLAN_CONFIGS[billingCycle].amount;

    // Update tenant subscription status in database
    await query(`
      UPDATE tenants
      SET plan_tier = $1,
          subscription_status = 'active',
          billing_cycle = $2,
          next_billing_date = $3,
          subscription_id = $4,
          updated_at = CURRENT_TIMESTAMP
      WHERE id = $5
    `, [planTier, billingCycle, nextBillingDate.toISOString(), subscriptionId, targetTenantId]);

    // Insert record into billing_history (amount stored in paise for Razorpay standard)
    try {
      // Once per payment, even if the same verification is sent again.
      await query(`
        INSERT INTO billing_history (tenant_id, amount, status, razorpay_payment_id, description, created_at)
        SELECT $1, $2, 'paid', $3, $4, CURRENT_TIMESTAMP
        WHERE NOT EXISTS (SELECT 1 FROM billing_history WHERE razorpay_payment_id = $3)
      `, [
        targetTenantId,
        amountInPaise,
        paymentId,
        `RealSalePro Pro Plan (${billingCycle}) via Razorpay`
      ]);
    } catch (bhErr) {
      console.warn('Could not record into billing_history:', bhErr.message);
    }

    return res.json({
      success: true,
      message: 'Pro Plan subscription activated successfully!',
      planTier,
      billingCycle,
      nextBillingDate: nextBillingDate.toISOString()
    });
  } catch (error) {
    console.error('Error verifying subscription:', error);
    return res.status(500).json({ error: error.message });
  }
});

export default router;
