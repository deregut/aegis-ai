import { db as realDb } from '../db/client.js';
import { schedules, jobRuns, type Schedule } from '../db/schema.js';
import { and, asc, eq, lte, sql } from 'drizzle-orm';
import { computeNextRun, type CronRule } from './cron.js';
import { logger } from '../lib/logger.js';
import { isUniqueViolation } from '../lib/sqlutil.js';

export interface TickDeps {
  /** Return schedules that are due to run. */
  listDue: () => Promise<Schedule[]>;
  /** Try to claim a run; claimed=false only when another worker already owns it. */
  claimRun: (scheduleId: string, scheduledFor: Date) => Promise<{ leaseToken: string; claimed: boolean }>;
  /** Advance the schedule (null = no further runs: disable it). */
  updateNext: (scheduleId: string, next: Date | null) => Promise<void>;
  /** Mark a run finished. */
  finishRun: (leaseToken: string, status: 'done' | 'failed', error?: string) => Promise<void>;
  /** Mark stale running runs as failed. */
  reconcileStale: () => Promise<void>;
}

const LEASE_MS = 15 * 60 * 1000;

export function scheduleToRule(s: Schedule): CronRule {
  return {
    kind: s.kind as CronRule['kind'],
    tz: s.tz,
    atTime: s.atTime ?? undefined,
    intervalMinutes: s.intervalMinutes ?? undefined,
    hour: s.hour ?? undefined,
    minute: s.minute,
    weekday: s.weekday ?? undefined,
    cronExpr: s.cronExpr ?? undefined,
  };
}

async function reconcileStaleRuns() {
  await realDb.execute(sql`UPDATE job_runs SET status='failed', finished_at=now() WHERE status='running' AND lease_expires_at < now()`);
}

async function claimRun(scheduleId: string, scheduledFor: Date): Promise<{ leaseToken: string; claimed: boolean }> {
  const leaseToken = crypto.randomUUID();
  try {
    await realDb.insert(jobRuns).values({
      scheduleId,
      scheduledFor,
      leaseToken,
      status: 'running',
      leaseExpiresAt: new Date(Date.now() + LEASE_MS),
    });
    return { leaseToken, claimed: true };
  } catch (err) {
    if (isUniqueViolation(err)) return { leaseToken, claimed: false };
    throw err; // a real DB error must not be mistaken for "already claimed"
  }
}

async function updateNext(scheduleId: string, next: Date | null) {
  if (next) await realDb.update(schedules).set({ nextRunAt: next }).where(eq(schedules.id, scheduleId));
  else await realDb.update(schedules).set({ nextRunAt: null, enabled: false }).where(eq(schedules.id, scheduleId));
}

async function finishRun(leaseToken: string, status: 'done' | 'failed') {
  await realDb.update(jobRuns).set({ status, finishedAt: new Date(), leaseExpiresAt: null }).where(eq(jobRuns.leaseToken, leaseToken));
}

async function listDue(): Promise<Schedule[]> {
  return realDb
    .select()
    .from(schedules)
    .where(and(eq(schedules.enabled, true), lte(schedules.nextRunAt, new Date())))
    .orderBy(asc(schedules.nextRunAt))
    .limit(50);
}

export const defaultTickDeps: TickDeps = {
  listDue,
  claimRun,
  updateNext,
  finishRun,
  reconcileStale: reconcileStaleRuns,
};

/**
 * One scheduler tick: reconcile stale runs, then for every due schedule claim
 * a lease, advance nextRunAt FIRST (so a crash mid-run never re-fires the same
 * slot forever), execute, and record the outcome. This is the unit a platform
 * cron trigger calls; no setInterval needed.
 */
export async function tickSchedules(
  emit: (schedule: Schedule, leaseToken: string) => Promise<void>,
  deps: TickDeps = defaultTickDeps,
): Promise<{ ran: number; failed: number }> {
  let ran = 0;
  let failed = 0;
  try {
    await deps.reconcileStale();
    const due = await deps.listDue();
    for (const s of due) {
      if (!s.nextRunAt) continue;
      const { claimed, leaseToken } = await deps.claimRun(s.id, s.nextRunAt);
      if (!claimed) continue;
      let next: Date | null;
      try {
        next = computeNextRun(scheduleToRule(s), new Date());
      } catch (e) {
        logger.error({ err: e, schedule: s.id }, 'invalid schedule rule; disabling');
        next = null;
      }
      await deps.updateNext(s.id, next);
      try {
        await emit(s, leaseToken);
        await deps.finishRun(leaseToken, 'done');
        ran++;
      } catch (e) {
        logger.error({ err: e, schedule: s.id }, 'scheduled run failed');
        await deps.finishRun(leaseToken, 'failed', (e as Error).message);
        failed++;
      }
    }
  } catch (e) {
    logger.error({ err: e }, 'scheduler tick error');
  }
  return { ran, failed };
}

/** Node self-hosted: an in-process loop. Serverless platforms call the tick via cron instead. */
export function startScheduler(tick: () => Promise<unknown>, tickMs = 30_000) {
  logger.info({ tickMs }, 'scheduler starting');
  let running = false;
  const guarded = async () => {
    if (running) return; // never overlap ticks
    running = true;
    try {
      await tick();
    } finally {
      running = false;
    }
  };
  const iv = setInterval(guarded, tickMs);
  const first = setTimeout(guarded, 3000);
  return () => {
    clearInterval(iv);
    clearTimeout(first);
  };
}
