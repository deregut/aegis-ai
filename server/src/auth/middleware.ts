import type { MiddlewareHandler } from 'hono';
import { getCookie } from 'hono/cookie';
import { eq } from 'drizzle-orm';
import { SESSION_COOKIE, verifySession } from './session.js';
import { currentSessionVersion, ensureOwner } from './owner.js';
import { db } from '../db/client.js';
import { apiTokens } from '../db/schema.js';
import { sha256Hex } from '../lib/crypto.js';

/**
 * Accepts either the owner's session cookie or `Authorization: Bearer <token>`
 * with an API token created in the UI (for MCP / A2A / automation clients).
 * Sets c.get('ownerId') and c.get('authVia') ('session' | 'token').
 */
export const requireAuth: MiddlewareHandler = async (c, next) => {
  const auth = c.req.header('authorization');
  if (auth?.startsWith('Bearer ')) {
    const token = auth.slice(7).trim();
    if (token) {
      const hash = await sha256Hex(token);
      const [row] = await db.select().from(apiTokens).where(eq(apiTokens.tokenHash, hash));
      if (row) {
        const owner = await ensureOwner();
        // best-effort usage stamp, never blocks the request
        db.update(apiTokens).set({ lastUsedAt: new Date() }).where(eq(apiTokens.id, row.id)).catch(() => {});
        c.set('ownerId' as never, owner.id as never);
        c.set('authVia' as never, 'token' as never);
        return next();
      }
    }
    return c.json({ error: 'unauthorized' }, 401);
  }

  const session = getCookie(c, SESSION_COOKIE);
  const payload = session ? await verifySession(session) : null;
  if (!payload) return c.json({ error: 'unauthorized' }, 401);
  const version = await currentSessionVersion(payload.sub);
  if (version === null || version !== payload.ver) return c.json({ error: 'unauthorized' }, 401);
  c.set('ownerId' as never, payload.sub as never);
  c.set('authVia' as never, 'session' as never);
  return next();
};
