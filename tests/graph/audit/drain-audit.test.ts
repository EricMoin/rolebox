import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { auditGraphStore, type DrainAuditEntryBlockerCode } from "../../../src/graph/audit/drain-audit.ts";
import type { GraphDeclarationV3 } from "../../../src/graph/compiler/declaration-v3.ts";
import { engineStateDir } from "../../../src/graph/persistence/paths.ts";
import { GraphStore } from "../../../src/graph/store/graph-store.ts";
import { buildDeclaredOutcomeGraph, persistDeclaredGraph } from "../../../src/graph/tools/declare-graph.ts";
import { removeTempTrees } from "../helpers/temp-dirs.ts";

const NOW = 1_700_000_000_000;
const tmpDirs: string[] = [];

function makeDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  removeTempTrees(tmpDirs);
});

function declaration(name: string): GraphDeclarationV3 {
  return {
    version: 3,
    name,
    nodes: [
      { id: "work", agent: "agent.work", prompt: "Do the work.", outcomes: [{ id: "done" }] },
    ],
    edges: [],
  };
}

/** Persist one declared graph and mint a run for it; returns its ids and root. */
function declaredWithRun(name: string): {
  readonly dir: string;
  readonly root: string;
  readonly graphId: string;
  readonly planRevision: string;
  readonly runId: string;
} {
  const dir = makeDir("audit-store-");
  const root = engineStateDir(dir);
  const graph = buildDeclaredOutcomeGraph({ declaration: declaration(name) });
  if (!persistDeclaredGraph(graph, root)) {
    throw new Error("fixture: the declaration was not persisted");
  }
  const runId = "run-1";
  const store = GraphStore.openFile(root);
  try {
    store.runs.mintRun({
      graphId: graph.graphId,
      runId,
      startedAt: NOW,
      planRevision: graph.plan.planRevision,
    });
  } finally {
    store.close();
  }
  return { dir, root, graphId: graph.graphId, planRevision: graph.plan.planRevision, runId };
}

function writeState(
  fixture: ReturnType<typeof declaredWithRun>,
  state: { readonly planRevision?: string; readonly body: unknown },
): void {
  const store = GraphStore.openFile(fixture.root);
  try {
    store.writeGraphState({
      graphId: fixture.graphId,
      runId: fixture.runId,
      planRevision: state.planRevision ?? fixture.planRevision,
      body: state.body,
      updatedAt: NOW,
    });
  } finally {
    store.close();
  }
}

function blockedCodeOf(
  report: Awaited<ReturnType<typeof auditGraphStore>>,
  graphId: string,
): readonly DrainAuditEntryBlockerCode[] {
  const entry = report.entries.find((candidate) => candidate.graphId === graphId);
  if (entry === undefined) throw new Error("fixture: no audit entry for " + graphId);
  expect(entry.classification).toBe("blocked");
  return entry.blockerCodes;
}

describe("drain audit — state failures are classified by their own blocker code", () => {
  it("maps a plan mismatch to state-plan-mismatch", async () => {
    const fixture = declaredWithRun("audit.plan-mismatch");
    writeState(fixture, { planRevision: "foreign-plan-revision", body: { bodyVersion: 999 } });
    const report = await auditGraphStore({ directory: fixture.dir, now: () => NOW });
    expect(blockedCodeOf(report, fixture.graphId)).toEqual(["state-plan-mismatch"]);
    const blocker = report.blockers.find((entry) => entry.graphId === fixture.graphId);
    expect(blocker?.code).toBe("state-plan-mismatch");
    expect(blocker?.dimension).toBe("outcome-state");
  });

  it("maps an unsupported body version to state-version-unsupported", async () => {
    const fixture = declaredWithRun("audit.unsupported-version");
    writeState(fixture, { body: { bodyVersion: 999 } });
    const report = await auditGraphStore({ directory: fixture.dir, now: () => NOW });
    expect(blockedCodeOf(report, fixture.graphId)).toEqual(["state-version-unsupported"]);
    const blocker = report.blockers.find((entry) => entry.graphId === fixture.graphId);
    expect(blocker?.code).toBe("state-version-unsupported");
    expect(blocker?.detail).toContain("999");
  });

  it("maps a malformed body to state-malformed", async () => {
    const fixture = declaredWithRun("audit.malformed-state");
    writeState(fixture, { body: { bodyVersion: 10 } });
    const report = await auditGraphStore({ directory: fixture.dir, now: () => NOW });
    expect(blockedCodeOf(report, fixture.graphId)).toEqual(["state-malformed"]);
    const blocker = report.blockers.find((entry) => entry.graphId === fixture.graphId);
    expect(blocker?.code).toBe("state-malformed");
  });

  it("maps an unexpected contained read failure to state-unreadable", async () => {
    const fixture = declaredWithRun("audit.unreadable-state");
    writeState(fixture, { body: { bodyVersion: 10 } });
    const store = GraphStore.openFile(fixture.root);
    try {
      // A non-integer run sequence is refused by the strict row reader; this is
      // not a malformed state body, so it must surface as state-unreadable.
      store.run(
        "UPDATE graph_runs SET run_seq = 1.5 WHERE graph_id = ? AND run_id = ?",
        fixture.graphId,
        fixture.runId,
      );
    } finally {
      store.close();
    }
    const report = await auditGraphStore({ directory: fixture.dir, now: () => NOW });
    expect(blockedCodeOf(report, fixture.graphId)).toEqual(["state-unreadable"]);
    const blocker = report.blockers.find((entry) => entry.graphId === fixture.graphId);
    expect(blocker?.code).toBe("state-unreadable");
  });

  it("does not leak internal blockerDetails into public entries or JSON", async () => {
    const fixture = declaredWithRun("audit.no-leak");
    writeState(fixture, { body: { bodyVersion: 999 } });
    const report = await auditGraphStore({ directory: fixture.dir, now: () => NOW });
    const entry = report.entries.find((candidate) => candidate.graphId === fixture.graphId);
    expect(entry).toBeDefined();
    expect(entry !== undefined && "blockerDetails" in entry).toBe(false);
    expect(Object.keys(entry ?? {})).not.toContain("blockerDetails");
    expect(JSON.stringify(report)).not.toContain("blockerDetails");
  });
});

describe("drain audit — session filtering contains a malformed origin row", () => {
  it("keeps the matching graph visible and blocks only the bad-origin graph", async () => {
    const dir = makeDir("audit-origin-");
    const root = engineStateDir(dir);
    const good = buildDeclaredOutcomeGraph({ declaration: declaration("audit.good-origin") });
    const bad = buildDeclaredOutcomeGraph({ declaration: declaration("audit.bad-origin") });
    if (!persistDeclaredGraph(good, root) || !persistDeclaredGraph(bad, root)) {
      throw new Error("fixture: declarations were not persisted");
    }
    const store = GraphStore.openFile(root);
    try {
      store.recordInvocationOrigin(good.graphId, { sessionId: "session-good" }, NOW);
      store.recordInvocationOrigin(bad.graphId, { sessionId: "session-good" }, NOW);
      // Malform ONLY the bad graph's origin row; the strict reader refuses it.
      store.run(
        "UPDATE graph_invocation_origins SET session_id = '' WHERE graph_id = ?",
        bad.graphId,
      );
    } finally {
      store.close();
    }

    const report = await auditGraphStore({
      directory: dir,
      sessionId: "session-good",
      now: () => NOW,
    });
    const goodEntry = report.entries.find((entry) => entry.graphId === good.graphId);
    expect(goodEntry).toBeDefined();
    expect(goodEntry?.classification).not.toBe("blocked");

    const badEntry = report.entries.find((entry) => entry.graphId === bad.graphId);
    expect(badEntry?.classification).toBe("blocked");
    expect(badEntry?.blockerCodes).toEqual(["ledger-unreadable"]);
    const badBlocker = report.blockers.find((entry) => entry.graphId === bad.graphId);
    expect(badBlocker?.code).toBe("ledger-unreadable");
    expect(badBlocker?.detail).toContain("invocation origin");
    // The good graph was NOT wiped out by the single malformed origin row.
    expect(report.totals.graphs).toBe(2);
    expect(report.totals.blocked).toBe(1);
    expect(report.verdict).toBe("blocked");
  });
});

describe("drain audit — retired per-graph containers", () => {
  it("reports non-empty engine-*.json files and ignores empty ones", async () => {
    const emptyDir = makeDir("audit-retired-empty-");
    const emptyRoot = engineStateDir(emptyDir);
    mkdirSync(emptyRoot, { recursive: true });
    writeFileSync(join(emptyRoot, "engine-empty.json"), "", "utf8");
    const emptyReport = await auditGraphStore({ directory: emptyDir, now: () => NOW });
    expect(emptyReport.ledger).toBe("absent");
    expect(emptyReport.blockers.filter((entry) => entry.code === "retired-state-record"))
      .toEqual([]);

    const retiredDir = makeDir("audit-retired-record-");
    const retiredRoot = engineStateDir(retiredDir);
    mkdirSync(retiredRoot, { recursive: true });
    writeFileSync(join(retiredRoot, "engine-empty.json"), "", "utf8");
    writeFileSync(join(retiredRoot, "engine-live.json"), "{\"legacy\":true}", "utf8");
    const retiredReport = await auditGraphStore({ directory: retiredDir, now: () => NOW });
    const retired = retiredReport.blockers.filter((entry) => entry.code === "retired-state-record");
    expect(retired.map((entry) => entry.file)).toEqual(["engine-live.json"]);
    expect(retiredReport.verdict).toBe("blocked");
  });
});

describe("drain audit — staleness option validation", () => {
  it("rejects an unsafe now() or staleAfterMs before classifying any record", async () => {
    const dir = makeDir("audit-options-");
    const badNow = [
      () => Number.NaN,
      () => Number.POSITIVE_INFINITY,
      () => 1.5,
      () => "1" as unknown as number,
    ];
    for (const now of badNow) {
      await expect(auditGraphStore({ directory: dir, now })).rejects.toThrow(RangeError);
      await expect(auditGraphStore({ directory: dir, now })).rejects.toThrow(/now\(\)/);
    }
    const badThreshold = [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      -1,
      "5" as unknown as number,
    ];
    for (const staleAfterMs of badThreshold) {
      await expect(
        auditGraphStore({ directory: dir, now: () => NOW, staleAfterMs }),
      ).rejects.toThrow(RangeError);
      await expect(
        auditGraphStore({ directory: dir, now: () => NOW, staleAfterMs }),
      ).rejects.toThrow(/staleAfterMs/);
    }
    const report = await auditGraphStore({ directory: dir, now: () => NOW, staleAfterMs: 0 });
    expect(report.ledger).toBe("absent");
  });
});
