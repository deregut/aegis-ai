import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { authMiddleware } from './auth/middleware.js';
import { authRoutes } from './auth/routes.js';
import { env } from './env.js';
import { ping } from './db/client.js';
import { apiRoutes } from './routes/api.js';

/**
 * Build the Hono app with all API routes. This is runtime-agnostic and
 * imports no Node-only code, so it runs on Node and on edge runtimes
 * (Cloudflare/Vercel/Netlify).
 *
 * Static SPA serving is NOT registered here. The Node entrypoint (index.ts)
 * calls registerSpa(app) from ./static.js; serverless platforms handle static
 * assets themselves and never import ./static.js.
 */
export function createApp(): Hono {
  const app = new Hono();

  if (env.CORS_ORIGIN) {
    app.use('/api/*', cors({ origin: env.CORS_ORIGIN.split(',').map((s) => s.trim()), credentials: true }));
  }

  // health is public
  app.get('/api/health', async (c) => {
    const dbOk = await ping();
    return c.json({ ok: true, db: dbOk, version: '1.0.0', time: new Date().toISOString() });
  });

  // auth endpoints (login/logout are public; /me requires session)
  app.route('/api/auth', authRoutes);
  app.route('/api', authRoutes);

  // everything else requires session
  authMiddleware(app);
  app.route('/api', apiRoutes);

  return app;
}
