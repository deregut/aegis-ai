import { describe, it, expect } from 'vitest';
import {
  parseWwwAuthenticate,
  canonicalResource,
  protectedResourceMetadataUrls,
  authServerMetadataUrls,
  pkcePair,
  discoverOAuth,
  registerClient,
  manualClient,
  buildAuthorizationUrl,
  exchangeCode,
  refreshTokens,
  needsRefresh,
  type OAuthHttp,
} from './oauth.js';
import { b64urlEncode } from '../lib/base64.js';

type Route = (init: { method?: string; headers?: Record<string, string>; body?: string }) => { status: number; body?: unknown; headers?: Record<string, string> };

/** A fake HTTP client: exact URL → handler; everything else 404. Records requests. */
function fakeHttp(routes: Record<string, Route>) {
  const calls: { url: string; method: string; headers: Record<string, string>; body?: string }[] = [];
  const http: OAuthHttp = async (url, init = {}) => {
    calls.push({ url, method: init.method ?? 'GET', headers: init.headers ?? {}, body: init.body });
    const r = routes[url]?.(init) ?? { status: 404, body: { error: 'not_found' } };
    return { status: r.status, headers: new Headers(r.headers ?? {}), text: r.body === undefined ? '' : JSON.stringify(r.body) };
  };
  return { http, calls };
}

const AS_META = {
  issuer: 'https://auth.example.com',
  authorization_endpoint: 'https://auth.example.com/oauth/authorize',
  token_endpoint: 'https://auth.example.com/oauth/token',
  registration_endpoint: 'https://auth.example.com/oauth/register',
  code_challenge_methods_supported: ['S256'],
};

describe('oauth helpers', () => {
  it('parses a WWW-Authenticate Bearer challenge', () => {
    expect(parseWwwAuthenticate('Bearer resource_metadata="https://mcp.example.com/.well-known/oauth-protected-resource", scope="read write", error=invalid_token')).toEqual({
      resource_metadata: 'https://mcp.example.com/.well-known/oauth-protected-resource',
      scope: 'read write',
      error: 'invalid_token',
    });
    expect(parseWwwAuthenticate('Basic realm="x"')).toEqual({});
    expect(parseWwwAuthenticate(null)).toEqual({});
  });

  it('canonicalises the resource URI', () => {
    expect(canonicalResource('HTTPS://MCP.Example.com/mcp/#frag')).toBe('https://mcp.example.com/mcp');
    expect(canonicalResource('https://mcp.example.com/')).toBe('https://mcp.example.com');
    expect(canonicalResource('https://mcp.example.com:8443/a?x=1')).toBe('https://mcp.example.com:8443/a?x=1');
  });

  it('lists well-known locations in spec order', () => {
    expect(protectedResourceMetadataUrls('https://mcp.example.com/v1/mcp')).toEqual([
      'https://mcp.example.com/.well-known/oauth-protected-resource/v1/mcp',
      'https://mcp.example.com/.well-known/oauth-protected-resource',
    ]);
    expect(authServerMetadataUrls('https://auth.example.com/tenant1')).toEqual([
      'https://auth.example.com/.well-known/oauth-authorization-server/tenant1',
      'https://auth.example.com/.well-known/openid-configuration/tenant1',
      'https://auth.example.com/tenant1/.well-known/openid-configuration',
    ]);
    expect(authServerMetadataUrls('https://auth.example.com')).toEqual([
      'https://auth.example.com/.well-known/oauth-authorization-server',
      'https://auth.example.com/.well-known/openid-configuration',
    ]);
  });

  it('makes an S256 PKCE pair', async () => {
    const { verifier, challenge } = await pkcePair();
    expect(verifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
    expect(challenge).toBe(b64urlEncode(digest));
  });

  it('needsRefresh: missing, expired or nearly expired tokens', () => {
    const now = 1_000_000;
    expect(needsRefresh({}, now)).toBe(true);
    expect(needsRefresh({ accessToken: 'a' }, now)).toBe(false);
    expect(needsRefresh({ accessToken: 'a', expiresAt: now + 30_000 }, now)).toBe(true);
    expect(needsRefresh({ accessToken: 'a', expiresAt: now + 3_600_000 }, now)).toBe(false);
  });
});

describe('discoverOAuth', () => {
  it('follows the 401 challenge to protected resource metadata and the authorization server', async () => {
    const { http } = fakeHttp({
      'https://mcp.example.com/mcp': () => ({ status: 401, headers: { 'www-authenticate': 'Bearer resource_metadata="https://mcp.example.com/prm", scope="tools:read"' } }),
      'https://mcp.example.com/prm': () => ({ status: 200, body: { resource: 'https://mcp.example.com/mcp', authorization_servers: ['https://auth.example.com'], scopes_supported: ['a', 'b'] } }),
      'https://auth.example.com/.well-known/oauth-authorization-server': () => ({ status: 200, body: AS_META }),
    });
    const info = await discoverOAuth('https://mcp.example.com/mcp', http);
    expect(info).toMatchObject({
      resource: 'https://mcp.example.com/mcp',
      issuer: 'https://auth.example.com',
      authorizationEndpoint: AS_META.authorization_endpoint,
      tokenEndpoint: AS_META.token_endpoint,
      registrationEndpoint: AS_META.registration_endpoint,
      scope: 'tools:read', // the challenge's scope wins over scopes_supported
    });
  });

  it('uses the well-known PRM location and OIDC discovery when needed', async () => {
    const { http, calls } = fakeHttp({
      'https://mcp.example.com/.well-known/oauth-protected-resource': () => ({ status: 200, body: { authorization_servers: ['https://login.example.com/t1'], scopes_supported: ['x'] } }),
      'https://login.example.com/t1/.well-known/openid-configuration': () => ({ status: 200, body: { ...AS_META, issuer: 'https://login.example.com/t1' } }),
    });
    const info = await discoverOAuth('https://mcp.example.com/mcp', http);
    expect(info.issuer).toBe('https://login.example.com/t1');
    expect(info.scope).toBe('x');
    expect(info.resource).toBe('https://mcp.example.com/mcp');
    // path-aware PRM tried first, then the root
    const urls = calls.map((c) => c.url);
    expect(urls.indexOf('https://mcp.example.com/.well-known/oauth-protected-resource/mcp')).toBeLessThan(urls.indexOf('https://mcp.example.com/.well-known/oauth-protected-resource'));
  });

  it('falls back to the 2025-03-26 rules without protected resource metadata', async () => {
    const { http } = fakeHttp({});
    const info = await discoverOAuth('https://legacy.example.com/mcp', http);
    expect(info).toMatchObject({
      issuer: 'https://legacy.example.com',
      authorizationEndpoint: 'https://legacy.example.com/authorize',
      tokenEndpoint: 'https://legacy.example.com/token',
      registrationEndpoint: 'https://legacy.example.com/register',
    });
  });

  it('refuses an authorization server without S256 PKCE', async () => {
    const { http } = fakeHttp({
      'https://mcp.example.com/.well-known/oauth-protected-resource': () => ({ status: 200, body: { authorization_servers: ['https://auth.example.com'] } }),
      'https://auth.example.com/.well-known/oauth-authorization-server': () => ({ status: 200, body: { ...AS_META, code_challenge_methods_supported: ['plain'] } }),
    });
    await expect(discoverOAuth('https://mcp.example.com', http)).rejects.toThrow(/PKCE/);
  });

  it('errors when the named authorization server has no metadata', async () => {
    const { http } = fakeHttp({
      'https://mcp.example.com/.well-known/oauth-protected-resource': () => ({ status: 200, body: { authorization_servers: ['https://auth.example.com'] } }),
    });
    await expect(discoverOAuth('https://mcp.example.com', http)).rejects.toThrow(/no authorization server metadata/);
  });
});

describe('registration, authorization URL and tokens', () => {
  const info = {
    resource: 'https://mcp.example.com/mcp',
    issuer: 'https://auth.example.com',
    authorizationEndpoint: 'https://auth.example.com/oauth/authorize?tenant=1',
    tokenEndpoint: 'https://auth.example.com/oauth/token',
    registrationEndpoint: 'https://auth.example.com/oauth/register',
    scope: 'tools:read',
  };

  it('registers a public client dynamically', async () => {
    const { http, calls } = fakeHttp({ [info.registrationEndpoint]: () => ({ status: 201, body: { client_id: 'cid-1' } }) });
    const client = await registerClient(info, 'https://aegis.example.com/api/mcp/oauth/callback', http);
    expect(client).toEqual({ clientId: 'cid-1', clientSecret: undefined, authMethod: 'none' });
    const sent = JSON.parse(calls[0].body!);
    expect(sent.redirect_uris).toEqual(['https://aegis.example.com/api/mcp/oauth/callback']);
    expect(sent.token_endpoint_auth_method).toBe('none');
    expect(sent.grant_types).toContain('refresh_token');
  });

  it('keeps a client secret the server issues and reports registration errors', async () => {
    const ok = fakeHttp({ [info.registrationEndpoint]: () => ({ status: 201, body: { client_id: 'c', client_secret: 's', token_endpoint_auth_method: 'client_secret_post' } }) });
    expect(await registerClient(info, 'https://x/cb', ok.http)).toEqual({ clientId: 'c', clientSecret: 's', authMethod: 'client_secret_post' });
    const bad = fakeHttp({ [info.registrationEndpoint]: () => ({ status: 400, body: { error: 'invalid_redirect_uri' } }) });
    await expect(registerClient(info, 'https://x/cb', bad.http)).rejects.toThrow(/invalid_redirect_uri/);
    await expect(registerClient({ ...info, registrationEndpoint: undefined }, 'https://x/cb', bad.http)).rejects.toThrow(/client id/);
  });

  it('manual clients pick the auth method the server accepts', () => {
    expect(manualClient(info, 'id')).toEqual({ clientId: 'id', authMethod: 'none' });
    expect(manualClient(info, 'id', 's').authMethod).toBe('client_secret_basic');
    expect(manualClient({ ...info, tokenEndpointAuthMethods: ['client_secret_post'] }, 'id', 's').authMethod).toBe('client_secret_post');
  });

  it('builds the authorization URL with PKCE, state and the resource indicator', () => {
    const u = new URL(buildAuthorizationUrl(info, { clientId: 'cid', authMethod: 'none' }, { redirectUri: 'https://a/cb', state: 'st', challenge: 'ch' }));
    expect(u.origin + u.pathname).toBe('https://auth.example.com/oauth/authorize');
    expect(Object.fromEntries(u.searchParams)).toEqual({
      tenant: '1',
      response_type: 'code',
      client_id: 'cid',
      redirect_uri: 'https://a/cb',
      code_challenge: 'ch',
      code_challenge_method: 'S256',
      state: 'st',
      resource: 'https://mcp.example.com/mcp',
      scope: 'tools:read',
    });
  });

  it('exchanges the code (public client) and refreshes with client_secret_basic', async () => {
    const seen: { body: URLSearchParams; auth?: string }[] = [];
    const { http } = fakeHttp({
      [info.tokenEndpoint]: (init) => {
        const body = new URLSearchParams(init.body);
        seen.push({ body, auth: init.headers?.Authorization });
        if (body.get('grant_type') === 'authorization_code') return { status: 200, body: { access_token: 'at1', refresh_token: 'rt1', expires_in: 3600, token_type: 'Bearer' } };
        return { status: 200, body: { access_token: 'at2', expires_in: 60 } };
      },
    });
    const before = Date.now();
    const t = await exchangeCode(info, { clientId: 'cid', authMethod: 'none' }, { code: 'c0de', verifier: 'v', redirectUri: 'https://a/cb' }, http);
    expect(t.accessToken).toBe('at1');
    expect(t.refreshToken).toBe('rt1');
    expect(t.expiresAt).toBeGreaterThanOrEqual(before + 3600_000);
    expect(Object.fromEntries(seen[0].body)).toEqual({ grant_type: 'authorization_code', code: 'c0de', redirect_uri: 'https://a/cb', code_verifier: 'v', resource: info.resource, client_id: 'cid' });
    expect(seen[0].auth).toBeUndefined();

    const r = await refreshTokens(info, { clientId: 'cid', clientSecret: 'sec', authMethod: 'client_secret_basic' }, 'rt1', http);
    expect(r.accessToken).toBe('at2');
    expect(r.refreshToken).toBe('rt1'); // not rotated: the old one is kept
    expect(seen[1].auth).toBe(`Basic ${btoa('cid:sec')}`);
    expect(seen[1].body.get('client_id')).toBeNull();
    expect(seen[1].body.get('resource')).toBe(info.resource);
  });

  it('reports token errors with the OAuth error code', async () => {
    const { http } = fakeHttp({ [info.tokenEndpoint]: () => ({ status: 400, body: { error: 'invalid_grant', error_description: 'expired' } }) });
    const err = await refreshTokens(info, { clientId: 'c', authMethod: 'none' }, 'rt', http).catch((e) => e);
    expect(err.message).toMatch(/invalid_grant — expired/);
    expect(err.oauthError).toBe('invalid_grant');
  });
});
