import { listAgents } from '../console/console.js';
import { dispatchTask, completeTask } from '../console/console.js';
import { db } from '../db/client.js';
import { tasks, agents } from '../db/schema.js';
import { eq } from 'drizzle-orm';
import { executeTool } from '../tools/registry.js';

/**
 * Agent2Agent (A2A) protocol endpoint. Exposes a minimal A2A-compatible
 * JSON-RPC surface so other agents/clients can discover and message agents:
 *   - agent/list           -> list agents
 *   - task/dispatch        -> dispatch a task to an agent
 *   - task/get             -> read a task's status/result
 *   - message/send         -> send a message to an agent and await its reply
 * The same interface is used for agent-to-agent calls inside the repo.
 */

export interface A2AResult<T = unknown> {
  ok: boolean;
  data?: T;
  error?: string;
}

interface DispatchMessageInput {
  agentId?: string;
  content: string;
  projectId?: string | null;
  conversationId?: string | null;
}

export function a2aAgentList() {
  return listAgents();
}

export async function a2aDispatchTask(input: DispatchMessageInput): Promise<A2AResult<{ taskId: string }>> {
  if (!input.agentId) return { ok: false, error: 'agentId required' };
  const [agent] = await db.select().from(agents).where(eq(agents.id, input.agentId));
  if (!agent) return { ok: false, error: 'agent not found' };
  const taskId = await dispatchTask({ agentId: agent.id, description: input.content });
  // run synchronously: execute the task using the agent's model through the chat engine
  try {
    const { runTurn } = await import('../chat/engine.js');
    const events: any[] = [];
    // reuse an existing conversation or create fresh; simpler: execute directly
    const { conversations } = await import('../db/schema.js');
    const [conv] = await db.insert(conversations).values({
      projectId: input.projectId ?? agent.projectId ?? null,
      title: `A2A-${crypto.randomUUID().slice(0, 8)}`,
    }).returning();
    for await (const ev of runTurn({ conversationId: conv.id, content: input.content, model: agent.model ?? undefined })) {
      events.push(ev);
    }
    let text = '';
    for (const ev of events) {
      if (ev.type === 'delta') text += ev.text;
      else if (ev.type === 'content') text += ev.text;
      else if (ev.type === 'tool_result' && ev.content) text += `\n[tool ${ev.name}] ${ev.content}`;
    }
    await completeTask(taskId, '', { content: text }, text ? undefined : 'no output', true);
    return { ok: true, data: { taskId } };
  } catch (e) {
    await completeTask(taskId, '', undefined, (e as Error).message, true);
    return { ok: false, error: (e as Error).message, data: { taskId } };
  }
}

export async function a2aGetTask(taskId: string): Promise<A2AResult<{ status: string; result?: unknown; error?: string }>> {
  const [row] = await db.select().from(tasks).where(eq(tasks.id, taskId));
  if (!row) return { ok: false, error: 'task not found' };
  return { ok: true, data: { status: row.status, result: row.result, error: row.error ?? undefined } };
}

export async function a2aMessageSend(input: { agentId?: string; content: string; projectId?: string | null }): Promise<A2AResult<{ reply: string }>> {
  const r = await a2aDispatchTask({ agentId: input.agentId, content: input.content, projectId: input.projectId });
  if (!r.ok) return r as unknown as A2AResult<{ reply: string }>;
  const taskId = (r.data as any).taskId;
  await new Promise((res) => setTimeout(res, 300));
  // wait up to 90s for completion
  for (let i = 0; i < 300; i++) {
    const t = await a2aGetTask(taskId);
    if (t.ok && t.data!.status === 'done') {
      const result = t.data!.result as any;
      return { ok: true, data: { reply: result?.content ?? '' } };
    }
    if (t.ok && t.data!.status === 'failed') {
      return { ok: false, error: t.data!.error ?? 'task failed' };
    }
    await new Promise((res) => setTimeout(res, 300));
  }
  return { ok: false, error: 'task timeout' };
}
