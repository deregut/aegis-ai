import { db } from '../db/client.js';
import { approvals } from '../db/schema.js';
import { asc, eq } from 'drizzle-orm';

export async function listPendingApprovals() {
  return db.select().from(approvals).where(eq(approvals.status, 'pending')).orderBy(asc(approvals.createdAt));
}

export async function decideApproval(id: string, decision: 'approve' | 'deny') {
  const [row] = await db
    .update(approvals)
    .set({ status: decision === 'approve' ? 'approved' : 'denied', decidedAt: new Date() })
    .where(eq(approvals.id, id))
    .returning();
  return row ?? null;
}
