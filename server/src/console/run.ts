import { db } from '../db/client.js';
import { agents, conversations } from '../db/schema.js';
import { eq } from 'drizzle-orm';
import type { PermissionMode } from '../permissions/gate.js';

export interface RunAgentInput {
  content: string;
  agentId?: string;
  projectId?: string | null;
  /** Continue an existing conversation (otherwise a new one is created). */
  conversationId?: string;
  title?: string;
  /** Caller's mode: the run can never be more permissive than this. */
  modeCap?: PermissionMode;
  depth?: number;
  callChain?: string[];
  /** 0 = never block on approvals (background/external callers). */
  approvalTimeoutMs?: number;
  signal?: AbortSignal;
}

export interface RunAgentResult {
  ok: boolean;
  reply: string;
  conversationId?: string;
  error?: string;
}

/**
 * Run one prompt through the chat engine and return the final assistant text.
 * Used by agent_call, A2A message/send, the task runner and schedules.
 */
export async function runAgentPrompt(input: RunAgentInput): Promise<RunAgentResult> {
  let projectId = input.projectId ?? null;
  if (input.agentId) {
    const [a] = await db.select().from(agents).where(eq(agents.id, input.agentId));
    if (!a) return { ok: false, reply: '', error: 'agent not found' };
    if (!a.enabled) return { ok: false, reply: '', error: `agent ${a.name} is disabled` };
    projectId = projectId ?? a.projectId ?? null;
  }
  let conversationId = input.conversationId;
  let parentId: string | null = null;
  if (conversationId) {
    const [conv] = await db.select().from(conversations).where(eq(conversations.id, conversationId));
    if (!conv) return { ok: false, reply: '', error: 'conversation not found' };
    // continue from the newest message of the conversation
    const { messages } = await import('../db/schema.js');
    const { desc } = await import('drizzle-orm');
    const [last] = await db.select({ id: messages.id }).from(messages).where(eq(messages.conversationId, conversationId)).orderBy(desc(messages.orderNum)).limit(1);
    parentId = last?.id ?? null;
  } else {
    const [conv] = await db
      .insert(conversations)
      .values({ projectId, title: (input.title ?? input.content).replace(/\s+/g, ' ').slice(0, 60) || 'Agent run' })
      .returning();
    conversationId = conv.id;
  }

  const { runTurn } = await import('../chat/engine.js');
  let reply = '';
  let error: string | undefined;
  for await (const ev of runTurn({
    conversationId,
    parentId,
    content: input.content,
    agentId: input.agentId ?? null,
    modeCap: input.modeCap,
    depth: input.depth,
    callChain: input.callChain,
    approvalTimeoutMs: input.approvalTimeoutMs,
    signal: input.signal,
  })) {
    // The final answer is the last assistant message's text.
    if (ev.type === 'assistant_message') reply = ev.content;
    else if (ev.type === 'error') error = ev.message;
  }
  if (!reply && error) return { ok: false, reply: '', conversationId, error };
  return { ok: true, reply, conversationId, error };
}
