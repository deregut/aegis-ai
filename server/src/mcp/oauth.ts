import { db } from '../db/client.js';
import { mcpOauthStates, mcpServers, secrets } from '../db/schema.js';
import { eq, lt } from 'drizzle-orm';
import { createSecret, readAttachedSecret, updateSecret, deleteSecret } from '../vault/vault.js';
import { encryptString, decryptString, getMasterKey, randomToken } from '../lib/crypto.js';
import { b64urlEncode } from '../lib/base64.js';
import { getSetting } from '../settings/store.js';
import { assertPublicUrl, safeFetch } from '../tools/ssrf.js';
import { logger } from '../lib/logger.js';

/**
 * OAuth 2.1 for remote MCP servers, per the MCP authorization spec
 * (2025-06-18):
 *
 *  1. discovery: the server's 401 WWW-Authenticate `resource_metadata`, else
 *     /.well-known/oauth-protected-resource (RFC 9728) → authorization server
 *     → its metadata (RFC 8414, then OpenID Connect discovery). Servers
 *     without protected-resource metadata fall back to the 2025-03-26 rules
 *     (the MCP server's origin is the authorization server, default endpoints);
 *  2. dynamic client registration (RFC 7591) when the server offers it,
 *     otherwise a client id the owner registered by hand;
 *  3. authorization code + PKCE (S256), `resource` indicator (RFC 8707),
 *     single-use `state` kept server-side (encrypted) for 10 minutes;
 *  4. tokens kept encrypted in the Secrets Vault (kind `mcp-oauth`, bound to
 *     the MCP server's host) and refreshed with the refresh token.
 */

export const CALLBACK_PATH = '/api/mcp/oauth/callback';
const STATE_TTL_MS = 10 * 60 * 1000;
/** refresh this long before the access token expires */
const EXPIRY_SKEW_MS = 60 * 1000;

// ── HTTP (SSRF-checked unless private hosts are allowed for MCP) ────────────
export interface OAuthHttpResponse {
  status: number;
  headers: Headers;
  text: string;
}
export type OAuthHttp = (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string }) => Promise<OAuthHttpResponse>;

export async function allowPrivateMcpHosts(): Promise<boolean> {
  return (await getSetting<boolean>('mcp_allow_private_hosts').catch(() => false)) === true;
}

/** The HTTP client OAuth requests use: SSRF-checked, or plain fetch when the owner allows private MCP hosts. */
export async function defaultOAuthHttp(): Promise<OAuthHttp> {
  const allowPrivate = await allowPrivateMcpHosts();
  return async (url, init = {}) => {
    const u = new URL(url);
    if (u.protocol !== 'https:' && !(allowPrivate && u.protocol === 'http:')) throw new Error(`OAuth endpoints must use https: ${u.origin}`);
    const headers = { Accept: 'application/json', ...(init.headers ?? {}) };
    if (allowPrivate) {
      const res = await fetch(url, { method: init.method ?? 'GET', headers, body: init.body, signal: AbortSignal.timeout(30_000) });
      return { status: res.status, headers: res.headers, text: await res.text() };
    }
    const r = await safeFetch(url, { method: init.method, headers, body: init.body, maxBytes: 1_000_000, timeoutMs: 30_000 });
    return { status: r.status, headers: r.headers, text: new TextDecoder().decode(r.body) };
  };
}

function parseJsonObject(text: string): Record<string, unknown> | null {
  try {
    const v = JSON.parse(text);
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

// ── pure helpers ────────────────────────────────────────────────────────────
/** Parse a WWW-Authenticate header's Bearer challenge parameters. */
export function parseWwwAuthenticate(header: string | null | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  const m = /bearer\s+(.*)$/i.exec(header);
  if (!m) return out;
  const re = /([a-zA-Z0-9_-]+)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^\s,]+))/g;
  let p: RegExpExecArray | null;
  while ((p = re.exec(m[1]))) out[p[1].toLowerCase()] = p[2] !== undefined ? p[2].replace(/\\(.)/g, '$1') : p[3];
  return out;
}

/** Canonical resource URI of an MCP server (RFC 8707 / MCP spec): no fragment, lowercase scheme+host, no trailing slash. */
export function canonicalResource(serverUrl: string): string {
  const u = new URL(serverUrl); // URL lowercases scheme and host
  u.hash = '';
  const s = u.toString();
  return u.search ? s : s.replace(/\/+$/, '');
}

/** RFC 9728 well-known locations for a resource URL: path-aware first, then the root. */
export function protectedResourceMetadataUrls(serverUrl: string): string[] {
  const u = new URL(serverUrl);
  const path = u.pathname.replace(/\/+$/, '');
  const root = `${u.origin}/.well-known/oauth-protected-resource`;
  return path ? [`${root}${path}`, root] : [root];
}

/** RFC 8414 + OpenID Connect discovery locations for an issuer, in the order the MCP spec gives. */
export function authServerMetadataUrls(issuer: string): string[] {
  const u = new URL(issuer);
  const path = u.pathname.replace(/\/+$/, '');
  if (!path) return [`${u.origin}/.well-known/oauth-authorization-server`, `${u.origin}/.well-known/openid-configuration`];
  return [
    `${u.origin}/.well-known/oauth-authorization-server${path}`,
    `${u.origin}/.well-known/openid-configuration${path}`,
    `${u.origin}${path}/.well-known/openid-configuration`,
  ];
}

export async function pkcePair(): Promise<{ verifier: string; challenge: string }> {
  const verifier = b64urlEncode(crypto.getRandomValues(new Uint8Array(32)));
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
  return { verifier, challenge: b64urlEncode(digest) };
}

// ── discovery ───────────────────────────────────────────────────────────────
export interface OAuthServerInfo {
  /** canonical resource the tokens are requested for */
  resource: string;
  issuer: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  registrationEndpoint?: string;
  /** scopes to request (from the 401 challenge, else the resource's scopes_supported) */
  scope?: string;
  tokenEndpointAuthMethods?: string[];
}

async function getJson(http: OAuthHttp, url: string): Promise<Record<string, unknown> | null> {
  try {
    const r = await http(url);
    if (r.status < 200 || r.status >= 300) return null;
    return parseJsonObject(r.text);
  } catch (e) {
    logger.debug({ err: e, url }, 'oauth metadata fetch failed');
    return null;
  }
}

export async function discoverOAuth(serverUrl: string, http: OAuthHttp): Promise<OAuthServerInfo> {
  const resourceFallback = canonicalResource(serverUrl);
  // 1. ask the MCP server itself: an unauthenticated request should answer 401 with a challenge.
  let challenge: Record<string, string> = {};
  try {
    const probe = await http(serverUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'aegis', version: '1.1.0' } } }),
    });
    if (probe.status === 401) challenge = parseWwwAuthenticate(probe.headers.get('www-authenticate'));
  } catch {
    /* unreachable now: discovery below will say what is missing */
  }

  // 2. protected resource metadata (RFC 9728)
  const prmUrls = challenge.resource_metadata ? [new URL(challenge.resource_metadata, serverUrl).toString()] : protectedResourceMetadataUrls(serverUrl);
  let prm: Record<string, unknown> | null = null;
  for (const u of prmUrls) if ((prm = await getJson(http, u))) break;

  let issuer: string;
  let resource = resourceFallback;
  let scope: string | undefined = challenge.scope;
  let legacy = false;
  if (prm && Array.isArray(prm.authorization_servers) && typeof prm.authorization_servers[0] === 'string') {
    issuer = prm.authorization_servers[0];
    if (typeof prm.resource === 'string' && prm.resource) {
      // Use the resource the server names when it is this server's origin.
      try {
        if (new URL(prm.resource).origin === new URL(serverUrl).origin) resource = prm.resource;
      } catch {
        /* keep the canonical URL */
      }
    }
    if (!scope && Array.isArray(prm.scopes_supported)) scope = prm.scopes_supported.filter((x) => typeof x === 'string').join(' ') || undefined;
  } else {
    // 2025-03-26 servers: the MCP server's origin is the authorization server.
    issuer = new URL(serverUrl).origin;
    legacy = true;
  }

  // 3. authorization server metadata (RFC 8414 / OIDC discovery)
  let meta: Record<string, unknown> | null = null;
  for (const u of authServerMetadataUrls(issuer)) if ((meta = await getJson(http, u))) break;
  if (!meta) {
    if (!legacy) throw new Error(`OAuth: no authorization server metadata found for ${issuer}`);
    const base = new URL(issuer).origin;
    meta = { authorization_endpoint: `${base}/authorize`, token_endpoint: `${base}/token`, registration_endpoint: `${base}/register` };
  }
  const authorizationEndpoint = typeof meta.authorization_endpoint === 'string' ? meta.authorization_endpoint : '';
  const tokenEndpoint = typeof meta.token_endpoint === 'string' ? meta.token_endpoint : '';
  if (!authorizationEndpoint || !tokenEndpoint) throw new Error('OAuth: the authorization server metadata has no authorization or token endpoint');
  const methods = Array.isArray(meta.code_challenge_methods_supported) ? (meta.code_challenge_methods_supported as unknown[]) : null;
  if (methods && !methods.includes('S256')) throw new Error('OAuth: the authorization server does not support PKCE (S256), which OAuth 2.1 requires');
  return {
    resource,
    issuer: typeof meta.issuer === 'string' ? meta.issuer : issuer,
    authorizationEndpoint,
    tokenEndpoint,
    registrationEndpoint: typeof meta.registration_endpoint === 'string' ? meta.registration_endpoint : undefined,
    scope,
    tokenEndpointAuthMethods: Array.isArray(meta.token_endpoint_auth_methods_supported) ? (meta.token_endpoint_auth_methods_supported as string[]) : undefined,
  };
}

// ── client registration & tokens ────────────────────────────────────────────
export type ClientAuthMethod = 'none' | 'client_secret_basic' | 'client_secret_post';

export interface OAuthClient {
  clientId: string;
  clientSecret?: string;
  authMethod: ClientAuthMethod;
}

/** Dynamic client registration (RFC 7591) as a public client using PKCE. */
export async function registerClient(info: OAuthServerInfo, redirectUri: string, http: OAuthHttp): Promise<OAuthClient> {
  if (!info.registrationEndpoint) throw new Error('OAuth: this authorization server has no dynamic client registration; enter a client id registered for Aegis');
  const r = await http(info.registrationEndpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      client_name: 'Aegis AI',
      redirect_uris: [redirectUri],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
      ...(info.scope ? { scope: info.scope } : {}),
    }),
  });
  const body = parseJsonObject(r.text);
  if (r.status < 200 || r.status >= 300 || !body || typeof body.client_id !== 'string') {
    throw new Error(`OAuth: client registration failed (HTTP ${r.status})${body?.error ? `: ${String(body.error)}${body.error_description ? ` — ${String(body.error_description)}` : ''}` : ''}`);
  }
  const secret = typeof body.client_secret === 'string' ? body.client_secret : undefined;
  const method = String(body.token_endpoint_auth_method ?? (secret ? 'client_secret_basic' : 'none')) as ClientAuthMethod;
  return { clientId: body.client_id, clientSecret: secret, authMethod: secret ? (method === 'client_secret_post' ? 'client_secret_post' : 'client_secret_basic') : 'none' };
}

/** Client auth for a manually registered client: a secret goes where the server says it accepts it. */
export function manualClient(info: OAuthServerInfo, clientId: string, clientSecret?: string): OAuthClient {
  if (!clientSecret) return { clientId, authMethod: 'none' };
  const methods = info.tokenEndpointAuthMethods ?? [];
  return { clientId, clientSecret, authMethod: methods.length && !methods.includes('client_secret_basic') && methods.includes('client_secret_post') ? 'client_secret_post' : 'client_secret_basic' };
}

export function buildAuthorizationUrl(info: OAuthServerInfo, client: OAuthClient, p: { redirectUri: string; state: string; challenge: string }): string {
  const u = new URL(info.authorizationEndpoint);
  u.searchParams.set('response_type', 'code');
  u.searchParams.set('client_id', client.clientId);
  u.searchParams.set('redirect_uri', p.redirectUri);
  u.searchParams.set('code_challenge', p.challenge);
  u.searchParams.set('code_challenge_method', 'S256');
  u.searchParams.set('state', p.state);
  u.searchParams.set('resource', info.resource);
  if (info.scope) u.searchParams.set('scope', info.scope);
  return u.toString();
}

export interface OAuthTokens {
  accessToken: string;
  refreshToken?: string;
  /** epoch ms; undefined = no expiry given */
  expiresAt?: number;
  tokenType: string;
  scope?: string;
}

async function tokenRequest(tokenEndpoint: string, client: OAuthClient, params: Record<string, string>, http: OAuthHttp, now = Date.now()): Promise<OAuthTokens> {
  const form = new URLSearchParams(params);
  const headers: Record<string, string> = { 'Content-Type': 'application/x-www-form-urlencoded' };
  if (client.authMethod === 'client_secret_basic' && client.clientSecret) {
    const enc = (s: string) => encodeURIComponent(s).replace(/%20/g, '+');
    headers.Authorization = `Basic ${btoa(`${enc(client.clientId)}:${enc(client.clientSecret)}`)}`;
  } else {
    form.set('client_id', client.clientId);
    if (client.authMethod === 'client_secret_post' && client.clientSecret) form.set('client_secret', client.clientSecret);
  }
  const r = await http(tokenEndpoint, { method: 'POST', headers, body: form.toString() });
  const body = parseJsonObject(r.text);
  if (r.status < 200 || r.status >= 300 || !body || typeof body.access_token !== 'string') {
    const err = new Error(`OAuth: token request failed (HTTP ${r.status})${body?.error ? `: ${String(body.error)}${body.error_description ? ` — ${String(body.error_description)}` : ''}` : ''}`);
    (err as Error & { oauthError?: string }).oauthError = typeof body?.error === 'string' ? body.error : undefined;
    throw err;
  }
  const expiresIn = Number(body.expires_in);
  return {
    accessToken: body.access_token,
    refreshToken: typeof body.refresh_token === 'string' ? body.refresh_token : undefined,
    expiresAt: Number.isFinite(expiresIn) && expiresIn > 0 ? now + expiresIn * 1000 : undefined,
    tokenType: typeof body.token_type === 'string' ? body.token_type : 'Bearer',
    scope: typeof body.scope === 'string' ? body.scope : undefined,
  };
}

export function exchangeCode(
  info: Pick<OAuthServerInfo, 'tokenEndpoint' | 'resource'>,
  client: OAuthClient,
  p: { code: string; verifier: string; redirectUri: string },
  http: OAuthHttp,
): Promise<OAuthTokens> {
  return tokenRequest(info.tokenEndpoint, client, { grant_type: 'authorization_code', code: p.code, redirect_uri: p.redirectUri, code_verifier: p.verifier, resource: info.resource }, http);
}

export async function refreshTokens(info: Pick<OAuthServerInfo, 'tokenEndpoint' | 'resource'>, client: OAuthClient, refreshToken: string, http: OAuthHttp): Promise<OAuthTokens> {
  const t = await tokenRequest(info.tokenEndpoint, client, { grant_type: 'refresh_token', refresh_token: refreshToken, resource: info.resource }, http);
  // Servers that don't rotate refresh tokens omit it: keep the old one.
  return { ...t, refreshToken: t.refreshToken ?? refreshToken };
}

/** True when the access token is missing or (about to be) expired. */
export function needsRefresh(t: { accessToken?: string; expiresAt?: number }, now = Date.now()): boolean {
  if (!t.accessToken) return true;
  return t.expiresAt !== undefined && t.expiresAt - EXPIRY_SKEW_MS <= now;
}

// ── stored state ────────────────────────────────────────────────────────────
/** What the vault secret of an OAuth MCP server holds (encrypted JSON). */
export interface OAuthBundle extends OAuthClient {
  v: 1;
  issuer: string;
  tokenEndpoint: string;
  resource: string;
  redirectUri: string;
  accessToken?: string;
  refreshToken?: string;
  expiresAt?: number;
  tokenType?: string;
  scope?: string;
}

interface PendingAuth {
  verifier: string;
  returnTo: string;
  bundle: OAuthBundle;
}

interface ServerRow {
  id: string;
  name: string;
  url: string;
  oauthSecretId?: string | null;
}

async function readBundle(secretId: string, serverName: string): Promise<OAuthBundle> {
  const r = await readAttachedSecret(secretId);
  if ('error' in r) {
    throw new Error(
      r.error === 'decrypt'
        ? `MCP: the OAuth tokens for "${serverName}" can't be decrypted (ENCRYPTION_KEY changed). Connect it again on the MCP page.`
        : `MCP: the OAuth tokens for "${serverName}" are no longer in the vault. Connect it again on the MCP page.`,
    );
  }
  const b = parseJsonObject(r.value) as OAuthBundle | null;
  if (!b || b.v !== 1 || !b.clientId || !b.tokenEndpoint) throw new Error(`MCP: the saved OAuth data for "${serverName}" is unreadable. Connect it again on the MCP page.`);
  return b;
}

/** Start an authorization: returns the URL the owner's browser opens. */
export async function startOAuth(
  server: ServerRow,
  opts: { redirectUri: string; returnTo: string; clientId?: string; clientSecret?: string; http?: OAuthHttp },
): Promise<{ authorizationUrl: string; registered: boolean }> {
  const http = opts.http ?? (await defaultOAuthHttp());
  if (!(await allowPrivateMcpHosts())) await assertPublicUrl(server.url);
  const info = await discoverOAuth(server.url, http);
  let client: OAuthClient;
  let registered = false;
  const prev = server.oauthSecretId ? await readBundle(server.oauthSecretId, server.name).catch(() => null) : null;
  if (opts.clientId) client = manualClient(info, opts.clientId, opts.clientSecret);
  else if (prev && prev.issuer === info.issuer && prev.redirectUri === opts.redirectUri) client = { clientId: prev.clientId, clientSecret: prev.clientSecret, authMethod: prev.authMethod };
  else {
    client = await registerClient(info, opts.redirectUri, http);
    registered = true;
  }
  const { verifier, challenge } = await pkcePair();
  const state = randomToken(32);
  const pending: PendingAuth = {
    verifier,
    returnTo: opts.returnTo,
    bundle: { v: 1, ...client, issuer: info.issuer, tokenEndpoint: info.tokenEndpoint, resource: info.resource, redirectUri: opts.redirectUri, scope: info.scope },
  };
  const enc = await encryptString(JSON.stringify(pending), await getMasterKey());
  await db.delete(mcpOauthStates).where(lt(mcpOauthStates.expiresAt, new Date()));
  await db.insert(mcpOauthStates).values({ state, serverId: server.id, ciphertext: enc.ciphertext, iv: enc.iv, authTag: enc.authTag, expiresAt: new Date(Date.now() + STATE_TTL_MS) });
  return { authorizationUrl: buildAuthorizationUrl(info, client, { redirectUri: opts.redirectUri, state, challenge }), registered };
}

/** Finish an authorization from the callback: exchanges the code and saves the tokens. */
export async function completeOAuth(state: string, code: string, opts: { http?: OAuthHttp } = {}): Promise<{ serverId: string; returnTo: string }> {
  // DELETE … RETURNING: a state can be used exactly once.
  const [row] = await db.delete(mcpOauthStates).where(eq(mcpOauthStates.state, state)).returning();
  if (!row) throw new OAuthStateError('this sign-in link is unknown or was already used; start again from the MCP page');
  const pending = JSON.parse(await decryptString({ ciphertext: row.ciphertext, iv: row.iv, authTag: row.authTag }, await getMasterKey())) as PendingAuth;
  if (row.expiresAt.getTime() < Date.now()) throw Object.assign(new Error('the sign-in took longer than 10 minutes; start again from the MCP page'), { returnTo: pending.returnTo });
  const [server] = await db.select().from(mcpServers).where(eq(mcpServers.id, row.serverId));
  if (!server) throw Object.assign(new Error('the MCP server was removed'), { returnTo: pending.returnTo });
  try {
    const http = opts.http ?? (await defaultOAuthHttp());
    const tokens = await exchangeCode(pending.bundle, pending.bundle, { code, verifier: pending.verifier, redirectUri: pending.bundle.redirectUri }, http);
    const bundle: OAuthBundle = { ...pending.bundle, ...tokens };
    const value = JSON.stringify(bundle);
    let secretId = server.oauthSecretId;
    const existing = secretId ? await db.select({ id: secrets.id }).from(secrets).where(eq(secrets.id, secretId)) : [];
    if (secretId && existing.length) await updateSecret(secretId, { value });
    else {
      const slug = server.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 40);
      secretId = (await createSecret({ name: `mcp-oauth-${slug}-${Date.now().toString(36)}`, kind: 'mcp-oauth', value, allowedDomains: [new URL(server.url).hostname] })).id;
    }
    await db.update(mcpServers).set({ authType: 'oauth', oauthSecretId: secretId }).where(eq(mcpServers.id, server.id));
    return { serverId: server.id, returnTo: pending.returnTo };
  } catch (e) {
    throw Object.assign(e as Error, { returnTo: pending.returnTo });
  }
}

export class OAuthStateError extends Error {}

/** The authorization server reported an error: consume the state and say where to send the browser. */
export async function cancelOAuth(state: string): Promise<{ returnTo: string } | null> {
  const [row] = await db.delete(mcpOauthStates).where(eq(mcpOauthStates.state, state)).returning();
  if (!row) return null;
  try {
    const pending = JSON.parse(await decryptString({ ciphertext: row.ciphertext, iv: row.iv, authTag: row.authTag }, await getMasterKey())) as PendingAuth;
    return { returnTo: pending.returnTo };
  } catch {
    return null;
  }
}

const refreshing = new Map<string, Promise<string>>();

/**
 * A valid access token for an OAuth MCP server, refreshed when it expired
 * (or when `force`, after the server answered 401). Concurrent callers share
 * one refresh.
 */
export async function getOAuthAccessToken(server: ServerRow, opts: { force?: boolean; http?: OAuthHttp } = {}): Promise<string> {
  if (!server.oauthSecretId) throw new Error(`MCP: "${server.name}" uses OAuth but is not connected yet. Click Connect on the MCP page.`);
  const bundle = await readBundle(server.oauthSecretId, server.name);
  if (!opts.force && !needsRefresh(bundle)) return bundle.accessToken!;
  const key = server.id;
  const inFlight = refreshing.get(key);
  if (inFlight) return inFlight;
  const p = (async () => {
    if (!bundle.refreshToken) throw new Error(`MCP: the OAuth sign-in for "${server.name}" expired. Click Connect on the MCP page to sign in again.`);
    const http = opts.http ?? (await defaultOAuthHttp());
    let tokens: OAuthTokens;
    try {
      tokens = await refreshTokens(bundle, bundle, bundle.refreshToken, http);
    } catch (e) {
      const code = (e as Error & { oauthError?: string }).oauthError;
      if (code === 'invalid_grant') throw new Error(`MCP: the OAuth sign-in for "${server.name}" was revoked or expired. Click Connect on the MCP page to sign in again.`);
      throw e;
    }
    await updateSecret(server.oauthSecretId!, { value: JSON.stringify({ ...bundle, ...tokens } satisfies OAuthBundle) });
    return tokens.accessToken;
  })();
  refreshing.set(key, p);
  try {
    return await p;
  } finally {
    refreshing.delete(key);
  }
}

/** Remove the saved OAuth client/tokens of a server (only secrets Aegis created for it). */
export async function dropOAuthSecret(secretId: string | null | undefined): Promise<void> {
  if (!secretId) return;
  const [row] = await db.select({ kind: secrets.kind }).from(secrets).where(eq(secrets.id, secretId));
  if (row?.kind === 'mcp-oauth') await deleteSecret(secretId);
}
