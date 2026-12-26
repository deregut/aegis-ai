import { db } from '../db/client.js';
import { projects, approvals, agents } from '../db/schema.js';
import { eq } from 'drizzle-orm';

export type PermissionMode = 'readonly' | 'smart' | 'root';

/**
 * Determines whether a dangerous tool call is permitted in a given context.
 * - 'root': always permitted.
 * - 'smart': create an approval record; the run is paused until decided.
 * - 'readonly': reject (dangerous tools never run in readonly mode).
 */
export async function checkPermission(opts: {
  tool: string;
  projectId?: string | null;
  agentId?: string | null;
  input: unknown;
}): Promise<{ permitted: boolean; approvalId?: string; reason?: string }> {
  let mode: PermissionMode = 'smart';

  if (opts.agentId) {
    const [a] = await db.select().from(agents).where(eq(agents.id, opts.agentId));
    if (a) mode = (a.permissionMode as PermissionMode) || 'smart';
  } else if (opts.projectId) {
    const [p] = await db.select().from(projects).where(eq(projects.id, opts.projectId));
    if (p) mode = (p.permissionMode as PermissionMode) || 'smart';
  }

  if (mode === 'root') return { permitted: true };
  if (mode === 'readonly') {
    return { permitted: false, reason: `Tool ${opts.tool} is blocked in readonly mode.` };
  }

  // smart → ask
  const [approval] = await db
    .insert(approvals)
    .values({
      agentId: opts.agentId ?? null,
      tool: opts.tool,
      input: opts.input as object,
      status: 'pending',
      decisionToken: crypto.randomUUID(),
    })
    .returning();

  return { permitted: false, approvalId: approval.id, reason: `Awaiting approval for tool ${opts.tool}.` };
}

/** Whether an approval is still pending. */
export async function isPending(approvalId: string): Promise<boolean> {
  const [row] = await db.select().from(approvals).where(eq(approvals.id, approvalId));
  return !!row && row.status === 'pending';
}
