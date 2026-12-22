import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdirSync, existsSync, rmSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { FileSystemCheckpointStore, MAX_CHECKPOINTS_PER_TASK } from "../../src/dispatch/checkpoint/checkpoint-store.ts";
import type { CheckpointData } from "../../src/dispatch/types.checkpoint.ts";

function makeCheckpoint(overrides: Partial<CheckpointData> = {}): CheckpointData {
  return {
    task_id: "task-1",
    checkpoint_id: "cp-" + Date.now(),
    phase: "implementation",
    completed_items: ["item1", "item2"],
    remaining_items: ["item3", "item4"],
    created_at: new Date().toISOString(),
    ttl_ms: 86_400_000,
    ...overrides,
  };
}

const DAY_MS = 86_400_000;
const EXPIRY_TTL_MS = 86_400_000;

/**
 * Three task files around `now`:
 * - partial-clean: 2 expired + 1 fresh (rewritten, 2 entries removed)
 * - stale-clean: 2 expired (file deleted, 2 entries removed)
 * - fresh-clean: 1 fresh (untouched)
 */
async function seedMixedExpiryFixture(
  store: FileSystemCheckpointStore,
  now: number,
): Promise<void> {
  const expiredAt = new Date(now - 2 * DAY_MS).toISOString();
  const freshAt = new Date(now).toISOString();
  for (const id of ["cp-old-1", "cp-old-2"]) {
    await store.saveCheckpoint("partial-clean", makeCheckpoint({
      task_id: "partial-clean",
      checkpoint_id: id,
      created_at: expiredAt,
    }));
  }
  await store.saveCheckpoint("partial-clean", makeCheckpoint({
    task_id: "partial-clean",
    checkpoint_id: "cp-fresh",
    created_at: freshAt,
  }));
  for (const id of ["cp-stale-1", "cp-stale-2"]) {
    await store.saveCheckpoint("stale-clean", makeCheckpoint({
      task_id: "stale-clean",
      checkpoint_id: id,
      created_at: expiredAt,
    }));
  }
  await store.saveCheckpoint("fresh-clean", makeCheckpoint({
    task_id: "fresh-clean",
    checkpoint_id: "cp-fresh-only",
    created_at: freshAt,
  }));
}

/** Two valid checkpoint files (one entry each), one corrupt .json and one note. */
async function seedAllFixture(
  store: FileSystemCheckpointStore,
  checkpointsDir: string,
): Promise<void> {
  await store.saveCheckpoint("all-fresh", makeCheckpoint({
    task_id: "all-fresh",
    checkpoint_id: "cp-all-fresh",
    created_at: new Date().toISOString(),
  }));
  await store.saveCheckpoint("all-stale", makeCheckpoint({
    task_id: "all-stale",
    checkpoint_id: "cp-all-stale",
    created_at: new Date(Date.now() - 2 * DAY_MS).toISOString(),
  }));
  writeFileSync(join(checkpointsDir, "corrupt.json"), "{not valid json", "utf-8");
  writeFileSync(join(checkpointsDir, "notes.txt"), "keep", "utf-8");
}

describe("FileSystemCheckpointStore", () => {
  let testDir: string;
  let store: FileSystemCheckpointStore;

  beforeEach(() => {
    testDir = join(tmpdir(), `checkpoint-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    mkdirSync(testDir, { recursive: true });
    store = new FileSystemCheckpointStore(testDir);
  });

  afterEach(() => {
    rmSync(testDir, { recursive: true, force: true });
  });

  // ── saveCheckpoint / getLatestCheckpoint ───────────────────────────

  it("saveCheckpoint persists a checkpoint and getLatestCheckpoint returns it", async () => {
    const data = makeCheckpoint({ task_id: "task-save-1" });
    await store.saveCheckpoint("task-save-1", data);

    const latest = await store.getLatestCheckpoint("task-save-1");
    expect(latest).not.toBeNull();
    expect(latest!.checkpoint_id).toBe(data.checkpoint_id);
    expect(latest!.phase).toBe("implementation");
    expect(latest!.completed_items).toEqual(["item1", "item2"]);
    expect(latest!.remaining_items).toEqual(["item3", "item4"]);
  });

  it("getLatestCheckpoint returns the most recent checkpoint by created_at", async () => {
    const earlier = makeCheckpoint({
      task_id: "task-latest",
      checkpoint_id: "cp-earlier",
      completed_items: ["a"],
      created_at: new Date(Date.now() - 60_000).toISOString(), // 1 min ago
    });
    const later = makeCheckpoint({
      task_id: "task-latest",
      checkpoint_id: "cp-later",
      completed_items: ["a", "b"],
      created_at: new Date().toISOString(), // now
    });

    await store.saveCheckpoint("task-latest", earlier);
    await store.saveCheckpoint("task-latest", later);

    const latest = await store.getLatestCheckpoint("task-latest");
    expect(latest).not.toBeNull();
    expect(latest!.checkpoint_id).toBe("cp-later");
    expect(latest!.completed_items).toEqual(["a", "b"]);
  });

  it("getLatestCheckpoint returns null when no checkpoints exist", async () => {
    const result = await store.getLatestCheckpoint("nonexistent-task");
    expect(result).toBeNull();
  });

  // ── listCheckpoints ──────────────────────────────────────────────

  it("listCheckpoints returns all checkpoints sorted newest first", async () => {
    const oldest = makeCheckpoint({
      task_id: "task-list",
      checkpoint_id: "cp-oldest",
      created_at: new Date(Date.now() - 120_000).toISOString(),
    });
    const middle = makeCheckpoint({
      task_id: "task-list",
      checkpoint_id: "cp-middle",
      created_at: new Date(Date.now() - 60_000).toISOString(),
    });
    const newest = makeCheckpoint({
      task_id: "task-list",
      checkpoint_id: "cp-newest",
      created_at: new Date().toISOString(),
    });

    // Save out of order
    await store.saveCheckpoint("task-list", middle);
    await store.saveCheckpoint("task-list", newest);
    await store.saveCheckpoint("task-list", oldest);

    const list = await store.listCheckpoints("task-list");
    expect(list).toHaveLength(3);
    expect(list[0].checkpoint_id).toBe("cp-newest");
    expect(list[1].checkpoint_id).toBe("cp-middle");
    expect(list[2].checkpoint_id).toBe("cp-oldest");
  });

  it("listCheckpoints returns empty array for unknown task", async () => {
    const list = await store.listCheckpoints("nonexistent-task");
    expect(list).toEqual([]);
  });

  // ── listRawCheckpointFiles ───────────────────────────────────────

  it("listRawCheckpointFiles reports a missing directory without creating it", async () => {
    const missingWorkspace = join(testDir, "missing-list-workspace");
    const emptyStore = new FileSystemCheckpointStore(missingWorkspace);

    await expect(emptyStore.listRawCheckpointFiles()).resolves.toEqual({
      directoryExists: false,
      files: [],
    });
    expect(existsSync(join(missingWorkspace, ".rolebox"))).toBe(false);
  });

  it("listRawCheckpointFiles returns raw arrays and skips corrupt or non-array files", async () => {
    const checkpointsDir = join(testDir, ".rolebox", "state", "checkpoints");
    mkdirSync(checkpointsDir, { recursive: true });
    const rawEntries = [
      {
        task_id: 42,
        checkpoint_id: "cp-raw",
        phase: "implementation",
        created_at: "2026-01-01T00:00:00.000Z",
        ttl_ms: 10,
      },
      null,
      "not-an-object",
    ];
    writeFileSync(join(checkpointsDir, "raw.json"), JSON.stringify(rawEntries), "utf-8");
    writeFileSync(join(checkpointsDir, "corrupt.json"), "{broken", "utf-8");
    writeFileSync(join(checkpointsDir, "object.json"), JSON.stringify({ not: "array" }), "utf-8");
    writeFileSync(join(checkpointsDir, "notes.txt"), "ignore", "utf-8");

    await expect(store.listRawCheckpointFiles()).resolves.toEqual({
      directoryExists: true,
      files: [{ taskId: "raw", entries: rawEntries }],
    });
  });

  it("listRawCheckpointFiles filters by the file-derived task id, not entry task_id", async () => {
    const checkpointsDir = join(testDir, ".rolebox", "state", "checkpoints");
    mkdirSync(checkpointsDir, { recursive: true });
    writeFileSync(
      join(checkpointsDir, "file-name.json"),
      JSON.stringify([
        {
          task_id: "inside-entry",
          checkpoint_id: "cp-1",
          phase: "impl",
          completed_items: [],
          remaining_items: [],
          created_at: "2026-01-01T00:00:00Z",
          ttl_ms: 10,
        },
      ]),
      "utf-8",
    );

    const byFile = await store.listRawCheckpointFiles({ taskId: "file-name" });
    expect(byFile.files.map((file) => file.taskId)).toEqual(["file-name"]);
    const byEntry = await store.listRawCheckpointFiles({ taskId: "inside-entry" });
    expect(byEntry.files).toEqual([]);
  });

  // ── deleteCheckpoint ─────────────────────────────────────────────

  it("deleteCheckpoint removes the checkpoint file from disk", async () => {
    const data = makeCheckpoint({ task_id: "task-del" });
    await store.saveCheckpoint("task-del", data);

    // Verify file exists
    const filePath = join(testDir, ".rolebox", "state", "checkpoints", "task-del.json");
    expect(existsSync(filePath)).toBe(true);

    await store.deleteCheckpoint("task-del");

    expect(existsSync(filePath)).toBe(false);
    const latest = await store.getLatestCheckpoint("task-del");
    expect(latest).toBeNull();
  });

  it("deleteCheckpoint is a no-op when file does not exist", async () => {
    const other = makeCheckpoint({ task_id: "task-other", checkpoint_id: "cp-other" });
    await store.saveCheckpoint("task-other", other);

    await expect(store.deleteCheckpoint("never-saved")).resolves.toBeUndefined();

    const neverPath = join(testDir, ".rolebox", "state", "checkpoints", "never-saved.json");
    expect(existsSync(neverPath)).toBe(false);
    expect(await store.getLatestCheckpoint("never-saved")).toBeNull();
    // An unrelated task's checkpoint is untouched.
    expect((await store.getLatestCheckpoint("task-other"))!.checkpoint_id).toBe("cp-other");
  });

  // ── cleanupExpired ───────────────────────────────────────────────

  it("cleanupExpired removes entries older than the TTL", async () => {
    const fresh = makeCheckpoint({
      task_id: "task-expire",
      checkpoint_id: "cp-fresh",
      created_at: new Date().toISOString(),
      ttl_ms: 86_400_000, // 24h TTL
    });
    const stale = makeCheckpoint({
      task_id: "task-expire",
      checkpoint_id: "cp-stale",
      created_at: new Date(Date.now() - 10_000).toISOString(), // 10s ago
      ttl_ms: 1_000, // 1s TTL — expired
    });

    await store.saveCheckpoint("task-expire", fresh);
    await store.saveCheckpoint("task-expire", stale);

    // Before cleanup — both present
    let list = await store.listCheckpoints("task-expire");
    expect(list).toHaveLength(2);

    // Cleanup with 5s TTL — stale is older than 5s ago, so it should be removed
    await store.cleanupExpired(5_000);

    list = await store.listCheckpoints("task-expire");
    expect(list).toHaveLength(1);
    expect(list[0].checkpoint_id).toBe("cp-fresh");
  });

  it("cleanupExpired deletes the file when all entries are expired", async () => {
    const stale = makeCheckpoint({
      task_id: "task-all-stale",
      created_at: new Date(Date.now() - 10_000).toISOString(),
      ttl_ms: 1_000,
    });

    await store.saveCheckpoint("task-all-stale", stale);

    const filePath = join(testDir, ".rolebox", "state", "checkpoints", "task-all-stale.json");
    expect(existsSync(filePath)).toBe(true);

    await store.cleanupExpired(1_000);

    expect(existsSync(filePath)).toBe(false);
  });

  it("cleanupExpired is a no-op when the checkpoint directory does not exist", async () => {
    const missingWorkspace = join(testDir, "missing-workspace");
    const emptyStore = new FileSystemCheckpointStore(missingWorkspace);

    await expect(emptyStore.cleanupExpired(86_400_000)).resolves.toBeUndefined();

    // No checkpoint state is created as a side effect of the no-op cleanup.
    expect(existsSync(join(missingWorkspace, ".rolebox"))).toBe(false);
  });

  it("cleanupExpired keeps all entries when none are expired", async () => {
    const cp1 = makeCheckpoint({
      task_id: "task-fresh",
      checkpoint_id: "cp-1",
      created_at: new Date().toISOString(),
    });
    const cp2 = makeCheckpoint({
      task_id: "task-fresh",
      checkpoint_id: "cp-2",
      created_at: new Date().toISOString(),
    });

    await store.saveCheckpoint("task-fresh", cp1);
    await store.saveCheckpoint("task-fresh", cp2);

    await store.cleanupExpired(86_400_000);

    const list = await store.listCheckpoints("task-fresh");
    expect(list).toHaveLength(2);
  });

  // ── cleanupCheckpoints ───────────────────────────────────────────

  it("cleanupCheckpoints reports exact expiry counts and rewrites partial files", async () => {
    await seedMixedExpiryFixture(store, Date.now());

    const result = await store.cleanupCheckpoints({ ttlMs: EXPIRY_TTL_MS });

    expect(result).toEqual({
      directoryExists: true,
      filesScanned: 3,
      matchedEntries: 4,
      removedEntries: 4,
      removedFiles: 1,
      rewrittenFiles: 1,
    });
    expect((await store.listCheckpoints("partial-clean")).map((c) => c.checkpoint_id)).toEqual([
      "cp-fresh",
    ]);
    expect((await store.listCheckpoints("fresh-clean")).map((c) => c.checkpoint_id)).toEqual([
      "cp-fresh-only",
    ]);
    const checkpointsDir = join(testDir, ".rolebox", "state", "checkpoints");
    expect(existsSync(join(checkpointsDir, "stale-clean.json"))).toBe(false);
    expect(readdirSync(checkpointsDir).sort()).toEqual(["fresh-clean.json", "partial-clean.json"]);
  });

  it("cleanupCheckpoints dryRun reports the same counts without touching files", async () => {
    const now = Date.now();
    await seedMixedExpiryFixture(store, now);
    const checkpointsDir = join(testDir, ".rolebox", "state", "checkpoints");
    const listingBefore = readdirSync(checkpointsDir).sort();
    const before = new Map(
      listingBefore.map((file) => [file, readFileSync(join(checkpointsDir, file), "utf-8")]),
    );

    const result = await store.cleanupCheckpoints({ ttlMs: EXPIRY_TTL_MS, dryRun: true });

    expect(result).toEqual({
      directoryExists: true,
      filesScanned: 3,
      matchedEntries: 4,
      removedEntries: 4,
      removedFiles: 1,
      rewrittenFiles: 1,
    });
    expect(readdirSync(checkpointsDir).sort()).toEqual(listingBefore);
    for (const [file, content] of before) {
      expect(readFileSync(join(checkpointsDir, file), "utf-8")).toBe(content);
    }
  });

  it("cleanupCheckpoints counts structurally invalid entries dropped during rewrite", async () => {
    const checkpointsDir = join(testDir, ".rolebox", "state", "checkpoints");
    mkdirSync(checkpointsDir, { recursive: true });
    const valid = makeCheckpoint({
      task_id: "mixed-invalid",
      checkpoint_id: "cp-valid",
      created_at: new Date().toISOString(),
    });
    const invalid = { task_id: "mixed-invalid", checkpoint_id: "cp-invalid", phase: "p" };
    writeFileSync(
      join(checkpointsDir, "mixed-invalid.json"),
      JSON.stringify([valid, invalid]),
      "utf-8",
    );

    const result = await store.cleanupCheckpoints({ ttlMs: EXPIRY_TTL_MS });

    expect(result).toEqual({
      directoryExists: true,
      filesScanned: 1,
      matchedEntries: 1,
      removedEntries: 1,
      removedFiles: 0,
      rewrittenFiles: 1,
    });
    const onDisk = JSON.parse(
      readFileSync(join(checkpointsDir, "mixed-invalid.json"), "utf-8"),
    ) as CheckpointData[];
    expect(onDisk.map((entry) => entry.checkpoint_id)).toEqual(["cp-valid"]);
  });

  it("cleanupCheckpoints all removes every .json file including corrupt and preserves non-json", async () => {
    const checkpointsDir = join(testDir, ".rolebox", "state", "checkpoints");
    await seedAllFixture(store, checkpointsDir);

    const result = await store.cleanupCheckpoints({ all: true });

    expect(result).toEqual({
      directoryExists: true,
      filesScanned: 3,
      matchedEntries: 2,
      removedEntries: 2,
      removedFiles: 3,
      rewrittenFiles: 0,
    });
    expect(readdirSync(checkpointsDir)).toEqual(["notes.txt"]);
    expect(readFileSync(join(checkpointsDir, "notes.txt"), "utf-8")).toBe("keep");
  });

  it("cleanupCheckpoints all dryRun previews the same counts without touching files", async () => {
    const checkpointsDir = join(testDir, ".rolebox", "state", "checkpoints");
    await seedAllFixture(store, checkpointsDir);
    const listingBefore = readdirSync(checkpointsDir).sort();
    const before = new Map(
      listingBefore.map((file) => [file, readFileSync(join(checkpointsDir, file), "utf-8")]),
    );

    const result = await store.cleanupCheckpoints({ all: true, dryRun: true });

    expect(result).toEqual({
      directoryExists: true,
      filesScanned: 3,
      matchedEntries: 2,
      removedEntries: 2,
      removedFiles: 3,
      rewrittenFiles: 0,
    });
    expect(readdirSync(checkpointsDir).sort()).toEqual(listingBefore);
    for (const [file, content] of before) {
      expect(readFileSync(join(checkpointsDir, file), "utf-8")).toBe(content);
    }
  });

  it("cleanupCheckpoints reports a missing directory without creating it", async () => {
    const missingWorkspace = join(testDir, "missing-cleanup-workspace");
    const emptyStore = new FileSystemCheckpointStore(missingWorkspace);
    const zeroResult = {
      directoryExists: false,
      filesScanned: 0,
      matchedEntries: 0,
      removedEntries: 0,
      removedFiles: 0,
      rewrittenFiles: 0,
    };

    await expect(emptyStore.cleanupCheckpoints({ ttlMs: EXPIRY_TTL_MS })).resolves.toEqual(zeroResult);
    await expect(emptyStore.cleanupCheckpoints({ all: true, dryRun: true })).resolves.toEqual(zeroResult);
    expect(existsSync(join(missingWorkspace, ".rolebox"))).toBe(false);
  });

  it("cleanupCheckpoints requires ttlMs unless all is true", async () => {
    await expect(store.cleanupCheckpoints()).rejects.toThrow(TypeError);
    await expect(store.cleanupCheckpoints({ dryRun: true })).rejects.toThrow(/ttlMs/);
  });

  // ── buildRetryContext ────────────────────────────────────────────

  it("buildRetryContext produces correct markdown format", async () => {
    const data = makeCheckpoint({
      task_id: "task-ctx",
      checkpoint_id: "cp-ctx-1",
      phase: "research",
      completed_items: ["Analyzed API", "Gathered requirements"],
      remaining_items: ["Implement solution", "Write tests"],
      metadata: { source: "test", attempt: 2 },
      created_at: "2026-07-13T10:00:00.000Z",
    });
    await store.saveCheckpoint("task-ctx", data);

    const context = await store.buildRetryContext("task-ctx");
    expect(context).not.toBeNull();

    // Verify structure
    expect(context!).toContain("## Checkpoint Resume Context");
    expect(context!).toContain("**Phase:** research");
    expect(context!).toContain("**Checkpoint ID:** cp-ctx-1");
    expect(context!).toContain("**Created:** 2026-07-13T10:00:00.000Z");
    expect(context!).toContain("### Completed Items");
    expect(context!).toContain("- Analyzed API");
    expect(context!).toContain("- Gathered requirements");
    expect(context!).toContain("### Remaining Items");
    expect(context!).toContain("- Implement solution");
    expect(context!).toContain("- Write tests");
    expect(context!).toContain("### Metadata");
    expect(context!).toContain('"source"');
    expect(context!).toContain('"attempt"');
    expect(context!).toContain("---");
    expect(context!).toContain("Resume from this checkpoint. Do NOT redo completed items.");
  });

  it("buildRetryContext omits metadata section when metadata is empty", async () => {
    const data = makeCheckpoint({
      task_id: "task-no-meta",
      checkpoint_id: "cp-no-meta",
      completed_items: ["Step 1"],
      remaining_items: ["Step 2"],
      metadata: {},
    });
    await store.saveCheckpoint("task-no-meta", data);

    const context = await store.buildRetryContext("task-no-meta");
    expect(context).not.toBeNull();
    expect(context!).not.toContain("### Metadata");
  });

  it("buildRetryContext returns null when no checkpoint exists", async () => {
    const context = await store.buildRetryContext("nonexistent-task");
    expect(context).toBeNull();
  });

  // ── File structure ───────────────────────────────────────────────

  it("stores checkpoints as JSON array at the expected path", async () => {
    const data = makeCheckpoint({ task_id: "task-file" });
    await store.saveCheckpoint("task-file", data);

    const filePath = join(testDir, ".rolebox", "state", "checkpoints", "task-file.json");
    expect(existsSync(filePath)).toBe(true);

    const raw = readFileSync(filePath, "utf-8");
    const parsed = JSON.parse(raw);
    expect(Array.isArray(parsed)).toBe(true);
    expect(parsed).toHaveLength(1);
    expect(parsed[0].checkpoint_id).toBe(data.checkpoint_id);
  });

  it("appends to existing checkpoint array on subsequent saves", async () => {
    const cp1 = makeCheckpoint({
      task_id: "task-append",
      checkpoint_id: "cp-1",
      created_at: new Date(Date.now() - 10_000).toISOString(), // 10s earlier
    });
    const cp2 = makeCheckpoint({
      task_id: "task-append",
      checkpoint_id: "cp-2",
      created_at: new Date().toISOString(), // now
    });

    await store.saveCheckpoint("task-append", cp1);
    await store.saveCheckpoint("task-append", cp2);

    const list = await store.listCheckpoints("task-append");
    expect(list).toHaveLength(2);
    expect(list[0].checkpoint_id).toBe("cp-2");
    expect(list[1].checkpoint_id).toBe("cp-1");

  });

  // ── Checkpoint entry cap ───────────────────────────────────────────

  it("caps checkpoints to MAX_CHECKPOINTS_PER_TASK via FIFO eviction", async () => {
    const taskId = "task-cap";
    for (let i = 0; i < MAX_CHECKPOINTS_PER_TASK + 1; i++) {
      const cp = makeCheckpoint({
        task_id: taskId,
        checkpoint_id: "cp-" + i,
        created_at: new Date(Date.now() + i).toISOString(),
      });
      await store.saveCheckpoint(taskId, cp);
    }

    const list = await store.listCheckpoints(taskId);
    expect(list).toHaveLength(MAX_CHECKPOINTS_PER_TASK);

    // The oldest checkpoint (cp-0) should have been evicted
    const ids = list.map((c) => c.checkpoint_id);
    expect(ids).not.toContain("cp-0");
    // The newest checkpoint (cp-100) should be present
    expect(ids).toContain("cp-" + MAX_CHECKPOINTS_PER_TASK);
  });

  // ── Concurrent saves ───────────────────────────────────────────────

  it("serializes concurrent saves and retains every checkpoint without temp collisions", async () => {
    const taskId = "task-concurrent";
    const saves = Array.from({ length: 20 }, (_, i) =>
      store.saveCheckpoint(taskId, makeCheckpoint({
        task_id: taskId,
        checkpoint_id: `cp-${i}`,
        created_at: new Date(Date.now() + i).toISOString(),
      })),
    );
    await Promise.all(saves);

    const list = await store.listCheckpoints(taskId);
    expect(list).toHaveLength(20);
    expect(new Set(list.map((c) => c.checkpoint_id)).size).toBe(20);
    const checkpointDir = join(testDir, ".rolebox", "state", "checkpoints");
    expect(readdirSync(checkpointDir).filter((f) => f.endsWith(".tmp"))).toEqual([]);
  });
});
