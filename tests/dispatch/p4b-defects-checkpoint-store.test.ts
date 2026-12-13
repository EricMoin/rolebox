import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { FileSystemCheckpointStore } from "../../src/dispatch/checkpoint/checkpoint-store.ts";
import type { CheckpointData } from "../../src/dispatch/types.checkpoint.ts";

function makeCheckpoint(overrides: Partial<CheckpointData> = {}): CheckpointData {
  return {
    task_id: "task-1",
    checkpoint_id: "cp-1",
    phase: "implementation",
    completed_items: ["item1"],
    remaining_items: ["item2"],
    created_at: new Date().toISOString(),
    ttl_ms: 86_400_000,
    ...overrides,
  };
}

describe("FileSystemCheckpointStore.deleteCheckpoint error handling (P4B defects)", () => {
  let testDir: string;
  let store: FileSystemCheckpointStore;
  let checkpointsDir: string;

  beforeEach(() => {
    testDir = mkdtempSync(join(tmpdir(), "p4b-checkpoint-"));
    checkpointsDir = join(testDir, ".rolebox", "state", "checkpoints");
    mkdirSync(checkpointsDir, { recursive: true });
    store = new FileSystemCheckpointStore(testDir);
  });

  afterEach(() => {
    rmSync(testDir, { recursive: true, force: true });
  });

  it("propagates non-ENOENT unlink failures and leaves the checkpoint path intact", async () => {
    const blockedPath = join(checkpointsDir, "task-dir.json");
    // A directory cannot be unlinked by unlinkSync on any supported platform;
    // the resulting error (EISDIR/EPERM/...) must not be swallowed as ENOENT.
    mkdirSync(blockedPath);

    let thrown: unknown;
    try {
      await store.deleteCheckpoint("task-dir");
    } catch (err) {
      thrown = err;
    }

    expect(thrown).toBeInstanceOf(Error);
    const code = (thrown as NodeJS.ErrnoException).code;
    expect(typeof code).toBe("string");
    expect(code).not.toBe("ENOENT");
    expect(existsSync(blockedPath)).toBe(true);
  });

  it("keeps a missing checkpoint file a no-op and leaves subsequent operations usable", async () => {
    await expect(store.deleteCheckpoint("never-saved")).resolves.toBeUndefined();

    const blockedPath = join(checkpointsDir, "task-lock.json");
    mkdirSync(blockedPath);
    await expect(store.deleteCheckpoint("task-lock")).rejects.toThrow();

    // The per-file lock tail must still release after the propagated failure.
    rmSync(blockedPath, { recursive: true, force: true });
    const data = makeCheckpoint({ task_id: "task-lock", checkpoint_id: "cp-after-failure" });
    await store.saveCheckpoint("task-lock", data);
    expect((await store.getLatestCheckpoint("task-lock"))?.checkpoint_id).toBe("cp-after-failure");

    await store.deleteCheckpoint("task-lock");
    expect(existsSync(join(checkpointsDir, "task-lock.json"))).toBe(false);
  });
});
