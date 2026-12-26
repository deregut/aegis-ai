import { registerTool } from './registry.js';
import { db } from '../db/client.js';
import { agents } from '../db/schema.js';
import { eq, or } from 'drizzle-orm';
import { runAgentPrompt } from '../console/run.js';

const MAX_DEPTH = 3;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * agent_call: delegate to another agent in the workspace. The callee runs with
 * its own instructions/model, but never with MORE permission than the caller
 * (modeCap), within a depth limit and without call cycles.
 */
registerTool({
  name: 'agent_call',
  description: 'Call another agent in the workspace by name or id, send it a task, and return its reply. Use for delegating subtasks to specialist agents.',
  schema: {
    type: 'object',
    properties: {
      agent: { type: 'string', description: 'agent name or id to call' },
      task: { type: 'string', description: 'the task/instruction for the agent' },
    },
    required: ['agent', 'task'],
  },
  permission: 'safe',
  async run(input, ctx) {
    const agentRef = String(input.agent ?? '').trim();
    const task = String(input.task ?? '').trim();
    if (!agentRef || !task) return { ok: false, content: 'agent and task are required', isError: true };
    const where = UUID_RE.test(agentRef) ? or(eq(agents.id, agentRef), eq(agents.name, agentRef)) : eq(agents.name, agentRef);
    const [target] = await db.select().from(agents).where(where).limit(1);
    if (!target) {
      const all = await db.select({ name: agents.name }).from(agents).limit(50);
      return { ok: false, content: `Agent "${agentRef}" not found. Available: ${all.map((a) => a.name).join(', ') || '(none)'}`, isError: true };
    }
    if (!target.enabled) return { ok: false, content: `Agent ${target.name} is disabled`, isError: true };
    const depth = (ctx.depth ?? 0) + 1;
    if (depth > MAX_DEPTH) return { ok: false, content: `Delegation depth limit (${MAX_DEPTH}) reached.`, isError: true };
    const chain = ctx.callChain ?? (ctx.agentId ? [ctx.agentId] : []);
    if (chain.includes(target.id)) return { ok: false, content: `Refusing cyclic agent call (${target.name} is already in the call chain).`, isError: true };

    const r = await runAgentPrompt({
      agentId: target.id,
      content: task,
      projectId: ctx.projectId ?? null,
      modeCap: ctx.mode ?? 'smart',
      depth,
      callChain: [...chain, target.id],
      approvalTimeoutMs: ctx.approvalTimeoutMs,
      signal: ctx.signal,
      title: `${target.name}: ${task}`,
    });
    if (!r.ok) return { ok: false, content: `agent_call failed: ${r.error ?? 'error'}`, isError: true };
    return { ok: true, content: `[agent ${target.name} reply]\n${r.reply}` };
  },
});
