/**
 * Message tree helpers for the chat view. Messages form a tree through
 * parentId (branches from edits/regenerations); the view shows one branch:
 * the chain from the root to the current leaf.
 */
export interface ChainNode {
  id: string;
  parentId: string | null;
  orderNum: number;
}

/** children by parent, oldest first */
export function childrenOf<T extends ChainNode>(all: T[]): Map<string | null, T[]> {
  const map = new Map<string | null, T[]>();
  for (const m of all) {
    const k = m.parentId ?? null;
    if (!map.has(k)) map.set(k, []);
    map.get(k)!.push(m);
  }
  for (const list of map.values()) list.sort((a, b) => a.orderNum - b.orderNum);
  return map;
}

/** Follow the newest child until a leaf. */
export function newestLeaf<T extends ChainNode>(id: string, kids: Map<string | null, T[]>): string {
  let cur = id;
  const seen = new Set<string>();
  for (;;) {
    if (seen.has(cur)) return cur;
    seen.add(cur);
    const next = kids.get(cur);
    if (!next?.length) return cur;
    cur = next[next.length - 1].id;
  }
}

/** The branch from the root to `leaf`, oldest first. */
export function chainTo<T extends ChainNode>(leaf: string | null, all: T[]): T[] {
  const byId = new Map(all.map((m) => [m.id, m]));
  const out: T[] = [];
  const seen = new Set<string>();
  let cur = leaf ? byId.get(leaf) : undefined;
  while (cur && !seen.has(cur.id)) {
    seen.add(cur.id);
    out.push(cur);
    cur = cur.parentId ? byId.get(cur.parentId) : undefined;
  }
  return out.reverse();
}

/**
 * Parent of a streamed tool result. The server sends it (the assistant call,
 * or the previous result of the same step); older servers don't, so fall back
 * to the newest message of the turn being streamed. Never null: a tool row
 * without a parent would cut the branch and hide the history above it.
 */
export function toolResultParent(ev: { parentId?: string | null }, streamLeaf: string | null): string | null {
  return ev.parentId ?? streamLeaf;
}
