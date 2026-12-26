import { db } from '../db/client.js';
import { owners, settings } from '../db/schema.js';
import { eq, sql } from 'drizzle-orm';
import { env } from '../env.js';
import { pbkdf2Hash } from '../lib/crypto.js';
import { logger } from '../lib/logger.js';

export type Owner = typeof owners.$inferSelect;

/**
 * Return the single owner, creating it from OWNER_PASSWORD on first run.
 * A unique index on ((true)) guarantees concurrent first logins cannot create
 * two owners: the loser's insert is a no-op and it re-reads the winner.
 */
export async function ensureOwner(): Promise<Owner> {
  const [existing] = await db.select().from(owners).limit(1);
  if (existing) return existing;
  const { hash, salt } = await pbkdf2Hash(env.OWNER_PASSWORD);
  await db.execute(sql`INSERT INTO owners (password_hash, salt) VALUES (${hash}, ${salt}) ON CONFLICT DO NOTHING`);
  await db.insert(settings).values({ key: 'onboarded', value: true }).onConflictDoNothing();
  const [owner] = await db.select().from(owners).limit(1);
  logger.info('owner ready');
  return owner;
}

// Small cache so every authenticated request doesn't re-read the owner row.
let cache: { id: string; version: number; at: number } | null = null;
const CACHE_MS = 10_000;

export async function currentSessionVersion(ownerId: string): Promise<number | null> {
  if (cache && cache.id === ownerId && Date.now() - cache.at < CACHE_MS) return cache.version;
  const [o] = await db.select({ id: owners.id, v: owners.sessionVersion }).from(owners).where(eq(owners.id, ownerId));
  if (!o) return null;
  cache = { id: o.id, version: o.v, at: Date.now() };
  return o.v;
}

export function invalidateOwnerCache(): void {
  cache = null;
}
