/**
 * Follow a chat turn that runs on the server without a live stream to this
 * page: after the SSE connection dropped, or when a conversation is opened
 * while its turn is still running. Reloads the saved messages until the
 * server says the turn is over.
 */
export interface FollowDeps {
  /** Whether the server still runs the turn. A rejection counts as "unknown" (keep following). */
  isRunning: () => Promise<boolean>;
  /** Reload the conversation's saved messages. */
  reload: () => Promise<void>;
  /** True once the view moved on (route change, unmount): stop without touching state. */
  cancelled: () => boolean;
  sleep?: (ms: number) => Promise<void>;
}

export interface FollowOptions {
  intervalMs?: number;
  /** Hard cap on polls (default: one hour at 2 s). */
  maxPolls?: number;
  /** Give up after this many polls in a row whose running state was unknown (network down). */
  maxUnknown?: number;
}

export type FollowResult = 'ended' | 'cancelled' | 'gave_up';

const defaultSleep = (ms: number) => new Promise<void>((res) => setTimeout(res, ms));

export async function followTurn(deps: FollowDeps, opts: FollowOptions = {}): Promise<FollowResult> {
  const { intervalMs = 2000, maxPolls = 1800, maxUnknown = 30 } = opts;
  const sleep = deps.sleep ?? defaultSleep;
  const reload = () => deps.reload().catch(() => {});
  let sawRunning = false;
  let unknown = 0;
  for (let i = 0; i < maxPolls; i++) {
    if (deps.cancelled()) return 'cancelled';
    // Ask first, then reload: a "not running" answer means everything is saved,
    // so the reload right after it shows the final answer.
    const running = await deps.isRunning().then((r) => r, () => null);
    if (deps.cancelled()) return 'cancelled';
    await reload();
    if (running === false) {
      if (!sawRunning) {
        // It ended while we weren't looking (between the drop and the first
        // poll): reload once more in case the last step was still being saved.
        await sleep(intervalMs);
        if (deps.cancelled()) return 'cancelled';
        await reload();
      }
      return 'ended';
    }
    if (running === true) {
      sawRunning = true;
      unknown = 0;
    } else if (++unknown >= maxUnknown) return 'gave_up';
    await sleep(intervalMs);
  }
  return 'gave_up';
}
