/**
 * ORT-P1-1 regressions: `runtime.start` must check idempotence inside the same
 * `BEGIN IMMEDIATE` transaction that would write the first snapshot, and
 * `resume`'s first-execution path must inherit that guarantee.
 *
 * Two deterministic cases:
 * 1. A transaction-interleaving case on one store: the second runtime's whole
 *    `start` runs inside the first runtime's `runInTransaction` hook, BEFORE the
 *    first transaction opens — the exact window the old outside-the-transaction
 *    state read left open.
 * 2. A real two-process/two-connection case where both workers synchronize at a
 *    filesystem barrier inside their own ledger's `runInTransaction`, so both
 *    processes finish any pre-transaction reads before either transaction
 *    starts. With the transactional check the loser sees the winner's committed
 *    snapshot and answers `already-started`; without it both overwrite state and
 *    dispatch.
 */
import { describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { spawnProcess, readableToText } from "../../../scripts/node-process.ts";
import type { AcceptanceLedger, AcceptanceLedgerTx } from "../../../src/graph/ledger/types.ts";
import type { GraphDeclarationV3 } from "../../../src/graph/compiler/declaration-v3.ts";
import { SqliteAcceptanceLedger } from "../../../src/graph/ledger/sqlite-ledger.ts";
import { attemptCredentialDigest } from "../../../src/graph/outcome/attempt-credential.ts";
import { readOutcomeGraphState } from "../../../src/graph/outcome/graph-state.ts";
import {
  OutcomeGraphRuntime,
  type OutcomeDispatchRequest,
} from "../../../src/graph/outcome/runtime.ts";
import { createValidatorRegistry } from "../../../src/graph/outcome/validators.ts";
import { buildDeclaredOutcomeGraph } from "../../../src/graph/tools/declare-graph.ts";
import { testHostCredentialIsolation } from "../helpers/credential-isolation.ts";
import { removeTempTree } from "../helpers/temp-dirs.ts";

const NOW = 1_700_000_000_000;
const VALIDATORS = createValidatorRegistry([]);
const WORKER = fileURLToPath(
  new URL("../helpers/ort-start-xproc-worker.ts", import.meta.url),
);

function declarationFor(graphId: string): GraphDeclarationV3 {
  return {
    version: 3,
    name: graphId,
    nodes: [
      { id: "work", agent: "agent.work", prompt: "Work.", outcomes: [{ id: "done" }] },
    ],
    edges: [],
  };
}

describe("ORT-P1-1 transactional start idempotence", () => {
  it("leaves the first winner's snapshot and dispatch untouched when another start interleaves before the transaction", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ort-p1-interleave-"));
    const graphId = "graph.ort.start.interleave";
    const plan = buildDeclaredOutcomeGraph({ declaration: declarationFor(graphId) }).plan;
    const ledger = await SqliteAcceptanceLedger.create(dir);
    try {
      const isolation = testHostCredentialIsolation(dir);
      const requestsA: OutcomeDispatchRequest[] = [];
      const requestsB: OutcomeDispatchRequest[] = [];
      let mintsA = 0;
      let mintsB = 0;
      let runtimeB: OutcomeGraphRuntime;
      let resultB: ReturnType<OutcomeGraphRuntime["start"]> | undefined;
      let triggered = false;
      const interleavedLedger = new Proxy(ledger, {
        get(target, property) {
          if (property === "runInTransaction") {
            return <R>(fn: (tx: AcceptanceLedgerTx) => R, mode?: "immediate"): R => {
              if (!triggered) {
                triggered = true;
                // Run the competing starter BEFORE the first runtime opens its
                // transaction. The old implementation had already read "no
                // state" outside the transaction by this point.
                resultB = runtimeB.start(NOW);
              }
              return target.runInTransaction(fn, mode);
            };
          }
          const value = Reflect.get(target, property, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      }) as unknown as AcceptanceLedger;
      runtimeB = new OutcomeGraphRuntime({
        plan,
        ledger,
        dispatch: (request) => {
          requestsB.push(request);
        },
        validators: VALIDATORS,
        artifactRoot: dir,
        clock: () => NOW,
        credentialIsolation: isolation,
        mintCredential: (binding) => {
          mintsB += 1;
          return "credential:b:" + binding.attemptId;
        },
      });
      const runtimeA = new OutcomeGraphRuntime({
        plan,
        ledger: interleavedLedger,
        dispatch: (request) => {
          requestsA.push(request);
        },
        validators: VALIDATORS,
        artifactRoot: dir,
        clock: () => NOW,
        credentialIsolation: isolation,
        mintCredential: (binding) => {
          mintsA += 1;
          return "credential:a:" + binding.attemptId;
        },
      });

      const resultA = runtimeA.start(NOW);
      expect(resultB?.kind).toBe("started");
      expect(resultA.kind).toBe("already-started");
      if (resultA.kind !== "already-started" || resultB?.kind !== "started") return;
      expect(resultA.state).toEqual(resultB.state);
      expect(mintsA).toBe(0);
      expect(mintsB).toBe(1);
      expect(requestsA).toEqual([]);
      expect(requestsB.map((request) => request.attemptId)).toEqual(["work#1"]);
      expect(ledger.pendingEffects(graphId).map((effect) => effect.attemptId)).toEqual([
        "work#1",
      ]);
      expect(ledger.runs.runsOf(graphId)).toHaveLength(1);
      const work = resultB.state.nodes.find((node) => node.nodeId === "work");
      expect(work?.status).toBe("dispatched");
      if (work?.status !== "dispatched") return;
      expect(work.attemptCredentialDigest).toBe(
        attemptCredentialDigest(requestsB[0]?.credential ?? ""),
      );
      expect(runtimeA.state()).toEqual(resultB.state);
    } finally {
      ledger.close();
      removeTempTree(dir);
    }
  });

  it("adopts the run identity mintRun answered when a run row already exists without a snapshot", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ort-p1-runid-"));
    const graphId = "graph.ort.start.runid";
    const plan = buildDeclaredOutcomeGraph({ declaration: declarationFor(graphId) }).plan;
    const ledger = await SqliteAcceptanceLedger.create(dir);
    try {
      const requests: OutcomeDispatchRequest[] = [];
      const runtime = new OutcomeGraphRuntime({
        plan,
        ledger,
        dispatch: (request) => {
          requests.push(request);
        },
        validators: VALIDATORS,
        artifactRoot: dir,
        clock: () => NOW,
        credentialIsolation: testHostCredentialIsolation(dir),
        mintCredential: (binding) => "credential:runid:" + binding.attemptId,
      });
      const existing = ledger.runs.mintRun({
        graphId,
        runId: "run-pre-existing",
        startedAt: NOW - 1,
        planRevision: plan.planRevision,
      });
      expect(existing.runId).toBe("run-pre-existing");
      const started = runtime.start(NOW);
      expect(started.kind).toBe("started");
      if (started.kind !== "started") return;
      expect(requests.map((request) => request.attemptId)).toEqual(["work#1"]);
      expect(ledger.runs.readRun(graphId)?.runId).toBe("run-pre-existing");
      expect(ledger.readGraphState(graphId)?.runId).toBe("run-pre-existing");
      expect(ledger.pendingEffects(graphId).map((effect) => effect.runId)).toEqual([
        "run-pre-existing",
      ]);
      expect(ledger.budget.reservationsOf(graphId).map((entry) => entry.runId)).toEqual([
        "run-pre-existing",
      ]);
    } finally {
      ledger.close();
      removeTempTree(dir);
    }
  });
});

interface WorkerReport {
  readonly ok: boolean;
  readonly pid: number;
  readonly id: string;
  readonly resultKind?: string;
  readonly refusals?: readonly string[];
  readonly stateAttemptId?: string | null;
  readonly stateDigest?: string | null;
  readonly dispatchedAttempts?: readonly string[];
  readonly requestAttempts?: readonly string[];
  readonly requestDigest?: string | null;
  readonly error?: string;
}

const CHILD_DEADLINE_MS = 30_000;

function spawnWorker(id: string, args: readonly string[]): Promise<{ readonly report: WorkerReport; readonly code: number; readonly stderr: string }> {
  return new Promise((resolve) => {
    const proc = spawnProcess([process.execPath, WORKER, ...args], {
      env: { ...process.env },
      stdout: "pipe",
      stderr: "pipe",
    });
    const stdout = readableToText(proc.stdout);
    const stderr = readableToText(proc.stderr);
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        proc.kill("SIGKILL");
      } catch {
        // already exited
      }
    }, CHILD_DEADLINE_MS);
    void proc.exited.then(async (code) => {
      clearTimeout(timer);
      const [out, err] = await Promise.all([stdout, stderr]);
      const line = out
        .split("\n")
        .map((entry) => entry.trim())
        .filter((entry) => entry.startsWith("{"))
        .pop();
      let report: WorkerReport;
      if (line === undefined) {
        report = {
          ok: false,
          pid: -1,
          id,
          error:
            (timedOut ? "timed out: " : "") +
            "no JSON output (code " + String(code) + "): " + out.trim() + " / " + err.trim(),
        };
      } else {
        report = JSON.parse(line) as WorkerReport;
        if (timedOut) report = { ...report, ok: false, error: "timed out" };
      }
      resolve({ report, code: code ?? -1, stderr: err });
    });
  });
}

async function runConcurrent(
  mode: "start" | "resume",
  graphId: string,
): Promise<{
  readonly root: string;
  readonly workspace: string;
  readonly reports: readonly WorkerReport[];
}> {
  const root = mkdtempSync(join(tmpdir(), "ort-p1-xproc-"));
  const workspace = join(root, "workspace");
  const barrier = join(root, "barrier");
  mkdirSync(workspace, { recursive: true });
  mkdirSync(barrier, { recursive: true });
  const initialize = await SqliteAcceptanceLedger.create(workspace);
  initialize.close();
  const common = [
    "--root", workspace,
    "--graph", graphId,
    "--barrier", barrier,
    "--mode", mode,
    "--now", String(NOW),
  ];
  const [a, b] = await Promise.all([
    spawnWorker("a", [...common, "--id", "a", "--peer", "b"]),
    spawnWorker("b", [...common, "--id", "b", "--peer", "a"]),
  ]);
  for (const outcome of [a, b]) {
    if (outcome.report.ok !== true) {
      throw new Error(
        "worker " + outcome.report.id + " failed (code " + String(outcome.code) + "): " +
        JSON.stringify(outcome.report) + " stderr: " + outcome.stderr,
      );
    }
  }
  return { root, workspace, reports: [a.report, b.report] };
}

async function persistedWorkDigest(
  workspace: string,
  graphId: string,
): Promise<{
  readonly digest: string | null;
  readonly attemptId: string | null;
  readonly pending: readonly string[];
}> {
  const plan = buildDeclaredOutcomeGraph({ declaration: declarationFor(graphId) }).plan;
  const ledger = await SqliteAcceptanceLedger.create(workspace);
  try {
    const record = ledger.readGraphState(graphId);
    if (record === undefined) return { digest: null, attemptId: null, pending: [] };
    const state = readOutcomeGraphState(record, plan);
    const work = state.nodes.find((node) => node.nodeId === "work");
    return {
      digest:
        work !== undefined && "attemptCredentialDigest" in work
          ? (work.attemptCredentialDigest ?? null)
          : null,
      attemptId: work?.attemptId ?? null,
      pending: ledger.pendingEffects(graphId).map((effect) => effect.attemptId),
    };
  } finally {
    ledger.close();
  }
}

describe("ORT-P1-1 real two-process/two-connection start races", () => {
  it("serializes concurrent start through the transaction: one started, one already-started, one dispatch", async () => {
    const graphId = "graph.ort.start.xproc";
    const fixture = await runConcurrent("start", graphId);
    try {
      const [a, b] = fixture.reports;
      expect(a!.pid).not.toBe(process.pid);
      expect(b!.pid).not.toBe(process.pid);
      expect(a!.pid).not.toBe(b!.pid);
      expect(fixture.reports.map((report) => report.resultKind).sort()).toEqual([
        "already-started",
        "started",
      ]);
      const winner = fixture.reports.find((report) => report.resultKind === "started")!;
      const loser = fixture.reports.find((report) => report.resultKind === "already-started")!;
      expect(winner.requestAttempts).toEqual(["work#1"]);
      expect(winner.dispatchedAttempts).toEqual(["work#1"]);
      expect(loser.requestAttempts).toEqual([]);
      expect(loser.dispatchedAttempts).toEqual([]);
      expect(winner.stateAttemptId).toBe("work#1");
      expect(loser.stateAttemptId).toBe("work#1");
      expect(loser.stateDigest).toBe(winner.stateDigest);
      expect(winner.requestDigest).toBe(winner.stateDigest);
      const persisted = await persistedWorkDigest(fixture.workspace, graphId);
      expect(persisted.attemptId).toBe("work#1");
      expect(persisted.digest).toBe(winner.stateDigest);
      expect(persisted.pending).toEqual(["work#1"]);
    } finally {
      removeTempTree(fixture.root);
    }
  });

  it("resumes the winner's snapshot when two processes race the first-execution path", async () => {
    const graphId = "graph.ort.resume.xproc";
    const fixture = await runConcurrent("resume", graphId);
    try {
      const [a, b] = fixture.reports;
      expect(a!.pid).not.toBe(b!.pid);
      expect(fixture.reports.map((report) => report.resultKind).sort()).toEqual([
        "resumed",
        "started",
      ]);
      const winner = fixture.reports.find((report) => report.resultKind === "started")!;
      const loser = fixture.reports.find((report) => report.resultKind === "resumed")!;
      expect(winner.requestAttempts).toEqual(["work#1"]);
      expect(winner.dispatchedAttempts).toEqual(["work#1"]);
      expect(loser.requestAttempts).toEqual([]);
      expect(loser.dispatchedAttempts).toEqual([]);
      expect(winner.stateDigest).toBe(winner.requestDigest);
      expect(loser.stateDigest).toBe(winner.stateDigest);
      expect(loser.stateAttemptId).toBe("work#1");
      const persisted = await persistedWorkDigest(fixture.workspace, graphId);
      expect(persisted.attemptId).toBe("work#1");
      expect(persisted.digest).toBe(winner.stateDigest);
      expect(persisted.pending).toEqual(["work#1"]);
    } finally {
      removeTempTree(fixture.root);
    }
  });
});
