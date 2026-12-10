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
import { existsSync, mkdtempSync, rmSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { AntigravitySessionStateStore } from "../../../../../src/platform/adapters/antigravity/hooks/state.ts";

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
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolveSleep) => setTimeout(resolveSleep, 10));
  }
  throw new Error(`timed out waiting for ${label}`);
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
      'writeFileSync(process.env.MARKER, "ready");',
      'const store = new AntigravitySessionStateStore({ stateDir: process.env.STATE_DIR });',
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
      await waitFor(() => existsSync(marker), "child ready marker");
      // The child is now waiting on the held lock; it must not have written yet.
      await new Promise((resolveSleep) => setTimeout(resolveSleep, 60));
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
