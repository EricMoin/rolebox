// Shared process-tree and environment isolation for benchmark subprocesses.
// Worker trials and command assertions must use the same sandbox policy; the
// duplicated copies had already drifted (XDG_STATE_HOME was only isolated by
// the command grader).

import { mkdir } from "node:fs/promises";
import { join } from "node:path";

export const TERMINATION_GRACE_MS = 500;
export const TERMINATION_CONFIRMATION_MS = 2_000;

const BASE_ENVIRONMENT = ["PATH", "LANG", "LC_ALL", "LC_CTYPE", "TZ"] as const;

/** Environment names whose values are always redirected, never inherited. */
export const OVERRIDDEN_ENVIRONMENT: ReadonlySet<string> = new Set([
  "HOME", "DSH_HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME",
  "ROLEBOX_DATA_DIR", "ROLEBOX_CONFIG_DIR", "TMPDIR", "TEMP", "TMP", "ROLEBOX_HOT_RELOAD",
  "ROLEBOX_ENGINE_RECOVERY",
]);

/** True when the benchmark sandbox replaces `name` with its own directory/mode. */
export function isOverriddenEnvironment(name: string): boolean {
  return OVERRIDDEN_ENVIRONMENT.has(name);
}

/**
 * Every raw and JSON-escaped form a value can take inside a serialized payload.
 * Worker and judge redaction both use this so escaped characters cannot evade a
 * scan.
 */
export function environmentValueForms(value: string): readonly string[] {
  const escaped = JSON.stringify(value).slice(1, -1);
  return escaped === value ? [value] : [value, escaped];
}

/**
 * Build the private sandbox environment under `root`. Only the fixed base
 * names and explicitly allowed caller variables survive; every overridden
 * directory points into the private root.
 */
export async function createIsolatedEnvironment(root: string, allowed: readonly string[] = []): Promise<NodeJS.ProcessEnv> {
  const env: NodeJS.ProcessEnv = {};
  for (const name of [...BASE_ENVIRONMENT, ...allowed]) {
    if (process.env[name] !== undefined) env[name] = process.env[name];
  }
  const directories = {
    HOME: join(root, "home"), DSH_HOME: join(root, "dsh"),
    XDG_CONFIG_HOME: join(root, "config"), XDG_DATA_HOME: join(root, "data"),
    XDG_CACHE_HOME: join(root, "cache"), XDG_STATE_HOME: join(root, "state"),
    ROLEBOX_DATA_DIR: join(root, "rolebox-data"), ROLEBOX_CONFIG_DIR: join(root, "rolebox-config"),
    TMPDIR: join(root, "tmp"),
  };
  await Promise.all(Object.values(directories).map((path) => mkdir(path, { recursive: true, mode: 0o700 })));
  return {
    ...env,
    ...directories,
    TEMP: directories.TMPDIR,
    TMP: directories.TMPDIR,
    ROLEBOX_HOT_RELOAD: "false",
    ROLEBOX_ENGINE_RECOVERY: "off",
  };
}

/** Whether a benchmark child's detached process group still exists. */
export function processGroupExists(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

function signalGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal);
  } catch {
    // Confirmation below determines whether shutdown succeeded.
  }
}

/** Poll a detached process group until it disappears or the budget expires. */
export async function waitForProcessGroupExit(pid: number, milliseconds: number): Promise<boolean> {
  const deadline = Date.now() + milliseconds;
  while (processGroupExists(pid)) {
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return true;
}

/** Gracefully stop a detached process group, escalating to SIGKILL. */
export async function stopProcessGroup(pid: number): Promise<boolean> {
  signalGroup(pid, "SIGTERM");
  if (await waitForProcessGroupExit(pid, TERMINATION_GRACE_MS)) return true;
  signalGroup(pid, "SIGKILL");
  return waitForProcessGroupExit(pid, TERMINATION_CONFIRMATION_MS);
}
