import { Hono } from 'hono';
import { setCookie, deleteCookie } from 'hono/cookie';
import { db } from '../db/client.js';
import { owners } from '../db/schema.js';
import { eq, sql } from 'drizzle-orm';
import { needsRehash, pbkdf2Hash, verifyPbkdf2 } from '../lib/crypto.js';
import { createSession, SESSION_COOKIE, cookieOptions } from './session.js';
import { ensureOwner, invalidateOwnerCache } from './owner.js';
import { clientIp, lockedFor, recordFailure, recordSuccess } from './throttle.js';

/** Routes that must work without a session. */
export const publicAuthRoutes = new Hono();

publicAuthRoutes.post('/login', async (c) => {
  const ip = clientIp((n) => c.req.header(n));
  const wait = await lockedFor(ip);
  if (wait > 0) {
    c.header('Retry-After', String(wait));
    return c.json({ error: 'too many attempts, try again later', retryAfter: wait }, 429);
  }
  const body = await c.req.json<{ password?: unknown }>().catch(() => null);
  const password = typeof body?.password === 'string' ? body.password : '';
  if (!password) return c.json({ error: 'password required' }, 400);
  const owner = await ensureOwner();
  const ok = await verifyPbkdf2(password, owner.salt, owner.passwordHash);
  if (!ok) {
    await recordFailure(ip);
    return c.json({ error: 'invalid credentials' }, 401);
  }
  await recordSuccess(ip);
  if (needsRehash(owner.passwordHash)) {
    // Upgrade older hashes to the current format (also readable on Workers).
    const { hash, salt } = await pbkdf2Hash(password);
    await db.update(owners).set({ passwordHash: hash, salt }).where(eq(owners.id, owner.id));
    invalidateOwnerCache();
  }
  setCookie(c, SESSION_COOKIE, await createSession(owner.id, undefined, owner.sessionVersion), cookieOptions(c.req));
  return c.json({ ok: true });
});

publicAuthRoutes.post('/logout', async (c) => {
  deleteCookie(c, SESSION_COOKIE, { ...cookieOptions(c.req), maxAge: undefined });
  return c.json({ ok: true });
});

/** Routes that require a session (mounted after the auth middleware). */
export const privateAuthRoutes = new Hono();

privateAuthRoutes.get('/me', (c) => {
  const ownerId = c.get('ownerId' as never) as string;
  return c.json({ authed: true, ownerId, via: c.get('authVia' as never) });
});

/** Change the owner password. Invalidates every existing session, then re-issues one. */
privateAuthRoutes.post('/password', async (c) => {
  const body = await c.req.json<{ current?: unknown; next?: unknown }>().catch(() => null);
  const current = typeof body?.current === 'string' ? body.current : '';
  const next = typeof body?.next === 'string' ? body.next : '';
  if (next.length < 12) return c.json({ error: 'new password must be at least 12 characters' }, 400);
  const owner = await ensureOwner();
  if (!(await verifyPbkdf2(current, owner.salt, owner.passwordHash))) {
    await recordFailure(clientIp((n) => c.req.header(n)));
    return c.json({ error: 'current password is wrong' }, 401);
  }
  const { hash, salt } = await pbkdf2Hash(next);
  const [row] = await db
    .update(owners)
    .set({ passwordHash: hash, salt, sessionVersion: sql`${owners.sessionVersion} + 1` })
    .where(eq(owners.id, owner.id))
    .returning();
  invalidateOwnerCache();
  setCookie(c, SESSION_COOKIE, await createSession(owner.id, undefined, row.sessionVersion), cookieOptions(c.req));
  return c.json({ ok: true });
});

/** Revoke every session (including this one). */
privateAuthRoutes.post('/logout-all', async (c) => {
  const ownerId = c.get('ownerId' as never) as string;
  await db.update(owners).set({ sessionVersion: sql`${owners.sessionVersion} + 1` }).where(eq(owners.id, ownerId));
  invalidateOwnerCache();
  deleteCookie(c, SESSION_COOKIE, { ...cookieOptions(c.req), maxAge: undefined });
  return c.json({ ok: true });
});
