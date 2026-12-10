import { afterAll, afterEach, beforeEach, expect } from "vitest";
import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import "./log-dir-preload.ts";

const temporaryEnvironment = { TMPDIR: process.env.TMPDIR, TMP: process.env.TMP, TEMP: process.env.TEMP,
  ROLEBOX_ROLE_MEMORY_DIR: process.env.ROLEBOX_ROLE_MEMORY_DIR };
const temporaryDirectory = mkdtempSync(join(realpathSync.native(process.env.RUNNER_TEMP || tmpdir()), "rolebox-test-worker-"));
process.env.TMPDIR = process.env.TMP = process.env.TEMP = temporaryDirectory;
// Each test and its subprocesses share one role store across their fixture workspaces.
process.env.ROLEBOX_ROLE_MEMORY_DIR = join(temporaryDirectory, "role-memory");
beforeEach(() => { process.env.ROLEBOX_ROLE_MEMORY_DIR = join(temporaryDirectory, randomUUID()); });
afterAll(async () => {
  for (const [key, value] of Object.entries(temporaryEnvironment)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  // The runner's temp tree is disposable, but Windows keeps fixture handles
  // open past the test that created them. Deleting the whole worker tree there
  // can hang the teardown hook, so leave it to the ephemeral runner instead.
  if (process.platform !== "win32") {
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

const environment = { ...process.env };
afterEach(() => {
  for (const key of Object.keys(process.env)) if (!(key in environment)) delete process.env[key];
  Object.assign(process.env, environment);
});
