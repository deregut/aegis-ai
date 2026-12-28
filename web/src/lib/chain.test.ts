import { describe, it, expect } from 'vitest';
import { chainTo, childrenOf, newestLeaf, toolResultParent, type ChainNode } from './chain';

type Row = ChainNode & { role: string };
const row = (id: string, parentId: string | null, role: string, orderNum: number): Row => ({ id, parentId, role, orderNum });

/**
 * Replays how Chat.tsx builds rows from a streamed turn with two tool calls:
 * user → assistant (2 tool calls) → tool → tool → assistant.
 */
function streamTurn(history: Row[], toolParentFromServer: boolean): Row[] {
  const rows = [...history];
  let streamLeaf: string | null = null;
  const big = Number.MAX_SAFE_INTEGER;
  rows.push(row('u2', 'a1', 'user', big - 3));
  streamLeaf = 'u2';
  rows.push(row('a2', 'u2', 'assistant', big - 2));
  streamLeaf = 'a2';
  for (const [id, serverParent] of [['t1', 'a2'], ['t2', 't1']] as const) {
    const parentId = toolResultParent(toolParentFromServer ? { parentId: serverParent } : {}, streamLeaf);
    rows.push(row(id, parentId, 'tool', big - 1));
    streamLeaf = id;
  }
  rows.push(row('a3', 't2', 'assistant', big - 2)); // assistant_start carries parentId = last tool message
  return rows;
}

describe('chat chain while a tool-calling turn streams', () => {
  const history = [row('u1', null, 'user', 1), row('a1', 'u1', 'assistant', 2)];

  it('keeps the whole history visible (parentId from the server)', () => {
    const rows = streamTurn(history, true);
    expect(chainTo('a3', rows).map((r) => r.id)).toEqual(['u1', 'a1', 'u2', 'a2', 't1', 't2', 'a3']);
  });

  it('keeps the whole history visible with the client-side fallback (older server)', () => {
    const rows = streamTurn(history, false);
    expect(chainTo('a3', rows).map((r) => r.id)).toEqual(['u1', 'a1', 'u2', 'a2', 't1', 't2', 'a3']);
  });

  it('regression: a tool row with parentId null cut the branch and hid everything above it', () => {
    const rows = streamTurn(history, true).map((r) => (r.role === 'tool' && r.id === 't2' ? { ...r, parentId: null } : r));
    expect(chainTo('a3', rows).map((r) => r.id)).toEqual(['t2', 'a3']);
  });

  it('toolResultParent prefers the server value', () => {
    expect(toolResultParent({ parentId: 'x' }, 'y')).toBe('x');
    expect(toolResultParent({}, 'y')).toBe('y');
    expect(toolResultParent({ parentId: null }, 'y')).toBe('y');
  });

  it('newestLeaf follows the newest child through tool rows', () => {
    const rows = streamTurn(history, true);
    expect(newestLeaf('u1', childrenOf(rows))).toBe('a3');
  });
});
