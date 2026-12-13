/**
 * Pi Loop — LoopStore persistence scenarios.
 *
 * Split from the former dispatch-loop-full suite so each loop scenario is a
 * focused file; assertions and persisted state shapes are unchanged. The temp
 * workspace disposes the LoopStore before removing its tree.
 *
 * @module
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";

import { LoopStore } from "../../../../../src/loop/loop-store.ts";
import { LOOP_STATE_SCHEMA_VERSION } from "../../../../../src/loop/constants.ts";
import type { LoopState } from "../../../../../src/loop/types.ts";
import { createTempWorkspaces } from "../../../../helpers/temp-workspace.ts";

describe("PI Loop — LoopStore Persistence", () => {
  const workspaces = createTempWorkspaces();
  let store: LoopStore;

  beforeEach(() => {
    const workspace = workspaces.create({ prefix: "rolebox-loop-test-" });
    store = new LoopStore(workspace.dir);
    workspace.onDispose(() => {
      store.dispose();
    }, "LoopStore.dispose");
  });

  afterEach(async () => {
    await workspaces.disposeAll();
  });

  // ── D.1: save/load round-trip preserves all LoopState fields ─────────────

  it("save/load round-trip preserves LoopState fields", async () => {
    const now = Date.now();
    const state: LoopState = {
      originSessionId: "origin-d1",
      agent: "persist-agent",
      basePrompt: "Test prompt",
      mode: "fresh",
      total: 5,
      current: 2,
      phase: "awaiting_worker",
      activeWorkerTaskId: "task-worker-1",
      activeWorkerSessionId: "ses-worker-1",
      lastSummary: "Summary of round 1",
      summaryBoundaryMessageId: "msg-boundary-1",
      cancelRequested: false,
      startedAt: now,
      updatedAt: now,
      roundStartedAt: now,
      rounds: [
        {
          round: 1,
          workerTaskId: "task-worker-1",
          workerSessionId: "ses-worker-1",
          startedAt: now - 60000,
          completedAt: now - 30000,
          durationMs: 30000,
          status: "completed",
        },
      ],
      schemaVersion: LOOP_STATE_SCHEMA_VERSION,
    };

    const map = new Map<string, LoopState>();
    map.set("origin-d1", state);

    await store.save(map);

    const loaded = store.load();
    expect(loaded).not.toBeNull();
    expect(loaded!.has("origin-d1")).toBe(true);

    const restored = loaded!.get("origin-d1")!;
    expect(restored.originSessionId).toBe("origin-d1");
    expect(restored.agent).toBe("persist-agent");
    expect(restored.basePrompt).toBe("Test prompt");
    expect(restored.mode).toBe("fresh");
    expect(restored.total).toBe(5);
    expect(restored.current).toBe(2);
    expect(restored.phase).toBe("awaiting_worker");
    expect(restored.activeWorkerTaskId).toBe("task-worker-1");
    expect(restored.activeWorkerSessionId).toBe("ses-worker-1");
    expect(restored.lastSummary).toBe("Summary of round 1");
    expect(restored.rounds).toHaveLength(1);
    expect(restored.rounds![0].status).toBe("completed");
    expect(restored.schemaVersion).toBe(LOOP_STATE_SCHEMA_VERSION);
  });

  // ── D.2: load returns null when no saved state exists ───────────────────

  it("load returns null when no state file exists", () => {
    const result = store.load();
    expect(result).toBeNull();
  });

  // ── D.3: saveSync writes state synchronously ────────────────────────────

  it("saveSync persists state for immediate read-back", () => {
    const state: LoopState = {
      originSessionId: "origin-d3",
      agent: "sync-agent",
      basePrompt: "Sync prompt",
      mode: "inherit",
      total: 3,
      current: 1,
      phase: "activating",
      cancelRequested: false,
      startedAt: Date.now(),
      updatedAt: Date.now(),
      roundStartedAt: Date.now(),
      rounds: [],
      schemaVersion: LOOP_STATE_SCHEMA_VERSION,
    };

    const map = new Map<string, LoopState>();
    map.set("origin-d3", state);
    store.saveSync(map);

    const loaded = store.load();
    expect(loaded).not.toBeNull();
    expect(loaded!.get("origin-d3")!.phase).toBe("activating");
  });

  // ── D.4: reconcile removes terminal loops and preserves awaiting_worker ──

  it("reconcile removes terminal-phase loops and preserves awaiting_worker", async () => {
    const now = Date.now();
    const terminalState: LoopState = {
      originSessionId: "terminal-1",
      agent: "t", basePrompt: "p", mode: "inherit",
      total: 1, current: 1, phase: "complete",
      cancelRequested: false,
      startedAt: now, updatedAt: now, roundStartedAt: now,
      rounds: [], schemaVersion: LOOP_STATE_SCHEMA_VERSION,
    };
    const awaitingState: LoopState = {
      originSessionId: "awaiting-1",
      agent: "t", basePrompt: "p", mode: "inherit",
      total: 2, current: 1, phase: "awaiting_worker",
      activeWorkerTaskId: "task-aw-1",
      cancelRequested: false,
      startedAt: now, updatedAt: now, roundStartedAt: now,
      rounds: [], schemaVersion: LOOP_STATE_SCHEMA_VERSION,
    };

    const map = new Map<string, LoopState>();
    map.set("terminal-1", terminalState);
    map.set("awaiting-1", awaitingState);

    const reconciled = await store.reconcile(map, async (taskId: string) => ({
      status: "running",
      exists: true,
    }));

    // Terminal removed
    expect(reconciled.has("terminal-1")).toBe(false);
    // Awaiting preserved
    expect(reconciled.has("awaiting-1")).toBe(true);
    expect(reconciled.get("awaiting-1")!.phase).toBe("awaiting_worker");
  });
});
