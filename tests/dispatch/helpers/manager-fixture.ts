/**
 * Local fixture for the split DispatchManager test files.
 *
 * Extracted from the former monolith `tests/dispatch/manager.test.ts`: shared
 * temp-store isolation, manager tracking/disposal, timing helpers, and the
 * metrics environment lifecycle. The generic lifecycle tracker stays in
 * `tests/helpers/dispatch.ts`; feature-specific fixtures live with the owning
 * dispatch tests.
 */

import { afterAll, afterEach, beforeAll, expect, vi } from "vitest";

import type { DispatchManager } from "../../../src/dispatch/core/manager.ts";
import { OUTBOX_SWEEP_INTERVAL_MS } from "../../../src/dispatch/config.ts";
import { metrics } from "../../../src/dispatch/persistence/metrics.ts";
import { createDispatchTestHarness } from "../../helpers/dispatch.ts";

export const fastConfig = {
  taskTtlMs: 100,
};

// A TTL that cannot elapse while a case's assertions run. Used by cases that do
// REAL asynchronous work (a recovery pass, a sidecar read, a follow-up fetch) but
// are not about TTL expiry: under CI load `fastConfig`'s 100 ms expired mid-case
// and the expected `ok` came back `expired`. Cases that DO assert expiry keep
// `fastConfig` — do not fold this back in.
export const lazyFetchConfig = {
  taskTtlMs: 60_000,
};

export interface ManagerTestFixture {
  makeTempDir(prefix: string): string;
  makeManager(...args: ConstructorParameters<typeof DispatchManager>): DispatchManager;
  storeDirFor(manager: DispatchManager): string;
  flushMicrotasks(turns?: number): Promise<void>;
  makeManagerWithSweepTick(
    ...args: ConstructorParameters<typeof DispatchManager>
  ): { manager: DispatchManager; sweepCb: () => Promise<void> };
}

/**
 * Register per-test teardown and return the shared manager helpers for one
 * test file. Call at module top level, before declaring `describe` blocks.
 */
export function useManagerTestFixture(): ManagerTestFixture {
  // ── cwd-store isolation ──────────────────────────────────────────
  //
  // DispatchManager defaults its store directory to process.cwd(), so a manager
  // built without an explicit directory writes dispatch-<repoHash>.json and its
  // .lock into the repository's own .rolebox/state during a test run. The shared
  // dispatch test harness gives every manager/test a fresh temp store directory
  // and disposes tracked managers before removing their directories. Some tests
  // deliberately make dispose/flush fail, so teardown tolerates dispose errors
  // (directory removal failures are still reported).
  const harness = createDispatchTestHarness({
    prefix: "dispatch-manager-isolation-",
    tolerateDisposeErrors: true,
  });

  afterEach(async () => {
    vi.useRealTimers();
    await harness.disposeAll();
  });

  function makeTempDir(prefix: string): string {
    return harness.tempStoreDir(prefix);
  }

  function makeManager(
    ...args: ConstructorParameters<typeof DispatchManager>
  ): DispatchManager {
    return harness.newManager(...args);
  }

  /** The current isolated store directory of a manager. */
  function storeDirFor(manager: DispatchManager): string {
    return (manager as unknown as { _directory: string })._directory;
  }

  /** Flush pending microtasks without touching real or fake timers. */
  async function flushMicrotasks(turns = 16): Promise<void> {
    for (let i = 0; i < turns; i++) await Promise.resolve();
  }

  /** Build an isolated manager and capture its outbox sweeper tick callback. */
  function makeManagerWithSweepTick(
    ...args: ConstructorParameters<typeof DispatchManager>
  ): { manager: DispatchManager; sweepCb: () => Promise<void> } {
    const intervalSpy = vi.spyOn(globalThis, "setInterval");
    const manager = makeManager(...args);
    const sweepCall = (intervalSpy.mock.calls as Array<[unknown, number | undefined]>)
      .find((call) => call[1] === OUTBOX_SWEEP_INTERVAL_MS);
    intervalSpy.mockRestore();
    expect(sweepCall).toBeDefined();
    return { manager, sweepCb: sweepCall![0] as () => Promise<void> };
  }

  return {
    makeTempDir,
    makeManager,
    storeDirFor,
    flushMicrotasks,
    makeManagerWithSweepTick,
  };
}

/**
 * Enable metrics for a suite and restore the caller's original env/metrics
 * enabled state afterwards. Register inside the owning `describe` block.
 */
export function registerManagerMetricsLifecycle(): void {
  const originalMetricsEnv = process.env.ROLEBOX_METRICS;
  const metricsInitiallyEnabled = Boolean(process.env.ROLEBOX_METRICS);

  beforeAll(() => {
    process.env.ROLEBOX_METRICS = "1";
    metrics.setEnabled(true);
    metrics.reset();
  });

  afterAll(() => {
    metrics.reset();
    metrics.setEnabled(metricsInitiallyEnabled);
    if (originalMetricsEnv === undefined) delete process.env.ROLEBOX_METRICS;
    else process.env.ROLEBOX_METRICS = originalMetricsEnv;
  });
}
