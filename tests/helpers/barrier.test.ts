import { afterEach, describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import {
  BarrierChildExitedError,
  BarrierTimeoutError,
  DEFAULT_BARRIER_TIMEOUT_MS,
  waitForFiles,
  waitForMarkers,
} from "./barrier.ts";
import { createTempDir, removeTempTree } from "./temp-dirs.ts";

const pendingDirs: string[] = [];
function tempDir(): string {
  const dir = createTempDir("rolebox-barrier-test-");
  pendingDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of pendingDirs.splice(0)) removeTempTree(dir);
});

describe("cross-process barrier helper", () => {
  it("waits until every file appears", async () => {
    const dir = tempDir();
    const first = join(dir, "first.marker");
    const second = join(dir, "second.marker");
    setTimeout(() => writeFileSync(first, ""), 5);
    setTimeout(() => writeFileSync(second, ""), 10);
    await waitForFiles([first, { path: second, label: "second marker" }], {
      timeoutMs: 2_000,
      pollIntervalMs: 2,
      description: "file barrier",
    });
  });

  it("reports a timeout with readable labels, paths and description", async () => {
    expect(DEFAULT_BARRIER_TIMEOUT_MS).toBeGreaterThan(0);
    const dir = tempDir();
    const missing = join(dir, "missing.marker");
    const error = await waitForFiles([{ path: missing, label: "worker ready" }], {
      timeoutMs: 0,
      description: "unit barrier",
    }).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(BarrierTimeoutError);
    const timeout = error as BarrierTimeoutError;
    expect(timeout.timeoutMs).toBe(0);
    expect(timeout.missingPaths).toEqual([missing]);
    expect(timeout.missingLabels).toEqual(["worker ready"]);
    expect(timeout.message).toContain("unit barrier");
    expect(timeout.message).toContain("worker ready");
    expect(timeout.message).toContain(missing);
  });

  it("waitForMarkers resolves relative names and maps marker labels", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, "ready"), "");
    const missingName = join(dir, "go");
    const error = await waitForMarkers(dir, ["ready", { name: "go", what: "go signal" }], {
      timeoutMs: 0,
      description: "marker barrier",
    }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(BarrierTimeoutError);
    expect((error as BarrierTimeoutError).missingPaths).toEqual([missingName]);
    expect((error as BarrierTimeoutError).missingLabels).toEqual(["go signal"]);
    expect((error as BarrierTimeoutError).message).toContain("go signal");

    writeFileSync(join(dir, "go"), "");
    await waitForMarkers(dir, ["ready", { name: "go", label: "go signal" }], { timeoutMs: 0 });
  });

  it("fails immediately when a child already exited with a code or signal", async () => {
    const dir = tempDir();
    const missing = join(dir, "missing");
    const exited = await waitForFiles([missing], {
      timeoutMs: 5_000,
      children: [{ id: "worker-a", exitCode: 3 }],
    }).catch((caught: unknown) => caught);
    expect(exited).toBeInstanceOf(BarrierChildExitedError);
    expect((exited as BarrierChildExitedError).childLabel).toBe("worker-a");
    expect((exited as BarrierChildExitedError).missingPaths).toEqual([missing]);
    expect((exited as Error).message).toContain("exited with code 3");
    expect((exited as Error).message).toContain(missing);

    const signalled = await waitForFiles([missing], {
      timeoutMs: 5_000,
      children: [{ label: "worker-b", signalCode: "SIGKILL" }],
    }).catch((caught: unknown) => caught);
    expect(signalled).toBeInstanceOf(BarrierChildExitedError);
    expect((signalled as Error).message).toContain("terminated by SIGKILL");
  });

  it("detects a child completion promise settling before the barrier", async () => {
    const dir = tempDir();
    const missing = join(dir, "missing");
    const done = new Promise((resolve) => {
      setTimeout(() => resolve({ ok: true }), 5);
    });
    const error = await waitForMarkers(dir, ["missing"], {
      timeoutMs: 5_000,
      pollIntervalMs: 2,
      children: [{ label: "worker-done", done }],
    }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(BarrierChildExitedError);
    expect((error as Error).message).toContain("finished before the barrier");
    expect((error as Error).message).toContain('{"ok":true}');

    const failed = new Promise((_, reject) => {
      setTimeout(() => reject(new Error("spawn crashed")), 5);
    });
    const failedError = await waitForFiles([missing], {
      timeoutMs: 5_000,
      pollIntervalMs: 2,
      children: [{ label: "worker-failed", done: failed }],
    }).catch((caught: unknown) => caught);
    expect(failedError).toBeInstanceOf(BarrierChildExitedError);
    expect((failedError as Error).message).toContain("spawn crashed");
  });

  it("reads live exit state from a real ChildProcess", async () => {
    const child = spawn(process.execPath, ["-e", "process.exit(7)"], { stdio: "ignore" });
    await once(child, "exit");
    const dir = tempDir();
    const error = await waitForFiles([join(dir, "never")], {
      timeoutMs: 5_000,
      children: [child],
    }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(BarrierChildExitedError);
    expect((error as Error).message).toContain(`pid ${child.pid}`);
    expect((error as Error).message).toContain("exited with code 7");
  });

  it("rejects invalid timing options", async () => {
    await expect(waitForFiles([], { timeoutMs: -1 })).rejects.toThrow(RangeError);
    await expect(waitForFiles([], { pollIntervalMs: 0 })).rejects.toThrow(RangeError);
    await expect(waitForFiles([])).resolves.toBeUndefined();
  });
});
