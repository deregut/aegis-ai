import { toolDefs, executeTool, type ToolContext } from '../tools/registry.js';

export interface McpRequest {
  jsonrpc: '2.0';
  id: string | number;
  method: string;
  params?: Record<string, unknown>;
}

export interface McpResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string };
}

const SERVER_INFO = {
  name: 'aegis',
  version: '1.0.0',
};

const PROTOCOL_VERSION = '2025-06-18';

function toMcpTool(def: { name: string; description: string; parameters: Record<string, unknown> }) {
  return {
    name: def.name,
    description: def.description,
    inputSchema: {
      type: 'object',
      properties: (def.parameters as any)?.properties ?? {},
      ...(def.parameters as any)?.required ? { required: (def.parameters as any).required } : {},
    },
  };
}

/**
 * Handle a single MCP JSON-RPC request. Returns a response (or undefined for
 * notifications). `ctx` is passed through to executed tools.
 */
export async function handleMcpRequest(req: McpRequest, ctx?: Partial<ToolContext>): Promise<McpResponse | undefined> {
  const base: McpResponse = { jsonrpc: '2.0', id: req.id ?? null };

  switch (req.method) {
    case 'initialize': {
      const protocolVersion = (req.params as any)?.protocolVersion ?? PROTOCOL_VERSION;
      return {
        ...base,
        result: {
          protocolVersion,
          capabilities: { tools: {} },
          serverInfo: SERVER_INFO,
        },
      };
    }
    case 'notifications/initialized':
    case 'notifications/cancelled':
    case 'notifications/progress':
      // notifications have no id and no response
      return undefined;
    case 'tools/list': {
      const defs = toolDefs();
      return { ...base, result: { tools: defs.map(toMcpTool) } };
    }
    case 'tools/call': {
      const name = String((req.params as any)?.name ?? '');
      const args = ((req.params as any)?.arguments ?? {}) as Record<string, unknown>;
      if (!name) {
        return { ...base, error: { code: -32602, message: 'tool name required' } };
      }
      const result = await executeTool(name, args, {
        projectId: ctx?.projectId ?? null,
        agentId: ctx?.agentId ?? null,
        conversationId: ctx?.conversationId ?? null,
        signal: ctx?.signal,
      });
      return {
        ...base,
        result: {
          content: [
            {
              type: 'text',
              text: result.content,
              ...(result.isError ? { isError: true } : {}),
            },
          ],
          isError: result.isError ?? false,
          structuredContent: result.data ?? undefined,
        },
      };
    }
    case 'ping':
      return { ...base, result: {} };
    default:
      return { ...base, error: { code: -32601, message: `Method not found: ${req.method}` } };
  }
}
