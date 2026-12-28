import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { csrf } from 'hono/csrf';
import { HTTPException } from 'hono/http-exception';
import { requireAuth } from './auth/middleware.js';
import { publicAuthRoutes, privateAuthRoutes } from './auth/routes.js';
import { env } from './env.js';
import { ping } from './db/client.js';
import { apiRoutes } from './routes/api.js';
import { logger } from './lib/logger.js';
import { safeEqual } from './lib/crypto.js';
import { runBackgroundTick } from './scheduler/runner.js';

// Register all built-in tools (side-effect registration into the registry).
import './tools/web.js';
import './tools/files.js';
import './tools/memory.js';
import './tools/kb.js';
import './tools/skills.js';
import './tools/code.js';
import './tools/misc.js';
import './tools/agent.js';
import './mcp/client.js'; // remote MCP tools provider
import { mcpOAuthCallback } from './mcp/oauth-callback.js';

import { VERSION } from './routes/version.js';
export { VERSION };

/** Paths under /api that never require a session. */
const PUBLIC_PATHS = new Set(['/api/health', '/api/auth/login', '/api/auth/logout', '/api/cron', '/api/mcp/oauth/callback']);

/**
 * Build the Hono app with all API routes. Runtime-agnostic: no Node-only code,
 * so it runs on Node and on edge runtimes (Cloudflare/Vercel/Netlify).
 * Static SPA serving is registered separately by the Node entrypoint.
 */
export function createApp(): Hono {
  const app = new Hono();

  // request id + structured access log
  app.use('*', async (c, next) => {
    const id = c.req.header('x-request-id') ?? crypto.randomUUID();
    c.set('requestId' as never, id as never);
    c.header('x-request-id', id);
    const started = Date.now();
    await next();
    // Log API calls and page loads (skip hashed static assets to keep logs short).
    if (!c.req.path.startsWith('/assets/')) {
      logger.info({ id, method: c.req.method, path: c.req.path, status: c.res.status, ms: Date.now() - started }, 'request');
    }
  });

  app.onError((err, c) => {
    if (err instanceof HTTPException) return err.getResponse();
    const id = c.get('requestId' as never) as string | undefined;
    logger.error({ err, id, path: c.req.path }, 'unhandled error');
    return c.json({ error: 'internal server error', requestId: id }, 500);
  });
  app.notFound((c) => (c.req.path.startsWith('/api') ? c.json({ error: 'not found' }, 404) : c.text('Not Found', 404)));

  if (env.CORS_ORIGIN) {
    app.use('/api/*', cors({ origin: env.CORS_ORIGIN.split(',').map((s) => s.trim()), credentials: true }));
  }
  // Blocks cross-site form posts; JSON requests are additionally protected by
  // SameSite=Strict cookies and CORS preflight.
  // Token-authenticated requests carry no cookies, so CSRF does not apply to them.
  const csrfGuard = csrf({ origin: (origin, c) => new URL(c.req.url).origin === origin || env.CORS_ORIGIN.split(',').map((s) => s.trim()).includes(origin) });
  app.use('/api/*', (c, next) => (c.req.header('authorization')?.startsWith('Bearer ') ? next() : csrfGuard(c, next)));

  app.get('/api/health', async (c) => {
    const dbOk = await ping();
    return c.json({ ok: true, db: dbOk, version: VERSION, time: new Date().toISOString() });
  });

  // Platform cron entry (Vercel Cron, Netlify scheduled function, external
  // schedulers). Disabled unless CRON_SECRET is set.
  const cronHandler = async (c: any) => {
    const expected = env.CRON_SECRET;
    const provided = c.req.header('x-cron-secret') ?? c.req.header('authorization')?.replace(/^Bearer /, '') ?? '';
    if (!expected || !safeEqual(provided, expected)) return c.json({ error: 'unauthorized' }, 401);
    const result = await runBackgroundTick();
    return c.json({ ok: true, ...result });
  };
  app.get('/api/cron', cronHandler);
  app.post('/api/cron', cronHandler);

  app.route('/api/auth', publicAuthRoutes);
  // OAuth redirect back from an MCP server's authorization server (state-checked, no session).
  app.get('/api/mcp/oauth/callback', mcpOAuthCallback);

  // everything else under /api requires a session cookie or an API token
  app.use('/api/*', async (c, next) => (PUBLIC_PATHS.has(c.req.path) ? next() : requireAuth(c, next)));
  app.route('/api/auth', privateAuthRoutes);
  app.route('/api', apiRoutes);

  return app;
}
