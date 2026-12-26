import type { LlmToolDef } from '../llm/types.js';
import { createApproval, waitForDecision } from '../permissions/approvals.js';
import type { PermissionMode } from '../permissions/gate.js';
import { logger } from '../lib/logger.js';

export interface ToolContext {
  projectId?: string | null;
  agentId?: string | null;
  /** the agent's tool list (empty/undefined = every tool) */
  allowedTools?: string[] | null;
  /** model of the current turn (skills can be limited to models) */
  model?: string | null;
  conversationId?: string | null;
  /** Effective permission mode of the run (also caps nested agent calls). */
  mode?: PermissionMode;
  /** Nesting depth of agent_call / subagent chains. */
  depth?: number;
  /** Agent ids already on the call stack (cycle detection). */
  callChain?: string[];
  /** How long to wait for an approval; 0 = don't wait (report pending). Default 5 min. */
  approvalTimeoutMs?: number;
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
   *   readonly  – pure read-only, allowed in every mode.
   *   safe      – runs without approval (but not in readonly mode).
   *   project   – scoped to a project's file space (not in readonly mode).
   *   dangerous – requires approval unless mode is root; never in readonly. */
  permission: 'safe' | 'project' | 'dangerous' | 'readonly';
  /** True if the tool is a pure read (no state change, no side effects). */
  readonly?: boolean;
  /** Smart mode: decide per call whether this call needs approval (overrides the tier default). */
  askWhen?: (input: Record<string, unknown>) => boolean;
  run(input: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult>;
}

export const tools = new Map<string, Tool>();

/** Dynamic tool sources (e.g. remote MCP servers). */
type ToolProvider = () => Promise<Tool[]>;
const providers: ToolProvider[] = [];

export function registerTool(tool: Tool) {
  tools.set(tool.name, tool);
}

export function registerToolProvider(p: ToolProvider) {
  providers.push(p);
}

async function dynamicTools(): Promise<Tool[]> {
  const out: Tool[] = [];
  for (const p of providers) {
    try {
      out.push(...(await p()));
    } catch (err) {
      logger.warn({ err }, 'tool provider failed');
    }
  }
  return out;
}

export function isReadonlyTool(t: Tool): boolean {
  return t.permission === 'readonly' || t.readonly === true;
}

export async function getTool(name: string): Promise<Tool | undefined> {
  return tools.get(name) ?? (await dynamicTools()).find((t) => t.name === name);
}

export type ToolPolicy = 'auto' | 'ask' | 'off';

/** Owner overrides per tool (Settings → Tools), cached briefly. */
let policyCache: { at: number; map: Record<string, ToolPolicy> } | null = null;
export async function toolPolicies(): Promise<Record<string, ToolPolicy>> {
  if (policyCache && Date.now() - policyCache.at < 5000) return policyCache.map;
  const { getSetting } = await import('../settings/store.js');
  const map = ((await getSetting<Record<string, ToolPolicy>>('tool_policy').catch(() => undefined)) ?? {}) as Record<string, ToolPolicy>;
  policyCache = { at: Date.now(), map };
  return map;
}
export function clearToolPolicyCache() {
  policyCache = null;
}

/** Default smart-mode behaviour of a tool, before owner overrides. */
export function defaultSmartBehaviour(t: Tool): 'auto' | 'ask' | 'depends' {
  if (t.askWhen) return 'depends';
  return t.permission === 'dangerous' ? 'ask' : 'auto';
}

/** Whether this call needs the owner's approval. */
export function needsApproval(t: Tool, input: Record<string, unknown>, mode: PermissionMode, policy?: ToolPolicy): boolean {
  if (mode === 'root') return false;
  if (policy === 'ask') return true;
  if (policy === 'auto') return false;
  return t.askWhen ? t.askWhen(input) : t.permission === 'dangerous';
}

export async function allTools(): Promise<Tool[]> {
  return [...tools.values(), ...(await dynamicTools())];
}

/** Whether a tool is usable here: not switched off, inside the agent's tool list, allowed by the mode. */
export function toolUsable(t: Tool, mode: PermissionMode, policy: ToolPolicy | undefined, agentTools?: string[] | null): boolean {
  if (policy === 'off') return false;
  if (agentTools?.length && !agentTools.includes(t.name)) return false;
  return mode !== 'readonly' || isReadonlyTool(t);
}

/** Tools offered to the model (readonly runs only see read-only tools; agents may have a tool list). */
export async function toolDefs(mode: PermissionMode = 'smart', agentTools?: string[] | null): Promise<LlmToolDef[]> {
  const policy = await toolPolicies();
  return (await allTools())
    .filter((t) => toolUsable(t, mode, policy[t.name], agentTools))
    .map((t) => ({ name: t.name, description: t.description, parameters: t.schema }));
}

/** Synchronous list of built-in tool definitions (no dynamic providers). */
export function builtinToolDefs(): LlmToolDef[] {
  return [...tools.values()].map((t) => ({ name: t.name, description: t.description, parameters: t.schema }));
}

async function runSafely(tool: Tool, input: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
  try {
    return await tool.run(input, ctx);
  } catch (err) {
    return { ok: false, content: `${tool.name} error: ${(err as Error).message ?? String(err)}`, isError: true };
  }
}

/**
 * Execute a tool with permission gating.
 *  readonly: only read-only tools.
 *  smart:    dangerous tools need an approval; the call waits for the owner's
 *            decision and runs ONLY if it was approved.
 *  root:     everything runs without approval.
 */
export async function executeTool(
  name: string,
  input: Record<string, unknown>,
  ctx: ToolContext,
  mode: PermissionMode = ctx.mode ?? 'smart',
): Promise<ToolResult> {
  const tool = await getTool(name);
  if (!tool) return { ok: false, content: `Unknown tool: ${name}`, isError: true };
  const runCtx: ToolContext = { ...ctx, mode };

  const policy = (await toolPolicies())[name];
  if (policy === 'off') return { ok: false, content: `Tool ${name} is switched off by the owner.`, isError: true };
  if (ctx.allowedTools?.length && !ctx.allowedTools.includes(name)) {
    return { ok: false, content: `Tool ${name} is not in this agent's tool list.`, isError: true };
  }
  if (mode === 'readonly' && !isReadonlyTool(tool)) {
    return {
      ok: false,
      content: `Tool ${name} is not available in readonly mode (it modifies state or has side effects).`,
      isError: true,
    };
  }
  if (!needsApproval(tool, input, mode, policy)) return runSafely(tool, input, runCtx);

  // smart + risky call → approval inbox
  const approvalId = await createApproval({
    tool: name,
    input,
    agentId: ctx.agentId,
    projectId: ctx.projectId,
    conversationId: ctx.conversationId,
  });
  const timeoutMs = ctx.approvalTimeoutMs ?? undefined;
  if (timeoutMs === 0) {
    return { ok: false, content: `Tool ${name} is awaiting approval (${approvalId}).`, isError: true };
  }
  const decision = await waitForDecision(approvalId, { signal: ctx.signal, timeoutMs });
  if (!decision) return { ok: false, content: `Tool ${name} was not approved in time (approval ${approvalId} expired).`, isError: true };
  if (decision.status !== 'approved') return { ok: false, content: `The owner denied ${name}.`, isError: true };
  return runSafely(tool, input, runCtx);
}
