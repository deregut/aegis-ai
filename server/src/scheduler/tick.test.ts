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
    finishRun: async () => {},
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

  it('advances nextRunAt BEFORE running, and records done', async () => {
    const order: string[] = [];
    const deps = makeDeps({
      updateNext: async () => { order.push('advance'); },
      finishRun: async (_l, status) => { order.push(status); },
    });
    await tickSchedules(async () => { order.push('run'); }, deps);
    expect(order).toEqual(['advance', 'run', 'done']);
  });

  it('records failed when the run throws (and still advanced)', async () => {
    const order: string[] = [];
    const deps = makeDeps({
      updateNext: async () => { order.push('advance'); },
      finishRun: async (_l, status) => { order.push(status); },
    });
    const r = await tickSchedules(async () => { throw new Error('boom'); }, deps);
    expect(order).toEqual(['advance', 'failed']);
    expect(r.failed).toBe(1);
  });

  it('disables a once schedule after it ran (next = null), so it never repeats', async () => {
    let next: Date | null | undefined;
    const deps = makeDeps({
      listDue: async () => [
        { id: 'o1', name: 'once', kind: 'once', enabled: true, nextRunAt: dueAt, tz: 'UTC', minute: 0, hour: null, atTime: dueAt, intervalMinutes: null, weekday: null, cronExpr: null, payload: {}, createdAt: new Date() },
      ],
      updateNext: async (_id, n) => { next = n; },
    });
    await tickSchedules(async () => {}, deps);
    expect(next).toBeNull();
  });
});
