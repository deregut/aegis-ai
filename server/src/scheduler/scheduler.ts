import { db as realDb } from '../db/client.js';
import { schedules, jobRuns, type Schedule } from '../db/schema.js';
import { and, asc, eq, lt, sql } from 'drizzle-orm';
import { computeNextRun, type CronRule } from './cron.js';
import { logger } from '../lib/logger.js';

export interface TickDeps {
  /** Return schedules that are due to run. */
  listDue: () => Promise<Schedule[]>;
  /** Try to claim a run for a schedule; returns false if already claimed. */
  claimRun: (scheduleId: string, scheduledFor: Date) => Promise<{ leaseToken: string; claimed: boolean }>;
  /** Advance the schedule's nextRunAt. */
  updateNext: (scheduleId: string, next: Date) => Promise<void>;
  /** Mark a run as failed. */
  markFailed: (leaseToken: string) => Promise<void>;
  /** Mark stale running runs as failed. */
  reconcileStale: () => Promise<void>;
}

async function reconcileStaleRuns() {
  await realDb.execute(sql`UPDATE job_runs SET status='failed' WHERE status='running' AND lease_expires_at < now()`);
}

async function claimRun(scheduleId: string, scheduledFor: Date): Promise<{ leaseToken: string; claimed: boolean }> {
  const leaseToken = crypto.randomUUID();
  try {
    await realDb.insert(jobRuns).values({
      scheduleId,
      scheduledFor,
      leaseToken,
      status: 'running',
      leaseExpiresAt: new Date(Date.now() + 2 * 60 * 1000),
    });
    return { leaseToken, claimed: true };
  } catch {
    return { leaseToken, claimed: false };
  }
}

async function updateNext(scheduleId: string, next: Date) {
  await realDb.update(schedules).set({ nextRunAt: next }).where(eq(schedules.id, scheduleId));
}

async function markFailed(leaseToken: string) {
  await realDb.execute(sql`UPDATE job_runs SET status='failed', finished_at=now() WHERE lease_token=${leaseToken}`);
}

async function listDue(): Promise<Schedule[]> {
  const now = new Date();
  return realDb
    .select()
    .from(schedules)
    .where(and(eq(schedules.enabled, true), lt(schedules.nextRunAt, now)))
    .orderBy(asc(schedules.nextRunAt));
}

export const defaultTickDeps: TickDeps = {
  listDue,
  claimRun,
  updateNext,
  markFailed,
  reconcileStale: reconcileStaleRuns,
};

/**
 * Run a single scheduler tick: reconcile stale runs, process every due
 * schedule (claim a lease, emit, advance nextRunAt). This is the unit a
 * platform cron trigger calls serverless (no setInterval needed).
 */
export async function tickSchedules(
  emit: (schedule: Schedule, leaseToken: string) => Promise<void>,
  deps: TickDeps = defaultTickDeps,
): Promise<void> {
  try {
    await deps.reconcileStale();
    const due = await deps.listDue();
    const now = new Date();
    for (const s of due) {
      const { claimed, leaseToken } = await deps.claimRun(s.id, s.nextRunAt!);
      if (!claimed) continue;
      try {
        await emit(s, leaseToken);
      } catch (e) {
        logger.error({ err: e, schedule: s.id }, 'scheduled run failed');
        await deps.markFailed(leaseToken);
      }
      let next: Date;
      try {
        next = computeNextRun(
          {
            kind: s.kind as CronRule['kind'],
            tz: s.tz,
            atTime: s.atTime ?? undefined,
            intervalMinutes: s.intervalMinutes ?? undefined,
            hour: s.hour ?? undefined,
            minute: s.minute,
            weekday: s.weekday ?? undefined,
            cronExpr: s.cronExpr ?? undefined,
          },
          new Date(),
        );
      } catch {
        next = new Date(now.getTime() + 24 * 3600 * 1000);
      }
      await deps.updateNext(s.id, next);
    }
  } catch (e) {
    logger.error({ err: e }, 'scheduler tick error');
  }
}

export function startScheduler(emit: (schedule: Schedule, runId: string) => Promise<void>) {
  const tickMs = 30_000;
  logger.info({ tickMs }, 'scheduler starting');

  const tick = () => tickSchedules(emit);
  const iv = setInterval(tick, tickMs);
  setTimeout(tick, 3000);
  return () => clearInterval(iv);
}
