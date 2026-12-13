import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  parseGraphEventLine,
  readGraphEvents,
  readLoopSnapshots,
} from "../../../src/platform/state/graph.ts";

let root: string;
let stateDir: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "rolebox-state-graph-"));
  stateDir = join(root, "state");
  mkdirSync(stateDir, { recursive: true });
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function writeJson(name: string, value: unknown): void {
  writeFileSync(join(stateDir, name), JSON.stringify(value), "utf-8");
}

describe("readLoopSnapshots validation", () => {
  it("skips null/primitive/malformed loop entries without throwing", () => {
    writeJson("loops-a.json", {
      version: 1,
      loops: [
        null,
        42,
        "not an entry",
        { id: "no-state", state: null },
        { id: "string-state", state: "broken" },
        { id: "bad-phase", state: { phase: 12, originSessionId: "s-bad" } },
        { id: "bad-error-reason", state: { phase: "running", errorReason: 5, originSessionId: "s-bad" } },
        [],
      ],
    });
    expect(readLoopSnapshots(stateDir)).toEqual([]);
  });

  it("keeps valid entries alongside malformed ones, skipping terminal phases", () => {
    writeJson("loops-a.json", {
      version: 1,
      loops: [
        null,
        {
          id: "loop-1",
          state: {
            originSessionId: "session-1",
            agent: "agent-a",
            phase: "running",
            current: 2,
            total: 5,
            mode: "inherit",
            startedAt: Date.now() - 1000,
            errorReason: "Recovery pending",
            activeWorkerSessionId: "worker-1",
          },
        },
        {
          id: "phase-fallback-id",
          state: { phase: "dispatching", current: 1, total: 2 },
        },
        {
          id: "loop-done",
          state: { originSessionId: "session-done", phase: "complete", current: 2, total: 2 },
        },
      ],
    });
    const snapshots = readLoopSnapshots(stateDir);
    expect(snapshots).toHaveLength(2);
    expect(snapshots[0]).toMatchObject({
      originSessionId: "session-1",
      agent: "agent-a",
      phase: "running",
      current: 2,
      total: 5,
      mode: "inherit",
      errorReason: "Recovery pending",
      activeWorkerSessionId: "worker-1",
    });
    expect(snapshots[0].elapsedMs).toBeGreaterThanOrEqual(0);
    expect(snapshots[1]).toMatchObject({
      originSessionId: "phase-fallback-id",
      agent: "",
      phase: "dispatching",
      mode: "inherit",
    });
    expect(snapshots[1].errorReason).toBeUndefined();
  });

  it("skips loop files whose loops field is null or the root is not a record", () => {
    writeJson("loops-a.json", { loops: null });
    writeJson("loops-b.json", []);
    expect(readLoopSnapshots(stateDir)).toEqual([]);
  });
});

describe("parseGraphEventLine / readGraphEvents validation", () => {
  it("rejects unknown event kinds and malformed required fields", () => {
    expect(parseGraphEventLine(JSON.stringify({ ts: 1, graphId: "g", event: "bogus" }))).toBeNull();
    expect(parseGraphEventLine(JSON.stringify({ ts: "1", graphId: "g", event: "phase_change" }))).toBeNull();
    expect(parseGraphEventLine(JSON.stringify({ ts: 1, graphId: "", event: "phase_change" }))).toBeNull();
    expect(parseGraphEventLine("null")).toBeNull();
    expect(parseGraphEventLine("[]")).toBeNull();
  });

  it("keeps valid events and ignores non-finite optional timestamps", () => {
    expect(parseGraphEventLine(JSON.stringify({
      ts: 100,
      graphId: "g",
      event: "node_dispatched",
      nodeId: "n1",
      startedAt: "bad",
      completedAt: 150,
    }))).toEqual({
      ts: 100,
      graphId: "g",
      event: "node_dispatched",
      nodeId: "n1",
      completedAt: 150,
    });
  });

  it("filters unknown event lines and respects maxLines <= 0", () => {
    writeFileSync(
      join(stateDir, "graph-events-a.ndjson"),
      [
        JSON.stringify({ ts: 100, graphId: "g", event: "phase_change" }),
        JSON.stringify({ ts: 200, graphId: "g", event: "bogus" }),
        JSON.stringify({ ts: 300, graphId: "g", event: "node_completed" }),
      ].join("\n") + "\n",
      "utf-8",
    );
    expect(readGraphEvents(stateDir, 0)).toEqual([]);
    expect(readGraphEvents(stateDir).map((event) => event.ts)).toEqual([100, 300]);
  });
});
