/**
 * DST-aware cron/time-zone parser. No dependencies.
 * Supports:
 *   exact date (once), interval minutes, daily (hour:minute), weekly
 *   (weekday at hour:minute), and standard 5-field cron: min hour dom mon dow
 */
export interface CronRule {
  kind: 'once' | 'interval' | 'daily' | 'weekly' | 'cron';
  atTime?: Date;          // once
  intervalMinutes?: number;
  hour?: number;
  minute?: number;
  weekday?: number;        // 0-6, 0 = Sunday
  cronExpr?: string;
  tz: string;
}

function pad2(n: number): string {
  return n.toString().padStart(2, '0');
}

function toLocalParts(date: Date, tz: string): { year: number; month: number; day: number; hour: number; minute: number; weekday: number } {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
    weekday: 'short',
    hour12: false,
  }).formatToParts(date);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '0';
  const hour = Number(get('hour'));
  const dayOfWeekMap: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  return {
    year: Number(get('year')),
    month: Number(get('month')),
    day: Number(get('day')),
    hour: hour === 24 ? 0 : hour,
    minute: Number(get('minute')),
    weekday: dayOfWeekMap[get('weekday')] ?? 0,
  };
}

function zonedDate(year: number, month: number, day: number, hour: number, minute: number, tz: string): Date {
  // Construct by formatting back: use the offset at that wall time by finding
  // the UTC instant that renders to the desired wall time.
  const offset = getOffsetAtWallTime(year, month, day, hour, minute, tz);
  return new Date(Date.UTC(year, month - 1, day, hour - offset.hours, minute - offset.minutes));
}

function getOffsetAtWallTime(year: number, month: number, day: number, hour: number, minute: number, tz: string): { hours: number; minutes: number } {
  // Get offset at a midpoint nearby: iterate to converge.
  const probe = new Date(`${year}-${pad2(month)}-${pad2(day)}T${pad2(hour)}:${pad2(minute)}:00`);
  const asZoned = new Intl.DateTimeFormat('en-US', { timeZone: tz, hour12: false, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }).formatToParts(probe);
  const get = (t: string) => Number(asZoned.find((p) => p.type === t)?.value ?? '0');
  const localAsUTC = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour') % 24, get('minute'), get('second'));
  const diffMs = localAsUTC - probe.getTime();
  const diffMin = Math.round(diffMs / 60000);
  return { hours: Math.floor(diffMin / 60), minutes: Math.abs(diffMin % 60) };
}

function parseCron(expr: string): { minute: number[]; hour: number[]; dom: number[]; mon: number[]; dow: number[] } {
  const fields = expr.trim().split(/\s+/);
  if (fields.length !== 5) throw new Error('cron must have 5 fields (min hour dom mon dow)');
  const parseField = (f: string, max: number): number[] => {
    const out: number[] = [];
    for (const part of f.split(',')) {
      if (part === '*') { for (let i = 0; i <= max; i++) out.push(i); continue; }
      if (part.includes('/')) {
        const [base, stepStr] = part.split('/');
        const step = Number(stepStr);
        const lo = base === '*' ? 0 : Number(base);
        for (let v = lo; v <= max; v += step) out.push(v);
        continue;
      }
      if (part.includes('-')) {
        const [a, b] = part.split('-').map(Number);
        for (let v = a; v <= b; v++) out.push(v);
        continue;
      }
      out.push(Number(part));
    }
    return [...new Set(out)];
  };
  return {
    minute: parseField(fields[0], 59),
    hour: parseField(fields[1], 23),
    dom: parseField(fields[2], 31),
    mon: parseField(fields[3], 12),
    dow: parseField(fields[4], 6),
  };
}

export function matchesRule(rule: CronRule, date: Date): boolean {
  const p = toLocalParts(date, rule.tz);
  const h = p.hour, m = p.minute;
  switch (rule.kind) {
    case 'daily':
      return m === (rule.minute ?? 0) && h === (rule.hour ?? 0);
    case 'weekly':
      return p.weekday === (rule.weekday ?? 0) && m === (rule.minute ?? 0) && h === (rule.hour ?? 0);
    case 'cron': {
      const c = parseCron(rule.cronExpr!);
      return c.minute.includes(m) && c.hour.includes(h) && c.dom.includes(p.day) && c.mon.includes(p.month) && (c.dow.includes(p.weekday));
    }
    default:
      return false;
  }
}

export function computeNextRun(rule: CronRule, from: Date, lookbackMs = 24 * 3600 * 1000): Date {
  if (rule.kind === 'once' && rule.atTime) {
    return rule.atTime > from ? rule.atTime : from;
  }
  if (rule.kind === 'interval') {
    const step = (rule.intervalMinutes ?? 60) * 60 * 1000;
    return new Date(Math.ceil((from.getTime() + 1) / step) * step);
  }
  // for daily/weekly/cron, scan forward up to a large window
  const windowMs = lookbackMs * 60; // scan up to 60 days
  const end = from.getTime() + windowMs;
  for (let t = Math.floor(from.getTime() / 60000) * 60000 + 60000; t <= end; t += 60000) {
    const d = new Date(t);
    if (matchesRule(rule, d)) return d;
  }
  throw new Error('could not compute next run in window');
}

export { toLocalParts, parseCron };
