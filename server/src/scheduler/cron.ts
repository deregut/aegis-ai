/**
 * DST-aware schedule computation. No dependencies; uses Intl for IANA tz data.
 *
 * Supported rules: once (exact instant), interval (minutes), daily
 * (hour:minute), weekly (weekday at hour:minute) and standard 5-field cron
 * `min hour dom mon dow` with lists, ranges, steps (`1-10/2`, `*\/15`),
 * names (`MON`, `JAN`) and `7` = Sunday. Like Vixie cron, when both
 * day-of-month and day-of-week are restricted a day matches if EITHER matches.
 *
 * DST semantics (local wall-clock schedules):
 *  - a wall time skipped by spring-forward is shifted forward by the gap length
 *    (02:30 → 03:30, like Temporal's "compatible" disambiguation);
 *  - a wall time repeated by fall-back runs once (the first occurrence).
 */
export interface CronRule {
  kind: 'once' | 'interval' | 'daily' | 'weekly' | 'cron';
  atTime?: Date; // once
  intervalMinutes?: number;
  hour?: number;
  minute?: number;
  weekday?: number; // 0-6, 0 = Sunday
  cronExpr?: string;
  tz: string;
}

export interface ParsedCron {
  minute: number[];
  hour: number[];
  dom: number[];
  mon: number[];
  dow: number[];
  domRestricted: boolean;
  dowRestricted: boolean;
}

interface LocalParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  weekday: number;
}

const DOW: Record<string, number> = { SUN: 0, MON: 1, TUE: 2, WED: 3, THU: 4, FRI: 5, SAT: 6 };
const MON: Record<string, number> = { JAN: 1, FEB: 2, MAR: 3, APR: 4, MAY: 5, JUN: 6, JUL: 7, AUG: 8, SEP: 9, OCT: 10, NOV: 11, DEC: 12 };

// ── time zone helpers (formatter cached per zone: creating one is expensive) ──
const formatters = new Map<string, Intl.DateTimeFormat>();
function formatter(tz: string): Intl.DateTimeFormat {
  let f = formatters.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric',
      weekday: 'short',
    });
    formatters.set(tz, f);
  }
  return f;
}

export function assertValidTz(tz: string): void {
  try {
    formatter(tz);
  } catch {
    throw new Error(`invalid time zone: ${tz}`);
  }
}

function toLocalParts(date: Date, tz: string): LocalParts & { second: number } {
  const parts = formatter(tz).formatToParts(date);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '0';
  const hour = Number(get('hour'));
  return {
    year: Number(get('year')),
    month: Number(get('month')),
    day: Number(get('day')),
    hour: hour === 24 ? 0 : hour,
    minute: Number(get('minute')),
    second: Number(get('second')),
    weekday: DOW[get('weekday').toUpperCase().slice(0, 3)] ?? 0,
  };
}

/** UTC offset (ms) of `tz` at the given instant. */
function offsetAt(instant: number, tz: string): number {
  const p = toLocalParts(new Date(instant), tz);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return asUtc - Math.floor(instant / 1000) * 1000;
}

/**
 * The UTC instant for a local wall time. For a wall time that doesn't exist
 * (DST gap) it is shifted forward by the gap length; for an ambiguous one
 * (DST overlap) returns the earlier instant.
 */
export function zonedTimeToUtc(year: number, month: number, day: number, hour: number, minute: number, tz: string): Date {
  const guess = Date.UTC(year, month - 1, day, hour, minute);
  const o1 = offsetAt(guess - 12 * 3600_000, tz); // offset well before
  const o2 = offsetAt(guess + 12 * 3600_000, tz); // offset well after
  const c1 = guess - o1;
  const c2 = guess - o2;
  const matches = (t: number) => {
    const p = toLocalParts(new Date(t), tz);
    return p.year === year && p.month === month && p.day === day && p.hour === hour && p.minute === minute;
  };
  const candidates = [c1, c2].filter(matches).sort((a, b) => a - b);
  if (candidates.length) return new Date(candidates[0]);
  // Gap: the wall time was skipped; shift forward by the gap length.
  return new Date(Math.max(c1, c2));
}

// ── cron parsing ─────────────────────────────────────────────────────────────
function parseField(field: string, min: number, max: number, names?: Record<string, number>, isDow = false): number[] {
  const out = new Set<number>();
  const val = (s: string): number => {
    const up = s.toUpperCase();
    const v = names && up in names ? names[up] : Number(s);
    if (!Number.isInteger(v)) throw new Error(`invalid cron value "${s}"`);
    const norm = isDow && v === 7 ? 0 : v;
    if (norm < min || norm > max) throw new Error(`cron value ${s} out of range ${min}-${max}`);
    return norm;
  };
  for (const part of field.split(',')) {
    if (!part) throw new Error('empty cron list item');
    const [rangePart, stepStr] = part.split('/');
    const step = stepStr === undefined ? 1 : Number(stepStr);
    if (!Number.isInteger(step) || step < 1) throw new Error(`invalid cron step "${part}"`);
    let lo: number;
    let hi: number;
    if (rangePart === '*') {
      lo = min;
      hi = max;
    } else if (rangePart.includes('-')) {
      const [a, b] = rangePart.split('-');
      lo = val(a);
      hi = isDow && b === '7' ? 7 : val(b);
      if (hi < lo) throw new Error(`invalid cron range "${rangePart}"`);
    } else {
      lo = val(rangePart);
      hi = stepStr === undefined ? lo : max;
    }
    for (let v = lo; v <= hi; v += step) out.add(isDow && v === 7 ? 0 : v);
  }
  return [...out].sort((a, b) => a - b);
}

export function parseCron(expr: string): ParsedCron {
  const fields = expr.trim().split(/\s+/);
  if (fields.length !== 5) throw new Error('cron must have 5 fields (min hour dom mon dow)');
  return {
    minute: parseField(fields[0], 0, 59),
    hour: parseField(fields[1], 0, 23),
    dom: parseField(fields[2], 1, 31),
    mon: parseField(fields[3], 1, 12, MON),
    dow: parseField(fields[4], 0, 6, DOW, true),
    domRestricted: fields[2] !== '*',
    dowRestricted: fields[4] !== '*',
  };
}

function ruleToCron(rule: CronRule): ParsedCron {
  const m = rule.minute ?? 0;
  const h = rule.hour ?? 0;
  if (!Number.isInteger(m) || m < 0 || m > 59) throw new Error('minute must be 0-59');
  if (!Number.isInteger(h) || h < 0 || h > 23) throw new Error('hour must be 0-23');
  if (rule.kind === 'daily') return parseCron(`${m} ${h} * * *`);
  if (rule.kind === 'weekly') {
    const wd = rule.weekday ?? 0;
    if (!Number.isInteger(wd) || wd < 0 || wd > 6) throw new Error('weekday must be 0-6');
    return parseCron(`${m} ${h} * * ${wd}`);
  }
  if (rule.kind === 'cron') {
    if (!rule.cronExpr) throw new Error('cronExpr required');
    return parseCron(rule.cronExpr);
  }
  throw new Error(`rule kind ${rule.kind} has no cron form`);
}

function dayMatches(c: ParsedCron, day: number, month: number, weekday: number): boolean {
  if (!c.mon.includes(month)) return false;
  const domOk = c.dom.includes(day);
  const dowOk = c.dow.includes(weekday);
  if (c.domRestricted && c.dowRestricted) return domOk || dowOk;
  return domOk && dowOk;
}

/** Does the instant (truncated to the minute) match the rule in its zone? */
export function matchesRule(rule: CronRule, date: Date): boolean {
  if (rule.kind === 'once' || rule.kind === 'interval') return false;
  const c = ruleToCron(rule);
  const p = toLocalParts(date, rule.tz);
  return c.minute.includes(p.minute) && c.hour.includes(p.hour) && dayMatches(c, p.day, p.month, p.weekday);
}

/**
 * Next run strictly after `from`. Returns null for a `once` rule whose time
 * has passed (it should be disabled, not re-run).
 */
export function computeNextRun(rule: CronRule, from: Date): Date | null {
  assertValidTz(rule.tz);
  if (rule.kind === 'once') {
    if (!rule.atTime || Number.isNaN(rule.atTime.getTime())) throw new Error('atTime required for once');
    return rule.atTime.getTime() > from.getTime() ? rule.atTime : null;
  }
  if (rule.kind === 'interval') {
    const minutes = rule.intervalMinutes ?? 60;
    if (!Number.isFinite(minutes) || minutes < 1) throw new Error('intervalMinutes must be >= 1');
    const step = minutes * 60_000;
    return new Date(Math.floor(from.getTime() / step) * step + step);
  }
  const c = ruleToCron(rule);
  // Walk local calendar days (up to ~5 years, enough for Feb 29), and within a
  // matching day the allowed hours/minutes in order.
  const start = toLocalParts(from, rule.tz);
  let y = start.year;
  let mo = start.month;
  let d = start.day;
  for (let i = 0; i < 366 * 5 + 2; i++) {
    const weekday = new Date(Date.UTC(y, mo - 1, d)).getUTCDay();
    if (dayMatches(c, d, mo, weekday)) {
      for (const h of c.hour) {
        for (const m of c.minute) {
          const t = zonedTimeToUtc(y, mo, d, h, m, rule.tz);
          if (t.getTime() > from.getTime()) return t;
        }
      }
    }
    const next = new Date(Date.UTC(y, mo - 1, d + 1));
    y = next.getUTCFullYear();
    mo = next.getUTCMonth() + 1;
    d = next.getUTCDate();
  }
  throw new Error('schedule never fires (no matching date within 5 years)');
}

/** Validate a rule without computing far ahead (throws a readable error). */
export function validateRule(rule: CronRule): void {
  assertValidTz(rule.tz);
  if (rule.kind === 'once' || rule.kind === 'interval') {
    computeNextRun(rule, new Date(0));
    return;
  }
  ruleToCron(rule);
}

export { toLocalParts };
