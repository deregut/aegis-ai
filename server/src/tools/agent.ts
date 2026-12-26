import { registerTool } from './registry.js';
import { db } from '../db/client.js';
import { agents } from '../db/schema.js';
import { eq } from 'drizzle-orm';
import { a2aMessageSend } from '../a2a/server.js';

/**
 * agent_call: call another agent in the same workspace (same repo) and get its
 * reply. This is how agents cooperate with each other. The target agent runs via
 * the chatbot engine with its own model/instructions.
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
    const agentRef = String(input.agent ?? '');
    const task = String(input.task ?? '');
    if (!agentRef) return { ok: false, content: 'agent is required', isError: true };

    let target = null;
    const byId = await db.select().from(agents).where(eq(agents.id, agentRef)).limit(1);
    if (byId[0]) target = byId[0];
    if (!target) {
      const all = await db.select().from(agents);
      target = all.find((a) => a.name === agentRef) ?? null;
    }
    if (!target) {
      return { ok: false, content: `Agent "${agentRef}" not found. Available: (list via GET /api/agents)`, isError: true };
    }
    if (!target.enabled) return { ok: false, content: `Agent ${target.name} is disabled`, isError: true };

    const r = await a2aMessageSend({ agentId: target.id, content: task, projectId: ctx.projectId ?? null });
    if (!r.ok) return { ok: false, content: `agent_call failed: ${r.error ?? 'error'}`, isError: true };
    return { ok: true, content: `[agent ${target.name} reply]\n${r.data!.reply}` };
  },
});
