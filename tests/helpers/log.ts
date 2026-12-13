// ── Shared test scaffolding for the logging kernel ──────────────────────────
//
// Not a test file (no `.test.ts`), just the things every suite that logs
// needs: a controlled environment, a temporary log directory, a console
// capture, and a releasable root-logger transport capture. It lives in
// `tests/helpers/` because more than one slice uses it (tests/log/**,
// tests/logger.test.ts, tests/graph/graph-log-events.test.ts and others): a
// helper under a slice's own directory would make every other slice depend on
// that slice's scaffolding.
//
// WHY THE ENVIRONMENT IS ALWAYS RESET FIRST. The kernel reads its level and
// directory settings from the process environment, and a test that forgot to
// clear them would inherit whatever the previous file left behind — or worse,
// write into the workspace's own `.rolebox/logs`. Every suite therefore clears
// the ROLEBOX_LOG* variables and resets the kernel before its first record, and
// restores the environment afterwards.

import type { LogLevel, LogRecord } from "../../src/log/types.ts";
import { __resetLoggingForTest } from "../../src/log/index.ts";
import { getRootLogger, type ILogObj, type Logger } from "../../src/logger.ts";
import { createTempDir, removeTempTree } from "./temp-dirs.ts";

/** The ROLEBOX_LOG* environment as the test found it. */
export function snapshotLogEnv(): Record<string, string | undefined> {
  const snapshot: Record<string, string | undefined> = {};
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("ROLEBOX_LOG")) snapshot[key] = process.env[key];
  }
  return snapshot;
}

/** Drop every ROLEBOX_LOG* variable, then restore the snapshot's values. */
export function restoreLogEnv(snapshot: Record<string, string | undefined>): void {
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("ROLEBOX_LOG")) delete process.env[key];
  }
  for (const key of Object.keys(snapshot)) {
    const value = snapshot[key];
    if (value !== undefined) process.env[key] = value;
  }
}

/** Set (or, with `undefined`, unset) one environment variable. */
export function setLogEnv(key: string, value: string | undefined): void {
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

/** A fresh directory under the OS temp directory. The caller removes it. */
export function tempDir(prefix = "rolebox-log-test-"): string {
  return createTempDir(prefix);
}

/** Remove a directory tree with retries; a missing path is fine, real errors surface. */
export function removeDir(dir: string): void {
  removeTempTree(dir);
}

/** A console capture: the three methods the sink writes through. */
export interface CapturedConsole {
  readonly debug: string[];
  readonly warn: string[];
  readonly error: string[];
  /** Restore the original console methods. Idempotent. */
  restore(): void;
}

function formatConsoleArgs(args: readonly unknown[]): string {
  return args.map((arg) => (typeof arg === "string" ? arg : String(arg))).join(" ");
}

/** Replace console.debug/warn/error so a test can read the rendered lines. */
export function captureConsole(): CapturedConsole {
  const debug: string[] = [];
  const warn: string[] = [];
  const error: string[] = [];
  const original = { debug: console.debug, warn: console.warn, error: console.error };
  console.debug = (...args: unknown[]): void => {
    debug.push(formatConsoleArgs(args));
  };
  console.warn = (...args: unknown[]): void => {
    warn.push(formatConsoleArgs(args));
  };
  console.error = (...args: unknown[]): void => {
    error.push(formatConsoleArgs(args));
  };
  let restored = false;
  return {
    debug,
    warn,
    error,
    restore: (): void => {
      if (restored) return;
      restored = true;
      console.debug = original.debug;
      console.warn = original.warn;
      console.error = original.error;
    },
  };
}

/** Run `fn` with a console capture and always restore the console afterwards. */
export function withCapturedConsole<T>(fn: (captured: CapturedConsole) => T): T {
  const captured = captureConsole();
  try {
    return fn(captured);
  } finally {
    captured.restore();
  }
}

/** One entry delivered to a legacy `attachTransport` subscriber. */
export type LogTransportEntry = ILogObj;

export interface CapturedLogTransport {
  /** Entries received after the capture was attached (filtered, if configured). */
  readonly entries: LogTransportEntry[];
  /** Detach the transport subscription. Idempotent. */
  dispose(): void;
  /** Alias for `dispose()`. */
  stop(): void;
}

export interface CaptureRootTransportOptions {
  /** Keep only entries matching this predicate. */
  readonly filter?: (entry: LogTransportEntry) => boolean;
  /** Logger to attach to; defaults to the root compatibility logger. */
  readonly logger?: Logger<ILogObj>;
}

const activeRootTransports = new Set<CapturedLogTransport>();

/**
 * Capture the tslog-shaped entries flowing through `logger.attachTransport(...)`
 * and own the returned subscription's lifecycle. Releases on explicit
 * `dispose()`/`stop()` and also from `endLogTest`/`releaseLogTransports` so a
 * forgotten detach cannot leak callbacks into later tests.
 *
 * Note: when a test installs a custom memory sink via
 * `configureLogging({ sinks: [createMemorySink()] })`, attach the capture AFTER
 * configuring — the subscription is bound to the memory sink current at attach
 * time (same contract as `subscribeLogRecords`).
 */
export function captureRootTransport(options: CaptureRootTransportOptions = {}): CapturedLogTransport {
  const entries: LogTransportEntry[] = [];
  const filter = options.filter;
  const logger = options.logger ?? getRootLogger();
  let disposed = false;
  const detach = logger.attachTransport((entry) => {
    if (disposed) return;
    try {
      if (filter !== undefined && !filter(entry)) return;
      entries.push(entry);
    } catch {
      // A capture must never break the logging pipeline.
    }
  });
  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    activeRootTransports.delete(captured);
    try {
      if (typeof detach === "function") detach();
    } catch {
      // Detaching during teardown must not mask the test result.
    }
  };
  const captured: CapturedLogTransport = {
    entries,
    dispose,
    stop: dispose,
  };
  activeRootTransports.add(captured);
  return captured;
}

/**
 * Detach every active root transport captured through this helper. Returns how
 * many were released. Called by `beginLogTest`/`endLogTest`; also safe to call
 * from a test's `afterEach`.
 */
export function releaseLogTransports(): number {
  const captures = [...activeRootTransports];
  for (const capture of captures) capture.dispose();
  return captures.length;
}

/** Run `fn` with a root transport capture and always detach it afterwards. */
export async function withRootTransport<T>(
  fn: (capture: CapturedLogTransport) => T | Promise<T>,
  options: CaptureRootTransportOptions = {},
): Promise<T> {
  const capture = captureRootTransport(options);
  try {
    return await fn(capture);
  } finally {
    capture.dispose();
  }
}

/**
 * The standard opening for a suite that logs: snapshot and clear the
 * environment, release leftover captures, reset the kernel, and point
 * ROLEBOX_LOG_DIR at a temporary directory so a default pipeline can never touch
 * the workspace.
 */
export function beginLogTest(): { env: Record<string, string | undefined>; dir: string } {
  const env = snapshotLogEnv();
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("ROLEBOX_LOG")) delete process.env[key];
  }
  releaseLogTransports();
  __resetLoggingForTest();
  const dir = tempDir();
  process.env.ROLEBOX_LOG_DIR = dir;
  return { env, dir };
}

/** The matching teardown: release transports, reset the kernel, restore env, remove the directory. */
export function endLogTest(state: { env: Record<string, string | undefined>; dir: string }): void {
  releaseLogTransports();
  __resetLoggingForTest();
  restoreLogEnv(state.env);
  removeDir(state.dir);
}

/** Build a record with the fields a rendering or sink case cares about. */
export function makeRecord(overrides: Partial<LogRecord> & { level: LogLevel }): LogRecord {
  return {
    time: 1,
    channel: "dispatch",
    message: "something happened",
    fields: {},
    scope: {},
    process: { pid: 1, role: "host" },
    ...overrides,
  };
}
