import { db } from '../db/client.js';
import { agents, tasks, groupChats, groupChatMessages } from '../db/schema.js';
import { and, asc, desc, eq, sql } from 'drizzle-orm';
import { logger } from '../lib/logger.js';
import { rowsOf } from '../lib/sqlutil.js';
import { runAgentPrompt } from './run.js';
import { complete } from '../llm/index.js';

const TASK_LEASE_MS = 15 * 60 * 1000;
const MAX_ATTEMPTS = 3;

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
  projectId?: string | null;
  priority?: number;
  dependsOn?: string[];
  concurrencyGroup?: string;
}

export async function dispatchTask(input: DispatchTaskInput): Promise<string> {
  const [row] = await db
    .insert(tasks)
    .values({
      agentId: input.agentId,
      projectId: input.projectId ?? null,
      payload: { description: input.description },
      priority: input.priority ?? 0,
      dependsOn: input.dependsOn ?? [],
      concurrencyGroup: input.concurrencyGroup ?? null,
      status: 'pending',
    })
    .returning();
  return row.id;
}

/** Expired leases go back to pending (or fail after MAX_ATTEMPTS). */
export async function reclaimExpiredTasks(): Promise<void> {
  await db.execute(sql`UPDATE tasks SET
      status = CASE WHEN attempts >= ${MAX_ATTEMPTS} THEN 'failed' ELSE 'pending' END,
      error = CASE WHEN attempts >= ${MAX_ATTEMPTS} THEN 'lease expired too many times' ELSE error END,
      lease_token = NULL, lease_expires_at = NULL,
      finished_at = CASE WHEN attempts >= ${MAX_ATTEMPTS} THEN now() ELSE NULL END
    WHERE status = 'running' AND lease_expires_at < now()`);
  // Tasks whose dependency failed can never run.
  await db.execute(sql`UPDATE tasks t SET status = 'failed', error = 'a dependency failed', finished_at = now()
    WHERE t.status = 'pending' AND EXISTS (
      SELECT 1 FROM tasks d WHERE d.id::text = ANY(t.depends_on) AND d.status = 'failed')`);
}

/**
 * Atomically claim up to `limit` runnable tasks: pending, all dependencies
 * done, and no other task of the same concurrency group running. Uses
 * FOR UPDATE SKIP LOCKED so concurrent workers never claim the same task.
 */
export async function claimTasks(limit = 3): Promise<(typeof tasks.$inferSelect)[]> {
  const leaseToken = crypto.randomUUID();
  const leaseUntil = new Date(Date.now() + TASK_LEASE_MS);
  const rows = rowsOf(
    await db.execute(sql`WITH candidates AS (
        SELECT t.id FROM tasks t
        WHERE t.status = 'pending'
          AND NOT EXISTS (SELECT 1 FROM tasks d WHERE d.id::text = ANY(t.depends_on) AND d.status <> 'done')
          AND (t.concurrency_group IS NULL OR NOT EXISTS (
            SELECT 1 FROM tasks r WHERE r.concurrency_group = t.concurrency_group AND r.status = 'running'))
        ORDER BY t.priority DESC, t.created_at ASC
        LIMIT ${limit}
        FOR UPDATE SKIP LOCKED
      )
      UPDATE tasks SET status = 'running', lease_token = ${leaseToken}, lease_expires_at = ${leaseUntil},
        started_at = now(), attempts = attempts + 1
      WHERE id IN (SELECT id FROM candidates)
      RETURNING id`),
  );
  if (!rows.length) return [];
  const claimed = await db.select().from(tasks).where(eq(tasks.leaseToken, leaseToken)).orderBy(desc(tasks.priority), asc(tasks.createdAt));
  // Two pending tasks of one group may have been claimed together; keep one per group.
  const seen = new Set<string>();
  const out: (typeof tasks.$inferSelect)[] = [];
  for (const t of claimed) {
    if (t.concurrencyGroup && seen.has(t.concurrencyGroup)) {
      await db.update(tasks).set({ status: 'pending', leaseToken: null, leaseExpiresAt: null, attempts: sql`${tasks.attempts} - 1` }).where(eq(tasks.id, t.id));
      continue;
    }
    if (t.concurrencyGroup) seen.add(t.concurrencyGroup);
    out.push(t);
  }
  return out;
}

export async function completeTask(id: string, leaseToken: string | null, result?: unknown, error?: string) {
  await db
    .update(tasks)
    .set({ status: error ? 'failed' : 'done', result: (result ?? null) as any, error: error ?? null, finishedAt: new Date(), leaseToken: null, leaseExpiresAt: null })
    .where(leaseToken ? and(eq(tasks.id, id), eq(tasks.leaseToken, leaseToken)) : eq(tasks.id, id));
}

/** Execute one claimed task through its agent. */
export async function executeTask(t: typeof tasks.$inferSelect): Promise<void> {
  const description = String((t.payload as { description?: unknown })?.description ?? '');
  if (!t.agentId || !description) {
    await completeTask(t.id, t.leaseToken, undefined, 'task has no agent or description');
    return;
  }
  try {
    const r = await runAgentPrompt({
      agentId: t.agentId,
      projectId: t.projectId,
      content: description,
      title: `Task: ${description}`,
      approvalTimeoutMs: 0, // background: dangerous tools are queued for approval, never block the worker
    });
    if (r.ok) await completeTask(t.id, t.leaseToken, { content: r.reply, conversationId: r.conversationId });
    else await completeTask(t.id, t.leaseToken, { conversationId: r.conversationId }, r.error ?? 'agent run failed');
  } catch (e) {
    logger.error({ err: e, taskId: t.id }, 'task execution failed');
    await completeTask(t.id, t.leaseToken, undefined, (e as Error).message);
  }
}

/** Claim and run pending tasks (called by the scheduler tick / cron). */
export async function runPendingTasks(limit = 3): Promise<number> {
  await reclaimExpiredTasks();
  const claimed = await claimTasks(limit);
  await Promise.all(claimed.map((t) => executeTask(t)));
  return claimed.length;
}

// ── Group chats ──────────────────────────────────────────────────────────────
export type GroupMode = 'round_robin' | 'moderator' | 'mention';

export async function createGroupChat(input: { name: string; mode: string; agentIds: string[]; moderatedBy?: string | null }) {
  const mode: GroupMode = ['round_robin', 'moderator', 'mention'].includes(input.mode) ? (input.mode as GroupMode) : 'round_robin';
  const [row] = await db
    .insert(groupChats)
    .values({ name: input.name, mode, agentIds: input.agentIds, moderatedBy: input.moderatedBy ?? null })
    .returning();
  return row;
}

export async function addGroupMessage(chatId: string, content: string, authorKind: string, agentId?: string, mentions: string[] = []) {
  const [row] = await db.insert(groupChatMessages).values({ chatId, content, authorKind, agentId: agentId ?? null, mentionAgentIds: mentions }).returning();
  return row;
}

export async function listGroupMessages(chatId: string) {
  return db.select().from(groupChatMessages).where(eq(groupChatMessages.chatId, chatId)).orderBy(asc(groupChatMessages.createdAt));
}

/** @agentName mentions → agent ids among the chat members. */
export async function resolveMentions(chatId: string, content: string): Promise<string[]> {
  const [chat] = await db.select().from(groupChats).where(eq(groupChats.id, chatId));
  if (!chat) return [];
  const members = (await listAgents()).filter((a) => chat.agentIds.includes(a.id));
  const lower = content.toLowerCase();
  return members.filter((a) => lower.includes('@' + a.name.toLowerCase())).map((a) => a.id);
}

/** Round-robin next speaker. */
export async function roundRobinNext(chatId: string): Promise<string | null> {
  const [chat] = await db.select().from(groupChats).where(eq(groupChats.id, chatId));
  if (!chat || !chat.agentIds.length) return null;
  const [last] = await db
    .select()
    .from(groupChatMessages)
    .where(and(eq(groupChatMessages.chatId, chatId), eq(groupChatMessages.authorKind, 'agent')))
    .orderBy(desc(groupChatMessages.createdAt))
    .limit(1);
  const idx = last?.agentId ? chat.agentIds.indexOf(last.agentId) : -1;
  return chat.agentIds[(idx + 1) % chat.agentIds.length];
}

/** Pick the next speaker: unanswered @mention first, then the chat's mode. */
export async function nextSpeaker(chatId: string): Promise<string | null> {
  const [chat] = await db.select().from(groupChats).where(eq(groupChats.id, chatId));
  if (!chat || !chat.agentIds.length) return null;
  const msgs = await listGroupMessages(chatId);
  const last = msgs[msgs.length - 1];
  if (last?.mentionAgentIds?.length) {
    const pending = last.mentionAgentIds.find((id) => chat.agentIds.includes(id) && id !== last.agentId);
    if (pending) return pending;
  }
  if (chat.mode === 'mention') return null; // only speak when mentioned
  if (chat.mode === 'moderator') {
    const members = (await listAgents()).filter((a) => chat.agentIds.includes(a.id));
    const transcript = msgs.slice(-20).map((m) => `${m.authorKind === 'agent' ? members.find((a) => a.id === m.agentId)?.name ?? 'agent' : 'user'}: ${m.content.slice(0, 500)}`).join('\n');
    const moderator = chat.moderatedBy ? (await db.select().from(agents).where(eq(agents.id, chat.moderatedBy)))[0] : undefined;
    try {
      const pick = await complete({
        system: 'You moderate a group chat between AI agents. Reply with ONLY the exact name of the agent who should speak next, or NONE if the discussion is finished.',
        messages: [{ role: 'user', content: `Agents: ${members.map((a) => `${a.name} (${a.instructions.slice(0, 120)})`).join('; ')}\n\nTranscript:\n${transcript}` }],
        model: moderator?.model ?? null,
        maxTokens: 20,
        kind: 'moderator',
      });
      const name = pick.trim().replace(/^["'@]|["'.]$/g, '');
      if (/^none$/i.test(name)) return null;
      const hit = members.find((a) => a.name.toLowerCase() === name.toLowerCase());
      if (hit) return hit.id;
    } catch (e) {
      logger.warn({ err: e }, 'moderator pick failed; falling back to round robin');
    }
  }
  return roundRobinNext(chatId);
}

/** Let the next agent speak: it sees the recent transcript and replies into the chat. */
export async function groupChatStep(chatId: string): Promise<{ agentId: string | null; message?: typeof groupChatMessages.$inferSelect; error?: string }> {
  const speaker = await nextSpeaker(chatId);
  if (!speaker) return { agentId: null };
  const [agent] = await db.select().from(agents).where(eq(agents.id, speaker));
  if (!agent) return { agentId: null, error: 'agent not found' };
  const members = await listAgents();
  const msgs = await listGroupMessages(chatId);
  const transcript = msgs
    .slice(-30)
    .map((m) => `${m.authorKind === 'agent' ? members.find((a) => a.id === m.agentId)?.name ?? 'agent' : 'user'}: ${m.content}`)
    .join('\n\n');
  const r = await runAgentPrompt({
    agentId: agent.id,
    content: `You are taking part in a group chat. Recent transcript:\n\n${transcript}\n\nWrite your next message as ${agent.name}. Mention another participant with @name if you need them.`,
    title: `Group chat turn: ${agent.name}`,
    approvalTimeoutMs: 0,
  });
  if (!r.ok) return { agentId: agent.id, error: r.error };
  const mentions = await resolveMentions(chatId, r.reply);
  const message = await addGroupMessage(chatId, r.reply, 'agent', agent.id, mentions.filter((id) => id !== agent.id));
  return { agentId: agent.id, message };
}

export { logger };
