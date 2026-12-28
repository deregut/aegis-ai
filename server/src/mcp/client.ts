import { db } from '../db/client.js';
import { mcpServers } from '../db/schema.js';
import { eq } from 'drizzle-orm';
import { readAttachedSecret } from '../vault/vault.js';
import { assertPublicUrl } from '../tools/ssrf.js';
import { getSetting } from '../settings/store.js';
import { readSse } from '../llm/sse.js';
import { registerToolProvider, type Tool } from '../tools/registry.js';
import { logger } from '../lib/logger.js';
import { getOAuthAccessToken } from './oauth.js';

/**
 * MCP client over Streamable HTTP (protocol 2025-06-18): initialize once per
 * server and reuse the session, send notifications/initialized, include
 * MCP-Protocol-Version on every request, and accept JSON or SSE responses.
 * Remote tools are exposed to the model as `mcp__<server>__<tool>` (always
 * approval-gated as dangerous).
 */

export interface McpServerConfig {
  id: string;
  name: string;
  transport: string;
  url: string;
  headersSecretId?: string | null;
  /** 'token' (static header token, default) | 'oauth' */
  authType?: string;
  oauthSecretId?: string | null;
}

const PROTOCOL_VERSION = '2025-06-18';
const SESSION_TTL_MS = 10 * 60 * 1000;

interface Session {
  id?: string;
  protocolVersion: string;
  at: number;
}
const sessions = new Map<string, Session>();
let rpcId = 1;

export async function listMcpServers(): Promise<McpServerConfig[]> {
  const rows = await db.select().from(mcpServers).where(eq(mcpServers.enabled, true));
  return rows.map(toConfig);
}

function toConfig(r: typeof mcpServers.$inferSelect): McpServerConfig {
  return { id: r.id, name: r.name, transport: r.transport, url: r.url, headersSecretId: r.headersSecretId, authType: r.authType, oauthSecretId: r.oauthSecretId };
}

export async function getMcpServer(id: string): Promise<McpServerConfig | null> {
  const [r] = await db.select().from(mcpServers).where(eq(mcpServers.id, id));
  return r ? toConfig(r) : null;
}

/** Private/LAN MCP servers are refused unless the owner enabled `mcp_allow_private_hosts`. */
async function checkUrl(url: string): Promise<void> {
  const allowPrivate = (await getSetting<boolean>('mcp_allow_private_hosts').catch(() => false)) === true;
  if (allowPrivate) {
    const u = new URL(url);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('MCP URL must be http(s)');
    return;
  }
  await assertPublicUrl(url);
}

async function baseHeaders(server: McpServerConfig, session?: Session, forceRefresh = false): Promise<Record<string, string>> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
  };
  if (session) {
    headers['MCP-Protocol-Version'] = session.protocolVersion;
    if (session.id) headers['Mcp-Session-Id'] = session.id;
  }
  if (server.authType === 'oauth') {
    // OAuth 2.1: a vault-stored access token, refreshed when it expires.
    headers.Authorization = `Bearer ${await getOAuthAccessToken(server, { force: forceRefresh })}`;
  } else if (server.headersSecretId) {
    // The token belongs to this server row, so it is always sent to it.
    // Never fall back to an unauthenticated request: say why it can't be sent.
    const r = await readAttachedSecret(server.headersSecretId);
    if ('error' in r) {
      throw new Error(
        r.error === 'decrypt'
          ? `MCP: the saved token for "${server.name}" can't be decrypted (ENCRYPTION_KEY changed since it was saved). Delete the server and add it again with the token.`
          : `MCP: the saved token for "${server.name}" is no longer in the vault. Delete the server and add it again with the token.`,
      );
    }
    const secret = r.value.trim();
    headers.Authorization = /^(bearer|basic|token)\s/i.test(secret) ? secret : `Bearer ${secret}`;
  }
  return headers;
}

/** An HTTP failure with what the server said, so the cause is visible in the UI. */
async function httpError(step: string, res: Response, headers: Record<string, string>): Promise<Error> {
  let body = '';
  try {
    body = (await res.text()).replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 300);
  } catch {
    /* body unreadable */
  }
  const parts = [`MCP ${step} HTTP ${res.status}${res.statusText ? ` ${res.statusText}` : ''}`];
  parts.push(headers.Authorization ? 'token sent' : 'no token sent');
  const auth = res.headers.get('www-authenticate');
  if (auth) parts.push(`WWW-Authenticate: ${auth.slice(0, 200)}`);
  const via = res.headers.get('server') ?? res.headers.get('via');
  if (via) parts.push(`server: ${via.slice(0, 60)}`);
  if (res.redirected) parts.push(`redirected to ${res.url}`);
  if (body) parts.push(`response: ${body}`);
  return new Error(parts.join(' · '));
}

/** Read a JSON-RPC response with the given id from a JSON or SSE body. */
async function readResponse(res: Response, id: number, signal?: AbortSignal): Promise<any> {
  const ct = res.headers.get('content-type') ?? '';
  if (ct.includes('text/event-stream')) {
    if (!res.body) throw new Error('MCP: empty SSE body');
    for await (const data of readSse(res.body, signal)) {
      if (!data) continue;
      let msg: any;
      try {
        msg = JSON.parse(data);
      } catch {
        continue;
      }
      for (const m of Array.isArray(msg) ? msg : [msg]) {
        if (m && m.id === id && ('result' in m || 'error' in m)) return m; // readSse cancels the stream on return
      }
    }
    throw new Error('MCP: stream ended without a response');
  }
  const json: any = await res.json();
  const list = Array.isArray(json) ? json : [json];
  return list.find((m) => m?.id === id) ?? json;
}

async function initialize(server: McpServerConfig, signal?: AbortSignal): Promise<Session> {
  await checkUrl(server.url);
  const id = rpcId++;
  let initHeaders = await baseHeaders(server);
  const send = () =>
    fetch(server.url, {
      method: 'POST',
      headers: initHeaders,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id,
        method: 'initialize',
        params: { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'aegis', version: '1.1.0' } },
      }),
      signal,
    });
  let res = await send();
  if (res.status === 401 && server.authType === 'oauth') {
    // The access token was rejected: refresh it once and retry.
    await res.body?.cancel();
    initHeaders = await baseHeaders(server, undefined, true);
    res = await send();
  }
  if (!res.ok) throw await httpError('initialize', res, initHeaders);
  const sessionId = res.headers.get('mcp-session-id') ?? undefined;
  const msg = await readResponse(res, id, signal);
  if (msg?.error) throw new Error(msg.error.message ?? 'MCP initialize error');
  const session: Session = { id: sessionId, protocolVersion: msg?.result?.protocolVersion ?? PROTOCOL_VERSION, at: Date.now() };
  await fetch(server.url, {
    method: 'POST',
    headers: await baseHeaders(server, session),
    body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    signal,
  })
    .then((r) => r.body?.cancel())
    .catch(() => {});
  sessions.set(server.id, session);
  return session;
}

async function getSession(server: McpServerConfig, signal?: AbortSignal): Promise<Session> {
  const s = sessions.get(server.id);
  if (s && Date.now() - s.at < SESSION_TTL_MS) return s;
  return initialize(server, signal);
}

export async function mcpRequest(server: McpServerConfig, method: string, params?: unknown, timeoutMs = 60_000, outerSignal?: AbortSignal): Promise<unknown> {
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = outerSignal ? AbortSignal.any([outerSignal, timeout]) : timeout;
  let refreshed = false;
  let forceRefresh = false;
  for (let attempt = 0; attempt < 3; attempt++) {
    const session = await getSession(server, signal);
    const id = rpcId++;
    const reqHeaders = await baseHeaders(server, session, forceRefresh);
    forceRefresh = false;
    const res = await fetch(server.url, {
      method: 'POST',
      headers: reqHeaders,
      body: JSON.stringify({ jsonrpc: '2.0', id, method, params: params ?? {} }),
      signal,
    });
    // 404 with a session id = session expired on the server: re-initialize once.
    if (res.status === 404 && session.id && attempt === 0) {
      sessions.delete(server.id);
      await res.body?.cancel();
      continue;
    }
    // OAuth access token rejected mid-session: refresh once and retry.
    if (res.status === 401 && server.authType === 'oauth' && !refreshed) {
      refreshed = true;
      forceRefresh = true;
      await res.body?.cancel();
      continue;
    }
    if (!res.ok) throw await httpError(method, res, reqHeaders);
    session.at = Date.now();
    const msg = await readResponse(res, id, signal);
    if (msg?.error) throw new Error(msg.error.message ?? 'MCP error');
    return msg?.result;
  }
  throw new Error('MCP session could not be re-established');
}

export async function mcpListTools(server: McpServerConfig): Promise<any[]> {
  const out: any[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 10; page++) {
    const result: any = await mcpRequest(server, 'tools/list', cursor ? { cursor } : {});
    out.push(...(result?.tools ?? []));
    cursor = result?.nextCursor;
    if (!cursor) break;
  }
  return out;
}

export async function mcpCallTool(server: McpServerConfig, name: string, args: unknown, signal?: AbortSignal): Promise<{ content: string; isError?: boolean }> {
  const result: any = await mcpRequest(server, 'tools/call', { name, arguments: args ?? {} }, 120_000, signal);
  const text = (result?.content ?? [])
    .map((c: any) => (c.type === 'text' ? c.text : c.type === 'resource' ? (c.resource?.text ?? c.resource?.uri ?? '') : `[${c.type ?? 'content'}]`))
    .join('\n');
  const structured = result?.structuredContent ? `\n${JSON.stringify(result.structuredContent).slice(0, 4000)}` : '';
  return { content: (text || '(no content)') + structured, isError: result?.isError ?? false };
}

// ── expose remote tools to the model ────────────────────────────────────────
function slug(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 20) || 'server';
}

let toolCache: { at: number; tools: Tool[] } | null = null;
const TOOL_CACHE_MS = 5 * 60 * 1000;

export function invalidateMcpToolCache(): void {
  toolCache = null;
  sessions.clear();
}

async function remoteTools(): Promise<Tool[]> {
  if (toolCache && Date.now() - toolCache.at < TOOL_CACHE_MS) return toolCache.tools;
  const out: Tool[] = [];
  for (const server of await listMcpServers()) {
    try {
      for (const t of await mcpListTools(server)) {
        const name = `mcp__${slug(server.name)}__${String(t.name).replace(/[^a-zA-Z0-9_-]/g, '_')}`.slice(0, 64);
        out.push({
          name,
          description: `[MCP ${server.name}] ${t.description ?? t.name}`.slice(0, 1000),
          schema: (t.inputSchema && typeof t.inputSchema === 'object' ? t.inputSchema : { type: 'object', properties: {} }) as Record<string, unknown>,
          // Annotations are hints from the remote server: a tool it marks read-only
          // runs without asking in smart mode; everything else asks.
          permission: 'dangerous',
          askWhen: () => !(t.annotations?.readOnlyHint === true),
          async run(input, ctx) {
            const r = await mcpCallTool(server, t.name, input, ctx.signal);
            return { ok: !r.isError, content: r.content, isError: r.isError };
          },
        });
      }
    } catch (err) {
      logger.warn({ err, server: server.name }, 'MCP tools/list failed');
    }
  }
  toolCache = { at: Date.now(), tools: out };
  return out;
}

registerToolProvider(remoteTools);
