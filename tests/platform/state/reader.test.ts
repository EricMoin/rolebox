import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  readMonitorSnapshot,
  readEngineGraphs,
  readTaskDetail,
} from "../../../src/platform/state/reader.ts";
import { graphStoreFilePath, graphStoreRoot } from "../../../src/graph/store/schema.ts";

let tmpDir: string;
let stateDir: string;
let previousDataDir: string | undefined;

beforeEach(() => {
  previousDataDir = process.env.ROLEBOX_DATA_DIR;
  tmpDir = mkdtempSync(join(tmpdir(), "rolebox-state-reader-"));
  process.env.ROLEBOX_DATA_DIR = join(tmpDir, "data");
  stateDir = join(tmpDir, ".rolebox", "state");
  mkdirSync(stateDir, { recursive: true });
});

afterEach(() => {
  if (previousDataDir === undefined) delete process.env.ROLEBOX_DATA_DIR;
  else process.env.ROLEBOX_DATA_DIR = previousDataDir;
  rmSync(tmpDir, { recursive: true, force: true });
});

function writeStateFile(name: string, value: unknown): void {
  writeFileSync(join(stateDir, name), JSON.stringify(value), "utf-8");
}

function writeTaskFile(tasks: unknown[], eventState?: unknown): void {
  writeStateFile("dispatch-a.json", {
    version: 5,
    tasks,
    ...(eventState === undefined ? {} : { eventState }),
  });
}

function writeSidecar(taskId: string, text: string): void {
  const resultsDir = join(stateDir, "results");
  mkdirSync(resultsDir, { recursive: true });
  writeFileSync(join(resultsDir, `${taskId}.txt`), text, "utf-8");
}

describe("readMonitorSnapshot progress/checkpoint isolation", () => {
  it("skips a corrupt progress file without dropping the remaining files", () => {
    const progressDir = join(stateDir, "progress");
    mkdirSync(progressDir, { recursive: true });
    writeFileSync(join(progressDir, "a-good.json"), JSON.stringify([
      { task_id: "a", stage: "build", message: "compiling", percentage: 50 },
    ]));
    writeFileSync(join(progressDir, "b-bad.json"), JSON.stringify([null]));
    writeFileSync(join(progressDir, "c-good.json"), JSON.stringify([
      { task_id: "c", stage: "test", message: "verifying" },
    ]));

    const snapshot = readMonitorSnapshot(tmpDir);
    expect(snapshot.progress).toBeDefined();
    expect(snapshot.progress!["a-good"]).toMatchObject({ latest_stage: "build", percentage: 50, event_count: 1 });
    expect(snapshot.progress!["b-bad"]).toBeUndefined();
    expect(snapshot.progress!["c-good"]).toMatchObject({ latest_stage: "test", message: "verifying", event_count: 1 });
    expect(snapshot.progress!["c-good"].percentage).toBeUndefined();
  });

  it("skips bad progress rows and uses the latest valid row with field checks", () => {
    const progressDir = join(stateDir, "progress");
    mkdirSync(progressDir, { recursive: true });
    writeFileSync(join(progressDir, "task-1.json"), JSON.stringify([
      { task_id: "task-1", stage: "start", message: "begin", percentage: 10 },
      { task_id: "task-1", stage: "bad", message: "x", percentage: "NaN" },
      { stage: "finish", message: "done", percentage: 100 },
      null,
      "garbage",
    ]));
    const snapshot = readMonitorSnapshot(tmpDir);
    expect(snapshot.progress).toEqual({
      "task-1": { latest_stage: "finish", percentage: 100, message: "done", event_count: 2 },
    });
  });

  it("skips corrupt checkpoint files/rows and selects the latest valid timestamp", () => {
    const checkpointDir = join(stateDir, "checkpoints");
    mkdirSync(checkpointDir, { recursive: true });
    writeFileSync(join(checkpointDir, "a-good.json"), JSON.stringify([
      {
        task_id: "a",
        checkpoint_id: "cp-early",
        phase: "research",
        completed_items: ["one"],
        remaining_items: ["two", "three"],
        created_at: "2024-01-01T00:00:00Z",
      },
      {
        task_id: "a",
        checkpoint_id: "cp-late",
        phase: "implementation",
        completed_items: ["one", "two"],
        remaining_items: ["three"],
        created_at: "2024-01-01T01:00:00Z",
      },
    ]));
    writeFileSync(join(checkpointDir, "b-bad.json"), JSON.stringify([
      {
        task_id: "b",
        checkpoint_id: "broken",
        phase: "p",
        completed_items: null,
        remaining_items: [],
        created_at: "2024-01-01T00:00:00Z",
      },
    ]));
    writeFileSync(join(checkpointDir, "c-good.json"), JSON.stringify([
      {
        task_id: "c",
        checkpoint_id: "bad-date",
        phase: "p",
        completed_items: [],
        remaining_items: [],
        created_at: "not-a-date",
      },
      {
        task_id: "c",
        checkpoint_id: "valid-date",
        phase: "verification",
        completed_items: ["v"],
        remaining_items: [],
        created_at: "2024-02-01T00:00:00Z",
      },
    ]));

    const snapshot = readMonitorSnapshot(tmpDir);
    expect(snapshot.checkpoints).toBeDefined();
    expect(snapshot.checkpoints!["a-good"]).toEqual({
      checkpoint_id: "cp-late",
      phase: "implementation",
      completed_count: 2,
      remaining_count: 1,
      created_at: "2024-01-01T01:00:00Z",
    });
    expect(snapshot.checkpoints!["b-bad"]).toBeUndefined();
    expect(snapshot.checkpoints!["c-good"]).toEqual({
      checkpoint_id: "valid-date",
      phase: "verification",
      completed_count: 1,
      remaining_count: 0,
      created_at: "2024-02-01T00:00:00Z",
    });
  });
});

describe("readMonitorSnapshot dispatch timestamp safety", () => {
  it("rejects out-of-range eventState epochs without failing or producing NaN", () => {
    writeTaskFile([
      {
        id: "task-bad-epoch",
        status: "running",
        agent: "worker",
        startedAt: "2024-01-01T00:00:00Z",
      },
    ], {
      "task-bad-epoch": {
        lastMessageCount: 1,
        lastProgressUpdate: "2024-01-01T00:00:01Z",
        hasProducedOutput: true,
        messageCountAtStart: 0,
        lastEventAt: 1e20,
        consecutiveFetchFailures: 0,
      },
    });

    const snapshot = readMonitorSnapshot(tmpDir);
    expect(snapshot.tasks).toHaveLength(1);
    const task = snapshot.tasks[0];
    expect(task.id).toBe("task-bad-epoch");
    expect(task.lastEventAt).toBeUndefined();
    expect(task.lastProgressUpdate).toBeUndefined();
    expect(task.lastActivityAgoMs).toBeUndefined();
  });

  it("rejects out-of-range pendingConfirm timestamps as invalid event state", () => {
    writeTaskFile([
      {
        id: "task-pending",
        status: "running",
        agent: "worker",
        startedAt: "2024-01-01T00:00:00Z",
      },
    ], {
      "task-pending": {
        lastMessageCount: 1,
        lastProgressUpdate: 0,
        hasProducedOutput: true,
        messageCountAtStart: 0,
        lastEventAt: 0,
        pendingConfirm: { messageCount: 1, at: 1e20 },
        consecutiveFetchFailures: 0,
      },
    });
    const snapshot = readMonitorSnapshot(tmpDir);
    expect(snapshot.tasks).toHaveLength(1);
    expect(snapshot.tasks[0].lastEventAt).toBeUndefined();
    expect(snapshot.tasks[0].lastProgressUpdate).toBeUndefined();
  });

  it("rejects task rows with unparseable startedAt/completedAt dates but keeps valid rows", () => {
    writeTaskFile([
      {
        id: "task-bad-date",
        status: "running",
        agent: "worker",
        startedAt: "not-a-date",
      },
      {
        id: "task-bad-completed",
        status: "completed",
        agent: "worker",
        startedAt: "2024-01-01T00:00:00Z",
        completedAt: "still-not-a-date",
      },
      {
        id: "task-ok",
        status: "completed",
        agent: "worker",
        startedAt: "2024-01-01T00:00:00Z",
        completedAt: "2024-01-01T00:01:00Z",
      },
    ]);
    const snapshot = readMonitorSnapshot(tmpDir);
    expect(snapshot.tasks.map((task) => task.id)).toEqual(["task-ok"]);
    expect(snapshot.tasks[0].durationMs).toBe(60_000);
  });

  it("keeps valid eventState timestamps and computes finite activity/duration", () => {
    const eventAt = Date.parse("2024-01-01T00:00:05Z");
    writeTaskFile([
      {
        id: "task-ok",
        status: "running",
        agent: "worker",
        startedAt: "2024-01-01T00:00:00Z",
        progress: { lastUpdate: "2024-01-01T00:00:05Z", toolCalls: 7 },
      },
    ], {
      "task-ok": {
        lastMessageCount: 2,
        lastProgressUpdate: eventAt,
        hasProducedOutput: true,
        messageCountAtStart: 0,
        lastEventAt: eventAt + 1000,
        consecutiveFetchFailures: 0,
      },
    });
    const snapshot = readMonitorSnapshot(tmpDir);
    const task = snapshot.tasks[0];
    expect(task.lastProgressUpdate).toBe("2024-01-01T00:00:05.000Z");
    expect(task.lastEventAt).toBe("2024-01-01T00:00:06.000Z");
    expect(Number.isFinite(task.lastActivityAgoMs)).toBe(true);
    // toolCalls is the current run's observed tool count, not the message count.
    expect(task.toolCalls).toBe(7);
  });

  it("does not substitute eventState message count when progress toolCalls is absent", () => {
    writeTaskFile([
      {
        id: "task-no-progress",
        status: "running",
        agent: "worker",
        startedAt: "2024-01-01T00:00:00Z",
      },
      {
        id: "task-bad-progress",
        status: "running",
        agent: "worker",
        startedAt: "2024-01-01T00:00:00Z",
        progress: { toolCalls: "not-a-number" },
      },
    ], {
      "task-no-progress": {
        lastMessageCount: 9,
        lastProgressUpdate: 0,
        hasProducedOutput: true,
        messageCountAtStart: 0,
        lastEventAt: 0,
        consecutiveFetchFailures: 0,
      },
      "task-bad-progress": {
        lastMessageCount: 9,
        lastProgressUpdate: 0,
        hasProducedOutput: true,
        messageCountAtStart: 0,
        lastEventAt: 0,
        consecutiveFetchFailures: 0,
      },
    });
    const snapshot = readMonitorSnapshot(tmpDir);
    expect(snapshot.tasks.map((task) => task.toolCalls)).toEqual([undefined, undefined]);
  });
});

describe("readMonitorSnapshot multi-file dispatch state", () => {
  it("applies eventState from a later dispatch file to a task from an earlier file", () => {
    writeStateFile("dispatch-a.json", {
      version: 5,
      tasks: [{
        id: "task-cross-file",
        status: "running",
        agent: "worker",
        startedAt: "2024-01-01T00:00:00Z",
      }],
    });
    const eventAt = Date.parse("2024-01-01T00:00:05Z");
    writeStateFile("dispatch-b.json", {
      version: 5,
      tasks: [],
      eventState: {
        "task-cross-file": {
          lastMessageCount: 2,
          lastProgressUpdate: eventAt,
          hasProducedOutput: true,
          messageCountAtStart: 0,
          lastEventAt: eventAt + 1000,
          consecutiveFetchFailures: 3,
        },
      },
    });

    const snapshot = readMonitorSnapshot(tmpDir);
    expect(snapshot.tasks).toHaveLength(1);
    const task = snapshot.tasks[0];
    expect(task.id).toBe("task-cross-file");
    expect(task.lastProgressUpdate).toBe("2024-01-01T00:00:05.000Z");
    expect(task.lastEventAt).toBe("2024-01-01T00:00:06.000Z");
    expect(task.hasProducedOutput).toBe(true);
    expect(task.consecutiveFetchFailures).toBe(3);
    expect(Number.isFinite(task.lastActivityAgoMs)).toBe(true);
  });
});

describe("readMonitorSnapshot engine graph isolation", () => {
  it("degrades to empty engineGraphs when the graph store is corrupt while keeping other state", () => {
    const dataDir = join(tmpDir, "data");
    process.env.ROLEBOX_DATA_DIR = dataDir;
    const storeRoot = graphStoreRoot(dataDir, tmpDir);
    const storeFile = graphStoreFilePath(storeRoot);
    mkdirSync(dirname(storeFile), { recursive: true });
    writeFileSync(storeFile, "");
    writeTaskFile([
      {
        id: "task-live",
        sessionId: "session-live",
        status: "running",
        agent: "worker",
        startedAt: "2024-01-01T00:00:00Z",
      },
    ]);

    expect(() => readEngineGraphs(stateDir)).toThrow("corrupt");
    const snapshot = readMonitorSnapshot(tmpDir);
    expect(snapshot.engineGraphs).toEqual([]);
    expect(snapshot.tasks.map((task) => task.id)).toEqual(["task-live"]);
  });
});

describe("readMonitorSnapshot invalid metrics integration", () => {
  it("ignores null gauges in metrics and returns zeroed concurrency without throwing", () => {
    writeTaskFile([
      {
        id: "task-1",
        status: "running",
        agent: "worker",
        startedAt: "2024-01-01T00:00:00Z",
      },
    ]);
    writeStateFile("metrics-a.json", {
      version: 1,
      metrics: { counters: {}, gauges: null, histograms: {} },
    });
    const snapshot = readMonitorSnapshot(tmpDir);
    expect(snapshot.metrics).toBeUndefined();
    expect(snapshot.concurrency).toEqual({ active: 0, limit: 0, queued: 0 });
    expect(snapshot.tasks).toHaveLength(1);
  });
});

describe("readTaskDetail argument hardening", () => {
  it("normalizes negative/non-finite offset and limit", () => {
    writeSidecar("task-detail", "0123456789");

    const negativeOffset = readTaskDetail(tmpDir, "task-detail", -5, 3);
    expect(negativeOffset).toMatchObject({ fullText: "012", offset: 0, limit: 3, truncated: true });

    const negativeLimit = readTaskDetail(tmpDir, "task-detail", 0, -1);
    expect(negativeLimit).toMatchObject({ fullText: "", offset: 0, limit: 0, truncated: true });

    const nanValues = readTaskDetail(tmpDir, "task-detail", Number.NaN, Number.NaN);
    expect(nanValues).toMatchObject({ fullText: "", offset: 0, limit: 0, truncated: true });
  });

  it("preserves valid pagination behavior", () => {
    writeSidecar("task-detail", "0123456789ABCDEF");
    expect(readTaskDetail(tmpDir, "task-detail", 5, 5)).toMatchObject({
      fullText: "56789",
      offset: 5,
      limit: 5,
      totalChars: 16,
      truncated: true,
    });
  });

  it("returns null instead of throwing when the sidecar path is unreadable", () => {
    const resultsDir = join(stateDir, "results");
    // A directory at the sidecar path makes readResultSidecar throw a
    // non-ENOENT error (EISDIR / platform equivalent).
    mkdirSync(join(resultsDir, "task-dir.txt"), { recursive: true });

    expect(readTaskDetail(tmpDir, "task-dir")).toBeNull();
  });
});

describe("readMonitorSnapshot result sidecar degradation", () => {
  it("falls back to the rebuilt sidecar path when the stored path is unreadable", () => {
    const unreadableStoredPath = join(stateDir, "stored-dir.txt");
    mkdirSync(unreadableStoredPath, { recursive: true });
    writeSidecar("task-fallback", "result tail");
    writeTaskFile([{
      id: "task-fallback",
      status: "completed",
      agent: "worker",
      startedAt: "2024-01-01T00:00:00Z",
      completedAt: "2024-01-01T00:01:00Z",
      result: { sidecarPath: unreadableStoredPath },
    }]);

    const task = readMonitorSnapshot(tmpDir, 4).tasks[0];
    expect(task.id).toBe("task-fallback");
    expect(task.resultPreview).toBe("tail");
    expect(task.resultTotalChars).toBe("result tail".length);
  });

  it("omits result preview without throwing when the rebuilt sidecar path is unreadable", () => {
    mkdirSync(join(stateDir, "results", "task-unreadable.txt"), { recursive: true });
    writeTaskFile([{
      id: "task-unreadable",
      status: "completed",
      agent: "worker",
      startedAt: "2024-01-01T00:00:00Z",
      completedAt: "2024-01-01T00:01:00Z",
    }]);

    const snapshot = readMonitorSnapshot(tmpDir, 4);
    expect(snapshot.tasks).toHaveLength(1);
    expect(snapshot.tasks[0].id).toBe("task-unreadable");
    expect(snapshot.tasks[0].resultPreview).toBeUndefined();
    expect(snapshot.tasks[0].resultTotalChars).toBeUndefined();
  });
});
