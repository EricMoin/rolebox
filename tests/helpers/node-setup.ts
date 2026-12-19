import { afterAll, afterEach, beforeEach, expect } from "vitest";
import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
// Side-effect preload: redirects the production logger before it is imported.
import "./log-dir-preload.ts";

const temporaryEnvironment = { TMPDIR: process.env.TMPDIR, TMP: process.env.TMP, TEMP: process.env.TEMP,
  ROLEBOX_ROLE_MEMORY_DIR: process.env.ROLEBOX_ROLE_MEMORY_DIR,
  ROLEBOX_COMPUTER_NOTICE: process.env.ROLEBOX_COMPUTER_NOTICE };
const temporaryDirectory = mkdtempSync(join(realpathSync.native(process.env.RUNNER_TEMP || tmpdir()), "rolebox-test-worker-"));
process.env.TMPDIR = process.env.TMP = process.env.TEMP = temporaryDirectory;
// Each test and its subprocesses share one role store across their fixture workspaces.
process.env.ROLEBOX_ROLE_MEMORY_DIR = join(temporaryDirectory, "role-memory");
// Computer-use user-awareness notices must never spawn OS toasts or indicators in tests.
process.env.ROLEBOX_COMPUTER_NOTICE = "off";
// The environment before the test file module was evaluated (still carrying the
// setup's own temp redirection). Restored once at file teardown so module-level
// test assignments do not leak into the next file a worker reuses.
const setupEnvironment: NodeJS.ProcessEnv = { ...process.env };

/**
 * Restore the process environment exactly to `snapshot`: keys added later are
 * removed and every snapshotted key gets its value back.
 */
function restoreEnvironment(snapshot: NodeJS.ProcessEnv): void {
  for (const key of Object.keys(process.env)) {
    if (!(key in snapshot)) delete process.env[key];
  }
  for (const key of Object.keys(snapshot)) {
    const value = snapshot[key];
    if (value === undefined) delete process.env[key];
    else if (process.env[key] !== value) process.env[key] = value;
  }
}

// The isolation baseline is captured per test, not when this setup module is
// evaluated. Setup files load before the test file module and before suite
// `beforeAll` hooks, so a module-load snapshot would erase module-level and
// beforeAll environment assignments after the first test's teardown. Capturing
// at `beforeEach` keeps those intentional file/suite assignments in the
// baseline while still rolling back every mutation a test made.
let testEnvironment: NodeJS.ProcessEnv = {};
beforeEach(() => {
  testEnvironment = { ...process.env };
  process.env.ROLEBOX_ROLE_MEMORY_DIR = join(temporaryDirectory, randomUUID());
});
afterEach(() => { restoreEnvironment(testEnvironment); });
afterAll(async () => {
  restoreEnvironment(setupEnvironment);
  for (const [key, value] of Object.entries(temporaryEnvironment)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  // The runner's temp tree is disposable. POSIX removal is strict; Windows can
  // keep fixture handles open past the test that created them, so attempt a
  // bounded best-effort removal there instead of skipping it or failing the
  // teardown hook when a handle is still held.
  if (process.platform === "win32") {
    try {
      await rm(temporaryDirectory, { recursive: true, force: true, maxRetries: 2, retryDelay: 50 });
    } catch {
      // Leave the ephemeral runner-temp tree for the OS/runner to reclaim.
    }
  } else {
    await rm(temporaryDirectory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}, 120_000);

expect.extend({
  toStartWith(received: unknown, prefix: string) {
    return { pass: typeof received === "string" && received.startsWith(prefix), message: () => `expected ${String(received)} to start with ${prefix}` };
  },
  toEndWith(received: unknown, suffix: string) {
    return { pass: typeof received === "string" && received.endsWith(suffix), message: () => `expected ${String(received)} to end with ${suffix}` };
  },
  toBeNumber(received: unknown) {
    return { pass: typeof received === "number", message: () => `expected ${String(received)} to be a number` };
  },
  toBeFunction(received: unknown) {
    return { pass: typeof received === "function", message: () => `expected ${String(received)} to be a function` };
  },
  toBeString(received: unknown) {
    return { pass: typeof received === "string", message: () => `expected ${String(received)} to be a string` };
  },
});

declare module "vitest" {
  interface Assertion<T = any> {
    toStartWith(prefix: string): T;
    toEndWith(suffix: string): T;
    toBeNumber(): T;
    toBeFunction(): T;
    toBeString(): T;
  }
}
