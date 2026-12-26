import type { LlmToolDef } from '../llm/types.js';
import { checkPermission } from '../permissions/gate.js';

export interface ToolContext {
  projectId?: string | null;
  agentId?: string | null;
  conversationId?: string | null;
  approvalCallback?: (approvalId: string) => Promise<boolean>;
  signal?: AbortSignal;
}

export interface ToolResult {
  ok: boolean;
  content: string;
  /** Structured data for cards (optional). */
  data?: unknown;
  isError?: boolean;
}

export interface Tool {
  name: string;
  description: string;
  schema: Record<string, unknown>;
  /** Tool permission tier:
   *   readonly    – pure read-only, allowed in every mode.
   *   safe       – runs without approval (but not in readonly mode).
   *   project    – scoped to a project's file space (not in readonly mode).
   *   dangerous  – requires approval unless mode is root. */
  permission: 'safe' | 'project' | 'dangerous' | 'readonly';
  /** True if the tool performs a pure read-only operation (no state change,
   *  no external side effects, no code execution, no delegation). */
  readonly?: boolean;
  run(input: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult>;
}

export const tools = new Map<string, Tool>();

export function registerTool(tool: Tool) {
  tools.set(tool.name, tool);
}

export function getTool(name: string): Tool | undefined {
  return tools.get(name);
}

export function toolDefs(): LlmToolDef[] {
  return [...tools.values()].map((t) => ({
    name: t.name,
    description: t.description,
    parameters: t.schema,
  }));
}

const READONLY_TIERS = new Set(['readonly']);

/** Execute a tool with permission gating for a given operation mode.
 *  mode: 'readonly' | 'smart' | 'root' */
export async function executeTool(
  name: string,
  input: Record<string, unknown>,
  ctx: ToolContext,
  mode: 'readonly' | 'smart' | 'root' = 'smart',
): Promise<ToolResult> {
  const tool = tools.get(name);
  if (!tool) {
    return { ok: false, content: `Unknown tool: ${name}`, isError: true };
  }

  // readonly mode: only pure read-only tools are allowed.
  if (mode === 'readonly') {
    if (!tool.readonly && !READONLY_TIERS.has(tool.permission)) {
      return {
        ok: false,
        content: `Tool ${name} is not available in readonly mode (it modifies state or has side effects).`,
        isError: true,
      };
    }
  }

  // root mode: allow everything, no approval.
  if (mode === 'root') {
    try {
      return await tool.run(input, ctx);
    } catch (err) {
      return { ok: false, content: `${name} error: ${(err as Error).message ?? String(err)}`, isError: true };
    }
  }

  // smart mode (default) + dangerous tools require approval.
  if (tool.permission === 'dangerous') {
    const gate = await checkPermission({ tool: name, projectId: ctx.projectId, agentId: ctx.agentId, input });
    if (!gate.permitted) {
      if (gate.approvalId && ctx.approvalCallback) {
        const ok = await ctx.approvalCallback(gate.approvalId);
        if (!ok) {
          return { ok: false, content: `Tool ${name} awaiting approval (${gate.approvalId}).`, isError: true };
        }
      } else {
        return { ok: false, content: `Tool ${name} was blocked or awaits approval.`, isError: true };
      }
    }
  }

  try {
    return await tool.run(input, ctx);
  } catch (err) {
    return {
      ok: false,
      content: `${name} error: ${(err as Error).message ?? String(err)}`,
      isError: true,
    };
  }
}
