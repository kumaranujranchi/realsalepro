import { Router } from 'express';
import { query } from '../db/index.js';
import { sendLeadWelcomeWhatsApp } from '../services/whatsappService.js';
import { recordLeadConsent } from '../services/consentService.js';
import { findTenantsByCredential } from '../services/credentialVault.js';
import { hydrateTenantRow } from '../services/tenantSettingsService.js';
import { isMaskedSecret } from '../utils/secrets.js';
import { graphFetch } from '../utils/graph.js';

const router = Router();

// Supported lead sources -> { integration settings key, canonical lead_source label }
const PORTALS = {
  meta: { integrationKey: 'meta', leadSource: 'Meta' },
  facebook: { integrationKey: 'meta', leadSource: 'Meta' },
  google_ads: { integrationKey: 'google', leadSource: 'Google' },
  google: { integrationKey: 'google', leadSource: 'Google' },
  nine_nine_acres: { integrationKey: 'nineNineAcres', leadSource: '99acres' },
  '99acres': { integrationKey: 'nineNineAcres', leadSource: '99acres' },
  magicbricks: { integrationKey: 'magicbricks', leadSource: 'MagicBrick' },
  housing: { integrationKey: 'housing', leadSource: 'Housing' },
  whatsapp: { integrationKey: 'whatsapp', leadSource: 'WhatsApp' },
  google_form: { integrationKey: 'googleForm', leadSource: 'Google Form' },
  google_sheet: { integrationKey: 'googleSheet', leadSource: 'Google Sheet' },
  website: { integrationKey: 'website', leadSource: 'Website' },
  custom: { integrationKey: 'website', leadSource: 'Website' },
  webhook: { integrationKey: 'website', leadSource: 'Website' },
  wordpress: { integrationKey: 'website', leadSource: 'WordPress' },
  elementor: { integrationKey: 'website', leadSource: 'Elementor' },
  landing_page: { integrationKey: 'website', leadSource: 'Landing Page' },
};

const FIELD_KEYS = {
  name: ['customer_name', 'full_name', 'fullname', 'name', 'your_name', 'customer name',
    'full name', 'name of the customer', 'sender_name', 'first_name', 'enter your name'],
  mobile: ['mobile', 'mobile_number', 'mobile number', 'phone', 'phone_number', 'phone number',
    'contact', 'contact_number', 'contact number', 'contact_no', 'whatsapp', 'whatsapp_number',
    'wa_id', 'mobile_no', 'phone_no', 'your mobile number', 'phonenumber', 'enter your phone number'],
  email: ['email', 'email_address', 'email address', 'e_mail', 'e-mail', 'your email', 'emailid'],
  city: ['city', 'location', 'preferred_location', 'preferred location', 'your city'],
  budget: ['budget', 'budget_range', 'budget range', 'your budget'],
  purpose: ['purpose', 'requirement', 'interested_in', 'property_type', 'interest'],
  notes: ['message', 'remarks', 'comments', 'comment', 'notes', 'query', 'description', 'details', 'text', 'enquiry'],
};

// Simple in-memory sliding-window limiter (single process, no extra deps).
const RATE_WINDOW_MS = 60_000;
const RATE_LIMITS = { ip: 60, token: 120 };
const rateBuckets = new Map();

function isRateLimited(bucketKey, max) {
  const now = Date.now();
  const hits = (rateBuckets.get(bucketKey) || []).filter((t) => now - t < RATE_WINDOW_MS);
  hits.push(now);
  rateBuckets.set(bucketKey, hits);
  return hits.length > max;
}

setInterval(() => {
  const now = Date.now();
  for (const [key, hits] of rateBuckets) {
    const recent = hits.filter((t) => now - t < RATE_WINDOW_MS);
    if (recent.length === 0) rateBuckets.delete(key);
    else rateBuckets.set(key, recent);
  }
}, RATE_WINDOW_MS).unref();

function compactKey(key) {
  return String(key || '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

// Portals send wildly different shapes. Flatten everything we can recognise.
function flattenPayload(payload, out = {}) {
  if (!payload || typeof payload !== 'object') return out;

  if (Array.isArray(payload)) {
    payload.forEach((item) => flattenPayload(item, out));
    return out;
  }

  for (const [key, value] of Object.entries(payload)) {
    if (value === null || value === undefined) continue;

    if (typeof value === 'object') {
      // Meta lead ads: field_data: [{ name, values: [] }]
      if (Array.isArray(value) && value.length && (value[0]?.name || value[0]?.column_name || value[0]?.key)) {
        value.forEach((entry) => {
          const fieldName = entry.name || entry.column_name || entry.key;
          const fieldValue = entry.values
            ? (Array.isArray(entry.values) ? entry.values[0] : entry.values)
            : (entry.string_value ?? entry.value);
          if (fieldName && fieldValue !== undefined && fieldValue !== null) {
            out[compactKey(fieldName)] = fieldValue;
          }
        });
        continue;
      }
      flattenPayload(value, out);
      continue;
    }

    const compact = compactKey(key);
    if (compact && out[compact] === undefined) out[compact] = value;
  }

  return out;
}

function pick(fields, keys) {
  for (const key of keys) {
    const value = fields[compactKey(key)];
    if (value !== undefined && value !== null && String(value).trim() !== '') {
      return String(value).trim();
    }
  }
  return null;
}

export function normalizeLead(payload) {
  const fields = flattenPayload(payload);

  let name = pick(fields, FIELD_KEYS.name);
  const lastName = pick(fields, ['last_name', 'surname']);
  if (name && lastName && !name.toLowerCase().includes(lastName.toLowerCase())) {
    name = `${name} ${lastName}`;
  }

  return {
    customer_name: name || 'Unknown',
    mobile: pick(fields, FIELD_KEYS.mobile),
    email: pick(fields, FIELD_KEYS.email),
    city: pick(fields, FIELD_KEYS.city),
    budget_range: pick(fields, FIELD_KEYS.budget),
    purpose: pick(fields, FIELD_KEYS.purpose),
    notes: pick(fields, FIELD_KEYS.notes),
    externalId: pick(fields, ['lead_id', 'entry_id', 'id']),
    fbp: pick(fields, ['fbp', '_fbp', 'fb_browser_id']),
    fbc: pick(fields, ['fbc', '_fbc', 'fbclid', 'fb_click_id']),
    gclid: pick(fields, ['gclid', 'google_click_id', 'wbraid', 'gbraid']),
    leadgen_id: pick(fields, ['leadgen_id', 'meta_lead_id']),
    client_ip: pick(fields, ['client_ip', 'ip', 'ip_address', 'user_ip']),
    user_agent: pick(fields, ['user_agent', 'useragent']),
    recognizedKeys: Object.keys(fields).length,
  };
}

async function pickRoundRobinExecutive(tenantId) {
  const result = await query(
    `SELECT p.id, COUNT(l.id) AS active_leads
       FROM profiles p
       LEFT JOIN leads l
         ON l.sales_executive_id = p.id
        AND COALESCE(l.lead_status, 'New') NOT IN ('Converted', 'Lost')
      WHERE p.tenant_id = $1
        AND p.is_active = true
        AND LOWER(REPLACE(COALESCE(p.role, ''), ' ', '_')) NOT IN ('super_admin', 'platform_admin', 'admin', 'director')
      GROUP BY p.id
      ORDER BY active_leads ASC, p.created_at ASC
      LIMIT 1`,
    [tenantId]
  );
  return result.rows[0]?.id || null;
}

async function handleInboundLead(req, res) {
  try {
    const portalParam = String(req.query.portal || req.query.source || 'direct').toLowerCase();
    const portal = PORTALS[portalParam] || { integrationKey: null, leadSource: req.query.portal || 'Direct' };
    const token = req.query.token || req.query.tenantId || req.query.tenant_id || req.body?.token;

    const clientIp = req.ip || req.socket?.remoteAddress || 'unknown';
    if (isRateLimited(`ip:${clientIp}`, RATE_LIMITS.ip)) {
      res.set('Retry-After', '60');
      return res.status(429).json({ error: 'Too many requests from this address' });
    }
    if (token && isRateLimited(`token:${token}`, RATE_LIMITS.token)) {
      res.set('Retry-After', '60');
      return res.status(429).json({ error: 'Too many requests for this webhook token' });
    }

    // Settings store a mask ("••••••••" + last 4) in place of the token once it is in the vault, and
    // that mask is visible to every user of the workspace: it must never work as a token.
    if (token && isMaskedSecret(String(token))) {
      return res.status(404).json({ error: 'Unknown webhook token' });
    }

    let tenantResult;
    if (token) {
      // Vault lookup by keyed hash first; the JSONB match covers tokens not yet backfilled.
      const vaultIds = await findTenantsByCredential('integrations.webhookSecret', token);
      tenantResult = await query(
        `SELECT id, name, settings FROM tenants
          WHERE (id = ANY($2::text[]) OR settings->'integrations'->>'webhookSecret' = $1)
            AND COALESCE(is_active, true) = true
          LIMIT 1`,
        [token, vaultIds]
      );

      // DEPRECATED: a tenant id is not a secret (it appears in URLs and API responses), so accepting it
      // here lets anyone inject leads into a workspace. Kept only so existing portal setups keep working
      // while tenants move to their webhook token; turn off with LEAD_WEBHOOK_ALLOW_TENANT_ID=false.
      if (tenantResult.rows.length === 0 && process.env.LEAD_WEBHOOK_ALLOW_TENANT_ID !== 'false') {
        tenantResult = await query(
          `SELECT id, name, settings FROM tenants
            WHERE id = $1 AND COALESCE(is_active, true) = true
            LIMIT 1`,
          [token]
        );
        if (tenantResult.rows.length > 0) {
          console.warn(`[Lead Webhook] DEPRECATED tenant-id token used by tenant ${tenantResult.rows[0].id} (portal=${portalParam}). Ask them to switch to their webhook token URL.`);
        }
      }
    } else if (portalParam === 'meta' || portalParam === 'facebook') {
      const metaPageId = req.body?.entry?.[0]?.changes?.[0]?.value?.page_id || req.body?.entry?.[0]?.id;
      if (metaPageId) {
        tenantResult = await query(
          `SELECT id, name, settings FROM tenants
            WHERE (
              settings->'integrations'->'meta'->>'pageId' = $1
              OR (
                jsonb_typeof(settings->'integrations'->'meta'->'pages') = 'array'
                AND settings->'integrations'->'meta'->'pages' @> jsonb_build_array(jsonb_build_object('id', $1::text))
              )
            )
            AND COALESCE(is_active, true) = true
            LIMIT 1`,
          [String(metaPageId)]
        );
      }
    }

    if (!tenantResult || tenantResult.rows.length === 0) {
      return res.status(token ? 404 : 400).json({
        error: token
          ? 'Unknown webhook token'
          : 'Missing webhook token and unable to match Facebook Page ID. Please include ?token=<token> or connect your Facebook Page in Settings.',
      });
    }

    await hydrateTenantRow(tenantResult.rows[0]);
    const tenantId = tenantResult.rows[0].id;
    const settings = tenantResult.rows[0].settings || {};
    const integration = portal.integrationKey ? settings.integrations?.[portal.integrationKey] : null;

    if (integration && integration.enabled === false) {
      return res.status(403).json({ error: `The ${portal.leadSource} integration is disabled for this workspace` });
    }

    // Google Ads appends the configured passphrase so we can reject spoofed posts.
    if (portal.integrationKey === 'google' && integration?.googleKey) {
      const payloadKey = req.body?.google_key || req.query.google_key;
      if (payloadKey !== integration.googleKey) {
        return res.status(401).json({ error: 'Invalid google_key' });
      }
    }

    const payload = req.body && Object.keys(req.body).length ? req.body : req.query;
    let lead = normalizeLead(payload);

    // Identify which Facebook Page this lead belongs to (if Meta)
    const metaPageId = req.body?.entry?.[0]?.changes?.[0]?.value?.page_id || req.body?.entry?.[0]?.id || req.body?.page_id || null;
    
    // Resolve connected pages list (supporting both multi-page array and single-page legacy fallback)
    let connectedPages = [];
    if (Array.isArray(integration?.pages) && integration.pages.length > 0) {
      connectedPages = integration.pages;
    } else if (integration?.pageId) {
      connectedPages = [{
        id: String(integration.pageId),
        name: integration.pageName || 'Connected Facebook Page',
        accessToken: integration.accessToken || '',
        assignmentRule: integration.assignmentRule || 'manual'
      }];
    }

    const matchedPage = (metaPageId && connectedPages.find(p => String(p.id) === String(metaPageId))) || connectedPages[0] || null;

    // If Meta leadgen event without inline customer fields, fetch from Facebook Graph API
    if (!lead.mobile && !lead.email && lead.leadgen_id) {
      const pageAccessToken = matchedPage?.accessToken || integration?.accessToken;
      if (pageAccessToken) {
        try {
          const fbRes = await graphFetch(`https://graph.facebook.com/v19.0/${encodeURIComponent(lead.leadgen_id)}`, pageAccessToken);
          if (fbRes.ok) {
            const fbData = await fbRes.json();
            const fetchedLead = normalizeLead(fbData);
            lead = {
              ...fetchedLead,
              leadgen_id: lead.leadgen_id,
              fbp: lead.fbp || fetchedLead.fbp,
              fbc: lead.fbc || fetchedLead.fbc,
              externalId: lead.externalId || lead.leadgen_id,
            };
          } else {
            const errData = await fbRes.json().catch(() => ({}));
            console.warn('[Webhooks] Meta Graph API fetch leadgen_id failed:', errData);
          }
        } catch (fetchErr) {
          console.warn('[Webhooks] Meta Graph API network warning:', fetchErr.message);
        }
      }
    }

    if (!lead.mobile && !lead.email) {
      return res.status(400).json({
        error: 'Could not find a mobile number or email in the payload',
        received_fields: lead.recognizedKeys,
      });
    }

    if (lead.externalId) {
      const duplicate = await query(
        `SELECT id FROM leads WHERE tenant_id = $1 AND metadata->>'external_id' = $2 LIMIT 1`,
        [tenantId, lead.externalId]
      );
      if (duplicate.rows.length > 0) {
        return res.json({ success: true, duplicate: true, id: duplicate.rows[0].id });
      }
    }

    const effectiveAssignmentRule = matchedPage?.assignmentRule || integration?.assignmentRule || 'manual';
    const salesExecutiveId = effectiveAssignmentRule === 'round_robin'
      ? await pickRoundRobinExecutive(tenantId)
      : null;

    const leadId = `LEAD-${Date.now().toString(36).toUpperCase()}${Math.random().toString(36).slice(2, 4).toUpperCase()}`;
    let rawPayload = payload;
    try {
      const serialized = JSON.stringify(payload);
      if (serialized && serialized.length > 4000) {
        rawPayload = { truncated: true, preview: serialized.slice(0, 4000) };
      }
    } catch {
      rawPayload = { truncated: true };
    }

    const metadata = {
      source: 'webhook',
      portal: portalParam,
      external_id: lead.externalId,
      fbp: lead.fbp || undefined,
      fbc: lead.fbc || undefined,
      fbclid: lead.fbc || undefined,
      gclid: lead.gclid || undefined,
      leadgen_id: lead.leadgen_id || undefined,
      page_id: matchedPage?.id || metaPageId || undefined,
      page_name: matchedPage?.name || undefined,
      client_ip: lead.client_ip || req.ip || undefined,
      user_agent: lead.user_agent || req.headers['user-agent'] || undefined,
      received_at: new Date().toISOString(),
      raw: rawPayload,
    };

    const inserted = await query(
      `INSERT INTO leads
        (tenant_id, lead_id, customer_name, mobile, email, lead_source, sales_executive_id,
         budget_range, city, purpose, internal_notes, lead_status, lead_score, lead_date, metadata)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'New', 'Warm', CURRENT_DATE::text, $12)
       RETURNING id, lead_id`,
      [
        tenantId,
        leadId,
        lead.customer_name,
        lead.mobile,
        lead.email,
        portal.leadSource,
        salesExecutiveId,
        lead.budget_range,
        lead.city,
        lead.purpose,
        lead.notes,
        JSON.stringify(metadata),
      ]
    );

    // DPDP Act, 2023: Record statutory consent audit log proof for portal/webhook lead
    try {
      await recordLeadConsent({
        leadId: inserted.rows[0].lead_id,
        identifier: lead.mobile,
        actionType: 'LEAD_CONSENT_GRANTED',
        purpose: `${portal.leadSource} Digital Ad Form Inquiry & Property Follow-up`,
        ipAddress: req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.socket?.remoteAddress || req.ip,
        userAgent: `${portal.leadSource} Inbound Webhook`,
      });
    } catch (dpdpErr) {
      console.warn('[DPDP] Webhook lead consent logging warning:', dpdpErr.message);
    }

    // Asynchronously trigger automated WhatsApp welcome if enabled
    sendLeadWelcomeWhatsApp({
      tenantId,
      lead: {
        ...lead,
        id: inserted.rows[0].id,
        lead_id: inserted.rows[0].lead_id,
        lead_source: portal.leadSource,
      },
    }).catch(waErr => {
      console.warn('[Webhooks] WhatsApp auto-welcome async warning:', waErr.message);
    });

    return res.status(201).json({
      success: true,
      id: inserted.rows[0].id,
      lead_id: inserted.rows[0].lead_id,
      assigned_to: salesExecutiveId,
    });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
}

// Google Ads can also be pointed at the shorter /api/google-webhook?token=<webhook_token> URL.
function handleGoogleWebhook(req, res) {
  req.query.portal = 'google_ads';
  return handleInboundLead(req, res);
}

function usage(req, res) {
  return res.status(200).json({
    service: 'RealSalePro Inbound Leads Webhook',
    status: 'active',
    instructions: 'Send POST requests with your webhook token to /api/v1/inbound-leads?portal=<portal>&token=<token>'
  });
}

// Meta webhooks require returning the plain-text hub.challenge on subscription verification
function handleWebhookVerification(req, res) {
  const mode = req.query['hub.mode'];
  const challenge = req.query['hub.challenge'];

  if (mode === 'subscribe' && challenge) {
    return res.status(200).send(challenge);
  }

  return usage(req, res);
}

// Support both versioned (/v1/inbound-leads) and unversioned (/inbound-leads) paths
router.post('/v1/inbound-leads', handleInboundLead);
router.get('/v1/inbound-leads', handleWebhookVerification);

router.post('/inbound-leads', handleInboundLead);
router.get('/inbound-leads', handleWebhookVerification);

router.post('/google-webhook', handleGoogleWebhook);
router.get('/google-webhook', handleWebhookVerification);

export default router;
