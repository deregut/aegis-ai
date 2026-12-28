import { db } from '../db/client.js';
import { usageEvents, spendCaps } from '../db/schema.js';
import { sql } from 'drizzle-orm';
import { rowsOf } from '../lib/sqlutil.js';
import { logger } from '../lib/logger.js';
import { getSetting } from '../settings/store.js';

/** USD per token. Overridable from the UI via the `model_prices` setting: { "<model>": { "in": n, "out": n } } (per 1M tokens). */
const DEFAULT_PRICES: Record<string, { in: number; out: number }> = {
  'gpt-5.1': { in: 1.25e-6, out: 10e-6 },
  'gpt-5': { in: 1.25e-6, out: 10e-6 },
  'gpt-5-mini': { in: 0.25e-6, out: 2e-6 },
  'gpt-4.1': { in: 2e-6, out: 8e-6 },
  'gpt-4o': { in: 2.5e-6, out: 10e-6 },
  'gpt-4o-mini': { in: 0.15e-6, out: 0.6e-6 },
  'claude-opus-4.5': { in: 5e-6, out: 25e-6 },
  'claude-opus-4-5': { in: 5e-6, out: 25e-6 },
  'claude-sonnet-4.5': { in: 3e-6, out: 15e-6 },
  'claude-sonnet-4-5': { in: 3e-6, out: 15e-6 },
  'claude-haiku-4.5': { in: 1e-6, out: 5e-6 },
  'claude-haiku-4-5': { in: 1e-6, out: 5e-6 },
  'claude-sonnet-4-20250514': { in: 3e-6, out: 15e-6 },
  'gemini-3-pro-preview': { in: 2e-6, out: 12e-6 },
  'gemini-3-flash-preview': { in: 0.3e-6, out: 2.5e-6 },
  'gemini-2.5-pro': { in: 1.25e-6, out: 10e-6 },
  'gemini-2.5-flash': { in: 0.3e-6, out: 2.5e-6 },
  'text-embedding-3-small': { in: 0.02e-6, out: 0 },
  'text-embedding-3-large': { in: 0.13e-6, out: 0 },
};

async function priceFor(model: string): Promise<{ in: number; out: number } | null> {
  const custom = (await getSetting<Record<string, { in: number; out: number }>>('model_prices').catch(() => undefined)) ?? {};
  const key = Object.keys(custom).find((k) => k === model) ?? Object.keys(custom).find((k) => model.startsWith(k));
  if (key) return { in: Number(custom[key].in) / 1e6, out: Number(custom[key].out) / 1e6 };
  const d = DEFAULT_PRICES[model] ?? Object.entries(DEFAULT_PRICES).find(([k]) => model.startsWith(k))?.[1];
  return d ?? null;
}

/** For the Usage page: price per 1M tokens in effect for each model, and where it comes from. */
export async function effectivePrices(models: string[]) {
  const custom = (await getSetting<Record<string, { in: number; out: number }>>('model_prices').catch(() => undefined)) ?? {};
  const out: { model: string; in: number | null; out: number | null; source: 'owner' | 'default' | 'none' }[] = [];
  for (const m of models) {
    const p = await priceFor(m);
    out.push({ model: m, in: p ? +(p.in * 1e6).toPrecision(6) : null, out: p ? +(p.out * 1e6).toPrecision(6) : null, source: !p ? 'none' : custom[m] || Object.keys(custom).some((k) => m.startsWith(k)) ? 'owner' : 'default' });
  }
  return out;
}

/** Cost in USD, or null when no price is known for the model. */
export async function estimateCostOrNull(model: string, prompt: number, completion: number): Promise<number | null> {
  const p = await priceFor(model);
  return p ? prompt * p.in + completion * p.out : null;
}

export async function estimateCost(model: string, prompt: number, completion: number): Promise<number> {
  const p = await priceFor(model);
  if (!p) return 0;
  return prompt * p.in + completion * p.out;
}

export async function recordUsage(e: {
  model: string;
  kind: string;
  promptTokens: number;
  completionTokens: number;
  conversationId?: string | null;
  projectId?: string | null;
  costUsd?: number;
}): Promise<void> {
  try {
    const cost = e.costUsd ?? (await estimateCost(e.model, e.promptTokens, e.completionTokens));
    await db.insert(usageEvents).values({
      day: new Date().toISOString().slice(0, 10),
      model: e.model,
      kind: e.kind,
      promptTokens: e.promptTokens,
      completionTokens: e.completionTokens,
      conversationId: e.conversationId ?? null,
      projectId: e.projectId ?? null,
      costUsd: cost.toFixed(6),
    });
  } catch (err) {
    logger.warn({ err }, 'usage record failed');
  }
}

export async function getUsageSummary(opts: { from?: Date; to?: Date } = {}) {
  const from = opts.from ?? new Date(Date.now() - 30 * 24 * 3600 * 1000);
  const to = opts.to ?? new Date();
  const byDay = rowsOf(
    await db.execute(sql`SELECT day, SUM(prompt_tokens)::bigint AS prompt_tokens, SUM(completion_tokens)::bigint AS completion_tokens, SUM(cost_usd) AS cost_usd
        FROM usage_events WHERE created_at >= ${from} AND created_at <= ${to} GROUP BY day ORDER BY day DESC`),
  );
  const byModel = rowsOf(
    await db.execute(sql`SELECT model, SUM(cost_usd) AS cost_usd, SUM(prompt_tokens)::bigint AS prompt_tokens, SUM(completion_tokens)::bigint AS completion_tokens
        FROM usage_events WHERE created_at >= ${from} AND created_at <= ${to} GROUP BY model ORDER BY cost_usd DESC`),
  );
  const byKind = rowsOf(
    await db.execute(sql`SELECT kind, SUM(cost_usd) AS cost_usd FROM usage_events WHERE created_at >= ${from} AND created_at <= ${to} GROUP BY kind ORDER BY cost_usd DESC`),
  );
  const [total] = rowsOf(
    await db.execute(sql`SELECT COALESCE(SUM(prompt_tokens),0)::bigint AS prompt_tokens, COALESCE(SUM(completion_tokens),0)::bigint AS completion_tokens, COALESCE(SUM(cost_usd),0) AS cost_usd
        FROM usage_events WHERE created_at >= ${from} AND created_at <= ${to}`),
  );
  return { total: total ?? { prompt_tokens: 0, completion_tokens: 0, cost_usd: 0 }, byDay, byModel, byKind };
}

export async function getSpendCaps() {
  return db.select().from(spendCaps);
}

export async function setSpendCap(scope: string, limitUsd: string, warningPct: number) {
  if (scope !== 'daily' && scope !== 'monthly') throw new Error('scope must be daily or monthly');
  const limit = Number(limitUsd);
  if (!Number.isFinite(limit) || limit < 0) throw new Error('limitUsd must be a non-negative number');
  const pct = Math.min(Math.max(Math.round(warningPct) || 80, 1), 100);
  return db
    .insert(spendCaps)
    .values({ scope, limitUsd: String(limit), warningPct: pct })
    .onConflictDoUpdate({ target: spendCaps.scope, set: { limitUsd: String(limit), warningPct: pct } })
    .returning();
}

export async function clearSpendCap(scope: string) {
  await db.delete(spendCaps).where(sql`scope = ${scope}`);
}

/** Daily/monthly cap check (UTC days). */
export async function isOverCap(): Promise<{ over: boolean; warnings: string[]; spent: { daily: number; monthly: number } }> {
  const caps = await db.select().from(spendCaps);
  const today = new Date().toISOString().slice(0, 10);
  const month = today.slice(0, 7);
  const [row] = rowsOf<{ daily: string; monthly: string }>(
    await db.execute(sql`SELECT
        COALESCE(SUM(cost_usd) FILTER (WHERE day = ${today}), 0) AS daily,
        COALESCE(SUM(cost_usd) FILTER (WHERE day LIKE ${month + '-%'}), 0) AS monthly
      FROM usage_events WHERE day LIKE ${month + '-%'}`),
  );
  const spent = { daily: Number(row?.daily ?? 0), monthly: Number(row?.monthly ?? 0) };
  const warnings: string[] = [];
  let over = false;
  for (const cap of caps) {
    const cost = cap.scope === 'daily' ? spent.daily : spent.monthly;
    const limit = Number(cap.limitUsd);
    if (cost >= limit) {
      over = true;
      warnings.push(`${cap.scope} spend cap reached ($${cost.toFixed(2)} >= $${limit.toFixed(2)})`);
    } else if (limit > 0 && cost / limit >= (cap.warningPct ?? 80) / 100) {
      warnings.push(`${cap.scope} spend at ${((cost / limit) * 100).toFixed(0)}% of cap`);
    }
  }
  return { over, warnings, spent };
}

/** Throws when a cap is reached; call before any paid model call. */
export async function assertWithinBudget(): Promise<void> {
  const s = await isOverCap();
  if (s.over) throw new Error(`Spend cap reached: ${s.warnings.filter((w) => w.includes('reached')).join('; ')}. Raise it in Usage to continue.`);
}
