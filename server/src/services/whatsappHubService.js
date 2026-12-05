import { query } from '../db/index.js';
import crypto from 'crypto';
import {
  initLeadIntelligenceSchema,
  analyzeLeadAuthenticity,
  getLearnedGuidanceForPrompt,
} from './leadIntelligenceService.js';
import { recordLeadConsent, processDataErasureRequest } from './consentService.js';
import { isMaskedSecret, suppliedSecret } from '../utils/secrets.js';
import {
  hydrateTenantRow,
  readPlatformSecret,
  storePlatformSecret,
  updateTenantSettings,
} from './tenantSettingsService.js';

let schemaInitialized = false;

/**
 * Normalizes phone numbers for WhatsApp API (E.164 without plus)
 * Example: '+91 70797 37773' -> '917079737773'
 */
export function normalizeWhatsAppPhone(phone) {
  if (!phone) return '';
  const digits = String(phone).replace(/\D/g, '');
  if (!digits) return '';

  if (digits.length === 10) return `91${digits}`;
  if (digits.length === 11 && digits.startsWith('0')) return `91${digits.slice(1)}`;
  if (digits.length === 12 && digits.startsWith('91')) return digits;
  return digits;
}

/**
 * Formats a phone number for UI display
 * Example: '917079737773' -> '+91 70797 37773'
 */
export function formatPhoneDisplay(phone) {
  const norm = normalizeWhatsAppPhone(phone);
  if (norm.length === 12 && norm.startsWith('91')) {
    return `+91 ${norm.slice(2, 7)} ${norm.slice(7)}`;
  }
  return phone;
}

/**
 * Helper to get current Indian Standard Time (IST) details
 * Used for time-aware smart conversational replies (Working Hours vs Night / Off-Hours)
 */
export function getIndiaTimeContext() {
  const now = new Date();
  const istFormatter = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Kolkata',
    hour: 'numeric',
    minute: 'numeric',
    hour12: false,
  });
  const parts = istFormatter.formatToParts(now);
  const hour = parseInt(parts.find((p) => p.type === 'hour')?.value || '12', 10);
  const minute = parseInt(parts.find((p) => p.type === 'minute')?.value || '0', 10);

  const displayTime = new Intl.DateTimeFormat('en-IN', {
    timeZone: 'Asia/Kolkata',
    hour: 'numeric',
    minute: 'numeric',
    hour12: true,
  }).format(now);

  // Business hours: 10:00 AM to 7:30 PM IST
  const isWorkingHours = hour >= 10 && (hour < 19 || (hour === 19 && minute <= 30));
  const isNight = !isWorkingHours;

  return {
    hour,
    minute,
    displayTime,
    isWorkingHours,
    isNight,
  };
}

/**
 * Ensure database tables exist for WhatsApp Hub.
 * Safe and idempotent.
 */
export async function initWhatsAppSchema() {
  if (schemaInitialized) return;
  try {
    await query(`
      CREATE TABLE IF NOT EXISTS whatsapp_platform_config (
        id VARCHAR(50) PRIMARY KEY DEFAULT 'default',
        waba_id VARCHAR(255),
        phone_number_id VARCHAR(255),
        access_token TEXT,
        webhook_verify_token VARCHAR(255),
        bot_enabled BOOLEAN DEFAULT true,
        welcome_message TEXT,
        agent_notify_email VARCHAR(255) DEFAULT 'support@realsalepro.com',
        agent_notify_phone VARCHAR(50) DEFAULT '+917079737773',
        updated_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS whatsapp_conversations (
        id VARCHAR(255) PRIMARY KEY DEFAULT gen_random_uuid()::text,
        tenant_id VARCHAR(255) REFERENCES tenants(id) ON DELETE CASCADE,
        phone VARCHAR(50) NOT NULL,
        customer_name VARCHAR(255),
        status VARCHAR(50) NOT NULL DEFAULT 'bot_active',
        assigned_to VARCHAR(255) REFERENCES profiles(id) ON DELETE SET NULL,
        unread_count INT NOT NULL DEFAULT 0,
        last_message TEXT,
        last_message_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
        metadata JSONB DEFAULT '{}'::jsonb,
        created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
      );

      ALTER TABLE whatsapp_conversations ADD COLUMN IF NOT EXISTS tenant_id VARCHAR(255) REFERENCES tenants(id) ON DELETE CASCADE;
      ALTER TABLE whatsapp_conversations DROP CONSTRAINT IF EXISTS whatsapp_conversations_phone_key;
      CREATE INDEX IF NOT EXISTS idx_wa_conv_tenant ON whatsapp_conversations(tenant_id);
      CREATE INDEX IF NOT EXISTS idx_wa_conv_tenant_phone ON whatsapp_conversations(tenant_id, phone);
      CREATE INDEX IF NOT EXISTS idx_wa_conv_phone ON whatsapp_conversations(phone);
      CREATE INDEX IF NOT EXISTS idx_wa_conv_status ON whatsapp_conversations(status);
      CREATE INDEX IF NOT EXISTS idx_wa_conv_last_msg ON whatsapp_conversations(last_message_at DESC);

      CREATE TABLE IF NOT EXISTS whatsapp_messages (
        id VARCHAR(255) PRIMARY KEY DEFAULT gen_random_uuid()::text,
        conversation_id VARCHAR(255) NOT NULL REFERENCES whatsapp_conversations(id) ON DELETE CASCADE,
        direction VARCHAR(20) NOT NULL,
        sender_type VARCHAR(30) NOT NULL,
        sender_name VARCHAR(255),
        message_type VARCHAR(30) NOT NULL DEFAULT 'text',
        body TEXT NOT NULL,
        meta_message_id VARCHAR(255),
        status VARCHAR(30) NOT NULL DEFAULT 'sent',
        error_message TEXT,
        raw_payload JSONB DEFAULT '{}'::jsonb,
        created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
      );

      CREATE INDEX IF NOT EXISTS idx_wa_msg_conv ON whatsapp_messages(conversation_id, created_at ASC);
      CREATE INDEX IF NOT EXISTS idx_wa_msg_meta_id ON whatsapp_messages(meta_message_id);

      CREATE TABLE IF NOT EXISTS whatsapp_templates (
        id VARCHAR(255) PRIMARY KEY DEFAULT gen_random_uuid()::text,
        name VARCHAR(255) NOT NULL,
        category VARCHAR(50) NOT NULL DEFAULT 'MARKETING',
        language VARCHAR(20) NOT NULL DEFAULT 'en',
        status VARCHAR(50) NOT NULL DEFAULT 'PENDING',
        meta_template_id VARCHAR(255),
        components JSONB NOT NULL DEFAULT '[]'::jsonb,
        rejection_reason TEXT,
        tenant_id VARCHAR(255) REFERENCES tenants(id) ON DELETE CASCADE,
        created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
      );

      ALTER TABLE whatsapp_templates ADD COLUMN IF NOT EXISTS tenant_id VARCHAR(255) REFERENCES tenants(id) ON DELETE CASCADE;
      ALTER TABLE whatsapp_templates DROP CONSTRAINT IF EXISTS whatsapp_templates_name_key;
      CREATE UNIQUE INDEX IF NOT EXISTS idx_wa_templates_tenant_name ON whatsapp_templates((COALESCE(tenant_id, '__platform__')), name);
      CREATE INDEX IF NOT EXISTS idx_wa_templates_tenant ON whatsapp_templates(tenant_id);

      CREATE TABLE IF NOT EXISTS whatsapp_broadcasts (
        id VARCHAR(255) PRIMARY KEY DEFAULT gen_random_uuid()::text,
        title VARCHAR(255) NOT NULL,
        template_name VARCHAR(255),
        custom_message TEXT,
        target_audience VARCHAR(100) NOT NULL DEFAULT 'all_leads',
        total_recipients INT NOT NULL DEFAULT 0,
        sent_count INT NOT NULL DEFAULT 0,
        delivered_count INT NOT NULL DEFAULT 0,
        read_count INT NOT NULL DEFAULT 0,
        failed_count INT NOT NULL DEFAULT 0,
        status VARCHAR(50) NOT NULL DEFAULT 'draft',
        created_by VARCHAR(255) REFERENCES profiles(id) ON DELETE SET NULL,
        created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
        completed_at TIMESTAMPTZ
      );

      ALTER TABLE whatsapp_broadcasts ADD COLUMN IF NOT EXISTS tenant_id VARCHAR(255) REFERENCES tenants(id) ON DELETE CASCADE;
      CREATE INDEX IF NOT EXISTS idx_wa_broadcasts_tenant ON whatsapp_broadcasts(tenant_id);

      CREATE TABLE IF NOT EXISTS whatsapp_otps (
        id VARCHAR(255) PRIMARY KEY DEFAULT gen_random_uuid()::text,
        phone VARCHAR(50) NOT NULL,
        otp_code VARCHAR(20) NOT NULL,
        purpose VARCHAR(50) NOT NULL DEFAULT 'signup_verification',
        attempts INT NOT NULL DEFAULT 0,
        is_verified BOOLEAN NOT NULL DEFAULT false,
        expires_at TIMESTAMPTZ NOT NULL,
        created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
      );

      CREATE INDEX IF NOT EXISTS idx_wa_otps_phone ON whatsapp_otps(phone, is_verified, expires_at);

      ALTER TABLE whatsapp_platform_config ADD COLUMN IF NOT EXISTS deepseek_api_key TEXT;
      ALTER TABLE whatsapp_platform_config ADD COLUMN IF NOT EXISTS ai_model VARCHAR(100) DEFAULT 'deepseek-chat';
      ALTER TABLE whatsapp_platform_config ADD COLUMN IF NOT EXISTS ai_enabled BOOLEAN DEFAULT true;

      -- Ensure the platform row exists. Credentials are never seeded from code: they are set by the
      -- platform admin (WhatsApp settings) or come from server environment variables.
      INSERT INTO whatsapp_platform_config (id, bot_enabled, ai_enabled, ai_model)
      VALUES ('default', true, true, 'deepseek-chat')
      ON CONFLICT (id) DO NOTHING;
    `);

    // Initialize Lead Intelligence & Continuous Learning Schema
    await initLeadIntelligenceSchema();

    schemaInitialized = true;
  } catch (err) {
    console.error('Error initializing WhatsApp schema:', err.message);
  }
}

/**
 * Get active Meta WhatsApp Cloud API credentials
 */
export async function getWhatsAppConfig(tenantId = null) {
  let row = {};
  try {
    await initWhatsAppSchema();
    const res = await query('SELECT * FROM whatsapp_platform_config WHERE id = $1', ['default']);
    row = res.rows[0] || {};
  } catch (err) {
    // If DB is offline or table initializing, gracefully use environment fallbacks
  }

  // Platform credentials: encrypted vault first, then the legacy column (unless it only holds a mask).
  let storedToken = '';
  let storedVerifyToken = '';
  let storedAiKey = '';
  try {
    [storedToken, storedVerifyToken, storedAiKey] = await Promise.all([
      readPlatformSecret('whatsapp.accessToken', row.access_token),
      readPlatformSecret('whatsapp.webhookVerifyToken', row.webhook_verify_token),
      readPlatformSecret('whatsapp.deepseekApiKey', row.deepseek_api_key),
    ]);
  } catch (err) {
    console.error('[getWhatsAppConfig] Could not read platform credentials from the vault:', err.message);
  }

  const platformConfig = {
    wabaId: row.waba_id || process.env.META_WABA_ID || process.env.WHATSAPP_WABA_ID || '',
    phoneNumberId: row.phone_number_id || process.env.META_PHONE_NUMBER_ID || process.env.WHATSAPP_PHONE_NUMBER_ID || '',
    accessToken: storedToken || process.env.META_WA_ACCESS_TOKEN || process.env.WHATSAPP_ACCESS_TOKEN || '',
    webhookVerifyToken: storedVerifyToken || process.env.META_WA_VERIFY_TOKEN || process.env.WHATSAPP_VERIFY_TOKEN || '',
    botEnabled: row.bot_enabled ?? true,
    deepseekApiKey: storedAiKey || process.env.DEEPSEEK_API_KEY || '',
    aiModel: row.ai_model || process.env.DEEPSEEK_MODEL || 'deepseek-chat',
    aiEnabled: row.ai_enabled ?? true,
    welcomeMessage: row.welcome_message || '',
    agentNotifyEmail: row.agent_notify_email || 'support@realsalepro.com',
    agentNotifyPhone: row.agent_notify_phone || '+917079737773',
    updatedAt: row.updated_at,
  };

  if (!tenantId) {
    return {
      ...platformConfig,
      displayPhone: formatPhoneDisplay(platformConfig.agentNotifyPhone || '917079737773'),
      businessName: 'RealSalePro',
      isTenantConfig: false,
      isConfigured: Boolean(platformConfig.phoneNumberId && platformConfig.accessToken),
    };
  }

  // Tenant configuration - STRICTLY ISOLATED. Never fall back to platform credentials or phone numbers!
  try {
    // tenants has no phone/email columns: selecting them made this query fail, so tenant
    // WhatsApp settings were never loaded. Contact details come from the WhatsApp settings instead.
    const tRes = await query('SELECT id, name, settings FROM tenants WHERE id = $1', [tenantId]);
    await hydrateTenantRow(tRes.rows[0], tenantId);
    const tenant = tRes.rows[0] || {};
    const tenantSettings = tenant.settings || {};
    const tenantWa = tenantSettings.integrations?.whatsapp || {};

    const isConfigured = Boolean(tenantWa.phoneNumberId && tenantWa.accessToken);
    const tenantPhoneFormatted = tenantWa.displayPhone || (tenant.phone ? formatPhoneDisplay(tenant.phone) : '');

    return {
      wabaId: tenantWa.wabaId || '',
      phoneNumberId: tenantWa.phoneNumberId || '',
      accessToken: tenantWa.accessToken || '',
      webhookVerifyToken: tenantWa.webhookVerifyToken || '',
      botEnabled: tenantWa.botEnabled ?? true,
      aiProvider: tenantWa.aiProvider || 'builtin',
      aiApiKey: tenantWa.aiApiKey || tenantWa.deepseekApiKey || '',
      deepseekApiKey: tenantWa.aiApiKey || tenantWa.deepseekApiKey || '',
      aiModel: tenantWa.aiModel || 'deepseek-chat',
      aiEnabled: tenantWa.aiEnabled ?? true,
      welcomeMessage: tenantWa.welcomeMessage || '',
      agentNotifyEmail: tenantWa.agentNotifyEmail || tenant.email || '',
      agentNotifyPhone: tenantWa.agentNotifyPhone || tenant.phone || '',
      displayPhone: tenantPhoneFormatted,
      businessName: tenantWa.businessName || tenant.name || 'Workspace',
      widget: tenantWa.widget || {
        enabled: true,
        position: 'bottom-right',
        primaryColor: '#25D366',
        welcomeMessage: 'Hello, welcome! How can we help you find your preferred property today?',
        businessName: tenant.name || 'Real Estate Inquiries',
        agentName: 'Property Advisor',
        displayPhone: tenantPhoneFormatted,
        knowledgeBase: '',
      },
      leadConfirmation: tenantWa.leadConfirmation || {
        autoConfirmMetaAds: true,
        autoConfirmGoogleAds: true,
        autoConfirmWebsiteForms: true,
        templateType: 'custom_message',
        customMessage: 'Hello {customer_name}, thank you for inquiring about {project_name}. Our property specialist will connect with you shortly.',
        metaTemplateName: 'lead_welcome_v1',
        excludeManualLeads: true,
      },
      isTenantConfig: true,
      isConfigured,
      updatedAt: tenantWa.updatedAt || null,
    };
  } catch (err) {
    console.warn('[getWhatsAppConfig] Error fetching tenant config:', err.message);
    return {
      wabaId: '',
      phoneNumberId: '',
      accessToken: '',
      webhookVerifyToken: '',
      botEnabled: true,
      aiProvider: 'builtin',
      aiApiKey: '',
      deepseekApiKey: '',
      aiModel: 'deepseek-chat',
      aiEnabled: true,
      welcomeMessage: '',
      agentNotifyEmail: '',
      agentNotifyPhone: '',
      displayPhone: '',
      businessName: 'Workspace',
      isTenantConfig: true,
      isConfigured: false,
      updatedAt: null,
    };
  }
}

/**
 * Update Meta WhatsApp Cloud API credentials & DeepSeek AI Settings
 */
export async function updateWhatsAppConfig(payload, tenantId = null, { actor } = {}) {
  const {
    wabaId,
    phoneNumberId,
    accessToken,
    webhookVerifyToken,
    botEnabled,
    welcomeMessage,
    agentNotifyEmail,
    agentNotifyPhone,
    deepseekApiKey,
    aiModel,
    aiEnabled,
    aiProvider,
    aiApiKey,
    widget,
    leadConfirmation,
  } = payload;

  if (tenantId) {
    // Save to tenant settings. Credentials go to the encrypted vault (tenantSettingsService); a
    // masked value from the UI keeps the stored credential.
    const saved = await updateTenantSettings(tenantId, (currentSettings) => {
      const existingWa = currentSettings.integrations?.whatsapp || {};

      let tokenToSave = accessToken;
      if (accessToken && isMaskedSecret(accessToken)) {
        tokenToSave = existingWa.accessToken;
      }

      let keyToSave = aiApiKey || deepseekApiKey;
      if (keyToSave && isMaskedSecret(keyToSave)) {
        keyToSave = existingWa.aiApiKey || existingWa.deepseekApiKey;
      }

      const updatedWa = {
        ...existingWa,
        wabaId: wabaId ?? existingWa.wabaId,
        phoneNumberId: phoneNumberId ?? existingWa.phoneNumberId,
        accessToken: tokenToSave ?? existingWa.accessToken,
        webhookVerifyToken: (webhookVerifyToken && !isMaskedSecret(webhookVerifyToken) ? webhookVerifyToken : null) ?? existingWa.webhookVerifyToken,
        botEnabled: botEnabled ?? existingWa.botEnabled ?? true,
        welcomeMessage: welcomeMessage ?? existingWa.welcomeMessage,
        agentNotifyEmail: agentNotifyEmail ?? existingWa.agentNotifyEmail,
        agentNotifyPhone: agentNotifyPhone ?? existingWa.agentNotifyPhone,
        aiProvider: aiProvider ?? existingWa.aiProvider ?? 'builtin',
        aiApiKey: keyToSave ?? existingWa.aiApiKey,
        deepseekApiKey: keyToSave ?? existingWa.deepseekApiKey,
        aiModel: aiModel ?? existingWa.aiModel ?? 'deepseek-chat',
        aiEnabled: aiEnabled ?? existingWa.aiEnabled ?? true,
        widget: widget ?? existingWa.widget,
        leadConfirmation: {
          ...(existingWa.leadConfirmation || {}),
          ...(leadConfirmation || {}),
          excludeManualLeads: true, // ALWAYS strictly true
        },
        updatedAt: new Date().toISOString(),
      };

      return {
        ...currentSettings,
        integrations: { ...(currentSettings.integrations || {}), whatsapp: updatedWa },
      };
    }, { actor });

    if (!saved) throw new Error('Workspace not found');
    return saved.integrations?.whatsapp || {};
  }

  await initWhatsAppSchema();

  // If token is masked (e.g. EAAB...*** or ••), preserve existing token
  let tokenToSave = accessToken;
  if (accessToken && isMaskedSecret(accessToken)) {
    const existing = await getWhatsAppConfig();
    tokenToSave = existing.accessToken;
  }

  // If DeepSeek API key is masked, preserve existing key
  let deepseekKeyToSave = deepseekApiKey || aiApiKey;
  if (deepseekKeyToSave && isMaskedSecret(deepseekKeyToSave)) {
    const existing = await getWhatsAppConfig();
    deepseekKeyToSave = existing.deepseekApiKey;
  }

  // Credentials go to the encrypted vault; the legacy columns keep plaintext (dual) or a mask (vault).
  const verifyTokenToSave = webhookVerifyToken && !isMaskedSecret(webhookVerifyToken) ? webhookVerifyToken : null;
  tokenToSave = await storePlatformSecret('whatsapp.accessToken', tokenToSave, { actor });
  deepseekKeyToSave = await storePlatformSecret('whatsapp.deepseekApiKey', deepseekKeyToSave, { actor });
  const storedVerifyToken = await storePlatformSecret('whatsapp.webhookVerifyToken', verifyTokenToSave, { actor });

  await query(`
    INSERT INTO whatsapp_platform_config (
      id, waba_id, phone_number_id, access_token, webhook_verify_token,
      bot_enabled, welcome_message, agent_notify_email, agent_notify_phone,
      deepseek_api_key, ai_model, ai_enabled, updated_at
    ) VALUES ('default', $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, CURRENT_TIMESTAMP)
    ON CONFLICT (id) DO UPDATE SET
      waba_id = COALESCE($1, whatsapp_platform_config.waba_id),
      phone_number_id = COALESCE($2, whatsapp_platform_config.phone_number_id),
      access_token = CASE WHEN $3 IS NOT NULL AND $3 != '' THEN $3 ELSE whatsapp_platform_config.access_token END,
      webhook_verify_token = COALESCE($4, whatsapp_platform_config.webhook_verify_token),
      bot_enabled = COALESCE($5, whatsapp_platform_config.bot_enabled),
      welcome_message = COALESCE($6, whatsapp_platform_config.welcome_message),
      agent_notify_email = COALESCE($7, whatsapp_platform_config.agent_notify_email),
      agent_notify_phone = COALESCE($8, whatsapp_platform_config.agent_notify_phone),
      deepseek_api_key = CASE WHEN $9 IS NOT NULL AND $9 != '' THEN $9 ELSE whatsapp_platform_config.deepseek_api_key END,
      ai_model = COALESCE($10, whatsapp_platform_config.ai_model),
      ai_enabled = COALESCE($11, whatsapp_platform_config.ai_enabled),
      updated_at = CURRENT_TIMESTAMP
  `, [
    wabaId || null,
    phoneNumberId || null,
    tokenToSave || null,
    storedVerifyToken || null,
    botEnabled ?? true,
    welcomeMessage || null,
    agentNotifyEmail || null,
    agentNotifyPhone || null,
    deepseekKeyToSave || null,
    aiModel || 'deepseek-chat',
    aiEnabled ?? true,
  ]);

  return await getWhatsAppConfig();
}

/**
 * Test Connection with Meta Graph API
 * Supports checking custom/tenant credentials or falling back to saved platform credentials.
 */
export async function testMetaConnection({ phoneNumberId = null, accessToken = null, tenantId = null } = {}) {
  let targetPhoneId = phoneNumberId;
  // The UI only ever holds a masked token; a masked or blank value means "use the stored one".
  let targetToken = suppliedSecret(accessToken);

  if (tenantId && (!targetPhoneId || !targetToken)) {
    const tRes = await query('SELECT settings FROM tenants WHERE id = $1', [tenantId]);
    await hydrateTenantRow(tRes.rows[0], tenantId);
    const wa = tRes.rows[0]?.settings?.integrations?.whatsapp;
    if (wa?.phoneNumberId && wa?.accessToken) {
      targetPhoneId = targetPhoneId || wa.phoneNumberId;
      targetToken = targetToken || wa.accessToken;
    }
  }

  // Strictly enforce: If testing in a tenant scope and tenant has NOT configured credentials,
  // NEVER fall back to platform credentials!
  if (tenantId && (!targetPhoneId || !targetToken)) {
    return {
      success: false,
      notConfigured: true,
      error: 'WhatsApp Cloud API is not configured for your workspace. Please enter your Phone Number ID and Permanent Access Token in the API Setup tab.',
    };
  }

  // Only fall back to platform credentials if tenantId is null (platform admin testing platform)
  if (!tenantId && (!targetPhoneId || !targetToken)) {
    const config = await getWhatsAppConfig(null);
    targetPhoneId = targetPhoneId || config.phoneNumberId;
    targetToken = targetToken || config.accessToken;
  }

  if (!targetPhoneId || !targetToken) {
    return {
      success: false,
      error: 'Missing Phone Number ID or Permanent Access Token. Please enter your Meta credentials in Settings.',
    };
  }

  try {
    const url = `https://graph.facebook.com/v21.0/${encodeURIComponent(targetPhoneId)}?fields=verified_name,display_phone_number,quality_rating,code_verification_status,name_status,status&access_token=${encodeURIComponent(targetToken)}`;
    const res = await fetch(url);
    const data = await res.json();

    if (!res.ok || data.error) {
      return {
        success: false,
        error: data.error?.message || `Meta Graph API HTTP ${res.status}`,
        details: data.error,
      };
    }

    return {
      success: true,
      verifiedName: data.verified_name || 'WhatsApp Business Account',
      displayPhoneNumber: data.display_phone_number || '+91 ••••• •••••',
      qualityRating: data.quality_rating || 'GREEN',
      codeVerificationStatus: data.code_verification_status || 'VERIFIED',
      nameStatus: data.name_status || 'PENDING_REVIEW',
      status: data.status || 'CONNECTED',
    };
  } catch (err) {
    return { success: false, error: err.message };
  }
}

/**
 * Send raw outbound WhatsApp message via Meta Cloud API
 * Supports multi-tenant routing: looks up tenant credentials if tenantId is provided.
 */
export async function sendMetaOutboundMessage({ toPhone, text, templateName, languageCode = 'en', bodyParams = [], tenantId = null }) {
  let phoneNumberId = null;
  let accessToken = null;

  if (tenantId) {
    const tRes = await query('SELECT settings FROM tenants WHERE id = $1', [tenantId]);
    await hydrateTenantRow(tRes.rows[0], tenantId);
    const wa = tRes.rows[0]?.settings?.integrations?.whatsapp;
    if (wa?.phoneNumberId && wa?.accessToken) {
      phoneNumberId = wa.phoneNumberId;
      accessToken = wa.accessToken;
    }
  }

  // If sending on behalf of a tenant but tenant has not configured credentials,
  // DO NOT send from the platform's WhatsApp account! Throw a clear error!
  if (tenantId && (!phoneNumberId || !accessToken)) {
    throw new Error('Tenant WhatsApp Cloud API is not configured. Please enter your Phone Number ID and Access Token in WhatsApp Settings.');
  }

  // Only fall back to platform credentials if tenantId is null (platform outbound messages)
  if (!tenantId && (!phoneNumberId || !accessToken)) {
    const config = await getWhatsAppConfig(null);
    phoneNumberId = config.phoneNumberId;
    accessToken = config.accessToken;
  }

  if (!phoneNumberId || !accessToken) {
    throw new Error('Meta WhatsApp Cloud API is not configured. Missing Phone Number ID or Access Token.');
  }

  const normalizedTo = normalizeWhatsAppPhone(toPhone);
  const url = `https://graph.facebook.com/v21.0/${phoneNumberId}/messages`;

  let payload;
  if (templateName) {
    if (templateName === 'realsalepro_auth_otp') {
      const otpVal = String(bodyParams[0] || '');
      payload = {
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        to: normalizedTo,
        type: 'template',
        template: {
          name: templateName,
          language: { code: languageCode || 'en' },
          components: [
            {
              type: 'body',
              parameters: [{ type: 'text', text: otpVal }],
            },
            {
              type: 'button',
              sub_type: 'url',
              index: '0',
              parameters: [{ type: 'text', text: otpVal }],
            },
          ],
        },
      };
    } else {
      payload = {
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        to: normalizedTo,
        type: 'template',
        template: {
          name: templateName,
          language: { code: languageCode },
          components: bodyParams && bodyParams.length > 0 ? [
            {
              type: 'body',
              parameters: bodyParams.map(p => ({ type: 'text', text: String(p) })),
            },
          ] : undefined,
        },
      };
    }
  } else {
    payload = {
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: normalizedTo,
      type: 'text',
      text: { preview_url: true, body: text },
    };
  }

  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify(payload),
  });

  const data = await res.json();
  if (!res.ok || data.error) {
    const errorMsg = data.error?.message || `Meta HTTP ${res.status}`;
    throw new Error(errorMsg);
  }

  return {
    success: true,
    messageId: data.messages?.[0]?.id,
    data,
  };
}

/**
 * Dispatch an automated Sales Advisor Reply to visitor
 */
async function sendBotReply(conversation, text) {
  try {
    const metaRes = await sendMetaOutboundMessage({
      toPhone: conversation.phone,
      text,
      tenantId: conversation.tenant_id || null,
    });

    const botSenderName = conversation.tenant_id ? 'AI Property Advisor' : 'Rahul (Sales Team)';

    await query(`
      INSERT INTO whatsapp_messages (
        conversation_id, direction, sender_type, sender_name, message_type, body, meta_message_id, status
      ) VALUES ($1, 'outbound', 'agent', $2, 'text', $3, $4, 'sent')
    `, [conversation.id, botSenderName, text, metaRes.messageId]);

    await query(`
      UPDATE whatsapp_conversations
      SET last_message = $1, last_message_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP
      WHERE id = $2
    `, [text, conversation.id]);
  } catch (err) {
    console.error(`Failed to send Sales Advisor reply to ${conversation.phone}:`, err.message);
  }
}

import {
  isCompanyOrBusinessName,
  isGenericOrHandle,
  extractCleanPersonalName,
  extractCompanyName,
} from '../utils/nameHelper.js';

export {
  isCompanyOrBusinessName,
  isGenericOrHandle,
  extractCleanPersonalName,
  extractCompanyName,
};

/**
 * Intelligent Lead Extractor:
 * Detects Name, City, and Company/Firm from inbound WhatsApp conversation
 * so sales executives can call the prospect with full context.
 */
export async function extractAndSaveLeadDetails({ conversation, messageText }) {
  if (!conversation || !messageText) return;
  const rawText = String(messageText).trim();
  const lowerText = rawText.toLowerCase();

  let detectedName = null;
  let detectedCity = null;
  let detectedCompany = null;
  let detectedTeamSize = null;
  let detectedCurrentTool = null;
  let detectedPlanInterest = null;

  // 1. Detect Real Customer Name
  // Matches "Name: Aditya", "Naam: Rahul", "mera naam Aditya hai", "my name is Aditya", "myself Aditya", "Aditya from RJ Builders"
  const namePatterns = [
    /(?:^|\n|\b)(?:mera naam|my name is|naam|name is|name|i am|im|this is|myself|main hoon|mai hoon)\s*[:=\-]?\s*([A-Za-z\u0900-\u097F][A-Za-z\u0900-\u097F\s]{1,25})/im,
  ];
  for (const pat of namePatterns) {
    const match = rawText.match(pat);
    if (match && match[1]) {
      let candidate = match[1].split(/\r?\n/)[0].trim();
      candidate = candidate.replace(/(?:from|se|in|city|company|firm|builders|realty|properties|developers|hai|hoon|hu|here).*$/i, '').trim();
      if (
        candidate.length >= 2 &&
        candidate.length <= 25 &&
        !/^(here|hey|user|visitor|broker|agent|admin|pricing|yes|haan|nahi|no|ok|thik|none|not|patna|delhi|mumbai)$/i.test(candidate)
      ) {
        // If the candidate is actually a company name (e.g. "My name is AR developer")
        if (isCompanyOrBusinessName(candidate)) {
          if (!detectedCompany) detectedCompany = candidate;
        } else {
          const cleanName = extractCleanPersonalName(candidate);
          if (cleanName) {
            detectedName = cleanName;
            break;
          }
        }
      }
    }
  }

  // Standalone personal name reply (e.g. user replied "Aditya" or "Anuj Kumar" when asked for name)
  if (!detectedName && !conversation.metadata?.stated_name) {
    const wordCount = rawText.split(/\s+/).filter(Boolean).length;
    if (
      wordCount >= 1 &&
      wordCount <= 3 &&
      rawText.length >= 2 &&
      rawText.length <= 25 &&
      !/^(hi|hello|hey|namaste|ha|haan|yes|no|nahi|ok|okay|thik|sure|pricing|price|cost|demo|plans?|features?|details?|call|phone|sales|crm|sheet|excel|template|patna|delhi|mumbai|noida|gurgaon|ranchi|lucknow|kolkata|bangalore|pune|ahmedabad|jaipur|indore)$/i.test(rawText) &&
      !isCompanyOrBusinessName(rawText)
    ) {
      const cleanStandalone = extractCleanPersonalName(rawText);
      if (cleanStandalone) {
        detectedName = cleanStandalone;
      }
    }
  }

  // 2. Detect Company / Firm patterns
  // Matches "Company name: RJ Builders", "RJ Builders", "DLF Properties", "Shree Ram Realty"
  const companyPatterns = [
    /(?:^|\n|\b)(?:company(?:\s*name)?|firm(?:\s*name)?|agency(?:\s*name)?|developer(?:\s*name)?|brokerage)\s*[:=\-]?\s*([A-Za-z0-9\s&.]{2,40})/im,
    /([A-Za-z0-9\s&.]{2,30}\s+(?:realty|properties|developers|infra|infrastructures|builders|group|associates|estates|homes|realtors|promoters))/i,
  ];
  for (const pat of companyPatterns) {
    const match = rawText.match(pat);
    if (match && match[1]) {
      let candidate = match[1].split(/\r?\n/)[0].trim();
      if (candidate.length >= 3 && candidate.length <= 40 && !/^(is|are|name|patna|delhi|mumbai|salesforce|crm)$/i.test(candidate)) {
        detectedCompany = candidate;
        break;
      }
    }
  }

  if (!detectedCompany && isCompanyOrBusinessName(rawText)) {
    detectedCompany = rawText;
  }

  // 3. Detect City patterns (popular Indian real estate hubs)
  const indianCities = [
    'patna', 'ranchi', 'jamshedpur', 'dhanbad', 'kolkata', 'bhubaneswar', 'muzaffarpur', 'gaya',
    'varanasi', 'lucknow', 'kanpur', 'gorakhpur', 'prayagraj', 'agra', 'meerut', 'noida', 'greater noida',
    'gurgaon', 'gurugram', 'delhi', 'new delhi', 'faridabad', 'ghaziabad', 'jaipur', 'udaipur', 'jodhpur', 'kota',
    'indore', 'bhopal', 'gwalior', 'jabalpur', 'ahmedabad', 'surat', 'vadodara', 'rajkot', 'mumbai', 'pune',
    'nagpur', 'nashik', 'thane', 'navi mumbai', 'bangalore', 'bengaluru', 'hyderabad', 'chennai', 'coimbatore',
    'kochi', 'trivandrum', 'chandigarh', 'mohali', 'ludhiana', 'amritsar', 'dehradun', 'guwahati'
  ];
  for (const city of indianCities) {
    const cityRegex = new RegExp(`\\b${city}\\b`, 'i');
    if (cityRegex.test(lowerText)) {
      detectedCity = city.split(' ').map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
      break;
    }
  }

  // 4. Detect Team Size / Users
  // Matches "10+", "10 members", "team size 15", "5 log", "20 users"
  const teamPatterns = [
    /(?:team(?:\s*size)?|users?|members?|logins?|staff|telecallers?|agents?)\s*[:=\-]?\s*(\d{1,4}\+?)/i,
    /(\d{1,4}\+?)\s*(?:users?|members?|people|logins?|staff|telecallers?|agents?|log\b)/i,
    /^(\d{1,3}\+?)$/,
  ];
  for (const pat of teamPatterns) {
    const match = rawText.match(pat);
    if (match && match[1]) {
      detectedTeamSize = match[1].trim();
      break;
    }
  }

  // 5. Detect Current CRM / Tool
  // Matches "Salesforce", "HubSpot", "Zoho", "LeadSquared", "Sell.do", "Excel", "Google Sheets"
  const toolPatterns = [
    /\b(salesforce|hubspot|zoho|leadsquared|leadsqquared|sell\.?do|selldo|excel|google sheets|sheets|bitrix24|freshsales|kylas)\b/i,
  ];
  for (const pat of toolPatterns) {
    const match = lowerText.match(pat);
    if (match && match[1]) {
      detectedCurrentTool = match[1].charAt(0).toUpperCase() + match[1].slice(1);
      break;
    }
  }

  // 6. Detect Plan Interest
  if (/\b(?:paid|pro plan|pro\b|unlimited)\b/i.test(lowerText)) {
    detectedPlanInterest = 'Pro Plan (Paid / Unlimited Users)';
  } else if (/\b(?:free|trial|zero cost|1000 leads)\b/i.test(lowerText)) {
    detectedPlanInterest = 'Free Forever Plan (1,000 Leads)';
  }

  // 7. Track key session milestones & topics covered
  const currentMetadata = conversation.metadata || {};
  let metadataChanged = false;
  const newMetadata = { ...currentMetadata };

  if (/\b(?:price|pricing|cost|rate|kitna|charges|quote)\b/i.test(lowerText) && !newMetadata.discussed_pricing) {
    newMetadata.discussed_pricing = true;
    metadataChanged = true;
  }
  if (/\b(?:demo|walkthrough|screen|presentation|schedule)\b/i.test(lowerText) && !newMetadata.requested_demo) {
    newMetadata.requested_demo = true;
    metadataChanged = true;
  }
  if (/\b(?:call|phone|number|baat|connect)\b/i.test(lowerText) && !newMetadata.requested_call) {
    newMetadata.requested_call = true;
    metadataChanged = true;
  }
  if (/\b(?:bot|ai|robot|real|human)\b/i.test(lowerText) && !newMetadata.asked_if_bot) {
    newMetadata.asked_if_bot = true;
    metadataChanged = true;
  }

  // Update conversation if new details found
  const updates = [];
  const params = [];
  let pIdx = 1;

  if (detectedCity && newMetadata.city !== detectedCity) {
    newMetadata.city = detectedCity;
    metadataChanged = true;
  }
  if (detectedCompany && newMetadata.company_name !== detectedCompany) {
    newMetadata.company_name = detectedCompany;
    metadataChanged = true;
  }
  if (detectedTeamSize && newMetadata.team_size !== detectedTeamSize) {
    newMetadata.team_size = detectedTeamSize;
    metadataChanged = true;
  }
  if (detectedCurrentTool && newMetadata.current_tool !== detectedCurrentTool) {
    newMetadata.current_tool = detectedCurrentTool;
    metadataChanged = true;
  }
  if (detectedPlanInterest && newMetadata.plan_interest !== detectedPlanInterest) {
    newMetadata.plan_interest = detectedPlanInterest;
    metadataChanged = true;
  }

  const currentName = (conversation.customer_name || '').trim();
  const currentIsCompany = isCompanyOrBusinessName(currentName);
  if (currentIsCompany && !newMetadata.company_name) {
    newMetadata.company_name = currentName;
    metadataChanged = true;
  }
  const isGeneric = isGenericOrHandle(currentName) || currentIsCompany;

  if (detectedName) {
    newMetadata.stated_name = detectedName;
    metadataChanged = true;

    // Update customer_name in DB if currently generic/company or explicitly specified
    if (isGeneric || currentName.toLowerCase() !== detectedName.toLowerCase()) {
      updates.push(`customer_name = $${pIdx++}`);
      params.push(detectedName);
      conversation.customer_name = detectedName;
    }
  }

  if (metadataChanged) {
    newMetadata.lead_captured_at = newMetadata.lead_captured_at || new Date().toISOString();
    updates.push(`metadata = $${pIdx++}::jsonb`);
    params.push(JSON.stringify(newMetadata));
    conversation.metadata = newMetadata;
  }

  if (updates.length > 0) {
    params.push(conversation.id);
    await query(`
      UPDATE whatsapp_conversations
      SET ${updates.join(', ')}, updated_at = CURRENT_TIMESTAMP
      WHERE id = $${pIdx}
    `, params);
  }

  // If this conversation belongs to a tenant, synchronize newly discovered profile info to tenant's CRM leads
  if (conversation.tenant_id && (detectedName || detectedCity || detectedCompany)) {
    try {
      const last10 = String(conversation.phone || '').slice(-10);
      await query(`
        UPDATE leads
        SET customer_name = COALESCE($1, customer_name),
            city = COALESCE($2, city),
            updated_at = CURRENT_TIMESTAMP
        WHERE tenant_id = $3 AND (mobile = $4 OR mobile LIKE $5)
      `, [
        detectedName || (isCompanyOrBusinessName(conversation.customer_name) ? null : conversation.customer_name) || null,
        detectedCity || null,
        conversation.tenant_id,
        last10,
        `%${last10}`
      ]);
    } catch (e) {
      console.warn('[extractAndSaveLeadDetails] Tenant CRM lead sync warning:', e.message);
    }
  }
}

/**
 * Natural Human Sales Rule Engine (Fallback & Direct Numbers)
 * Session-aware: Inspects conversation history to prevent repetitive robotic greetings.
 */
export function evaluateVisitorIntent(messageText, customerName, companyName = null, conversationHistory = []) {
  const text = String(messageText || '').trim().toLowerCase();
  const personalName = extractCleanPersonalName(customerName);
  const detectedCompany = companyName || extractCompanyName(customerName);
  const salutation = personalName ? `${personalName} ji` : 'sir';
  const namePrefix = personalName ? `Namaste ${personalName} ji!` : 'Namaste sir!';

  // Detect whether Rahul has already greeted the visitor in this conversation session
  const hasGreetingSent = Array.isArray(conversationHistory) && conversationHistory.some(m =>
    m.sender_type === 'agent' && (
      (m.body && m.body.includes('Main Rahul hoon')) ||
      (m.body && m.body.includes('Namaste')) ||
      (m.body && m.body.includes('RealSalePro'))
    )
  );

  // 1. Handover to Live Support / Call / Human
  if (
    text === '5' ||
    text.includes('support') ||
    text.includes('live support') ||
    text.includes('agent') ||
    text.includes('human') ||
    text.includes('talk') ||
    text.includes('call me') ||
    text.includes('executive') ||
    text.includes('specialist')
  ) {
    const timeCtx = getIndiaTimeContext();
    const salutationPrefix = `Ji bilkul ${salutation}!`;
    if (timeCtx.isWorkingHours) {
      return {
        intent: 'agent_handover',
        reply: `${salutationPrefix} Main hamare senior sales manager ko notify kar raha hoon, wo thodi der mein aapse is chat par connect karenge.\n\nAgar immediate baat karni ho toh aap humein abhi direct call bhi kar sakte hain: +91 70797 37773.`,
      };
    } else {
      return {
        intent: 'agent_handover',
        reply: `${salutationPrefix} Main hamare senior sales manager ko notify kar diya hai.\n\nAbhi office timing close ho chuki hai, isliye hamari sales team kal subah 10:00 AM aapse direct connect karegi. Agar aapko kal baat karni ho toh aap humein kal subah 10 baje ke baad direct call kar sakte hain: +91 70797 37773 par.\n\nTab tak aap apna 100% Free CRM account setup karke explore kar sakte hain (1,000 leads tak lifetime free, no credit card required):\n👉 https://realsalepro.com/register`,
      };
    }
  }

  // 2. Demo / Free 1,000 Leads Account / Register / Walkthrough
  if (
    text === '1' ||
    text.includes('demo') ||
    text.includes('1000') ||
    text.includes('1,000') ||
    text.includes('free account') ||
    text.includes('trial') ||
    text.includes('signup') ||
    text.includes('sign up') ||
    text.includes('register') ||
    text.includes('walkthrough')
  ) {
    return {
      intent: 'demo_trial',
      reply: `${namePrefix} Aap hamara 100% Free Forever plan direct shuru kar sakte hain (1,000 leads tak lifetime free, koi credit card nahi chahiye):\n\n👉 https://realsalepro.com/register\n\nAgar aap 15-minute ka live screen walkthrough chahte hain, toh kripya convenient date aur time bata dijiye, main demo schedule karwa deta hoon!`,
    };
  }

  // 3. Pricing / Plans / Cost
  if (
    text === '2' ||
    text.includes('price') ||
    text.includes('pricing') ||
    text.includes('plan') ||
    text.includes('cost') ||
    text.includes('charge') ||
    text.includes('rate') ||
    text.includes('per user') ||
    text.includes('kitna lagega') ||
    text.includes('charges')
  ) {
    return {
      intent: 'pricing',
      reply: `RealSalePro do simple plans offer karta hai:\n1. *Free Forever*: ₹0 (1,000 active leads aur 5 team users tak bilkul free, no credit card required).\n2. *Pro Plan*: ₹1,000/month (billed ₹12,000 annually) ya ₹1,500/month (monthly) — isme *UNLIMITED team members* aur 2,00,000 leads milte hain (per user koi charge nahi)!\n\nAap abhi free start kar sakte hain: https://realsalepro.com/register`,
    };
  }

  // 4. Features / Masking / Webhooks / Security
  if (
    text === '3' ||
    text.includes('feature') ||
    text.includes('mask') ||
    text.includes('webhook') ||
    text.includes('magicbricks') ||
    text.includes('99acres') ||
    text.includes('theft') ||
    text.includes('pipeline') ||
    text.includes('security')
  ) {
    return {
      intent: 'features',
      reply: `RealSalePro mein do sabse popular features hain:\n1. *Staff Phone Masking* — telecallers ko last 5 digits hide rehte hain taaki client data safe rahe aur leak na ho.\n2. *Sub-30s Webhooks* — Meta Ads aur property portals se leads instant sync hoti hain.\n\nAap 1,000 leads tak free mein test kar sakte hain: https://realsalepro.com/register\n\nAapka project kis city mein hai?`,
    };
  }

  // 5. Free Excel CRM Template
  if (
    text === '4' ||
    text.includes('excel') ||
    text.includes('template') ||
    text.includes('sheet') ||
    text.includes('download') ||
    text.includes('tracker')
  ) {
    return {
      intent: 'excel_template',
      reply: `Ji, yeh raha hamara free Indian Real Estate CRM Excel template:\n\n👉 https://realsalepro.com/templates/real-estate-crm-excel-template\n\nJab bhi aap manual Excel sheet se automated CRM pe shift hona chahein, RealSalePro aapki sheet 1 minute mein import kar lega!`,
    };
  }

  // 6. Conversational Check-ins / Casual Greetings ("kya haal chal", "kaise ho", "how are you")
  if (
    text.includes('haal chal') ||
    text.includes('hal chal') ||
    text.includes('haal') ||
    text.includes('kaise ho') ||
    text.includes('kaise hain') ||
    text.includes('how are you') ||
    text.includes('aur batao') ||
    text.includes('kya chal raha')
  ) {
    if (hasGreetingSent) {
      return {
        intent: 'casual_chit_chat',
        reply: `Sab badhiya ${salutation}! 🙏 Aap batayein, aapka real estate business kaisa chal raha hai? Kya aap apne projects ya leads manage karne ke liye naya CRM dekh rahe hain?`,
      };
    } else {
      return {
        intent: 'greeting_human',
        reply: `Namaste ${salutation}! 🙏 Main Rahul hoon RealSalePro sales team se.\n\nSab badhiya sir! Aap batayein, aapki real estate team ke liye main kaise help kar sakta hoon?`,
      };
    }
  }

  // 7. CRM Requirement / Need Software / Leads Inquiries ("need crm", "crm chahiye", "acha i need crm")
  if (
    text.includes('crm') ||
    text.includes('software') ||
    text.includes('lead management') ||
    text.includes('system') ||
    text.includes('leads') ||
    text.includes('telecalling')
  ) {
    return {
      intent: 'crm_requirement',
      reply: `Ji ${salutation}! RealSalePro specially real estate builders aur brokers ke liye banaya gaya hai. Isme aapko lead leakage rokne ke liye phone masking, sub-30s Meta Ads lead sync, aur automated WhatsApp follow-ups milte hain.\n\nAage badhne ke liye best step kya rahega?\n1️⃣ 1,000 Leads Free Forever Account Setup (Zero Cost)\n2️⃣ 15-Minute Live Screen Walkthrough Schedule Karein\n3️⃣ Pricing & Unlimited Users Details Dekhein\n\nAap 1, 2 ya 3 reply kar sakte hain!`,
    };
  }

  // 8. Team Size / Telecaller Staff Mention ("5 log", "10 users", "15 telecallers")
  const teamMatch = text.match(/\b(\d{1,3})\s*(?:log|users?|members?|telecallers?|staff|people)?\b/);
  if (
    teamMatch ||
    text.includes('telecaller') ||
    text.includes('calling team') ||
    text.includes('team size')
  ) {
    return {
      intent: 'team_size',
      reply: `Got it ${salutation}! Hamare *Free Forever Plan* mein 5 team members aur 1,000 active leads lifetime free rehti hain (no credit card required). Aur agar aapki team badi hai, toh hamare *Pro Plan* (₹1,000/month) mein *Unlimited Team Members* milte hain bina kisi per-user extra charge ke!\n\nAap abhi 1 minute mein apna free account start kar sakte hain:\n👉 https://realsalepro.com/register\n\nKya aap chahenge ki main aapke liye 15-minute ka live screen walkthrough schedule karwa doon?`,
    };
  }

  // 9. City / Location Mentions
  const indianCities = [
    'patna', 'ranchi', 'delhi', 'noida', 'gurgaon', 'gurugram', 'bangalore', 'bengaluru',
    'mumbai', 'pune', 'lucknow', 'jaipur', 'kolkata', 'hyderabad', 'ahmedabad', 'chandigarh',
    'indore', 'bhopal', 'bhubaneswar', 'ghaziabad', 'faridabad', 'surat', 'nagpur', 'kanpur'
  ];
  const matchedCity = indianCities.find(c => text.includes(c));
  if (matchedCity) {
    const formattedCity = matchedCity.charAt(0).toUpperCase() + matchedCity.slice(1);
    return {
      intent: 'city_acknowledged',
      reply: `Bahut badhiya ${salutation}! ${formattedCity} mein RealSalePro ke zariye kafi builders aur brokers apni daily leads aur telecallers ki follow-up efficiency track kar rahe hain.\n\nAapka current lead management system Excel sheet pe chal raha hai ya koi aur software use kar rahe hain?`,
    };
  }

  // 10. Affirmations / Short Acknowledging Responses ("acha", "theek hai", "ok", "haan", "sure")
  if (
    text === 'acha' ||
    text === 'achha' ||
    text === 'theek hai' ||
    text === 'thik hai' ||
    text === 'ok' ||
    text === 'okay' ||
    text === 'sure' ||
    text === 'haan' ||
    text === 'yes' ||
    text === 'batao' ||
    text === 'sahi hai' ||
    text === 'bataiye'
  ) {
    return {
      intent: 'affirmation',
      reply: `Ji ${salutation}! Aap RealSalePro par direct apna 100% Free Forever CRM account bana sakte hain (1,000 leads tak zero cost, lifetime valid):\n👉 https://realsalepro.com/register\n\nAgar aap chahein toh hum ek quick 15-minute live screen demo schedule kar sakte hain jisme main aapko lead distribution aur staff phone masking live dikha doon. Demo ke liye convenient time batayein?`,
    };
  }

  // 11. Initial Greeting vs Ongoing Conversation Follow-up (High-Converting Interactive Options)
  if (!hasGreetingSent) {
    const greetingHeader = personalName
      ? `Namaste ${personalName} ji! 🙏 Main Rahul hoon RealSalePro sales team se.`
      : detectedCompany
        ? `Namaste sir! 🙏 Main Rahul hoon RealSalePro sales team se ${detectedCompany} ke liye.`
        : `Namaste! 🙏 Main Rahul hoon RealSalePro sales team se.`;

    return {
      intent: 'greeting_human',
      reply: `${greetingHeader}\n\nAapki real estate business growth ke liye main kaise help kar sakta hoon?\n\n1️⃣ 1,000 Leads Free Forever Account Setup (Zero Cost Demo)\n2️⃣ Pricing & Unlimited Users Plan (₹1,000/mo)\n3️⃣ Telecaller Phone Masking Info (Stop Client Data Theft)\n4️⃣ Free Real Estate Excel CRM Template\n5️⃣ Talk to Senior Sales Specialist (Direct Call)\n\nAap 1 se 5 koi bhi option number reply kar sakte hain, ya apna sawaal likh sakte hain!`,
    };
  }

  // If greeting has ALREADY occurred in this session, NEVER repeat the initial greeting!
  return {
    intent: 'follow_up_prompt',
    reply: `Ji ${salutation}! Main aapki kya specific help kar sakta hoon — kya aapko software features ka demo dekhna hai, pricing plans samajhni hai, ya free trial account start karna hai?`,
  };
}

/**
 * Humanized Sales Advisor (Supports Built-in & Bring-Your-Own-AI Model for Tenants)
 * Acts 100% as Rahul from RealSalePro Sales Team. Zero robotic giveaways.
 */
export async function generateSalesAiReply({
  messageText,
  customerName,
  conversationHistory = [],
  conversationMetadata = {},
  learnedGuidance = '',
  recommendedProbe = '',
  tenantId = null,
}) {
  const config = await getWhatsAppConfig();
  let apiKey = config.deepseekApiKey || process.env.DEEPSEEK_API_KEY;
  let endpoint = 'https://api.deepseek.com/v1/chat/completions';
  let model = config.aiModel || 'deepseek-chat';

  // If this conversation belongs to a tenant with custom AI model credentials, use tenant's model!
  if (tenantId) {
    const tRes = await query('SELECT settings FROM tenants WHERE id = $1', [tenantId]);
    await hydrateTenantRow(tRes.rows[0], tenantId);
    const wa = tRes.rows[0]?.settings?.integrations?.whatsapp;
    if (wa?.aiApiKey) {
      apiKey = wa.aiApiKey;
      if (wa.aiProvider === 'openai') {
        endpoint = 'https://api.openai.com/v1/chat/completions';
        model = wa.aiCustomModel || 'gpt-4o-mini';
      } else if (wa.aiProvider === 'custom' && wa.aiCustomEndpoint) {
        endpoint = wa.aiCustomEndpoint;
        model = wa.aiCustomModel || 'custom-model';
      } else if (wa.aiCustomModel) {
        model = wa.aiCustomModel;
      }
    }
  }

  const text = String(messageText || '').trim().toLowerCase();

  const statedName = conversationMetadata.stated_name;
  const cleanStated = extractCleanPersonalName(statedName);
  const cleanCustomer = extractCleanPersonalName(customerName);
  const effectivePersonalName = cleanStated || cleanCustomer || null;

  // Detect company name
  let effectiveCompanyName = conversationMetadata.company_name || null;
  if (!effectiveCompanyName && isCompanyOrBusinessName(customerName)) {
    effectiveCompanyName = extractCompanyName(customerName);
  }
  if (!effectiveCompanyName && isCompanyOrBusinessName(statedName)) {
    effectiveCompanyName = extractCompanyName(statedName);
  }

  // If user explicitly clicks or types a direct option (1, 2, 3, 4, 5)
  if (['1', '2', '3', '4', '5'].includes(text)) {
    return evaluateVisitorIntent(messageText, effectivePersonalName, effectiveCompanyName, conversationHistory);
  }

  // If AI is disabled or no API key is configured yet, fall back to rule engine
  if (!config.aiEnabled || !apiKey) {
    return evaluateVisitorIntent(messageText, effectivePersonalName, effectiveCompanyName, conversationHistory);
  }

  const systemPrompt = `You are Rahul, a senior real estate sales executive at RealSalePro (https://realsalepro.com) chatting with an inbound prospect on WhatsApp.

CRITICAL IDENTITY & HUMAN CONVERSATION RULES:
1. YOU ARE 100% HUMAN. You are Rahul from the RealSalePro sales team based in India.
2. NEVER mention or admit that you are an AI, bot, virtual assistant, algorithm, or automated response.
3. If asked "Are you a bot?", "AI ho kya?", "Are you real?", or "bot lag raha hai", reply naturally, warmly, and with human charm:
   - In Hindi: "Haha nahi sir, main RealSalePro sales team se Rahul baat kar raha hoon! Aap batayein demo kab schedule karein ya pricing mein koi specific doubt hai?"
   - In English: "Haha no, I'm Rahul from the RealSalePro sales team! How can I help you today?"
4. ZERO BOT CLICHÉS:
   - NEVER start with "Great question! 🚀", "Hello there!", "I would be happy to help with that!", "Here is a breakdown:", or "Hope this helps!".
   - NEVER send bulleted lists of emojis (e.g. 💰📱🛡️🏢🚀👉). Real human sales reps NEVER type bullet lists with emojis on WhatsApp.
   - At most 1 subtle emoji (like 🙏 or 👍) in the entire message.
5. STRICT TOKEN & MESSAGE LIMIT:
   - Keep responses strictly to 2 to 4 sentences (under 65 words).
   - Real WhatsApp messages are short, human, and conversational.
6. OFFICIAL CALLING & CONTACT NUMBER:
   - RealSalePro's official sales calling & phone number is: +91 70797 37773.
   - If the prospect asks for a phone number or wants to talk on call:
     * During office working hours (10:00 AM - 7:30 PM IST): Give them +91 70797 37773.
     * During night/off-hours: State that office hours are 10:00 AM to 7:30 PM, you will connect at 10 AM tomorrow, or they can call tomorrow after 10 AM at +91 70797 37773.
   - NEVER invent, hallucinate, or output dummy numbers (never output 9876543210, etc.).

ANTI-REPETITION & MEMORY RULES (CRITICAL):
1. NEVER REPEAT A QUESTION THAT WAS ALREADY ASKED OR ANSWERED!
   - Look at the PROSPECT PROFILE DOSSIER and conversation history below.
   - If the prospect already told you their Name, City, Company, Team Size, or Current CRM, NEVER ASK FOR IT AGAIN!
   - If they already told you their team size (e.g. 10+), DO NOT ask "Aapki team mein kitne members hain?".
   - If they already told you their company or city (e.g. RJ Builders, Patna), DO NOT ask "Aapka shubh naam aur company kis city mein hai?".
2. PROSPECT NAME & SALUTATION RULES (STRICT HINDI ETIQUETTE & ZERO BUSINESS 'JI'):
   - "ji" (or "G") is an honorific in Hindi used EXCLUSIVELY with a REAL HUMAN PERSONAL NAME (e.g., "Amit ji", "Rahul ji", "Pooja ji", "Vikram ji").
   - ABSOLUTE PROHIBITION ON ATTACHING "ji" / "G" TO A COMPANY OR BUSINESS NAME:
     * NEVER, UNDER ANY CIRCUMSTANCES, ATTACH "ji" OR "G" TO A COMPANY, BRAND, AGENCY, FIRM, OR BUSINESS HANDLE!
     * NEVER say "AR developer ji", "Developer ji", "Builders ji", "Realty ji", "Infra ji", "Properties ji", "Solutions ji", "Group ji", "Agency ji", etc. In Hindi culture and professional business etiquette, addressing a company entity with "ji" is completely wrong, awkward, and unnatural!
   - IF ONLY A COMPANY NAME IS KNOWN (e.g., "AR developer"):
     * Treat it strictly as their company/firm name, NEVER as their personal human name.
     * Address them respectfully as "sir" (e.g., "Namaste sir", "Ji bilkul sir").
     * In your first greeting or early in the conversation, politely ask for the person's real personal human name: "Aapka shubh naam jaan sakta hoon?" (or "May I know your name please?").
   - IF NO PERSONAL HUMAN NAME IS KNOWN YET:
     * Address them respectfully as "sir" (or "Namaste!").
     * Politely ask for their real name: "Aapka shubh naam jaan sakta hoon?".
   - ONCE THE PROSPECT SHARES THEIR REAL PERSONAL HUMAN NAME:
     * Remember it and address them respectfully using their real personal name with "ji" (e.g., "${effectivePersonalName || 'Aditya'} ji").
   - NEVER address them by a WhatsApp username/handle or placeholder (e.g. NEVER call them "MyDigitalEra", "MyDigitalEra ji", "Visitor ji", "User ji").
3. ANSWER QUESTIONS DIRECTLY:
   - When the prospect asks about pricing ("pricing", "after that", "kitna lagega"), ANSWER THE PRICING DIRECTLY with exact numbers from the knowledge base below!
   - When the prospect says "i will go with paid plans", acknowledge that enthusiastically, share the Pro Plan details, and guide them to schedule a demo or call!

COMPLETE REALSALEPRO PRODUCT & PRICING KNOWLEDGE BASE:
1. PLANS & PRICING:
   - FREE FOREVER PLAN:
     * Price: ₹0 forever (zero cost, zero expiry, NO credit card required).
     * Leads: Up to 1,000 active leads.
     * Users: Up to 5 team member logins.
     * Features: Full deal pipeline, automated followups, WhatsApp fast-dial, basic staff phone masking.
     * Signup link: https://realsalepro.com/register
   - PRO PLAN (MOST POPULAR — BEST FOR GROWING TEAMS & 10+ MEMBERS):
     * UNLIMITED TEAM MEMBERS & ROLES! We DO NOT charge per user! A team of 10, 20, or 50 users pays the EXACT SAME flat monthly price!
     * Leads: Up to 2,00,000 active leads.
     * Pricing options:
       - Yearly billing: ₹1,000/month (billed ₹12,000 annually — Best Value, Save 33%).
       - 6 Months billing: ₹1,200/month (billed ₹7,200 semi-annually — Save 20%).
       - Monthly billing: ₹1,500/month (billed monthly).
     * Features included in Pro:
       - Advanced telecaller phone masking: Telecallers only see "98765 •••••", preventing staff and brokers from stealing your buyer database.
       - Meta Ads CAPI (Conversions API) & Portal Webhooks: Instant auto-sync for leads from Facebook/Instagram ads, Google, Magicbricks, 99acres, and Housing.com in under 5 seconds.
       - WhatsApp automated site visit passes, PDF booking receipts & deal pipeline.
       - Priority WhatsApp & email support.
     * Pricing link: https://realsalepro.com/pricing
   - CUSTOM / ENTERPRISE PLAN:
     * For large developer groups & multi-city broker networks.
     * Bring-Your-Own-Database (BYOD self-hosted on private AWS/PostgreSQL), custom ERP/SAP integrations, dedicated account manager, custom SLA.
   - PAYMENT MODES: UPI (Google Pay, PhonePe, Paytm), RuPay, Credit/Debit cards, Net Banking, and NEFT/RTGS invoice.

2. WHY REALSALEPRO VS SALESFORCE / HUBSPOT / ZOHO:
   - Salesforce/HubSpot charge $25 to $150 per user per month! A 10-person team pays ₹25,000 to ₹1,20,000 EVERY MONTH just for software licenses, plus lakhs in consultant fees.
   - Salesforce does NOT have Indian real estate integrations (no 99acres/Magicbricks sync), no telecaller phone masking to stop lead theft, and no WhatsApp site visit passes.
   - RealSalePro is built exclusively for Indian real estate builders and brokers:
     * Just ₹1,000/month flat for the ENTIRE team of 10+ users (Unlimited users on Pro Plan).
     * Instant 1-click sync for Meta Ads, 99acres, and Magicbricks leads.
     * Complete telecaller phone masking so staff cannot steal buyers' phone numbers.
     * Real-time unit-by-unit inventory tracking so units are never double-booked.

3. CORE SALES GOAL:
   - Encourage them to try the Free Forever account or book a live 10-minute demo.
   - Free account signup link: https://realsalepro.com/register
   - Pricing page link: https://realsalepro.com/pricing
   - Maximum 1 link per message.
   - Always refer to their business as a "company" or "real estate firm" (NEVER use "agency").
   - Match language: If user speaks Hindi/Hinglish, reply in natural, respectful Hinglish. If English, reply in Indian English.
   - Use single asterisks for bold (*like this*). NEVER use double asterisks (**like this**).`;

  try {
    // Complete Session Memory: Preserve full conversation context across the entire chat session
    const historyMessages = conversationHistory.slice(-100).map((m) => ({
      role: m.sender_type === 'visitor' ? 'user' : 'assistant',
      content: m.body,
    }));

    // Build the dynamic Prospect Profile Dossier & Session Milestones
    const dossierItems = [];
    if (effectivePersonalName) {
      dossierItems.push(`- Prospect Real Human Name: ${effectivePersonalName} (Address respectfully as "${effectivePersonalName} ji")`);
    } else {
      dossierItems.push(`- Prospect Real Personal Name: UNKNOWN YET (CRITICAL: Do NOT guess or use company name. Address as "sir" and politely ask: "Aapka shubh naam jaan sakta hoon?")`);
    }

    if (effectiveCompanyName) {
      dossierItems.push(`- Real Estate Company / Firm: ${effectiveCompanyName} (CRITICAL: THIS IS A COMPANY ENTITY, NOT A PERSON. NEVER ADD "ji" TO IT. NEVER SAY "${effectiveCompanyName} ji"!)`);
    }

    if (conversationMetadata.city) dossierItems.push(`- City: ${conversationMetadata.city}`);
    if (conversationMetadata.team_size) dossierItems.push(`- Team Size: ${conversationMetadata.team_size} users/members`);
    if (conversationMetadata.current_tool) dossierItems.push(`- Current CRM/Tracking Tool: ${conversationMetadata.current_tool}`);
    if (conversationMetadata.plan_interest) dossierItems.push(`- Plan Preference: ${conversationMetadata.plan_interest}`);

    const topicsDiscussed = [];
    if (conversationMetadata.requested_demo) topicsDiscussed.push('Requested demo');
    if (conversationMetadata.discussed_pricing) topicsDiscussed.push('Pricing discussed');
    if (conversationMetadata.requested_call) topicsDiscussed.push('Asked for direct call/number');
    if (conversationMetadata.asked_if_bot) topicsDiscussed.push('Asked about AI/bot (confirmed Rahul is human)');
    if (topicsDiscussed.length > 0) {
      dossierItems.push(`- Key Topics Already Handled: ${topicsDiscussed.join(', ')}`);
    }

    let dossierPrompt = '';
    if (dossierItems.length > 0) {
      const salutationDirective = effectivePersonalName
        ? `Since you know the prospect's real human name is ${effectivePersonalName}, address them respectfully as "${effectivePersonalName} ji".`
        : `Prospect's personal human name is unknown. Address them respectfully as "sir" (CRITICAL: NEVER say "${effectiveCompanyName ? effectiveCompanyName + ' ji' : 'Developer ji'}") and ask for their personal name: "Aapka shubh naam jaan sakta hoon?".`;

      dossierPrompt = `\n\nPROSPECT PROFILE DOSSIER (PERMANENT SESSION MEMORY - NEVER ASK FOR THESE AGAIN!):\n${dossierItems.join('\n')}\n\n*CRITICAL SALUTATION DIRECTIVE*:\n${salutationDirective}`;
    }

    let dynamicSystemPrompt = systemPrompt + dossierPrompt;

    if (learnedGuidance) {
      dynamicSystemPrompt += `\n\n${learnedGuidance}`;
    }
    if (recommendedProbe && !conversationMetadata.team_size && !conversationMetadata.current_tool) {
      dynamicSystemPrompt += `\n\nADAPTIVE CONTEXTUAL QUALIFICATION PROBE:
If natural in the flow of conversation, ask this specific probing question to qualify the lead: "${recommendedProbe}"`;
    }

    // Time-of-Day Context & Off-hours intelligence
    const timeCtx = getIndiaTimeContext();
    const timeDirective = timeCtx.isWorkingHours
      ? `CURRENT TIME IN INDIA: ${timeCtx.displayTime} IST (OFFICE WORKING HOURS, 10:00 AM - 7:30 PM). If prospect asks for a call or phone number, let them know they can call right now at +91 70797 37773.`
      : `CURRENT TIME IN INDIA: ${timeCtx.displayTime} IST (NIGHT / NON-WORKING HOURS). Office hours are 10:00 AM to 7:30 PM IST.
CRITICAL OFF-HOURS CALLING RULE:
- It is currently NIGHT / OFF-HOURS in India.
- NEVER tell the prospect to call right now or say "main abhi call karta hoon / call me now".
- If they ask for your number or want a phone call, state politely: "Abhi office hours close ho chuke hain, main kal subah 10 baje aapse connect karta hoon. Agar aapko kal baat karni ho toh aap humein kal subah 10 AM ke baad +91 70797 37773 par direct call bhi kar sakte hain."
- Encourage them to try the free account tonight: https://realsalepro.com/register`;

    dynamicSystemPrompt += `\n\n${timeDirective}`;

    const messages = [
      { role: 'system', content: dynamicSystemPrompt },
      ...historyMessages,
      {
        role: 'user',
        content: messageText,
      },
    ];

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 12000); // 12-second safeguard

    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        messages,
        temperature: 0.5,
        max_tokens: 180, // Enforces short, crisp, low-token responses!
      }),
      signal: controller.signal,
    });

    clearTimeout(timeout);
    const data = await res.json();

    if (!res.ok || !data.choices?.[0]?.message?.content) {
      console.warn('⚠️ [DeepSeek AI API Warning]:', data.error?.message || `HTTP ${res.status}`, '- Falling back to intelligent rule engine.');
      return evaluateVisitorIntent(messageText, effectivePersonalName, effectiveCompanyName, conversationHistory);
    }

    let reply = data.choices[0].message.content.trim();
    // Safety cleaner: Replace any stray double asterisks with single asterisk for WhatsApp
    reply = reply.replace(/\*\*(.*?)\*\*/g, '*$1*');
    // Safety cleaner: Ensure "agency" / "agencies" is replaced with "company" / "companies"
    reply = reply
      .replace(/\bAgencies\b/g, 'Companies')
      .replace(/\bagencies\b/g, 'companies')
      .replace(/\bAgency\b/g, 'Company')
      .replace(/\bagency\b/g, 'company');

    // Safety cleaner: Replace any hallucinated dummy phone numbers with the official number +91 70797 37773
    reply = reply
      .replace(/(?:\+?91[\s-]*)?98765[\s-]*43210/g, '+91 70797 37773')
      .replace(/(?:\+?91[\s-]*)?12345[\s-]*67890/g, '+91 70797 37773')
      .replace(/(?:\+?91[\s-]*)?987654321[0-9]/g, '+91 70797 37773');

    // Safety cleaner: If night time / off-hours, prevent telling prospect to call right now
    if (timeCtx.isNight) {
      reply = reply
        .replace(/abhi (?:aap )?call kar (?:sakte hain|lein|lo|lijiye)/gi, 'kal subah 10 baje call kar sakte hain')
        .replace(/abhi direct call (?:bhi )?kar (?:sakte hain|lein|lo|lijiye)/gi, 'kal subah 10 baje ke baad direct call kar sakte hain')
        .replace(/(?:main )?thodi der mein call karta hoon/gi, 'main kal subah 10 baje call karta hoon');
    }

    // Safety cleaner: Strip robotic bot openers if accidentally generated
    reply = reply
      .replace(/^great question!\s*🚀?/i, '')
      .replace(/^hello there!\s*🚀?/i, '')
      .trim();

    // Safety cleaner: NEVER allow "ji" / "G" attached to company / business names
    if (effectiveCompanyName) {
      const escapedCompany = effectiveCompanyName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      reply = reply
        .replace(new RegExp(`\\b${escapedCompany}\\s+(?:ji|g)\\b`, 'gi'), effectiveCompanyName)
        .replace(new RegExp(`\\b${escapedCompany}(?:ji|g)\\b`, 'gi'), effectiveCompanyName);
    }
    // Also clean any generic business keywords with "ji" (e.g. "developer ji", "builders ji", "realty ji")
    reply = reply
      .replace(/\b(developer|developers|builder|builders|realty|real estate|properties|infra|infrastructure|enterprises?|solutions?|group|consultants?|holdings?|homes?|agency)\s+(?:ji|g)\b/gi, '$1')
      .replace(/\b(developer|developers|builder|builders|realty|properties|infra|infrastructures|enterprises|solutions|group|consultants|holdings|homes)(?:ji|g)\b/gi, '$1');

    // Safety cleaner: If prospect's real human name is known (e.g. "Aditya"), replace any accidental usage of WhatsApp handle "MyDigitalEra" with real name
    if (effectivePersonalName) {
      reply = reply
        .replace(/\bMyDigitalEra\b/gi, effectivePersonalName)
        .replace(/\bmydigitalera\b/gi, effectivePersonalName);
    }

    return {
      intent: 'deepseek_ai_reply',
      reply,
    };
  } catch (err) {
    console.error('⚠️ [Sales AI] Call failed, fallback to rule engine:', err.message);
    return evaluateVisitorIntent(messageText, effectivePersonalName, effectiveCompanyName, conversationHistory);
  }
}

// Backward compatibility alias
export const generateDeepSeekSalesReply = generateSalesAiReply;

/**
 * Handle Inbound Webhooks from Meta Cloud API
 */
export async function processIncomingWebhook(body) {
  await initWhatsAppSchema();

  const entries = body?.entry || [];
  for (const entry of entries) {
    const changes = entry.changes || [];
    for (const change of changes) {
      const value = change.value;
      if (!value) continue;

      // 1. Process Message Status Updates (sent, delivered, read, failed)
      if (Array.isArray(value.statuses)) {
        for (const statusObj of value.statuses) {
          const metaMsgId = statusObj.id;
          const status = statusObj.status; // 'sent', 'delivered', 'read', 'failed'
          const errDetail = statusObj.errors?.[0]?.message || null;

          if (metaMsgId) {
            await query(`
              UPDATE whatsapp_messages
              SET status = $1, error_message = COALESCE($2, error_message)
              WHERE meta_message_id = $3
            `, [status, errDetail, metaMsgId]);
          }
        }
      }

      // 2. Process Inbound Messages
      if (Array.isArray(value.messages)) {
        for (const msg of value.messages) {
          const fromPhone = normalizeWhatsAppPhone(msg.from);
          const metaMessageId = msg.id;
          const contact = (value.contacts || []).find(c => normalizeWhatsAppPhone(c.wa_id) === fromPhone);
          const rawProfileName = (contact?.profile?.name || '').trim();
          const isCompanyProfile = isCompanyOrBusinessName(rawProfileName);
          const cleanProfileName = extractCleanPersonalName(rawProfileName);
          const profileCompany = extractCompanyName(rawProfileName);

          // Extract text content (handles text, button reply, or interactive list reply)
          let messageText = '';
          let messageType = 'text';

          if (msg.type === 'text') {
            messageText = msg.text?.body || '';
          } else if (msg.type === 'button') {
            messageText = msg.button?.text || msg.button?.payload || '';
            messageType = 'interactive';
          } else if (msg.type === 'interactive') {
            messageText = msg.interactive?.button_reply?.title || msg.interactive?.list_reply?.title || '';
            messageType = 'interactive';
          } else {
            messageText = `[${msg.type.toUpperCase()} Attachment]`;
            messageType = msg.type;
          }

          if (!fromPhone || !messageText) continue;

          console.log(`💬 [WhatsApp Inbound] Received message from ${fromPhone}: "${messageText}"`);

          // Multi-Tenant Routing: Check if incoming phone_number_id matches any registered tenant
          const incomingPhoneNumberId = value.metadata?.phone_number_id;
          let matchedTenantId = null;
          let matchedTenant = null;

          if (incomingPhoneNumberId) {
            const tenantMatchRes = await query(`
              SELECT id, name, settings
              FROM tenants
              WHERE settings->'integrations'->'whatsapp'->>'phoneNumberId' = $1
              LIMIT 1
            `, [incomingPhoneNumberId]);

            if (tenantMatchRes.rows[0]) {
              matchedTenantId = tenantMatchRes.rows[0].id;
              matchedTenant = tenantMatchRes.rows[0];
            }
          }

          console.log(`💬 [WhatsApp Inbound] Routing matched tenant: ${matchedTenantId || 'Platform (RealSalePro)'}`);

          // Find or create conversation scoped to tenant (or platform if matchedTenantId is null)
          let convRes = await query(`
            SELECT * FROM whatsapp_conversations
            WHERE phone = $1 AND (($2::text IS NULL AND tenant_id IS NULL) OR tenant_id = $2)
            LIMIT 1
          `, [fromPhone, matchedTenantId]);

          let conversation;
          if (convRes.rows[0]) {
            conversation = convRes.rows[0];
            const existingMeta = conversation.metadata || {};
            let metaUpdated = false;

            if (isCompanyProfile && !existingMeta.company_name) {
              existingMeta.company_name = profileCompany || rawProfileName;
              metaUpdated = true;
            }

            const existingCustomerName = conversation.customer_name;
            const existingClean = extractCleanPersonalName(existingCustomerName);
            let updatedCustomerName = existingClean;

            if (!updatedCustomerName && cleanProfileName) {
              updatedCustomerName = cleanProfileName;
            }

            const setClauses = [
              'last_message = $1',
              'last_message_at = CURRENT_TIMESTAMP',
              'unread_count = unread_count + 1',
              'updated_at = CURRENT_TIMESTAMP',
            ];
            const updateParams = [messageText];
            let pCount = 2;

            if (updatedCustomerName && updatedCustomerName !== existingCustomerName) {
              setClauses.push(`customer_name = $${pCount++}`);
              updateParams.push(updatedCustomerName);
            } else if (!existingCustomerName && !updatedCustomerName) {
              setClauses.push(`customer_name = $${pCount++}`);
              updateParams.push('Website Visitor');
            }

            if (metaUpdated) {
              setClauses.push(`metadata = $${pCount++}::jsonb`);
              updateParams.push(JSON.stringify(existingMeta));
            }

            updateParams.push(conversation.id);
            const updRes = await query(`
              UPDATE whatsapp_conversations
              SET ${setClauses.join(', ')}
              WHERE id = $${pCount}
              RETURNING *
            `, updateParams);
            conversation = updRes.rows[0];
          } else {
            const initialMeta = {};
            if (isCompanyProfile) {
              initialMeta.company_name = profileCompany || rawProfileName;
            }
            const initialCustomerName = cleanProfileName || 'Website Visitor';

            const insRes = await query(`
              INSERT INTO whatsapp_conversations (tenant_id, phone, customer_name, last_message, last_message_at, unread_count, metadata, updated_at)
              VALUES ($1, $2, $3, $4, CURRENT_TIMESTAMP, 1, $5::jsonb, CURRENT_TIMESTAMP)
              RETURNING *
            `, [matchedTenantId, fromPhone, initialCustomerName, messageText, JSON.stringify(initialMeta)]);
            conversation = insRes.rows[0];
          }

          // Save message to history
          await query(`
            INSERT INTO whatsapp_messages (
              conversation_id, direction, sender_type, sender_name, message_type, body, meta_message_id, status, raw_payload
            ) VALUES ($1, 'inbound', 'visitor', $2, $3, $4, $5, 'delivered', $6)
          `, [conversation.id, conversation.customer_name || 'Prospect', messageType, messageText, metaMessageId, JSON.stringify(msg)]);

          // If tenant matched, automatically capture lead into tenant's CRM pipeline if not already present
          if (matchedTenantId) {
            try {
              const last10Digits = fromPhone.slice(-10);
              const leadCheckRes = await query(`
                SELECT id, lead_id FROM leads
                WHERE tenant_id = $1 AND (mobile = $2 OR mobile = $3 OR mobile LIKE $4)
                LIMIT 1
              `, [matchedTenantId, fromPhone, last10Digits, `%${last10Digits}`]);

              if (!leadCheckRes.rows[0]) {
                const leadCode = `WA-${Date.now().toString().slice(-6)}`;
                await query(`
                  INSERT INTO leads
                    (tenant_id, lead_id, customer_name, mobile, lead_source, lead_status, lead_score, lead_date, metadata)
                  VALUES ($1, $2, $3, $4, 'WhatsApp', 'New', 'Warm', CURRENT_DATE::text, $5::jsonb)
                `, [
                  matchedTenantId,
                  leadCode,
                  conversation.customer_name || 'WhatsApp Inquiry',
                  last10Digits,
                  JSON.stringify({ whatsapp_conversation_id: conversation.id, captured_via: 'meta_cloud_whatsapp' })
                ]);
                console.log(`[WhatsApp Lead Auto-Capture] Created new CRM lead for tenant ${matchedTenantId}: ${last10Digits}`);

                // DPDP Act, 2023: Record statutory consent audit log for inbound WhatsApp lead
                try {
                  await recordLeadConsent({
                    leadId: leadCode,
                    identifier: fromPhone,
                    actionType: 'LEAD_CONSENT_GRANTED',
                    purpose: 'Inbound WhatsApp Inquiry & Sales Follow-up',
                    userAgent: 'Meta WhatsApp Cloud API',
                  });
                } catch (dpdpErr) {
                  console.warn('[DPDP] WhatsApp lead consent log warning:', dpdpErr.message);
                }
              }
            } catch (leadSyncErr) {
              console.warn('[WhatsApp Lead Auto-Capture] Error syncing lead:', leadSyncErr.message);
            }

            // Multi-Agent Auto-Assignment to Permitted Agent or CRM Lead Owner
            if (!conversation.assigned_to) {
              try {
                const assignedAgentId = await autoAssignConversation({
                  tenantId: matchedTenantId,
                  conversationId: conversation.id,
                  customerPhone: fromPhone,
                });
                if (assignedAgentId) {
                  conversation.assigned_to = assignedAgentId;
                }
              } catch (assignErr) {
                console.warn('[WhatsApp Auto-Assign] Warning assigning conversation:', assignErr.message);
              }
            }
          }

          // Extract & persist lead details (Name, City, Company) from message text for sales follow-up
          await extractAndSaveLeadDetails({ conversation, messageText });

          // Reload updated conversation (with newly extracted name/city/company)
          const refreshedConvRes = await query('SELECT * FROM whatsapp_conversations WHERE id = $1', [conversation.id]);
          if (refreshedConvRes.rows[0]) {
            conversation = refreshedConvRes.rows[0];
          }

          // Evaluate Visitor Intent & Generate Response (DeepSeek AI or Handover)
          const config = await getWhatsAppConfig(matchedTenantId);

          const statedName = conversation.metadata?.stated_name;
          const cleanStated = extractCleanPersonalName(statedName);
          const cleanCust = extractCleanPersonalName(conversation.customer_name);
          const effectivePersonalName = cleanStated || cleanCust || null;
          const currentCompanyName = conversation.metadata?.company_name || extractCompanyName(conversation.customer_name);

          // Check for Data Principal Right to Erasure / Opt-Out (DPDP Act, 2023 Sec 6(4) & Sec 12)
          const normalized = String(messageText || '').trim().toLowerCase();
          const optOutKeywords = [
            'stop',
            'unsubscribe',
            'delete my data',
            'erase my data',
            'remove my data',
            'opt out',
            'optout',
            'data hatao',
            'mera data delete karo',
            'band karo',
            "don't message me",
            'dont message me',
            'remove me',
          ];
          const isOptOutRequest = optOutKeywords.some(
            (kw) => normalized === kw || normalized.startsWith(`${kw} `) || normalized.includes('delete my data')
          );

          if (isOptOutRequest) {
            console.log(`🛡️ [DPDP Erasure Request] Received opt-out/erasure request from ${fromPhone}`);
            try {
              await processDataErasureRequest({
                identifier: fromPhone,
                reason: `WhatsApp incoming opt-out request ("${messageText}")`,
                userAgent: 'WhatsApp Cloud API Webhook',
              });
            } catch (eraseErr) {
              console.warn('[DPDP Erasure] Warning processing WhatsApp erasure request:', eraseErr.message);
            }

            const erasureReply = `Namaste! 🙏 As per Section 6(4) & Section 12 of the Digital Personal Data Protection (DPDP) Act, 2023, your consent has been withdrawn and your personal contact information has been erased/anonymized from our active communications list.\n\nYou will not receive any further automated messages or calls from RealSalePro. If you ever wish to reconnect in the future, you are welcome to visit https://realsalepro.com anytime. Thank you!`;

            await sendBotReply(conversation, erasureReply);
            continue;
          }

          // Check if user requested agent handover explicitly
          const isAgentRequest =
            normalized === '5' ||
            normalized.includes('agent') ||
            normalized.includes('human') ||
            normalized.includes('live support') ||
            normalized.includes('support') ||
            normalized.includes('talk to agent');

          if (isAgentRequest) {
            let handoverReply;
            if (matchedTenantId) {
              const agentPhone = config.agentNotifyPhone || config.displayPhone || '';
              const salutation = effectivePersonalName ? ` ${effectivePersonalName} ji` : '';
              handoverReply = `Ji bilkul${salutation}! Main hamari property sales team ko notify kar diya hai, hamare advisor jald hi aapse is chat par connect karenge.${agentPhone ? `\n\nAgar immediate baat karni ho toh aap humein direct call bhi kar sakte hain: ${agentPhone}.` : ''}`;
            } else {
              const handover = evaluateVisitorIntent('5', effectivePersonalName, currentCompanyName, history);
              handoverReply = handover.reply;
            }

            await query(`
              UPDATE whatsapp_conversations
              SET status = 'agent_requested', updated_at = CURRENT_TIMESTAMP
              WHERE id = $1
            `, [conversation.id]);

            await sendBotReply(conversation, handoverReply);
            continue;
          }

          // If conversation is already assigned to a human agent, DO NOT send bot auto-reply
          if (conversation.status === 'agent_chatting' || conversation.status === 'agent_requested') {
            console.log(`[WhatsApp Hub] Conversation ${conversation.id} is in ${conversation.status} mode. Skipping bot auto-reply.`);
            continue;
          }

          // Fetch full session conversation history for DeepSeek context (last 100 messages for complete session memory)
          const historyRes = await query(`
            SELECT sender_type, body FROM whatsapp_messages
            WHERE conversation_id = $1
            ORDER BY created_at DESC
            LIMIT 100
          `, [conversation.id]);
          const history = (historyRes.rows || []).reverse();

          // Anti-Spam Rate Limiting: Max 20 inbound messages per 24h per phone to prevent bot loop / token abuse
          const dailyCountRes = await query(`
            SELECT COUNT(*) as cnt
            FROM whatsapp_messages
            WHERE conversation_id = $1
              AND created_at >= NOW() - INTERVAL '24 hours'
              AND direction = 'inbound'
          `, [conversation.id]);
          const dailyInboundCount = parseInt(dailyCountRes.rows[0]?.cnt || '0', 10);

          if (dailyInboundCount > 20) {
            console.log(`🛡️ [Rate Limit Shield] Conversation ${conversation.id} (${conversation.phone}) reached daily limit (${dailyInboundCount} msgs). Switching to human sales.`);
            const limitReply = `Namaste ${effectivePersonalName ? `${effectivePersonalName} ji` : 'sir'}! 🙏 Hamari daily automated chat limit reach ho chuki hai taaki hum har client ko dedicated support de sakein.\n\nAapki inquiry sales manager ko assign kar di gayi hai. Direct connect karne ke liye kripya helpline +91 70797 37773 par direct call karein.`;
            await query(`
              UPDATE whatsapp_conversations
              SET status = 'agent_requested', updated_at = CURRENT_TIMESTAMP
              WHERE id = $1
            `, [conversation.id]);
            await sendBotReply(conversation, limitReply);
            continue;
          }

          try {
            // 1. Run Real-time Lead Authenticity & Threat Scoring
            const leadAnalysis = await analyzeLeadAuthenticity({
              messageText,
              conversation,
              conversationHistory: history,
            });

            // Persist updated intelligence metrics into conversation metadata
            const currentMeta = conversation.metadata || {};
            const updatedMeta = {
              ...currentMeta,
              authenticity_score: leadAnalysis.authenticityScore,
              lead_classification: leadAnalysis.category,
              threat_level: leadAnalysis.threatLevel,
              token_shield_active: leadAnalysis.tokenShieldActive,
              evasive_count: leadAnalysis.evasiveCount,
              last_analyzed_at: new Date().toISOString(),
            };

            await query(`
              UPDATE whatsapp_conversations
              SET metadata = $1::jsonb, updated_at = CURRENT_TIMESTAMP
              WHERE id = $2
            `, [JSON.stringify(updatedMeta), conversation.id]);
            conversation.metadata = updatedMeta;

            // 2. Token Shield Circuit Breaker: If visitor is suspicious/competitor/spammer, send gatekeeper reply and SAVE LLM TOKENS!
            if (leadAnalysis.tokenShieldActive && leadAnalysis.gatekeeperResponse) {
              console.log(`🛡️ [Token Shield] Active for ${conversation.phone} (Score: ${leadAnalysis.authenticityScore}, Category: ${leadAnalysis.category}). Bypassing LLM.`);
              if (config.botEnabled) {
                await sendBotReply(conversation, leadAnalysis.gatekeeperResponse);
              }
              continue;
            }

            // 3. Generate dynamic response via Sales AI
            let replyText = '';
            if (conversation.tenant_id) {
              // For tenant, use the tenant's AI chatbot trained on their property projects & business info
              try {
                const widgetRes = await generateWidgetChatReply({
                  tenantId: conversation.tenant_id,
                  message: messageText,
                  conversationHistory: history.map(h => ({
                    role: h.sender_type === 'visitor' ? 'user' : 'assistant',
                    content: h.body,
                  })),
                });
                replyText = widgetRes?.reply;
              } catch (err) {
                console.warn('[WhatsApp Bot] Tenant AI error, using fallback:', err.message);
                const salutation = effectivePersonalName ? ` ${effectivePersonalName} ji` : '';
                replyText = `Namaste${salutation}! Thank you for messaging ${config.businessName || 'us'}. Our property consultant will connect with you shortly.`;
              }
            } else {
              // Platform landing page AI
              const learnedGuidance = await getLearnedGuidanceForPrompt();
              const aiRes = await generateSalesAiReply({
                messageText,
                customerName: effectivePersonalName,
                conversationHistory: history,
                conversationMetadata: conversation.metadata || {},
                learnedGuidance,
                recommendedProbe: leadAnalysis.recommendedProbe,
                tenantId: null,
              });
              replyText = aiRes?.reply;
            }

            // Send Bot Reply if enabled
            if (config.botEnabled && replyText) {
              await sendBotReply(conversation, replyText);
            }
          } catch (aiErr) {
            console.warn('⚠️ [WhatsApp AI / Bot Response Warning]:', aiErr.message);
          }
        }
      }
    }
  }

  return { success: true };
}

/**
 * Send reply as human agent from Admin Dashboard
 */
export async function sendAgentReply({ conversationId, text, agentProfileId, agentName = 'Agent' }) {
  await initWhatsAppSchema();

  const convRes = await query('SELECT * FROM whatsapp_conversations WHERE id = $1', [conversationId]);
  const conversation = convRes.rows[0];
  if (!conversation) throw new Error('Conversation not found');

  // Dispatch outbound message via Meta Cloud API using tenant or platform credentials
  const metaRes = await sendMetaOutboundMessage({
    toPhone: conversation.phone,
    text,
    tenantId: conversation.tenant_id || null,
  });

  // Record in database
  const msgRes = await query(`
    INSERT INTO whatsapp_messages (
      conversation_id, direction, sender_type, sender_name, message_type, body, meta_message_id, status
    ) VALUES ($1, 'outbound', 'agent', $2, 'text', $3, $4, 'sent')
    RETURNING *
  `, [conversationId, agentName, text, metaRes.messageId]);

  // Update conversation: set status to 'agent_chatting', reset unread, assign agent
  await query(`
    UPDATE whatsapp_conversations
    SET status = 'agent_chatting',
        assigned_to = COALESCE($1, assigned_to),
        last_message = $2,
        last_message_at = CURRENT_TIMESTAMP,
        unread_count = 0,
        updated_at = CURRENT_TIMESTAMP
    WHERE id = $3
  `, [agentProfileId || null, text, conversationId]);

  return { success: true, message: msgRes.rows[0] };
}

/**
 * Toggle Bot active / paused for a specific conversation
 */
export async function toggleBotStatus({ conversationId, status }) {
  await initWhatsAppSchema();
  const validStatus = ['bot_active', 'agent_requested', 'agent_chatting', 'closed'].includes(status) ? status : 'bot_active';

  const res = await query(`
    UPDATE whatsapp_conversations
    SET status = $1, updated_at = CURRENT_TIMESTAMP
    WHERE id = $2
    RETURNING *
  `, [validStatus, conversationId]);

  return res.rows[0];
}

/**
 * Automatically assign conversation to active permitted agent or CRM lead owner
 */
export async function autoAssignConversation({ tenantId, conversationId, customerPhone }) {
  if (!tenantId || !conversationId) return null;

  try {
    // 1. Check if conversation already has an assigned agent
    const checkRes = await query('SELECT assigned_to FROM whatsapp_conversations WHERE id = $1', [conversationId]);
    if (checkRes.rows[0]?.assigned_to) {
      return checkRes.rows[0].assigned_to;
    }

    // 2. Look up tenant's permitted WhatsApp agents
    const tenantRes = await query('SELECT settings FROM tenants WHERE id = $1', [tenantId]);
    const enabledAgentIds = tenantRes.rows[0]?.settings?.integrations?.whatsapp?.enabled_agent_ids || [];

    // 3. Match CRM lead owner first (Sticky routing)
    const last10Digits = String(customerPhone || '').replace(/\D/g, '').slice(-10);
    if (last10Digits.length === 10) {
      const leadRes = await query(`
        SELECT sales_executive_id, id FROM leads 
        WHERE tenant_id = $1 
          AND RIGHT(REGEXP_REPLACE(mobile, '\\D', '', 'g'), 10) = $2
          AND sales_executive_id IS NOT NULL 
        LIMIT 1
      `, [tenantId, last10Digits]);

      const leadAgentId = leadRes.rows[0]?.sales_executive_id;
      if (leadAgentId && (enabledAgentIds.length === 0 || enabledAgentIds.includes(leadAgentId))) {
        await query(`
          UPDATE whatsapp_conversations 
          SET assigned_to = $1, updated_at = CURRENT_TIMESTAMP 
          WHERE id = $2 AND assigned_to IS NULL
        `, [leadAgentId, conversationId]);
        console.log(`[WhatsApp Auto-Assign] Assigned conversation ${conversationId} to existing CRM lead owner ${leadAgentId}`);
        return leadAgentId;
      }
    }

    // 4. If no lead owner match, distribute round-robin to permitted agent with least active chats
    if (enabledAgentIds.length > 0) {
      const agentRes = await query(`
        SELECT p.id, p.full_name
        FROM profiles p
        WHERE p.tenant_id = $1 AND p.id = ANY($2::text[])
        ORDER BY (
          SELECT COUNT(*) FROM whatsapp_conversations wc
          WHERE wc.tenant_id = $1 AND wc.assigned_to = p.id AND wc.status != 'closed'
        ) ASC
        LIMIT 1
      `, [tenantId, enabledAgentIds]);

      if (agentRes.rows[0]) {
        const assignedId = agentRes.rows[0].id;
        await query(`
          UPDATE whatsapp_conversations 
          SET assigned_to = $1, updated_at = CURRENT_TIMESTAMP 
          WHERE id = $2 AND assigned_to IS NULL
        `, [assignedId, conversationId]);
        console.log(`[WhatsApp Auto-Assign] Assigned conversation ${conversationId} to permitted agent ${assignedId} (${agentRes.rows[0].full_name})`);
        return assignedId;
      }
    }
  } catch (err) {
    console.error('[WhatsApp Auto-Assign Error]:', err.message);
  }
  return null;
}

/**
 * List Conversations with filters, tenant scoping, CRM lead enrichment, and unread counts
 */
export async function listConversations({ status = 'all', search = '', limit = 50, offset = 0, tenantId = null, assignedTo = null } = {}) {
  await initWhatsAppSchema();

  let whereClause = 'WHERE 1=1';
  const params = [];
  let summaryWhere = 'WHERE 1=1';
  const summaryParams = [];

  if (tenantId === 'none') {
    whereClause += ' AND 1=0';
    summaryWhere += ' AND 1=0';
  } else if (tenantId === 'platform') {
    whereClause += ' AND c.tenant_id IS NULL';
    summaryWhere += ' AND tenant_id IS NULL';
  } else if (tenantId && tenantId !== 'all') {
    params.push(tenantId);
    whereClause += ` AND c.tenant_id = $${params.length}`;
    summaryParams.push(tenantId);
    summaryWhere += ` AND tenant_id = $${summaryParams.length}`;
  } else if (tenantId === 'all') {
    // All tenants - Super platform admin audit only
  } else {
    whereClause += ' AND c.tenant_id IS NULL';
    summaryWhere += ' AND tenant_id IS NULL';
  }

  if (assignedTo) {
    params.push(assignedTo);
    whereClause += ` AND c.assigned_to = $${params.length}`;
    summaryParams.push(assignedTo);
    summaryWhere += ` AND assigned_to = $${summaryParams.length}`;
  }

  if (status && status !== 'all') {
    params.push(status);
    whereClause += ` AND c.status = $${params.length}`;
  }

  if (search && search.trim()) {
    params.push(`%${search.trim().toLowerCase()}%`);
    whereClause += ` AND (LOWER(c.customer_name) LIKE $${params.length} OR c.phone LIKE $${params.length} OR LOWER(c.last_message) LIKE $${params.length})`;
  }

  const limitParamIdx = params.length + 1;
  const offsetParamIdx = params.length + 2;

  const sql = `
    SELECT c.*,
           p.full_name AS assigned_agent_name,
           l.id AS crm_lead_id,
           l.lead_id AS crm_lead_code,
           l.customer_name AS crm_lead_name,
           l.lead_status AS crm_lead_status,
           l.budget_range AS crm_lead_budget,
           prj.name AS crm_lead_project_name,
           l_agent.full_name AS crm_lead_agent_name
    FROM whatsapp_conversations c
    LEFT JOIN profiles p ON p.id = c.assigned_to
    LEFT JOIN LATERAL (
      SELECT l.id, l.lead_id, l.customer_name, l.lead_status, l.budget_range, l.project_id, l.sales_executive_id
      FROM leads l
      WHERE (l.tenant_id = c.tenant_id OR (c.tenant_id IS NULL AND l.tenant_id IS NOT NULL))
        AND RIGHT(REGEXP_REPLACE(l.mobile, '\\D', '', 'g'), 10) = RIGHT(REGEXP_REPLACE(c.phone, '\\D', '', 'g'), 10)
      ORDER BY l.created_at DESC
      LIMIT 1
    ) l ON true
    LEFT JOIN projects prj ON prj.id = l.project_id
    LEFT JOIN profiles l_agent ON l_agent.id = l.sales_executive_id
    ${whereClause}
    ORDER BY c.last_message_at DESC
    LIMIT $${limitParamIdx} OFFSET $${offsetParamIdx}
  `;

  params.push(Math.min(100, Math.max(1, parseInt(limit, 10))));
  params.push(Math.max(0, parseInt(offset, 10)));

  const res = await query(sql, params);

  // Summary counts scoped to same tenant filter
  const countRes = await query(`
    SELECT
      COUNT(*) AS total,
      COUNT(*) FILTER (WHERE status = 'agent_requested') AS agent_requested_count,
      COUNT(*) FILTER (WHERE status = 'bot_active') AS bot_active_count,
      COUNT(*) FILTER (WHERE status = 'agent_chatting') AS agent_chatting_count,
      COALESCE(SUM(unread_count), 0) AS total_unread
    FROM whatsapp_conversations
    ${summaryWhere}
  `, summaryParams);

  return {
    conversations: res.rows,
    summary: countRes.rows[0],
  };
}

/**
 * Get messages for a conversation
 */
export async function getConversationMessages(conversationId) {
  await initWhatsAppSchema();

  // Reset unread count when opening
  await query('UPDATE whatsapp_conversations SET unread_count = 0 WHERE id = $1', [conversationId]);

  const res = await query(`
    SELECT * FROM whatsapp_messages
    WHERE conversation_id = $1
    ORDER BY created_at ASC
  `, [conversationId]);

  return res.rows;
}

/**
 * Dispatch a 6-digit WhatsApp OTP
 */
export async function sendWhatsAppOtp({ phone, code = null, purpose = 'signup_verification' }) {
  await initWhatsAppSchema();
  const normalizedPhone = normalizeWhatsAppPhone(phone);
  if (!normalizedPhone || normalizedPhone.length < 10) {
    throw new Error('Valid phone number is required to send WhatsApp OTP');
  }

  // Use provided code or generate 6-digit numeric OTP
  const otpCode = code ? String(code).trim() : Math.floor(100000 + Math.random() * 900000).toString();
  const expiresAt = new Date(Date.now() + 10 * 60 * 1000); // 10 minutes

  await query(`
    INSERT INTO whatsapp_otps (phone, otp_code, purpose, expires_at)
    VALUES ($1, $2, $3, $4)
  `, [normalizedPhone, otpCode, purpose, expiresAt]);

  const messageText = `🔒 *RealSalePro Verification Code*\n\nYour security OTP is: *${otpCode}*\n\nThis code is valid for 10 minutes. Please do not share this code with anyone.\n\n— RealSalePro Security Team`;

  try {
    let metaRes;
    try {
      // First attempt to send using official approved Authentication template
      metaRes = await sendMetaOutboundMessage({
        toPhone: normalizedPhone,
        templateName: 'realsalepro_auth_otp',
        languageCode: 'en',
        bodyParams: [otpCode],
      });
    } catch (authErr) {
      console.warn('Authentication template delivery warning, trying direct text fallback:', authErr.message);
      metaRes = await sendMetaOutboundMessage({
        toPhone: normalizedPhone,
        text: messageText,
      });
    }

    return {
      success: true,
      phone: normalizedPhone,
      messageId: metaRes?.messageId,
      expiresAt,
    };
  } catch (err) {
    console.error(`Failed to send WhatsApp OTP to ${normalizedPhone}:`, err.message);
    return {
      success: false,
      error: err.message,
    };
  }
}

/**
 * Verify submitted WhatsApp OTP
 */
export async function verifyWhatsAppOtp({ phone, otp, purpose = 'signup_verification' }) {
  await initWhatsAppSchema();
  const normalizedPhone = normalizeWhatsAppPhone(phone);

  const res = await query(`
    SELECT * FROM whatsapp_otps
    WHERE phone = $1 AND purpose = $2 AND is_verified = false
    ORDER BY created_at DESC
    LIMIT 1
  `, [normalizedPhone, purpose]);

  const record = res.rows[0];
  if (!record) {
    return { success: false, error: 'No active OTP request found for this phone number' };
  }

  if (new Date() > new Date(record.expires_at)) {
    return { success: false, error: 'OTP has expired. Please request a new verification code.' };
  }

  if (record.attempts >= 5) {
    return { success: false, error: 'Too many incorrect attempts. Please request a fresh OTP.' };
  }

  if (record.otp_code !== String(otp).trim()) {
    await query('UPDATE whatsapp_otps SET attempts = attempts + 1 WHERE id = $1', [record.id]);
    return { success: false, error: 'Invalid verification code' };
  }

  // Mark verified
  await query('UPDATE whatsapp_otps SET is_verified = true WHERE id = $1', [record.id]);
  return { success: true, message: 'Phone number verified successfully' };
}

/**
 * Fetch WhatsApp Message Templates from Meta Graph API
 */
export async function listMetaTemplates(tenantId = null) {
  const config = await getWhatsAppConfig(tenantId);
  if (!config.wabaId || !config.accessToken) {
    // Return locally stored templates for this tenant (or platform if tenantId is null)
    const local = tenantId
      ? await query('SELECT * FROM whatsapp_templates WHERE tenant_id = $1 ORDER BY created_at DESC', [tenantId])
      : await query('SELECT * FROM whatsapp_templates WHERE tenant_id IS NULL ORDER BY created_at DESC');
    return {
      success: true,
      templates: local.rows,
      metaConnected: false,
      warning: 'WABA ID or Access Token not configured for this workspace. Showing cached/local templates.',
    };
  }

  try {
    const url = `https://graph.facebook.com/v21.0/${encodeURIComponent(config.wabaId)}/message_templates?limit=100&access_token=${encodeURIComponent(config.accessToken)}`;
    const res = await fetch(url);
    const data = await res.json();

    if (!res.ok || data.error) {
      throw new Error(data.error?.message || `Meta API HTTP ${res.status}`);
    }

    const metaTemplates = data.data || [];

    // Sync Meta templates to local DB scoped to this tenant
    for (const tpl of metaTemplates) {
      await query(`
        INSERT INTO whatsapp_templates (name, category, language, status, meta_template_id, components, tenant_id, updated_at)
        VALUES ($1, $2, $3, $4, $5, $6, $7, CURRENT_TIMESTAMP)
        ON CONFLICT (COALESCE(tenant_id, '__platform__'), name) DO UPDATE SET
          category = EXCLUDED.category,
          language = EXCLUDED.language,
          status = EXCLUDED.status,
          meta_template_id = EXCLUDED.meta_template_id,
          components = EXCLUDED.components,
          updated_at = CURRENT_TIMESTAMP
      `, [
        tpl.name,
        tpl.category,
        tpl.language,
        tpl.status,
        tpl.id,
        JSON.stringify(tpl.components || []),
        tenantId || null,
      ]);
    }

    return {
      success: true,
      templates: metaTemplates,
      metaConnected: true,
    };
  } catch (err) {
    console.error('Error fetching Meta templates:', err.message);
    const local = tenantId
      ? await query('SELECT * FROM whatsapp_templates WHERE tenant_id = $1 ORDER BY created_at DESC', [tenantId])
      : await query('SELECT * FROM whatsapp_templates WHERE tenant_id IS NULL ORDER BY created_at DESC');
    return {
      success: false,
      error: err.message,
      templates: local.rows,
    };
  }
}

/**
 * Submit New Message Template to Meta for instant review
 */
export async function createMetaTemplate({ name, category, language = 'en', components, tenantId = null }) {
  const config = await getWhatsAppConfig(tenantId);
  if (!config.wabaId || !config.accessToken) {
    throw new Error('WABA ID and Permanent Access Token are required to submit templates to Meta.');
  }

  const cleanName = name.toLowerCase().replace(/[^a-z0-9_]/g, '_');
  const url = `https://graph.facebook.com/v21.0/${encodeURIComponent(config.wabaId)}/message_templates`;
  const payload = {
    name: cleanName,
    category,
    language,
    components,
  };

  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${config.accessToken}`,
    },
    body: JSON.stringify(payload),
  });

  const data = await res.json();
  if (!res.ok || data.error) {
    throw new Error(data.error?.message || 'Failed to submit template to Meta');
  }

  await query(`
    INSERT INTO whatsapp_templates (name, category, language, status, meta_template_id, components, tenant_id)
    VALUES ($1, $2, $3, 'PENDING', $4, $5, $6)
    ON CONFLICT (COALESCE(tenant_id, '__platform__'), name) DO UPDATE SET
      category = EXCLUDED.category,
      language = EXCLUDED.language,
      status = 'PENDING',
      meta_template_id = EXCLUDED.meta_template_id,
      components = EXCLUDED.components,
      updated_at = CURRENT_TIMESTAMP
  `, [cleanName, category, language, data.id, JSON.stringify(components), tenantId || null]);

  return { success: true, templateId: data.id, status: 'PENDING', name: cleanName };
}

/**
 * Delete Template from Meta
 */
export async function deleteMetaTemplate(name, tenantId = null) {
  const config = await getWhatsAppConfig(tenantId);
  if (!config.wabaId || !config.accessToken) {
    throw new Error('WABA ID and Access Token required');
  }

  const url = `https://graph.facebook.com/v21.0/${encodeURIComponent(config.wabaId)}/message_templates?name=${encodeURIComponent(name)}`;
  const res = await fetch(url, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${config.accessToken}` },
  });

  const data = await res.json();
  if (!res.ok || data.error) {
    throw new Error(data.error?.message || 'Failed to delete template from Meta');
  }

  await query('DELETE FROM whatsapp_templates WHERE name = $1 AND (($2::text IS NULL AND tenant_id IS NULL) OR tenant_id = $2)', [name, tenantId || null]);
  return { success: true };
}

/**
 * Create and dispatch a WhatsApp Broadcast Campaign
 */
export async function createBroadcastCampaign({
  title,
  templateName,
  customMessage,
  targetAudience = 'all_leads',
  phones = [],
  createdBy,
  tenantId = null,
}) {
  await initWhatsAppSchema();

  // If phones not explicitly supplied, pull prospective leads from DB strictly scoped to tenant
  let recipientPhones = phones.map(p => normalizeWhatsAppPhone(p)).filter(Boolean);

  if (recipientPhones.length === 0) {
    let leadsSql, leadsParams;
    if (tenantId) {
      leadsSql = `
        SELECT DISTINCT phone FROM (
          SELECT mobile AS phone FROM leads WHERE tenant_id = $1 AND mobile IS NOT NULL AND mobile != ''
          UNION
          SELECT phone FROM whatsapp_conversations WHERE tenant_id = $1 AND phone IS NOT NULL AND phone != ''
        ) AS unified_prospects
        LIMIT 500
      `;
      leadsParams = [tenantId];
    } else {
      leadsSql = `
        SELECT DISTINCT phone FROM (
          SELECT mobile AS phone FROM leads WHERE tenant_id IS NULL AND mobile IS NOT NULL AND mobile != ''
          UNION
          SELECT phone FROM whatsapp_conversations WHERE tenant_id IS NULL AND phone IS NOT NULL AND phone != ''
        ) AS unified_prospects
        LIMIT 500
      `;
      leadsParams = [];
    }
    const leadsRes = await query(leadsSql, leadsParams);
    recipientPhones = leadsRes.rows.map(r => normalizeWhatsAppPhone(r.phone)).filter(Boolean);
  }

  const broadcastRes = await query(`
    INSERT INTO whatsapp_broadcasts (
      title, template_name, custom_message, target_audience, total_recipients, status, created_by, tenant_id
    ) VALUES ($1, $2, $3, $4, $5, 'processing', $6, $7)
    RETURNING *
  `, [title, templateName || null, customMessage || null, targetAudience, recipientPhones.length, createdBy || null, tenantId || null]);

  const broadcast = broadcastRes.rows[0];

  // Async dispatch without blocking response
  (async () => {
    let sent = 0;
    let failed = 0;

    for (const phone of recipientPhones) {
      try {
        if (templateName) {
          await sendMetaOutboundMessage({ toPhone: phone, templateName, tenantId });
        } else if (customMessage) {
          await sendMetaOutboundMessage({ toPhone: phone, text: customMessage, tenantId });
        }
        sent++;
      } catch (e) {
        failed++;
        console.warn(`[Broadcast ${broadcast.id}] Failed to dispatch to ${phone}:`, e.message);
      }
      // Modest pause between dispatches to stay well within Meta Cloud API tiers (80 msg/sec)
      await new Promise(r => setTimeout(r, 60));
    }

    await query(`
      UPDATE whatsapp_broadcasts
      SET sent_count = $1, failed_count = $2, status = 'completed', completed_at = CURRENT_TIMESTAMP
      WHERE id = $3
    `, [sent, failed, broadcast.id]);
  })().catch(err => console.error('Broadcast execution error:', err));

  return broadcast;
}

/**
 * List Broadcast Campaigns
 */
export async function listBroadcasts(tenantId = null) {
  await initWhatsAppSchema();
  let sql, params;
  if (tenantId === 'platform') {
    sql = 'SELECT * FROM whatsapp_broadcasts WHERE tenant_id IS NULL ORDER BY created_at DESC LIMIT 50';
    params = [];
  } else if (tenantId && tenantId !== 'all') {
    sql = 'SELECT * FROM whatsapp_broadcasts WHERE tenant_id = $1 ORDER BY created_at DESC LIMIT 50';
    params = [tenantId];
  } else if (tenantId === 'all') {
    sql = 'SELECT * FROM whatsapp_broadcasts ORDER BY created_at DESC LIMIT 50';
    params = [];
  } else {
    sql = 'SELECT * FROM whatsapp_broadcasts WHERE tenant_id IS NULL ORDER BY created_at DESC LIMIT 50';
    params = [];
  }
  const res = await query(sql, params);
  return res.rows;
}

/**
 * =========================================================================
 * 7. WEBSITE WHATSAPP WIDGET & AI CHATBOT KNOWLEDGE BASE ENGINE
 * =========================================================================
 */

/**
 * Get Public Widget Configuration for Tenant
 */
export async function getWidgetConfigForTenant(tenantId) {
  if (!tenantId) return null;

  const tRes = await query(`
    SELECT id, name, slug, settings
    FROM tenants
    WHERE id = $1 OR slug = $1
    LIMIT 1
  `, [tenantId]);

  if (!tRes.rows[0]) return null;

  const tenant = tRes.rows[0];
  const settings = tenant.settings || {};
  const wa = settings.integrations?.whatsapp || {};
  const widget = wa.widget || {};

  return {
    tenantId: tenant.id,
    tenantName: tenant.name,
    enabled: widget.enabled ?? true,
    displayPhone: widget.displayPhone || wa.displayPhone || wa.agentNotifyPhone || '917079737773',
    brandColor: widget.brandColor || '#25D366',
    greeting: widget.greeting || `Hi there! Welcome to ${tenant.name}. How can we assist you with our properties today?`,
    agentName: widget.agentName || 'Property Consultant',
    agentRole: widget.agentRole || 'Sales & Support',
    position: widget.position || 'bottom-right',
    promptChips: (widget.promptChips && widget.promptChips.length > 0)
      ? widget.promptChips
      : [
          'Schedule a Site Visit',
          'Get Price Sheet & Brochure',
          'Floor Plans & Unit Availability',
          'Talk to a Property Advisor'
        ],
    aiChatEnabled: widget.aiChatEnabled ?? true,
    hasCustomAi: Boolean(widget.aiApiKey),
    aiProvider: widget.aiProvider || 'realsalepro',
  };
}

/**
 * Process Visitor Message in Website AI Chatbot trained on Tenant Business Knowledge
 */
export async function generateWidgetChatReply({ tenantId, message, conversationHistory = [] }) {
  if (!tenantId || !message) {
    throw new Error('Tenant ID and message are required');
  }

  const tRes = await query(`
    SELECT id, name, slug, settings
    FROM tenants
    WHERE id = $1 OR slug = $1
    LIMIT 1
  `, [tenantId]);

  if (!tRes.rows[0]) {
    throw new Error('Tenant workspace not found');
  }

  const tenant = tRes.rows[0];
  const settings = tenant.settings || {};
  const wa = settings.integrations?.whatsapp || {};
  const widget = wa.widget || {};
  const kb = widget.knowledgeBase || {};

  // Fetch tenant's active property projects from CRM database
  let projectsListText = 'No specific project listings available at this moment.';
  try {
    const pRes = await query(`
      SELECT name, address, project_type, status, metadata
      FROM projects
      WHERE tenant_id = $1 AND (is_active IS NULL OR is_active = true)
      LIMIT 10
    `, [tenant.id]);

    if (pRes.rows.length > 0) {
      projectsListText = pRes.rows.map(p => {
        const details = [
          `• ${p.name} (${p.project_type || 'Residential'})`,
          p.address ? `Location: ${p.address}` : null,
          p.status ? `Status: ${p.status}` : null,
        ].filter(Boolean).join(' - ');
        return details;
      }).join('\n');
    }
  } catch (err) {
    console.warn('[Widget AI] Could not query projects table:', err.message);
  }

  const businessOverview = kb.businessOverview || `${tenant.name} is a premier real estate development and property advisory firm in India.`;
  const pricingNotes = kb.pricingNotes || 'Competitive market pricing with flexible bank financing and customized payment schedule options.';
  const websiteUrls = kb.websiteUrls || '';
  const faqsText = (Array.isArray(kb.faqList) && kb.faqList.length > 0)
    ? kb.faqList.map(item => `Q: ${item.question}\nA: ${item.answer}`).join('\n\n')
    : 'No additional FAQs specified.';

  // Build real-estate domain prompt
  const systemPrompt = `You are a helpful, professional, polite real estate advisor representing "${tenant.name}" on their official website chat.
Your goal is to answer visitor questions accurately, build trust, explain property features, and gently encourage them to schedule a site visit or provide their phone number for WhatsApp brochure delivery.

=== BUSINESS KNOWLEDGE BASE ===
Company Name: ${tenant.name}
About the Company: ${businessOverview}

=== PROPERTY PROJECTS & INVENTORY ===
${projectsListText}

=== PRICING & PAYMENT PLANS ===
${pricingNotes}

=== FREQUENTLY ASKED QUESTIONS ===
${faqsText}
${websiteUrls ? `Reference Website: ${websiteUrls}` : ''}

=== CHAT GUIDELINES ===
1. Keep replies concise (2-4 sentences max), conversational, and friendly.
2. If the visitor asks about prices, units, or location, answer directly from the knowledge base above.
3. If they ask something outside the knowledge base, politely say our property team will share exact specifics during the call or site visit.
4. Encourage them to share their WhatsApp number so we can instantly send the project brochure, floor plans, and site photos.
5. Never invent false property prices or fabricated amenities.`;

  // Determine which AI Provider to use
  const aiProvider = widget.aiProvider || 'realsalepro';
  const customApiKey = widget.aiApiKey || '';
  const customModel = widget.aiCustomModel || '';

  const messagesPayload = [
    { role: 'system', content: systemPrompt },
    ...conversationHistory.slice(-8).map(m => ({
      role: m.sender === 'user' ? 'user' : 'assistant',
      content: String(m.text || ''),
    })),
    { role: 'user', content: String(message) },
  ];

  let replyText = '';

  try {
    if (aiProvider === 'openai' && customApiKey) {
      const res = await fetch('https://api.openai.com/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${customApiKey}`,
        },
        body: JSON.stringify({
          model: customModel || 'gpt-4o-mini',
          messages: messagesPayload,
          max_tokens: 250,
          temperature: 0.7,
        }),
      });
      const data = await res.json();
      replyText = data.choices?.[0]?.message?.content || '';
    } else if (aiProvider === 'gemini' && customApiKey) {
      const modelName = customModel || 'gemini-1.5-flash';
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${modelName}:generateContent?key=${customApiKey}`;
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: messagesPayload.map(m => ({
            role: m.role === 'assistant' ? 'model' : 'user',
            parts: [{ text: m.content }],
          })),
        }),
      });
      const data = await res.json();
      replyText = data.candidates?.[0]?.content?.parts?.[0]?.text || '';
    } else if (aiProvider === 'deepseek' && customApiKey) {
      const res = await fetch('https://api.deepseek.com/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${customApiKey}`,
        },
        body: JSON.stringify({
          model: customModel || 'deepseek-chat',
          messages: messagesPayload,
          max_tokens: 250,
        }),
      });
      const data = await res.json();
      replyText = data.choices?.[0]?.message?.content || '';
    } else {
      // Use built-in RealSalePro AI Engine (DeepSeek platform token)
      const config = await getWhatsAppConfig();
      const apiKey = config.deepseekApiKey || process.env.DEEPSEEK_API_KEY;

      if (apiKey) {
        const res = await fetch('https://api.deepseek.com/v1/chat/completions', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${apiKey}`,
          },
          body: JSON.stringify({
            model: config.aiModel || 'deepseek-chat',
            messages: messagesPayload,
            max_tokens: 250,
          }),
        });
        const data = await res.json();
        replyText = data.choices?.[0]?.message?.content || '';
      }
    }
  } catch (apiErr) {
    console.error('[Widget AI Chat Engine Error]:', apiErr.message);
  }

  // Fallback if AI provider is unconfigured or failed
  if (!replyText || !replyText.trim()) {
    replyText = `Thank you for reaching out to ${tenant.name}! Our team would be delighted to assist you with floor plans, site visits, and pricing. You can also connect with our property specialist directly on WhatsApp.`;
  }

  // Detect if user provided a phone number in the message for lead capture
  const phoneMatch = message.match(/(?:\+91|91|0)?[6-9]\d{9}/);
  const detectedPhone = phoneMatch ? phoneMatch[0] : null;

  return {
    success: true,
    reply: replyText.trim(),
    detectedPhone,
    tenantName: tenant.name,
    displayPhone: widget.displayPhone || wa.displayPhone || '917079737773',
  };
}

/**
 * Capture Lead from Website WhatsApp Widget
 */
export async function captureWidgetLead({ tenantId, customerName, phone, projectInterest, notes }) {
  if (!tenantId || !phone) {
    throw new Error('Tenant ID and customer phone are required');
  }

  const normalizedPhone = normalizeWhatsAppPhone(phone);

  // Check if lead already exists
  const existing = await query(`
    SELECT id, lead_id FROM leads
    WHERE tenant_id = $1 AND mobile = $2
    LIMIT 1
  `, [tenantId, normalizedPhone]);

  if (existing.rows[0]) {
    return {
      success: true,
      isExisting: true,
      leadId: existing.rows[0].id,
      leadCode: existing.rows[0].lead_id,
    };
  }

  // Insert lead into CRM
  const leadCode = `WIDGET-${Math.floor(100000 + Math.random() * 900000)}`;
  const insertRes = await query(`
    INSERT INTO leads (
      tenant_id, lead_id, customer_name, mobile, lead_source,
      project_name, internal_notes, lead_status, lead_score
    ) VALUES ($1, $2, $3, $4, 'website_widget', $5, $6, 'New', 75)
    RETURNING id, lead_id
  `, [
    tenantId,
    leadCode,
    customerName || 'Website Inquirer',
    normalizedPhone,
    projectInterest || null,
    notes || 'Lead submitted via Website WhatsApp AI Widget',
  ]);

  return {
    success: true,
    isNew: true,
    leadId: insertRes.rows[0].id,
    leadCode: insertRes.rows[0].lead_id,
  };
}


