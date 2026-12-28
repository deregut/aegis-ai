import { and, eq, sql } from 'drizzle-orm';
import { db } from '../db/client.js';
import { conversations } from '../db/schema.js';
import { logger } from '../lib/logger.js';

/** How often a running turn refreshes its heartbeat (and checks for a Stop from another instance). */
export const TURN_HEARTBEAT_MS = 10_000;
/** A turn whose heartbeat is older than this is considered gone (crashed or killed instance). */
export const TURN_STALE_MS = 30_000;

/** One turn in progress, owned by the instance that runs it. */
export interface RunningTurn {
  readonly conversationId: string;
  readonly turnId: string;
  /** Refresh the heartbeat; aborts the turn if a Stop was requested on any instance. */
  beat(): Promise<void>;
  /** Mark the turn finished (only if no newer turn took the conversation over). */
  end(): Promise<void>;
}

/**
 * Which chat turns are running, and Stop for them.
 *
 * The in-memory map answers for turns on this instance (fast path, instant
 * Stop). The `conversations.turn_*` columns answer for every instance: on
 * serverless/multi-instance hosts the `/running` and `/stop` requests usually
 * land on a different isolate/function than the one streaming the turn.
 * All times come from the database clock, so instance clocks never matter.
 */
export class TurnTracker {
  private readonly local = new Map<string, { abort: AbortController; turnId: string }>();

  constructor(private readonly staleMs = TURN_STALE_MS) {}

  async start(conversationId: string, abort: AbortController): Promise<RunningTurn> {
    // A new turn in the same conversation on this instance replaces the old one.
    this.local.get(conversationId)?.abort.abort();
    const turnId = crypto.randomUUID();
    this.local.set(conversationId, { abort, turnId });
    await safe('start', () =>
      db
        .update(conversations)
        .set({ turnId, turnHeartbeatAt: sql`now()`, turnStopRequested: false })
        .where(eq(conversations.id, conversationId)),
    );
    const owns = and(eq(conversations.id, conversationId), eq(conversations.turnId, turnId));
    return {
      conversationId,
      turnId,
      beat: async () => {
        const rows = await safe('heartbeat', () =>
          db
            .update(conversations)
            .set({ turnHeartbeatAt: sql`now()` })
            .where(owns)
            .returning({ stop: conversations.turnStopRequested }),
        );
        if (rows?.[0]?.stop) abort.abort();
      },
      end: async () => {
        if (this.local.get(conversationId)?.turnId === turnId) this.local.delete(conversationId);
        await safe('end', () =>
          db.update(conversations).set({ turnId: null, turnHeartbeatAt: null, turnStopRequested: false }).where(owns),
        );
      },
    };
  }

  /** Whether a turn is running in this conversation on any instance. */
  async isRunning(conversationId: string): Promise<boolean> {
    if (this.local.has(conversationId)) return true;
    const rows = await db
      .select({ alive: sql<boolean>`(${conversations.turnHeartbeatAt} > now() - (${this.staleMs}::int * interval '1 millisecond'))` })
      .from(conversations)
      .where(eq(conversations.id, conversationId));
    return rows[0]?.alive === true;
  }

  /**
   * Stop the running turn. A turn on this instance aborts at once; one on
   * another instance sees the request on its next heartbeat.
   */
  async stop(conversationId: string): Promise<boolean> {
    const mine = this.local.get(conversationId);
    mine?.abort.abort();
    const rows = await db
      .update(conversations)
      .set({ turnStopRequested: true })
      .where(
        and(
          eq(conversations.id, conversationId),
          sql`${conversations.turnHeartbeatAt} > now() - (${this.staleMs}::int * interval '1 millisecond')`,
        ),
      )
      .returning({ id: conversations.id });
    return !!mine || rows.length > 0;
  }
}

/** Bookkeeping must never break the turn itself (e.g. a transient DB error). */
async function safe<T>(what: string, f: () => Promise<T>): Promise<T | undefined> {
  try {
    return await f();
  } catch (err) {
    logger.warn({ err: (err as Error).message, what }, 'turn state update failed');
    return undefined;
  }
}

/** The tracker the API uses (one per server instance). */
export const turns = new TurnTracker();
