import { db } from '../db/client.js';
import { tasks, agents } from '../db/schema.js';
import { eq } from 'drizzle-orm';
import { listAgents, dispatchTask, completeTask } from '../console/console.js';
import { runAgentPrompt } from '../console/run.js';
import { getSetting } from '../settings/store.js';
import { normalizeMode, type PermissionMode } from '../permissions/gate.js';

/**
 * Agent2Agent (A2A) JSON-RPC endpoint.
 *
 * Methods (A2A names, with the old names kept as aliases):
 *   message/send               run a message through an agent and return its reply (synchronous)
 *   tasks/send | task/dispatch queue a task for the background task runner, returns taskId
 *   tasks/get  | task/get      task status/result
 *   agents/list| agent/list    list enabled agents (also served as an agent card)
 *
 * External callers authenticate with an API token. Their runs are capped by
 * the `external_permission_mode` setting (default readonly) and never block
 * on approvals.
 */

export interface A2AResult<T = unknown> {
  ok: boolean;
  data?: T;
  error?: string;
}

export async function externalModeCap(): Promise<PermissionMode> {
  return normalizeMode(await getSetting('external_permission_mode').catch(() => undefined), 'readonly');
}

export async function a2aAgentList() {
  return (await listAgents()).filter((a) => a.enabled).map((a) => ({ id: a.id, name: a.name, description: a.instructions.slice(0, 300), model: a.model }));
}

async function findAgent(ref?: string) {
  if (!ref) return null;
  const [byId] = /^[0-9a-f-]{36}$/i.test(ref) ? await db.select().from(agents).where(eq(agents.id, ref)) : [undefined];
  if (byId) return byId;
  const [byName] = await db.select().from(agents).where(eq(agents.name, ref));
  return byName ?? null;
}

export async function a2aDispatchTask(input: { agentId?: string; content: string; projectId?: string | null }): Promise<A2AResult<{ taskId: string }>> {
  const agent = await findAgent(input.agentId);
  if (!agent) return { ok: false, error: input.agentId ? 'agent not found' : 'agentId required' };
  if (!input.content.trim()) return { ok: false, error: 'content required' };
  const taskId = await dispatchTask({ agentId: agent.id, description: input.content, projectId: input.projectId ?? agent.projectId });
  return { ok: true, data: { taskId } };
}

export async function a2aGetTask(taskId: string): Promise<A2AResult<{ status: string; result?: unknown; error?: string }>> {
  if (!/^[0-9a-f-]{36}$/i.test(taskId)) return { ok: false, error: 'task not found' };
  const [row] = await db.select().from(tasks).where(eq(tasks.id, taskId));
  if (!row) return { ok: false, error: 'task not found' };
  return { ok: true, data: { status: row.status, result: row.result, error: row.error ?? undefined } };
}

export async function a2aMessageSend(input: {
  agentId?: string;
  content: string;
  projectId?: string | null;
  modeCap?: PermissionMode;
  signal?: AbortSignal;
}): Promise<A2AResult<{ reply: string; taskId: string; conversationId?: string }>> {
  const agent = await findAgent(input.agentId);
  if (!agent) return { ok: false, error: input.agentId ? 'agent not found' : 'agentId required' };
  if (!input.content.trim()) return { ok: false, error: 'content required' };
  const taskId = await dispatchTask({ agentId: agent.id, description: input.content, projectId: input.projectId ?? agent.projectId });
  // Mark running so the background runner does not pick it up as well.
  await db.update(tasks).set({ status: 'running', startedAt: new Date(), attempts: 1 }).where(eq(tasks.id, taskId));
  const r = await runAgentPrompt({
    agentId: agent.id,
    projectId: input.projectId ?? null,
    content: input.content,
    modeCap: input.modeCap ?? (await externalModeCap()),
    approvalTimeoutMs: 0,
    signal: input.signal,
    title: `A2A: ${input.content}`,
  });
  await completeTask(taskId, null, { content: r.reply, conversationId: r.conversationId }, r.ok ? undefined : r.error ?? 'failed');
  if (!r.ok) return { ok: false, error: r.error ?? 'agent run failed', data: { reply: '', taskId } };
  return { ok: true, data: { reply: r.reply, taskId, conversationId: r.conversationId } };
}

/** JSON-RPC dispatcher used by POST /api/a2a. */
export async function handleA2A(
  body: { jsonrpc?: string; id?: unknown; method?: string; params?: Record<string, unknown> },
  opts: { modeCap?: PermissionMode; signal?: AbortSignal } = {},
): Promise<Record<string, unknown>> {
  const id = body.id ?? null;
  const p = body.params ?? {};
  const ok = (result: unknown) => ({ jsonrpc: '2.0', id, result });
  const fail = (code: number, message: string) => ({ jsonrpc: '2.0', id, error: { code, message } });
  const text = (): string => {
    if (typeof p.content === 'string') return p.content;
    // A2A message shape: { message: { parts: [{ kind|type: 'text', text }] } }
    const parts = ((p.message as any)?.parts ?? []) as { text?: string }[];
    return parts.map((x) => x.text ?? '').join('\n');
  };
  switch (body.method) {
    case 'agents/list':
    case 'agent/list':
      return ok({ agents: await a2aAgentList() });
    case 'tasks/send':
    case 'task/dispatch': {
      const r = await a2aDispatchTask({ agentId: p.agentId as string | undefined, content: text(), projectId: (p.projectId as string | undefined) ?? null });
      return r.ok ? ok(r.data) : fail(-32000, r.error ?? 'error');
    }
    case 'tasks/get':
    case 'task/get': {
      const r = await a2aGetTask(String(p.taskId ?? p.id ?? ''));
      return r.ok ? ok(r.data) : fail(-32001, r.error ?? 'error');
    }
    case 'message/send': {
      const r = await a2aMessageSend({
        agentId: (p.agentId as string | undefined) ?? ((p.metadata as any)?.agentId as string | undefined),
        content: text(),
        projectId: (p.projectId as string | undefined) ?? null,
        modeCap: opts.modeCap,
        signal: opts.signal,
      });
      return r.ok ? ok(r.data) : fail(-32000, r.error ?? 'error');
    }
    default:
      return fail(-32601, `Method not found: ${body.method}`);
  }
}
