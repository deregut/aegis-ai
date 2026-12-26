import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { executeTool, tools } from '../tools/registry.js';
import { db, pool } from '../db/client.js';
import { randomUUID } from 'node:crypto';

// Ensure tools are registered (side-effect imports).
await import('../tools/web.js');
await import('../tools/files.js');
await import('../tools/memory.js');
await import('../tools/kb.js');
await import('../tools/skills.js');
await import('../tools/code.js');
await import('../tools/misc.js');
await import('../tools/agent.js');

describe('permission modes (readonly / smart / root)', () => {
  const ctx = { projectId: null, agentId: null };

  it('registers all expected tools', () => {
    const names = [...tools.keys()];
    for (const n of ['web_search', 'web_fetch', 'file_read', 'file_search', 'memory_search', 'kb_search', 'skill_load', 'code_run', 'http_request', 'skill_write', 'subagent', 'todo', 'agent_call']) {
      expect(names, `missing tool ${n}`).toContain(n);
    }
  });

  it('readonly mode allows read-only tools', async () => {
    const r = await executeTool('kb_search', { query: 'x' }, ctx, 'readonly');
    // runs (may error on DB, but must NOT be blocked by permission)
    expect(r.content).not.toMatch(/not available in readonly mode/);
  });

  it('readonly mode blocks side-effecting safe tools (code_run)', async () => {
    const r = await executeTool('code_run', { language: 'javascript', code: '1+1' }, ctx, 'readonly');
    expect(r.ok).toBe(false);
    expect(r.content).toMatch(/readonly mode/);
  });

  it('readonly mode blocks memory_save (state change)', async () => {
    const r = await executeTool('memory_save', { content: 'x' }, ctx, 'readonly');
    expect(r.ok).toBe(false);
    expect(r.content).toMatch(/readonly mode/);
  });

  it('readonly mode blocks dangerous tools without approval flow', async () => {
    const r = await executeTool('http_request', { url: 'https://example.com' }, ctx, 'readonly');
    expect(r.ok).toBe(false);
    expect(r.content).toMatch(/readonly mode/);
  });

  it('root mode allows dangerous tools directly (no approval)', async () => {
    // http_request: allow http, but SSRF would block localhost; use a public-safe
    // non-existent host and expect it to RUN (network error), not be permission-blocked.
    const r = await executeTool('http_request', { url: 'https://httpbin.org/status/200', method: 'GET' }, ctx, 'root');
    // If it runs, content will be something, and not the "blocked" message.
    expect(r.content).not.toMatch(/blocked/);
    expect(r.content).not.toMatch(/awaiting approval/);
  });

  it('smart mode routes dangerous tools to approval (needs callback)', async () => {
    const r = await executeTool('http_request', { url: 'https://httpbin.org/status/200', method: 'GET' }, ctx, 'smart');
    expect(r.ok).toBe(false);
    expect(r.content).toMatch(/awaiting approval|blocked/);
  });

  it('smart mode allows safe tools', async () => {
    const r = await executeTool('memory_search', { query: 'x' }, ctx, 'smart');
    expect(r.content).not.toMatch(/not available|blocked/);
  });
});

describe('max tool steps (safety net, not a limit on work)', () => {
  it('per-mode defaults are high', async () => {
    // read from source: engine caps
    const { MODE_MAX_STEPS } = await import('../chat/engine.js');
    expect(MODE_MAX_STEPS.readonly).toBeGreaterThanOrEqual(20);
    expect(MODE_MAX_STEPS.smart).toBeGreaterThanOrEqual(100);
    expect(MODE_MAX_STEPS.root).toBeGreaterThanOrEqual(1000);
  });
});
