/**
 * CORS policy (SECURITY.md, Phase 4).
 *
 * - App routes accept browser requests only from the app's own origins: the website, and the Android app
 *   (Capacitor serves it from https://localhost) plus CORS_ALLOWED_ORIGINS.
 * - Routes that tenants embed on their own websites (WhatsApp widget, website lead forms, DPDP consent)
 *   stay open to any origin. They take no session token.
 * - Requests without an Origin header (server-to-server, curl, native code) are not affected by CORS.
 *
 * CORS_MODE=report (default): disallowed origins are still allowed, and logged once per origin, so a
 *                             missed origin shows up in the logs before anything breaks.
 * CORS_MODE=enforce:          disallowed origins get no CORS headers, so the browser blocks the response.
 *
 * Auth uses a bearer token, not cookies, so CORS is defence in depth here: it stops other websites
 * from reading API responses with a token they obtained some other way, and limits what scripts on
 * other origins can probe.
 */
import cors from 'cors';

const DEFAULT_ORIGINS = [
  'https://realsalepro.com',
  'https://www.realsalepro.com',
  'https://localhost', // Capacitor Android (androidScheme: https)
  'capacitor://localhost', // Capacitor iOS
];

const DEV_ORIGIN = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/;

// Mounted paths that are embedded on tenants' own websites.
const PUBLIC_PATH_PREFIXES = [
  '/api/whatsapp/widget', // widget.js, widget/config, widget/chat, widget/lead
  '/api/v1/inbound-leads',
  '/api/inbound-leads',
  '/api/google-webhook',
  '/api/v1/consent',
  '/api/consent',
];

const METHODS = ['GET', 'POST', 'PATCH', 'PUT', 'DELETE', 'OPTIONS'];
const ALLOWED_HEADERS = ['Content-Type', 'Authorization'];

export function allowedOrigins() {
  const extra = String(process.env.CORS_ALLOWED_ORIGINS || '')
    .split(',')
    .map((o) => o.trim().replace(/\/$/, ''))
    .filter(Boolean);
  return new Set([...DEFAULT_ORIGINS, ...extra]);
}

export function isPublicCorsPath(path) {
  return PUBLIC_PATH_PREFIXES.some((p) => path === p || path.startsWith(`${p}/`) || path.startsWith(`${p}.`) || path.startsWith(`${p}?`));
}

export function isAllowedAppOrigin(origin) {
  if (allowedOrigins().has(origin)) return true;
  return process.env.NODE_ENV !== 'production' && DEV_ORIGIN.test(origin);
}

const reported = new Set();

export function corsMiddleware() {
  const enforce = String(process.env.CORS_MODE || 'report').toLowerCase() === 'enforce';
  const open = cors({ origin: '*', methods: METHODS, allowedHeaders: ALLOWED_HEADERS, maxAge: 600 });
  const app = cors({ origin: true, methods: METHODS, allowedHeaders: ALLOWED_HEADERS, maxAge: 600 });

  return (req, res, next) => {
    const origin = req.headers.origin;
    if (!origin || isPublicCorsPath(req.path)) return open(req, res, next);
    if (isAllowedAppOrigin(origin)) return app(req, res, next);

    if (!reported.has(origin) && reported.size < 500) {
      reported.add(origin);
      console.warn(`[CORS] ${enforce ? 'Blocked' : 'Would block (CORS_MODE=report)'} origin ${JSON.stringify(origin).slice(0, 120)} on ${req.method} ${req.path}`);
    }
    if (!enforce) return app(req, res, next);
    // No CORS headers: the browser refuses to expose the response. Preflights end here.
    if (req.method === 'OPTIONS') return res.sendStatus(204);
    return next();
  };
}
