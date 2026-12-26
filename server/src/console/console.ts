import { db } from '../db/client.js';
import { agents, tasks, groupChats, groupChatMessages } from '../db/schema.js';
import { and, asc, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { logger } from '../lib/logger.js';

// ── Agents ───────────────────────────────────────────────────────────────────
export async function listAgents() {
  return db.select().from(agents).orderBy(asc(agents.name));
}

export async function createAgent(input: typeof agents.$inferInsert) {
  const [row] = await db.insert(agents).values(input).returning();
  return row;
}

// ── Task dispatch ────────────────────────────────────────────────────────────
export interface DispatchTaskInput {
  agentId: string;
  description: string;
  priority?: number;
  dependsOn?: string[];
  concurrencyGroup?: string;
}

export async function dispatchTask(input: DispatchTaskInput): Promise<string> {
  const [row] = await db
    .insert(tasks)
    .values({
      agentId: input.agentId,
      payload: JSON.parse(JSON.stringify({ description: input.description })),
      priority: input.priority ?? 0,
      dependsOn: input.dependsOn ?? [],
      concurrencyGroup: input.concurrencyGroup ?? null,
      status: 'pending',
    })
    .returning();
  return row.id;
}

/** Claim tasks that are (a) pending/retryable, (b) deps done, (c) within
 *  concurrency limits for their group. Lease-based. */
export async function claimTasks(workerConcurrency = 3): Promise<any[]> {
  const now = new Date();
  // deps done means: all depends_on ids are in done state
  const candidates = await db
    .select()
    .from(tasks)
    .where(eq(tasks.status, 'pending'))
    .orderBy(desc(tasks.priority), asc(tasks.createdAt))
    .limit(50);
  const claimed: any[] = [];
  for (const t of candidates) {
    if (claimed.length >= workerConcurrency) break;
    if (t.dependsOn?.length) {
      const deps = await db.select().from(tasks).where(inArray(tasks.id, t.dependsOn));
      if (deps.some((d) => d.status !== 'done')) continue;
    }
    if (t.concurrencyGroup) {
      const running = await db.select({ id: tasks.id }).from(tasks).where(and(eq(tasks.concurrencyGroup, t.concurrencyGroup), eq(tasks.status, 'running')));
      if (running.length >= 1) continue;
    }
    const leaseToken = crypto.randomUUID();
    await db.update(tasks).set({ status: 'running', leaseToken, leaseExpiresAt: new Date(now.getTime() + 5 * 60 * 1000), startedAt: now }).where(eq(tasks.id, t.id));
    claimed.push({ ...t, leaseToken });
  }
  return claimed;
}

export async function completeTask(id: string, leaseToken: string, result?: unknown, error?: string, force = false) {
  await db
    .update(tasks)
    .set({ status: error ? 'failed' : 'done', result: result ?? null, error: error ?? null, finishedAt: new Date(), leaseToken: null })
    .where(force ? eq(tasks.id, id) : and(eq(tasks.id, id), eq(tasks.leaseToken, leaseToken)));
}

// ── Group chats ──────────────────────────────────────────────────────────────
export async function createGroupChat(input: { name: string; mode: string; agentIds: string[] }) {
  const [row] = await db.insert(groupChats).values({ name: input.name, mode: input.mode, agentIds: input.agentIds }).returning();
  return row;
}

export async function addGroupMessage(chatId: string, content: string, authorKind: string, agentId?: string, mentions: string[] = []) {
  const [row] = await db.insert(groupChatMessages).values({ chatId, content, authorKind, agentId: agentId ?? null, mentionAgentIds: mentions }).returning();
  return row;
}

export async function listGroupMessages(chatId: string) {
  return db.select().from(groupChatMessages).where(eq(groupChatMessages.chatId, chatId)).orderBy(asc(groupChatMessages.createdAt));
}

/** Round-robin next speaker. */
export async function roundRobinNext(chatId: string): Promise<string | null> {
  const [chat] = await db.select().from(groupChats).where(eq(groupChats.id, chatId));
  if (!chat) return null;
  const agentIds = chat.agentIds;
  if (!agentIds.length) return null;
  const last = await db.select().from(groupChatMessages).where(eq(groupChatMessages.chatId, chatId)).orderBy(desc(groupChatMessages.createdAt)).limit(1);
  const lastAgentId = last[0]?.agentId;
  const idx = lastAgentId ? agentIds.indexOf(lastAgentId) : -1;
  return agentIds[(idx + 1) % agentIds.length];
}

export { logger };
