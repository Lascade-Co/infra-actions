// Cloudflare rolls a Worker version out in an eventually consistent way: right after a promotion the deployments list, a
// Worker isolate or a Durable Object can still answer from the previous version. One bounded window, opened by each
// promotion of this run and shared by the uploader and the deployer, says how long such an answer may be read again.
// Before any promotion, and once the window is spent, every answer counts at once.

/** How long after a promotion an answer may still come from the previous version. */
export const PROPAGATION_WAIT_MS = 90_000;
/** Read (or resend) this often meanwhile. */
export const PROPAGATION_POLL_MS = 3_000;
/** This many good reads in a row prove a promoted version: single isolates can still disagree after the first. */
export const PROPAGATION_READS = 3;

export interface Propagation {
  /** A promotion is being sent: (re)start the window. */
  open(): void;
  /** Wait one poll. False, without waiting, when no window is open or it is spent. */
  pause(): Promise<boolean>;
  /** The value of `reads` consecutive good reads. A failed read starts the count again; when the window is spent (or
   * none is open) the failure is thrown. With no window open one good read is enough. */
  settled<T>(read: () => Promise<T>, reads?: number): Promise<T>;
}

export function createPropagation(now: () => number = Date.now,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise<void>((done) => setTimeout(done, ms))): Propagation {
  // Bounded by elapsed time (slow requests) and by polls (a clock that does not advance).
  let until = 0, polls = 0;
  const active = () => polls > 0 && now() < until;
  const pause = async () => {
    if (!active()) return false;
    polls--;
    await sleep(Math.min(PROPAGATION_POLL_MS, until - now()));
    return true;
  };
  return {
    open() {
      until = now() + PROPAGATION_WAIT_MS;
      polls = Math.ceil(PROPAGATION_WAIT_MS / PROPAGATION_POLL_MS);
    },
    pause,
    async settled(read, reads = 1) {
      const needed = active() ? reads : 1;
      for (let good = 0; ;) {
        let value, error: unknown, ok = false;
        try { value = await read(); ok = true; } catch (e) { error = e; }
        good = ok ? good + 1 : 0;
        if (ok && good >= needed) return value as Awaited<ReturnType<typeof read>>;
        // Spent before enough good reads in a row: never proven.
        if (!await pause()) throw ok ? new Error("the promoted version did not settle") : error;
      }
    },
  };
}
