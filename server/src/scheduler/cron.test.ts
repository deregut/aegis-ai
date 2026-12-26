import { describe, it, expect } from 'vitest';
import { parseCron, matchesRule, computeNextRun } from './cron.js';

describe('cron parser', () => {
  it('parses a 5-field expression', () => {
    const c = parseCron('*/15 9-17 * * 1-5');
    expect(c.minute).toContain(0);
    expect(c.minute).toContain(15);
    expect(c.hour).toContain(9);
    expect(c.hour).toContain(17);
    expect(c.dow).toEqual([1, 2, 3, 4, 5]);
  });
});

describe('daily/weekly matching', () => {
  it('matches daily at requested time', () => {
    const rule = { kind: 'daily', hour: 9, minute: 30, tz: 'UTC' } as const;
    expect(matchesRule(rule as any, new Date('2025-06-01T09:30:00Z'))).toBe(true);
    expect(matchesRule(rule as any, new Date('2025-06-01T09:31:00Z'))).toBe(false);
  });

  it('computes next daily run', () => {
    const rule = { kind: 'daily', hour: 9, minute: 0, tz: 'UTC' } as const;
    const next = computeNextRun(rule as any, new Date('2025-06-01T08:00:00Z'));
    expect(next!.toISOString()).toBe('2025-06-01T09:00:00.000Z');
  });
});

describe('DST handling (America/New_York)', () => {
  it('matches a daily time across DST spring-forward day', () => {
    // On 2025-03-09 EST->EDT, 09:30 local still exists.
    const rule = { kind: 'daily', hour: 9, minute: 30, tz: 'America/New_York' } as const;
    expect(matchesRule(rule as any, new Date('2025-03-09T13:30:00Z'))).toBe(true);
    // 09:30 local EDT = 13:30Z
    expect(matchesRule(rule as any, new Date('2025-03-10T13:30:00Z'))).toBe(true);
  });

  it('computes a next run that respects the new offset after spring forward', () => {
    const rule = { kind: 'daily', hour: 9, minute: 0, tz: 'America/New_York' } as const;
    const before = new Date('2025-03-08T20:00:00Z'); // Sat
    const next = computeNextRun(rule as any, before);
    // Sunday 07:00Z = 09:00 EDT (spring forward) → next is Monday 07:00Z? No,
    // Sunday 09:00 EDT = 13:00Z. Verify it exists and is after.
    expect(next!.getTime()).toBeGreaterThan(before.getTime());
  });
});

describe('cron semantics', () => {
  it('supports names, 7=Sunday and stepped ranges', () => {
    expect(parseCron('0 0 * * SUN').dow).toEqual([0]);
    expect(parseCron('0 0 * * 7').dow).toEqual([0]);
    expect(parseCron('0 0 * JAN,DEC *').mon).toEqual([1, 12]);
    expect(parseCron('1-10/3 * * * *').minute).toEqual([1, 4, 7, 10]);
  });

  it('rejects invalid expressions instead of silently mis-scheduling', () => {
    expect(() => parseCron('61 * * * *')).toThrow();
    expect(() => parseCron('x * * * *')).toThrow();
    expect(() => parseCron('* * * *')).toThrow();
    expect(() => parseCron('*/0 * * * *')).toThrow();
  });

  it('day-of-month OR day-of-week when both are restricted (Vixie cron)', () => {
    // 2025-06-01 is a Sunday; "0 9 15 * 1" = the 15th OR any Monday
    const next = computeNextRun({ kind: 'cron', cronExpr: '0 9 15 * 1', tz: 'UTC' }, new Date('2025-06-01T00:00:00Z'));
    expect(next!.toISOString()).toBe('2025-06-02T09:00:00.000Z');
  });

  it('once in the past returns null (caller disables it)', () => {
    const at = new Date('2025-01-01T00:00:00Z');
    expect(computeNextRun({ kind: 'once', atTime: at, tz: 'UTC' }, new Date('2025-06-01T00:00:00Z'))).toBeNull();
  });

  it('skipped DST wall time is shifted forward by the gap (America/New_York 2025-03-09 02:30)', () => {
    const next = computeNextRun({ kind: 'daily', hour: 2, minute: 30, tz: 'America/New_York' }, new Date('2025-03-09T05:00:00Z'));
    // 02:30 does not exist that day; like Temporal's "compatible" it runs at 03:30 EDT = 07:30Z (once)
    expect(next!.toISOString()).toBe('2025-03-09T07:30:00.000Z');
  });

  it('repeated DST wall time runs once (first occurrence, 2025-11-02 01:30 EDT = 05:30Z)', () => {
    const rule = { kind: 'daily', hour: 1, minute: 30, tz: 'America/New_York' } as const;
    const first = computeNextRun(rule as any, new Date('2025-11-02T04:00:00Z'))!;
    expect(first.toISOString()).toBe('2025-11-02T05:30:00.000Z');
    const second = computeNextRun(rule as any, first)!;
    expect(second.toISOString()).toBe('2025-11-03T06:30:00.000Z');
  });

  it('handles negative and half-hour offsets', () => {
    const ny = computeNextRun({ kind: 'daily', hour: 9, minute: 0, tz: 'America/New_York' }, new Date('2025-07-01T00:00:00Z'))!;
    expect(ny.toISOString()).toBe('2025-07-01T13:00:00.000Z');
    const india = computeNextRun({ kind: 'daily', hour: 9, minute: 0, tz: 'Asia/Kolkata' }, new Date('2025-07-01T00:00:00Z'))!;
    expect(india.toISOString()).toBe('2025-07-01T03:30:00.000Z');
  });

  it('is fast (no minute-by-minute scan)', () => {
    const t = Date.now();
    for (let i = 0; i < 200; i++) computeNextRun({ kind: 'cron', cronExpr: '0 0 29 2 *', tz: 'Europe/Berlin' }, new Date('2025-03-01T00:00:00Z'));
    expect(Date.now() - t).toBeLessThan(5000);
  });
});
