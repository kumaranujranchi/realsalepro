import express from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
import authRoutes from './routes/auth.js';
import tenantRoutes, { registerTenantHandler } from './routes/tenants.js';
import profileRoutes from './routes/profiles.js';
import leadRoutes from './routes/leads.js';
import saleRoutes from './routes/sales.js';
import projectRoutes from './routes/projects.js';
import siteVisitRoutes from './routes/site_visits.js';
import reportRoutes from './routes/reports.js';
import targetRoutes from './routes/targets.js';
import miscRoutes from './routes/misc.js';
import subscriptionRoutes from './routes/subscriptions.js';
import webhookRoutes from './routes/webhooks.js';
import systemRoutes from './routes/system.js';
import capiRoutes from './routes/capi.js';
import metaRoutes from './routes/meta.js';
import whatsappRoutes from './routes/whatsapp.js';
import devRoutes, { isDevRoleSwitchEnabled } from './routes/dev.js';
import aiRoutes from './routes/ai.js';
import consentRoutes from './routes/consent.js';
import { assertJwtSecret, enforceTenantScope, requireAuth } from './middleware/auth.js';
import { pool } from './db/index.js';
import { validateEnv } from './config/env.js';

import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

dotenv.config({ path: path.resolve(__dirname, '../.env') });
dotenv.config({ path: path.resolve(process.cwd(), '.env') });
dotenv.config({ path: path.resolve(process.cwd(), 'server/.env') });

// Fail fast: without JWT_SECRET, production tokens would be signed with a secret that is public in this repo.
assertJwtSecret();
validateEnv();

const app = express();
const PORT = process.env.PORT || 5001;

// Behind nginx (Lightsail), so req.ip must come from X-Forwarded-For for
// per-client rate limiting to work.
app.set('trust proxy', 1);

// Middlewares
app.use(cors({
  origin: '*', // Allow frontend domain (CloudFront / S3 / localhost)
  methods: ['GET', 'POST', 'PATCH', 'PUT', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization']
}));
app.use(express.json({
  limit: '10mb',
  // Keep the exact bytes for webhook routes so their HMAC signatures can be verified.
  verify: (req, res, buf) => {
    if (req.originalUrl && req.originalUrl.includes('/webhook')) req.rawBody = buf;
  },
}));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));

// Health Check endpoint (Crucial for AWS ALB / App Runner / ECS health monitoring)
app.get('/health', async (req, res) => {
  try {
    await pool.query('SELECT 1');
    res.status(200).json({ status: 'healthy', database: 'connected', timestamp: new Date() });
  } catch (err) {
    res.status(503).json({ status: 'unhealthy', error: err.message });
  }
});

// API Routes

// Public lead-capture webhooks (ported portals cannot send bearer tokens)
// Mounted at both /api and / so external portals calling /api/v1/... or /v1/... both succeed
app.use('/api', webhookRoutes);
app.use('/', webhookRoutes);

// Login / forgot-password / reset-password stay public; the router guards
// the rest (/profile, /promote) itself.
app.use('/api/auth', authRoutes);

// Public company registration (creates tenant and admin profile)
app.post('/api/tenants/register', registerTenantHandler);

// Public WhatsApp Webhook & OTP router (internal admin routes guard themselves with requireAuth)
app.use('/api/whatsapp', whatsappRoutes);

// LOCAL-ONLY dev role switcher ("log in as" any user for testing).
// Mounted only when ENABLE_DEV_ROLE_SWITCH=true and NODE_ENV !== production;
// the router additionally rejects anything not sent directly from localhost.
if (isDevRoleSwitchEnabled()) {
  app.use('/api/dev', devRoutes);
  console.warn('🧪 Dev role switcher enabled at /api/dev (localhost only). Never enable this in production.');
}

// Public DPDP Act (India) Consent & Preferences Logging API
app.use('/api/v1/consent', consentRoutes);
app.use('/api/consent', consentRoutes);

// File Upload & Storage resolver (Public upload endpoint for avatars, receipts, and brand assets)
app.post('/api/files/upload', (req, res) => {
  try {
    const fileData = req.body?.file || req.body?.data || req.body?.image;
    const storageId = `file_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;
    const url = fileData || `/api/files/${storageId}`;
    return res.json({ storageId, url });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

app.get('/api/files/:id', (req, res) => {
  const { id } = req.params;
  if (id && (id.startsWith('http://') || id.startsWith('https://') || id.startsWith('data:'))) {
    return res.redirect(id);
  }
  return res.json({ url: id });
});

// Everything below requires a valid session token, and tenant-scoped
// requests are pinned to the caller's own tenant.
app.use('/api', requireAuth, enforceTenantScope);

app.use('/api/tenants', tenantRoutes);
app.use('/api/profiles', profileRoutes);
app.use('/api/leads', leadRoutes);
app.use('/api/sales', saleRoutes);
app.use('/api/projects', projectRoutes);
app.use('/api/site-visits', siteVisitRoutes);
app.use('/api/reports', reportRoutes);
app.use('/api/targets', targetRoutes);
app.use('/api/misc', miscRoutes);
app.use('/api/subscriptions', subscriptionRoutes);
app.use('/api/system', systemRoutes);
app.use('/api/capi', capiRoutes);
app.use('/api/meta', metaRoutes);
app.use('/api/ai', aiRoutes);

// Global Error Handler
app.use((err, req, res, next) => {
  console.error('Unhandled Server Error:', err);
  res.status(500).json({ error: 'Internal Server Error', message: err.message });
});

app.listen(PORT, async () => {
  console.log(`🚀 RealSalePro API Server running on port ${PORT}`);
  console.log(`📡 Health check available at http://localhost:${PORT}/health`);
  try {
    await pool.query(`UPDATE profiles SET role = 'super_admin' WHERE LOWER(email) = 'kumaranujranchi@gmail.com' AND role = 'platform_admin'`);
  } catch (err) {
    console.error('Initial profile role check error:', err.message);
  }

  // Initialize In-House WhatsApp Hub Schema
  try {
    const { initWhatsAppSchema } = await import('./services/whatsappHubService.js');
    await initWhatsAppSchema();
    console.log('✔ RealSalePro In-House WhatsApp Cloud Engine & Schema initialized');
  } catch (err) {
    console.error('WhatsApp schema initialization error:', err.message);
  }

  // Initialize DPDP Act (India) Consent Audit Ledger & Schema
  try {
    const { initConsentSchema } = await import('./services/consentService.js');
    await initConsentSchema();
  } catch (err) {
    console.error('DPDP Consent schema initialization error:', err.message);
  }

  // Initialize Inactivity Schema & Automated 30-Day Inactivity Scheduler
  try {
    const { initInactivitySchema, checkAndProcessInactivity } = await import('./services/inactivityService.js');
    await initInactivitySchema();
    
    // Initial run 15 seconds after server startup
    setTimeout(async () => {
      try {
        await checkAndProcessInactivity();
      } catch (cronErr) {
        console.error('Initial inactivity check error:', cronErr.message);
      }
    }, 15000);

    // Run every 6 hours automatically
    const INACTIVITY_INTERVAL = 6 * 60 * 60 * 1000;
    setInterval(async () => {
      try {
        await checkAndProcessInactivity();
      } catch (cronErr) {
        console.error('Scheduled inactivity check error:', cronErr.message);
      }
    }, INACTIVITY_INTERVAL);

    console.log('⏰ RealSalePro Automated 30-Day Inactivity Scheduler active (runs every 6 hours)');
  } catch (err) {
    console.error('Inactivity scheduler initialization error:', err.message);
  }
});
