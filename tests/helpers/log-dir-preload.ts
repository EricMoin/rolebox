// Redirect test logs before the production logger is imported. Explicit destinations win.
import { rmSync, rmdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

interface ManagedLogDirState {
  readonly dir: string;
  readonly originalLogDir: string | undefined;
}

const STATE_KEY = Symbol.for("rolebox.testManagedLogDir");
const globalState = globalThis as Record<PropertyKey, unknown>;

function currentState(): ManagedLogDirState | undefined {
  return globalState[STATE_KEY] as ManagedLogDirState | undefined;
}

/**
 * Directory this worker owns only when the caller did not name a log directory
 * or file. An explicit ROLEBOX_LOG_DIR/ROLEBOX_LOG_FILE is never modified or
 * removed by the cleanup below.
 *
 * The state lives on globalThis so repeated setup-module evaluations in the
 * same worker reuse the managed directory instead of treating their own
 * injected ROLEBOX_LOG_DIR as a caller-owned destination.
 */
function installManagedLogDir(): ManagedLogDirState | undefined {
  const existing = currentState();
  if (existing !== undefined) return existing;
  const originalLogDir = process.env.ROLEBOX_LOG_DIR;
  const originalLogFile = process.env.ROLEBOX_LOG_FILE;
  if (originalLogDir || originalLogFile) return undefined;
  const dir = join(process.env.RUNNER_TEMP || tmpdir(), "rolebox-test-logs", "pid-" + process.pid);
  const state: ManagedLogDirState = { dir, originalLogDir };
  process.env.ROLEBOX_LOG_DIR = dir;
  globalState[STATE_KEY] = state;
  return state;
}

const managed = installManagedLogDir();

/**
 * Remove the managed worker log directory (when one was injected) and restore
 * the preload environment. Safe to call more than once; explicit destinations
 * are left untouched.
 */
export function cleanupManagedLogDir(): void {
  const state = currentState();
  if (state === undefined) return;
  delete globalState[STATE_KEY];
  if (process.env.ROLEBOX_LOG_DIR === state.dir) {
    if (state.originalLogDir === undefined) delete process.env.ROLEBOX_LOG_DIR;
    else process.env.ROLEBOX_LOG_DIR = state.originalLogDir;
  }
  try {
    rmSync(state.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  } catch {
    // Best-effort: an open handle (especially on Windows) must not fail teardown.
  }
  try {
    rmdirSync(dirname(state.dir));
  } catch {
    // Sibling workers still have logs, or the parent was already removed.
  }
}

// Clean a worker's log directory once when the worker process exits. It must
// outlive every test file in that worker: deleting it per-file leaves late
// async log records (watcher/prewarm tails) falling back to the repository's
// workspace log directory or erroring on a removed path. The Vitest fork pool
// stops idle workers with SIGTERM (default Node termination skips the "exit"
// event), so handle both paths.
const HOOK_KEY = Symbol.for("rolebox.testManagedLogDirHooks");
if (managed !== undefined && globalState[HOOK_KEY] !== true) {
  globalState[HOOK_KEY] = true;
  process.once("exit", cleanupManagedLogDir);
  process.once("SIGTERM", () => {
    cleanupManagedLogDir();
    process.exit(0);
  });
}
