import { db } from '../db/client.js';
import { usageEvents, spendCaps } from '../db/schema.js';
import { sql } from 'drizzle-orm';

export async function getUsageSummary(opts: { from?: Date; to?: Date } = {}) {
  const from = opts.from ?? new Date(Date.now() - 30 * 24 * 3600 * 1000);
  const to = opts.to ?? new Date();
  const day = await db.execute(
    sql`SELECT day, SUM(prompt_tokens) AS prompt_tokens, SUM(completion_tokens) AS completion_tokens, SUM(cost_usd) AS cost_usd
        FROM usage_events WHERE created_at >= ${from} AND created_at <= ${to} GROUP BY day ORDER BY day DESC`,
  );
  const byModel = await db.execute(
    sql`SELECT model, SUM(cost_usd) AS cost_usd, SUM(prompt_tokens) AS prompt_tokens, SUM(completion_tokens) AS completion_tokens
        FROM usage_events WHERE created_at >= ${from} AND created_at <= ${to} GROUP BY model ORDER BY cost_usd DESC`,
  );
  const total = await db.execute(
    sql`SELECT COALESCE(SUM(prompt_tokens),0) AS prompt_tokens, COALESCE(SUM(completion_tokens),0) AS completion_tokens, COALESCE(SUM(cost_usd),0) AS cost_usd
        FROM usage_events WHERE created_at >= ${from} AND created_at <= ${to}`,
  );
  return {
    total: (total as unknown as any[])[0],
    byDay: day as unknown as any[],
    byModel: byModel as unknown as any[],
  };
}

export async function getSpendCaps() {
  return db.select().from(spendCaps);
}

export async function setSpendCap(scope: string, limitUsd: string, warningPct: number) {
  const existing = await db.select().from(spendCaps).where(sql`scope = ${scope}`);
  if (existing.length) {
    return db.update(spendCaps).set({ limitUsd, warningPct }).where(sql`scope = ${scope}`).returning();
  }
  return db.insert(spendCaps).values({ scope, limitUsd, warningPct }).returning();
}

/** Daily/monthly cap check: return true if over cap. */
export async function isOverCap(): Promise<{ over: boolean; warnings: string[] }> {
  const caps = await db.select().from(spendCaps);
  const warnings: string[] = [];
  const today = new Date().toISOString().slice(0, 10);
  const month = today.slice(0, 7);
  for (const cap of caps) {
    const kind = cap.scope;
    const key = kind === 'daily' ? today : month;
    const res = await db.execute(
      sql`SELECT COALESCE(SUM(cost_usd),0) AS cost FROM usage_events WHERE day LIKE ${key + '%'}`,
    );
    const cost = Number((res as unknown as any[])[0]?.cost ?? 0);
    const limit = Number(cap.limitUsd);
    if (cost >= limit) {
      warnings.push(`${kind} spend cap reached ($${cost.toFixed(2)} >= $${limit.toFixed(2)})`);
    } else if (cost / limit >= (cap.warningPct ?? 80) / 100) {
      warnings.push(`${kind} spend at ${(cost / limit * 100).toFixed(0)}% of cap`);
    }
  }
  return { over: warnings.some((w) => w.includes('reached')), warnings };
}
