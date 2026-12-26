import { Hono } from 'hono';
import { setCookie, deleteCookie } from 'hono/cookie';
import { db } from '../db/client.js';
import { owners, settings } from '../db/schema.js';
import { eq } from 'drizzle-orm';
import { pbkdf2Hash, verifyPbkdf2 } from '../lib/crypto.js';
import { createSession, SESSION_COOKIE, cookieOptions } from './session.js';
import { logger } from '../lib/logger.js';

export const authRoutes = new Hono();

interface KeyPayload {
  password: string;
}

async function ensureOwner() {
  const existing = await db.select().from(owners);
  if (existing.length > 0) return existing[0];
  const { hash, salt } = await pbkdf2Hash(process.env.OWNER_PASSWORD ?? 'change-me-strong-password');
  const [owner] = await db.insert(owners).values({ passwordHash: hash, salt }).returning();
  await db.insert(settings).values({ key: 'onboarded', value: true }).onConflictDoNothing();
  logger.info('owner created on first run');
  return owner;
}

authRoutes.get('/me', async (c) => {
  const ownerId = c.get('ownerId' as never) as string;
  return c.json({ authed: true, ownerId });
});

authRoutes.post('/login', async (c) => {
  const body = await c.req.json<KeyPayload>().catch(() => null);
  const password = body?.password;
  if (!password) {
    c.status(400);
    return c.json({ error: 'password required' });
  }
  const owner = await ensureOwner();
  const ok = await verifyPbkdf2(password, owner.salt, owner.passwordHash);
  if (!ok) {
    c.status(401);
    return c.json({ error: 'invalid credentials' });
  }
  setCookie(c, SESSION_COOKIE, await createSession(owner.id), cookieOptions());
  return c.json({ ok: true });
});

authRoutes.post('/logout', async (c) => {
  deleteCookie(c, SESSION_COOKIE);
  return c.json({ ok: true });
});
