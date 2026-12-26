import { db } from '../db/client.js';
import { mcpServers } from '../db/schema.js';
import { eq } from 'drizzle-orm';
import { resolveSecretForHost } from '../vault/vault.js';

/**
 * MCP client over Streamable HTTP transport (protocol version 2025-06-18).
 * Remote MCP servers are configured in the UI; headers can be filled from
 * vault secrets. Includes initialize + session handling and SSE streaming
 * response parsing.
 */
export interface McpServerConfig {
  id: string;
  name: string;
  transport: string;
  url: string;
  headersSecretId?: string | null;
}

const PROTOCOL_VERSION = '2025-06-18';

function jsonRpc(id: number, method: string, params?: unknown) {
  return { jsonrpc: '2.0', id, method, params: params ?? {} };
}

export async function listMcpServers(): Promise<McpServerConfig[]> {
  const rows = await db.select().from(mcpServers).where(eq(mcpServers.enabled, true));
  return rows.map((r) => ({ id: r.id, name: r.name, transport: r.transport, url: r.url, headersSecretId: r.headersSecretId }));
}

async function buildHeaders(server: McpServerConfig, host: string, sessionId?: string): Promise<Record<string, string>> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'Accept': 'application/json, text/event-stream',
  };
  if (sessionId) headers['Mcp-Session-Id'] = sessionId;
  if (server.headersSecretId) {
    const secret = await resolveSecretForHost('mcp:' + server.headersSecretId, host);
    if (secret) headers.Authorization = `Bearer ${secret}`;
  }
  return headers;
}

async function readSse(body: ReadableStream<Uint8Array> | null): Promise<AsyncIterable<string>> {
  if (!body) return (async function* () {})();
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  return {
    async *[Symbol.asyncIterator]() {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let idx;
        while ((idx = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, idx).trim();
          buffer = buffer.slice(idx + 1);
          if (line.startsWith('data:')) yield line.slice(5).trim();
        }
      }
    },
  };
}

export interface McpSession {
  server: McpServerConfig;
  sessionId?: string;
}

/** Initialize a session with an MCP server (returns a session that can be reused). */
export async function mcpInitialize(server: McpServerConfig): Promise<McpSession> {
  const host = new URL(server.url).hostname;
  const headers = await buildHeaders(server, host);
  const res = await fetch(server.url, {
    method: 'POST',
    headers,
    body: JSON.stringify(jsonRpc(1, 'initialize', {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: 'aegis', version: '1.0.0' },
    })),
  });
  if (!res.ok) throw new Error(`MCP initialize HTTP ${res.status}`);
  const sessionId = res.headers.get('mcp-session-id') ?? undefined;
  const json: any = await res.json();
  if (json.error) throw new Error(json.error.message ?? 'MCP initialize error');
  // after initialize, send notifications/initialized (fire-and-forget)
  if (sessionId) {
    const h2 = await buildHeaders(server, host, sessionId);
    fetch(server.url, {
      method: 'POST',
      headers: h2,
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} }),
    }).catch(() => {});
  }
  return { server, sessionId };
}

export async function mcpRequest(
  server: McpServerConfig,
  method: string,
  params?: unknown,
  timeoutMs = 30_000,
): Promise<unknown> {
  // Always initialize first to get a valid session
  const session = await mcpInitialize(server);
  const host = new URL(server.url).hostname;
  const headers = await buildHeaders(server, host, session.sessionId);
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), timeoutMs);
  try {
    const res = await fetch(server.url, {
      method: 'POST',
      headers,
      body: JSON.stringify(jsonRpc(1, method, params)),
      signal: abort.signal,
    });
    if (!res.ok) throw new Error(`MCP HTTP ${res.status}`);
    const ct = res.headers.get('content-type') ?? '';
    if (ct.includes('text/event-stream')) {
      // SSE stream: collect data lines and parse last JSON
      let lastJson: any;
      const sse = await readSse(res.body);
      for await (const line of sse) {
        if (!line) continue;
        try {
          const parsed = JSON.parse(line);
          if (parsed.error) throw new Error(parsed.error.message ?? 'MCP SSE error');
          if (parsed.result && !parsed.id) continue; // stream continuation event
          lastJson = parsed;
        } catch (e) {
          if ((e as Error).message.startsWith('MCP')) throw e;
        }
      }
      if (lastJson?.error) throw new Error(lastJson.error.message ?? 'MCP error');
      return lastJson?.result;
    }
    const json: any = await res.json();
    if (json.error) throw new Error(json.error.message ?? 'MCP error');
    return json.result;
  } finally {
    clearTimeout(timer);
  }
}

export async function mcpListTools(server: McpServerConfig): Promise<any[]> {
  const result: any = await mcpRequest(server, 'tools/list');
  return result?.tools ?? [];
}

export async function mcpCallTool(
  server: McpServerConfig,
  name: string,
  args: unknown,
): Promise<{ content: string; isError?: boolean }> {
  const result: any = await mcpRequest(server, 'tools/call', { name, arguments: args });
  const text = (result?.content ?? [])
    .map((c: any) => c.text ?? c.content ?? JSON.stringify(c))
    .join('\n');
  return { content: text, isError: result?.isError ?? false };
}

export { mcpServers };
