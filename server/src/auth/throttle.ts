import { db } from '../db/client.js';
import { authAttempts } from '../db/schema.js';
import { eq, sql } from 'drizzle-orm';

/**
 * Login throttling stored in Postgres, so it holds across serverless
 * instances and restarts.
 *  - per client IP: 5 failures per 15 min -> locked 15 min
 *  - global:        50 failures per 15 min -> locked 15 min (distributed guessing)
 */
const WINDOW_MS = 15 * 60 * 1000;
const LIMITS: Record<'ip' | 'global', number> = { ip: 5, global: 50 };

export function clientIp(headers: (name: string) => string | undefined): string {
  return (
    headers('cf-connecting-ip') ??
    headers('x-nf-client-connection-ip') ??
    headers('x-real-ip') ??
    headers('x-forwarded-for')?.split(',')[0]?.trim() ??
    'unknown'
  );
}

function keys(ip: string): { key: string; limit: number }[] {
  return [
    { key: `ip:${ip}`, limit: LIMITS.ip },
    { key: 'global', limit: LIMITS.global },
  ];
}

/** Returns seconds to wait if locked, else 0. */
export async function lockedFor(ip: string): Promise<number> {
  const now = Date.now();
  let wait = 0;
  for (const { key } of keys(ip)) {
    const [row] = await db.select().from(authAttempts).where(eq(authAttempts.key, key));
    if (row?.lockedUntil && row.lockedUntil.getTime() > now) {
      wait = Math.max(wait, Math.ceil((row.lockedUntil.getTime() - now) / 1000));
    }
  }
  return wait;
}

export async function recordFailure(ip: string): Promise<void> {
  const windowStart = new Date(Date.now() - WINDOW_MS);
  for (const { key, limit } of keys(ip)) {
    // Atomic upsert: reset the counter when the window has passed.
    await db.execute(sql`
      INSERT INTO auth_attempts (key, failures, window_start)
      VALUES (${key}, 1, now())
      ON CONFLICT (key) DO UPDATE SET
        failures = CASE WHEN auth_attempts.window_start < ${windowStart} THEN 1 ELSE auth_attempts.failures + 1 END,
        window_start = CASE WHEN auth_attempts.window_start < ${windowStart} THEN now() ELSE auth_attempts.window_start END,
        locked_until = CASE
          WHEN (CASE WHEN auth_attempts.window_start < ${windowStart} THEN 1 ELSE auth_attempts.failures + 1 END) >= ${limit}
          THEN now() + interval '15 minutes'
          ELSE auth_attempts.locked_until END`);
  }
}

export async function recordSuccess(ip: string): Promise<void> {
  await db.delete(authAttempts).where(eq(authAttempts.key, `ip:${ip}`));
}
