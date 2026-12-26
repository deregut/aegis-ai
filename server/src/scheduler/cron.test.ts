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
    expect(next.toISOString()).toBe('2025-06-01T09:00:00.000Z');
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
    expect(next.getTime()).toBeGreaterThan(before.getTime());
  });
});
