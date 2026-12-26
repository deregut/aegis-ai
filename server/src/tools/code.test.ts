import { describe, it, expect, beforeAll } from 'vitest';
import { executeTool } from './registry.js';

// Ensure tools are registered.
await import('./code.js');

/**
 * Regression: code_run must not crash QuickJS with the leaked-handle
 * "Assertion failed: list_empty(gc_obj_list) at JS_FreeRuntime" assertion.
 * It must return a result for plain expressions, capture console.log, handle
 * runtime errors, and reject non-javascript languages.
 */
describe('code_run tool', () => {
  const ctx = { projectId: null, agentId: null };

  it('runs a JS expression and returns the value', async () => {
    const r = await executeTool('code_run', { language: 'javascript', code: '1 + 2 * 3' }, ctx, 'smart');
    expect(r.ok).toBe(true);
    expect(r.content).toContain('Result: 7');
  });

  it('returns an object result', async () => {
    const r = await executeTool('code_run', { language: 'javascript', code: '({ a: 1, b: [1,2] })' }, ctx, 'smart');
    expect(r.ok).toBe(true);
    expect(r.content).toContain('"a":1');
  });

  it('captures console.log output', async () => {
    const r = await executeTool('code_run', { language: 'javascript', code: 'console.log("hello", 42); 1' }, ctx, 'smart');
    expect(r.ok).toBe(true);
    expect(r.content).toContain('hello 42');
  });

  it('reports runtime errors instead of crashing', async () => {
    const r = await executeTool('code_run', { language: 'javascript', code: 'throw new Error("boom")' }, ctx, 'smart');
    expect(r.content).toMatch(/Error|boom/);
  });

  it('rejects non-javascript languages', async () => {
    const r = await executeTool('code_run', { language: 'python', code: 'print(1)' }, ctx, 'smart');
    expect(r.ok).toBe(false);
    expect(r.content).toMatch(/only javascript/);
  });
});
