import { Hono } from 'hono';
import { getCookie } from 'hono/cookie';
import { SESSION_COOKIE, verifySession } from './session.js';

export const authMiddleware = (app: Hono) => {
  app.use('*', async (c, next) => {
    if (c.req.path.startsWith('/api/auth/login') || c.req.path.startsWith('/api/auth/logout')) {
      return next();
    }
    if (!c.req.path.startsWith('/api')) {
      return next();
    }
    const session = getCookie(c, SESSION_COOKIE);
    const payload = session ? await verifySession(session) : null;
    if (!payload) {
      c.status(401);
      return c.json({ error: 'unauthorized' });
    }
    c.set('ownerId' as never, payload.sub as never);
    return next();
  });
};
