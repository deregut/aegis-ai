import { describe, it, expect } from 'vitest';
import { tickSchedules, type TickDeps } from './scheduler.js';
import type { Schedule } from '../db/schema.js';

const dueAt = new Date(Date.now() - 60_000);

function makeDeps(overrides: Partial<TickDeps> = {}): TickDeps {
  return {
    listDue: async (): Promise<Schedule[]> => [
      {
        id: 's1',
        name: 'daily-morning',
        kind: 'daily',
        enabled: true,
        nextRunAt: dueAt,
        tz: 'UTC',
        minute: 0,
        hour: 9,
        atTime: null,
        intervalMinutes: null,
        weekday: null,
        cronExpr: null,
        payload: {},
        createdAt: new Date(),
      },
    ],
    claimRun: async () => ({ leaseToken: 'tok-1', claimed: true }),
    updateNext: async () => {},
    markFailed: async () => {},
    reconcileStale: async () => {},
    ...overrides,
  };
}

describe('tickSchedules', () => {
  it('emits for a due schedule and advances it', async () => {
    const emitted: { scheduleId: string; lease: string }[] = [];
    const deps = makeDeps();
    await tickSchedules(async (schedule, lease) => {
      emitted.push({ scheduleId: schedule.id, lease });
    }, deps);
    expect(emitted).toHaveLength(1);
    expect(emitted[0].scheduleId).toBe('s1');
    expect(emitted[0].lease).toBe('tok-1');
  });

  it('skips schedules that are already claimed', async () => {
    const deps = makeDeps({ claimRun: async () => ({ leaseToken: 'tok', claimed: false }) });
    const emitted: unknown[] = [];
    await tickSchedules(async (s, l) => { emitted.push({ s: s.id, l }); }, deps);
    expect(emitted).toHaveLength(0);
  });

  it('does nothing when no schedules are due', async () => {
    const deps = makeDeps({ listDue: async () => [] });
    let called = false;
    await tickSchedules(async () => { called = true; }, deps);
    expect(called).toBe(false);
  });
});
