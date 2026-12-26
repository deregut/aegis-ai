import { tools, executeTool, isReadonlyTool, type Tool, type ToolContext } from '../tools/registry.js';
import type { PermissionMode } from '../permissions/gate.js';

export interface McpRequest {
  jsonrpc: '2.0';
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export interface McpResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string };
}

const SERVER_INFO = { name: 'aegis', version: '1.1.0' };
const SUPPORTED = ['2025-06-18', '2025-03-26', '2024-11-05'];

/** Built-in tools an external client may use in `mode` (never approval-gated ones below root). */
function allowed(t: Tool, mode: PermissionMode): boolean {
  if (mode === 'readonly') return isReadonlyTool(t);
  if (mode === 'smart') return t.permission !== 'dangerous';
  return true;
}

function toMcpTool(def: Tool) {
  const p = def.schema as { properties?: Record<string, unknown>; required?: string[] };
  return {
    name: def.name,
    description: def.description,
    inputSchema: { type: 'object', properties: p?.properties ?? {}, ...(p?.required ? { required: p.required } : {}) },
  };
}

/**
 * Handle one MCP JSON-RPC message (notifications return undefined).
 * `mode` caps what external clients may run (dangerous tools are only
 * available in root mode, because nobody can answer an approval mid-request).
 */
export async function handleMcpRequest(req: McpRequest, ctx: Partial<ToolContext> & { mode: PermissionMode }): Promise<McpResponse | undefined> {
  const isNotification = req.id === undefined || req.id === null;
  const base: McpResponse = { jsonrpc: '2.0', id: req.id ?? null };
  switch (req.method) {
    case 'initialize': {
      const asked = String((req.params as any)?.protocolVersion ?? '');
      const protocolVersion = SUPPORTED.includes(asked) ? asked : SUPPORTED[0];
      return { ...base, result: { protocolVersion, capabilities: { tools: { listChanged: false } }, serverInfo: SERVER_INFO } };
    }
    case 'ping':
      return isNotification ? undefined : { ...base, result: {} };
    case 'tools/list': {
      const defs = [...tools.values()].filter((t) => allowed(t, ctx.mode));
      return { ...base, result: { tools: defs.map(toMcpTool) } };
    }
    case 'tools/call': {
      const name = String((req.params as any)?.name ?? '');
      const args = ((req.params as any)?.arguments ?? {}) as Record<string, unknown>;
      if (!name) return { ...base, error: { code: -32602, message: 'tool name required' } };
      const tool = tools.get(name);
      if (!tool || !allowed(tool, ctx.mode)) return { ...base, error: { code: -32602, message: `tool not available: ${name}` } };
      const result = await executeTool(
        name,
        args,
        { projectId: ctx.projectId ?? null, agentId: null, conversationId: null, signal: ctx.signal, approvalTimeoutMs: 0, mode: ctx.mode },
        ctx.mode,
      );
      return {
        ...base,
        result: {
          content: [{ type: 'text', text: result.content }],
          isError: !result.ok,
          ...(result.data !== undefined ? { structuredContent: typeof result.data === 'object' && !Array.isArray(result.data) ? result.data : { data: result.data } } : {}),
        },
      };
    }
    default:
      if (req.method?.startsWith('notifications/')) return undefined;
      return isNotification ? undefined : { ...base, error: { code: -32601, message: `Method not found: ${req.method}` } };
  }
}
