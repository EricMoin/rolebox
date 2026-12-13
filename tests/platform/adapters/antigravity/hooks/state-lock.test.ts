/**
 * Antigravity shared state-store cross-process lock regressions (H-5):
 *   - update() read-modify-write runs under the `.lock` file and releases it;
 *   - a fresh lock held by another process blocks the update until released,
 *     after which the merge preserves both sides' fields;
 *   - a stale lock is taken over.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import {
  AntigravitySessionStateStore,
  AntigravityStateLockError,
} from "../../../../../src/platform/adapters/antigravity/hooks/state.ts";

let stateDir: string;

beforeEach(() => {
  stateDir = mkdtempSync(join(tmpdir(), "rolebox-agy-state-lock-"));
});
afterEach(() => {
  rmSync(stateDir, { recursive: true, force: true });
});

function lockPath(conversationId: string): string {
  const hash = createHash("sha256").update(conversationId).digest("hex");
  return join(stateDir, `${hash}.json.lock`);
}

async function waitFor(predicate: () => boolean, label: string, timeoutMs = 4000): Promise<void> {
  try {
    await expect.poll(predicate, { timeout: timeoutMs, interval: 10 }).toBe(true);
  } catch (error) {
    throw new Error(`timed out waiting for ${label}`, { cause: error });
  }
}

describe("AntigravitySessionStateStore cross-process lock (H-5)", () => {
  it("holds and releases the lock file around update() and preserves merged fields", () => {
    const store = new AntigravitySessionStateStore({ stateDir });
    store.update("conv-1", { activeRoleId: "role-a", injectedRoleId: null });
    const lock = lockPath("conv-1");
    expect(existsSync(lock)).toBe(false);
    store.update("conv-2", { activeRoleId: "role-b", injectedRoleId: null });
    expect(existsSync(lockPath("conv-2"))).toBe(false);
    expect(store.read("conv-1")?.activeRoleId).toBe("role-a");
  });

  it("blocks a concurrent writer while the lock is held and merges its update after release", async () => {
    const store = new AntigravitySessionStateStore({ stateDir });
    store.update("conv-lock", { activeRoleId: "role-a", injectedRoleId: null });
    const lock = lockPath("conv-lock");
    writeFileSync(lock, "", { mode: 0o600 });

    const marker = join(stateDir, "child-ready");
    const resultFile = join(stateDir, "child-result");
    const moduleUrl = pathToFileURL(
      resolve(import.meta.dirname, "../../../../../src/platform/adapters/antigravity/hooks/state.ts"),
    ).href;
    const script = [
      'import { writeFileSync } from "node:fs";',
      `import { AntigravitySessionStateStore } from ${JSON.stringify(moduleUrl)};`,
      'const store = new AntigravitySessionStateStore({ stateDir: process.env.STATE_DIR });',
      // The marker is written immediately before update(): once the parent
      // observes it, the child is entering the locked read-modify-write.
      'writeFileSync(process.env.MARKER, "attempting-lock");',
      'store.update("conv-lock", { workspaceDir: "/workspace-from-child" });',
      'writeFileSync(process.env.RESULT, "done");',
    ].join("\n");
    const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        MARKER: marker,
        RESULT: resultFile,
        STATE_DIR: stateDir,
      },
      stdio: "ignore",
    });
    try {
      await waitFor(() => existsSync(marker), "child attempting-lock marker");
      // Once the child has entered update() while the lock is held it cannot
      // complete the write (the lock open uses O_EXCL and retries).
      expect(existsSync(resultFile)).toBe(false);

      unlinkSync(lock);
      const exitCode = await new Promise<number | null>((resolveExit) => {
        child.once("exit", (code) => resolveExit(code));
      });
      expect(exitCode).toBe(0);
      expect(existsSync(resultFile)).toBe(true);

      const merged = store.read("conv-lock");
      expect(merged?.activeRoleId).toBe("role-a");
      expect(merged?.workspaceDir).toBe("/workspace-from-child");
    } finally {
      if (!child.killed) child.kill("SIGKILL");
      if (existsSync(lock)) unlinkSync(lock);
    }
  });

  it("fails closed with AntigravityStateLockError instead of writing unlocked when the lock stays held", () => {
    const store = new AntigravitySessionStateStore({ stateDir, lockWaitMs: 40 });
    store.update("conv-timeout", { activeRoleId: "role-a", injectedRoleId: null });
    const lock = lockPath("conv-timeout");
    writeFileSync(lock, "another-owner\n", { mode: 0o600 });

    expect(() => store.update("conv-timeout", { workspaceDir: "/must-not-write" })).toThrow(
      AntigravityStateLockError,
    );
    expect(store.read("conv-timeout")).toMatchObject({
      activeRoleId: "role-a",
      injectedRoleId: null,
    });
    expect(store.read("conv-timeout")?.workspaceDir).toBeUndefined();
    expect(existsSync(lock)).toBe(true);
  });

  it("retries immediately after reclaiming a stale lock even with a zero wait budget", () => {
    const store = new AntigravitySessionStateStore({ stateDir, lockWaitMs: 0 });
    store.update("conv-stale-zero", { activeRoleId: "role-a", injectedRoleId: null });
    const lock = lockPath("conv-stale-zero");
    writeFileSync(lock, "", { mode: 0o600 });
    const old = new Date(Date.now() - 60_000);
    utimesSync(lock, old, old);

    const updated = store.update("conv-stale-zero", { workspaceDir: "/after-stale-zero" });
    expect(updated.activeRoleId).toBe("role-a");
    expect(updated.workspaceDir).toBe("/after-stale-zero");
    expect(existsSync(lock)).toBe(false);
    expect(readdirSync(stateDir).filter((name) => name.includes(".stale."))).toEqual([]);
  });

  it("still fails closed on an active fresh lock with a zero wait budget", () => {
    const store = new AntigravitySessionStateStore({ stateDir, lockWaitMs: 0 });
    store.update("conv-active-zero", { activeRoleId: "role-a", injectedRoleId: null });
    const lock = lockPath("conv-active-zero");
    writeFileSync(lock, "another-owner\n", { mode: 0o600 });
    expect(() => store.update("conv-active-zero", { workspaceDir: "/no" })).toThrow(
      AntigravityStateLockError,
    );
    expect(existsSync(lock)).toBe(true);
  });

  it("takes over a stale lock and completes the update", () => {
    const store = new AntigravitySessionStateStore({ stateDir });
    store.update("conv-stale", { activeRoleId: "role-a", injectedRoleId: null });
    const lock = lockPath("conv-stale");
    writeFileSync(lock, "", { mode: 0o600 });
    const old = new Date(Date.now() - 60_000);
    utimesSync(lock, old, old);

    const updated = store.update("conv-stale", { workspaceDir: "/after-stale" });
    expect(updated.activeRoleId).toBe("role-a");
    expect(updated.workspaceDir).toBe("/after-stale");
    expect(existsSync(lock)).toBe(false);
  });
});
