import { db } from '../db/client.js';
import { approvals } from '../db/schema.js';
import { and, asc, eq, lt } from 'drizzle-orm';

export type ApprovalStatus = 'pending' | 'approved' | 'denied' | 'expired';

/** How long a run waits for a decision before giving up. */
export const APPROVAL_TIMEOUT_MS = 5 * 60 * 1000;

export async function listPendingApprovals() {
  return db.select().from(approvals).where(eq(approvals.status, 'pending')).orderBy(asc(approvals.createdAt));
}

export async function createApproval(opts: {
  tool: string;
  input: unknown;
  kind?: 'tool' | 'question';
  agentId?: string | null;
  projectId?: string | null;
  conversationId?: string | null;
}): Promise<string> {
  const [row] = await db
    .insert(approvals)
    .values({
      tool: opts.tool,
      input: (opts.input ?? {}) as object,
      kind: opts.kind ?? 'tool',
      agentId: opts.agentId ?? null,
      projectId: opts.projectId ?? null,
      conversationId: opts.conversationId ?? null,
      status: 'pending',
      decisionToken: crypto.randomUUID(),
    })
    .returning();
  return row.id;
}

/** Decide only while still pending (a second click can't flip a decision). */
export async function decideApproval(id: string, decision: 'approve' | 'deny', answer?: string) {
  const [row] = await db
    .update(approvals)
    .set({ status: decision === 'approve' ? 'approved' : 'denied', decidedAt: new Date(), answer: answer ?? null })
    .where(and(eq(approvals.id, id), eq(approvals.status, 'pending')))
    .returning();
  return row ?? null;
}

export async function getApproval(id: string) {
  const [row] = await db.select().from(approvals).where(eq(approvals.id, id));
  return row ?? null;
}

/**
 * Wait for a decision. Resolves to the final row, or null on timeout/abort
 * (the approval is then marked expired so it leaves the inbox).
 */
export async function waitForDecision(
  id: string,
  opts: { signal?: AbortSignal; timeoutMs?: number; pollMs?: number } = {},
): Promise<{ status: ApprovalStatus; answer: string | null } | null> {
  const deadline = Date.now() + (opts.timeoutMs ?? APPROVAL_TIMEOUT_MS);
  const pollMs = opts.pollMs ?? 1000;
  while (Date.now() < deadline) {
    if (opts.signal?.aborted) break;
    const row = await getApproval(id);
    if (!row) return null;
    if (row.status !== 'pending') return { status: row.status as ApprovalStatus, answer: row.answer };
    await new Promise((r) => setTimeout(r, pollMs));
  }
  await db.update(approvals).set({ status: 'expired', decidedAt: new Date() }).where(and(eq(approvals.id, id), eq(approvals.status, 'pending')));
  return null;
}

/** Approvals nobody is waiting for any more (server restarted, request died). */
export async function expireStaleApprovals(): Promise<void> {
  const cutoff = new Date(Date.now() - APPROVAL_TIMEOUT_MS - 60_000);
  await db.update(approvals).set({ status: 'expired', decidedAt: new Date() }).where(and(eq(approvals.status, 'pending'), lt(approvals.createdAt, cutoff)));
}
