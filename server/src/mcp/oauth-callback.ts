import type { Context } from 'hono';
import { cancelOAuth, completeOAuth, OAuthStateError } from './oauth.js';
import { invalidateMcpToolCache } from './client.js';
import { logger } from '../lib/logger.js';

/**
 * GET /api/mcp/oauth/callback — where the authorization server sends the
 * owner's browser back. Public (the session cookie is SameSite=Strict, so it
 * is not sent on this cross-site redirect); the single-use, server-side
 * `state` is what ties it to a sign-in the owner started. Ends with a redirect
 * to the MCP page of the web app that started it.
 */
export async function mcpOAuthCallback(c: Context): Promise<Response> {
  const state = c.req.query('state') ?? '';
  const code = c.req.query('code') ?? '';
  const asError = c.req.query('error');
  c.header('Cache-Control', 'no-store');
  c.header('Referrer-Policy', 'no-referrer');
  if (!state) return page(c, 400, 'Missing state. Start the sign-in again from the MCP page.');
  try {
    if (asError) {
      const pending = await cancelOAuth(state);
      const detail = `the authorization server answered: ${asError}${c.req.query('error_description') ? ` — ${c.req.query('error_description')}` : ''}`;
      if (!pending) return page(c, 400, detail);
      return c.redirect(`${pending.returnTo}/mcp?oauth=error&message=${encodeURIComponent(detail.slice(0, 300))}`, 302);
    }
    if (!code) return page(c, 400, 'Missing authorization code. Start the sign-in again from the MCP page.');
    const { serverId, returnTo } = await completeOAuth(state, code);
    invalidateMcpToolCache();
    return c.redirect(`${returnTo}/mcp?oauth=connected&server=${encodeURIComponent(serverId)}`, 302);
  } catch (e) {
    const err = e as Error & { returnTo?: string };
    if (err instanceof OAuthStateError || !err.returnTo) return page(c, 400, err.message);
    logger.warn({ err }, 'MCP OAuth callback failed');
    return c.redirect(`${err.returnTo}/mcp?oauth=error&message=${encodeURIComponent(err.message.slice(0, 300))}`, 302);
  }
}

function page(c: Context, status: 400 | 500, message: string): Response {
  const esc = message.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);
  return c.html(`<!doctype html><meta charset="utf-8"><title>MCP sign-in</title><p style="font-family:system-ui;margin:2rem">MCP sign-in failed: ${esc}</p>`, status);
}
