/**
 * Cancellable timeout scheduler for the Antigravity graph host.
 */

import type { DeadlineHandle } from "./graph-host-types.ts";

const MAX_TIMER_DELAY_MS = 2_147_483_647;

export class DeadlineScheduler {
  private readonly deadlines = new Set<DeadlineHandle>();
  private disposed = false;

  constructor(private readonly onCallbackError: (error: unknown) => void) {}

  arm(timeoutMs: number, onExpire: () => void): DeadlineHandle {
    if (this.disposed) {
      return { cancel: () => {} };
    }
    const deadline = Date.now() + timeoutMs;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let cancelled = false;
    const handle: DeadlineHandle = {
      cancel: () => {
        if (cancelled) return;
        cancelled = true;
        if (timer) {
          clearTimeout(timer);
          timer = undefined;
        }
        this.deadlines.delete(handle);
      },
    };
    const arm = () => {
      if (cancelled || this.disposed) return;
      const delay = Math.min(Math.max(0, deadline - Date.now()), MAX_TIMER_DELAY_MS);
      timer = setTimeout(() => {
        timer = undefined;
        if (cancelled || this.disposed) return;
        if (Date.now() < deadline) {
          arm();
          return;
        }
        cancelled = true;
        this.deadlines.delete(handle);
        try {
          onExpire();
        } catch (error) {
          this.onCallbackError(error);
        }
      }, delay);
      timer.unref?.();
      this.deadlines.add(handle);
    };
    arm();
    return handle;
  }

  dispose(): void {
    this.disposed = true;
    for (const deadline of [...this.deadlines]) deadline.cancel();
    this.deadlines.clear();
  }
}
