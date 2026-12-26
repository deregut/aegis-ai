import { describe, it, expect, vi, beforeEach } from 'vitest';

// Approval storage is mocked: these tests are about the gate's decisions.
const decision = { value: null as null | { status: string; answer: string | null } };
const created: unknown[] = [];
vi.mock('./approvals.js', () => ({
  createApproval: vi.fn(async (opts: unknown) => {
    created.push(opts);
    return 'approval-1';
  }),
  waitForDecision: vi.fn(async () => decision.value),
  listPendingApprovals: vi.fn(async () => []),
  decideApproval: vi.fn(),
  expireStaleApprovals: vi.fn(),
}));

const { executeTool, registerTool, tools, toolDefs } = await import('../tools/registry.js');
await import('../tools/web.js');
await import('../tools/files.js');
await import('../tools/memory.js');
await import('../tools/kb.js');
await import('../tools/skills.js');
await import('../tools/code.js');
await import('../tools/misc.js');
await import('../tools/agent.js');

let dangerousRuns = 0;
registerTool({
  name: 'test_dangerous',
  description: 'test',
  schema: { type: 'object', properties: {} },
  permission: 'dangerous',
  async run() {
    dangerousRuns++;
    return { ok: true, content: 'ran' };
  },
});

const ctx = { projectId: null, agentId: null };

beforeEach(() => {
  dangerousRuns = 0;
  created.length = 0;
  decision.value = null;
});

describe('permission modes (readonly / smart / root)', () => {
  it('registers all expected tools', () => {
    const names = [...tools.keys()];
    for (const n of ['web_search', 'web_fetch', 'file_read', 'file_write', 'file_edit', 'file_delete', 'file_search', 'memory_search', 'kb_search', 'skill_load', 'code_run', 'http_request', 'skill_write', 'subagent', 'todo', 'agent_call', 'ask_user']) {
      expect(names, `missing tool ${n}`).toContain(n);
    }
  });

  it('readonly runs only see read-only tools', async () => {
    const names = (await toolDefs('readonly')).map((d) => d.name);
    expect(names).toContain('kb_search');
    expect(names).not.toContain('code_run');
    expect(names).not.toContain('http_request');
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

  it('readonly mode blocks dangerous tools without creating approvals', async () => {
    const r = await executeTool('test_dangerous', {}, ctx, 'readonly');
    expect(r.ok).toBe(false);
    expect(created).toHaveLength(0);
    expect(dangerousRuns).toBe(0);
  });

  it('root mode runs dangerous tools directly (no approval)', async () => {
    const r = await executeTool('test_dangerous', {}, ctx, 'root');
    expect(r.ok).toBe(true);
    expect(created).toHaveLength(0);
    expect(dangerousRuns).toBe(1);
  });

  it('smart mode: APPROVED → runs', async () => {
    decision.value = { status: 'approved', answer: null };
    const r = await executeTool('test_dangerous', {}, ctx, 'smart');
    expect(created).toHaveLength(1);
    expect(r.ok).toBe(true);
    expect(dangerousRuns).toBe(1);
  });

  it('smart mode: DENIED → never runs (regression: denied approvals used to execute)', async () => {
    decision.value = { status: 'denied', answer: null };
    const r = await executeTool('test_dangerous', {}, ctx, 'smart');
    expect(r.ok).toBe(false);
    expect(r.content).toMatch(/denied/);
    expect(dangerousRuns).toBe(0);
  });

  it('smart mode: timeout/expired → never runs', async () => {
    decision.value = null;
    const r = await executeTool('test_dangerous', {}, ctx, 'smart');
    expect(r.ok).toBe(false);
    expect(dangerousRuns).toBe(0);
  });

  it('smart mode with approvalTimeoutMs=0 queues and returns without waiting', async () => {
    const r = await executeTool('test_dangerous', {}, { ...ctx, approvalTimeoutMs: 0 }, 'smart');
    expect(r.ok).toBe(false);
    expect(r.content).toMatch(/awaiting approval/);
    expect(dangerousRuns).toBe(0);
  });

  it('smart mode allows safe tools without approval', async () => {
    const r = await executeTool('code_run', { language: 'javascript', code: '2+2' }, ctx, 'smart');
    expect(r.ok).toBe(true);
    expect(created).toHaveLength(0);
  });
});

describe('max tool steps (safety net, not a limit on work)', () => {
  it('per-mode defaults are high', async () => {
    const { MODE_MAX_STEPS } = await import('../chat/engine.js');
    expect(MODE_MAX_STEPS.readonly).toBeGreaterThanOrEqual(20);
    expect(MODE_MAX_STEPS.smart).toBeGreaterThanOrEqual(100);
    expect(MODE_MAX_STEPS.root).toBeGreaterThanOrEqual(1000);
  });
});

describe('mode resolution', () => {
  it('minMode / normalizeMode', async () => {
    const { minMode, normalizeMode } = await import('./gate.js');
    expect(minMode('root', 'smart')).toBe('smart');
    expect(minMode('readonly', 'root')).toBe('readonly');
    expect(normalizeMode('ask')).toBe('smart'); // legacy value
    expect(normalizeMode('root')).toBe('root');
  });
});
