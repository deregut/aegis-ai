import { db } from '../db/client.js';
import { projects, agents } from '../db/schema.js';
import { eq } from 'drizzle-orm';

export type PermissionMode = 'readonly' | 'smart' | 'root';
const ORDER: Record<PermissionMode, number> = { readonly: 0, smart: 1, root: 2 };

export function normalizeMode(m: unknown, fallback: PermissionMode = 'smart'): PermissionMode {
  return m === 'readonly' || m === 'smart' || m === 'root' ? m : fallback;
}

/** The more restrictive of two modes. */
export function minMode(a: PermissionMode, b: PermissionMode): PermissionMode {
  return ORDER[a] <= ORDER[b] ? a : b;
}

/**
 * Effective mode for a run: the agent's mode when running as an agent, else
 * the project's, else smart. An explicit request can only make it stricter
 * unless `allowEscalation` is set (the owner's own chat UI).
 */
export async function resolveMode(opts: {
  agentId?: string | null;
  projectId?: string | null;
  requested?: unknown;
  cap?: PermissionMode;
  allowEscalation?: boolean;
}): Promise<PermissionMode> {
  let base: PermissionMode = 'smart';
  if (opts.agentId) {
    const [a] = await db.select().from(agents).where(eq(agents.id, opts.agentId));
    if (a) base = normalizeMode(a.permissionMode);
  } else if (opts.projectId) {
    const [p] = await db.select().from(projects).where(eq(projects.id, opts.projectId));
    if (p) base = normalizeMode(p.permissionMode);
  }
  let mode = base;
  const requested = opts.requested === undefined ? undefined : normalizeMode(opts.requested, base);
  if (requested) mode = opts.allowEscalation ? requested : minMode(base, requested);
  if (opts.cap) mode = minMode(mode, opts.cap);
  return mode;
}
