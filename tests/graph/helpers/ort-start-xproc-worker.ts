/**
 * One REAL separate OS process for the ORT-P1-1 concurrency regressions.
 *
 * Each process opens its own SqliteAcceptanceLedger over the shared store
 * directory, so the two workers are two independent SQLite connections. The
 * ledger's `runInTransaction` is wrapped with a filesystem barrier that waits
 * until BOTH workers reached it before opening the transaction. That makes the
 * interleaving deterministic:
 *
 * - before the fix, `start` (and `resume`'s first-execution path) read the state
 *   OUTSIDE the transaction, so both workers passed that read with "absent"
 *   before reaching the barrier; after the barrier both wrote the snapshot and
 *   dispatched again;
 * - with the check inside the transaction, the state read happens only after
 *   the barrier, and `BEGIN IMMEDIATE` serializes the two writers: the loser
 *   reads the winner's committed snapshot and answers `already-started`.
 */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { AcceptanceLedger, AcceptanceLedgerTx } from "../../../src/graph/ledger/types.ts";
import type { GraphDeclarationV3 } from "../../../src/graph/compiler/declaration-v3.ts";
import { SqliteAcceptanceLedger } from "../../../src/graph/ledger/sqlite-ledger.ts";
import { attemptCredentialDigest } from "../../../src/graph/outcome/attempt-credential.ts";
import {
  OutcomeGraphRuntime,
  type OutcomeDispatchRequest,
} from "../../../src/graph/outcome/runtime.ts";
import { createValidatorRegistry } from "../../../src/graph/outcome/validators.ts";
import { buildDeclaredOutcomeGraph } from "../../../src/graph/tools/declare-graph.ts";
import { errorText } from "../../../src/utils/error-text.ts";
import { openTestHostCredentialIsolation } from "./credential-isolation.ts";

function arg(name: string): string | undefined {
  const argv = process.argv.slice(2);
  const index = argv.indexOf("--" + name);
  return index < 0 ? undefined : argv[index + 1];
}

function required(name: string): string {
  const value = arg(name);
  if (value === undefined || value.length === 0) {
    throw new Error("ort-start-xproc-worker: --" + name + " is required");
  }
  return value;
}

const BARRIER_TIMEOUT_MS = 20_000;

function awaitBarrier(barrierDir: string, id: string, peerId: string): void {
  mkdirSync(barrierDir, { recursive: true });
  writeFileSync(join(barrierDir, id + ".ready"), String(process.pid));
  const peer = join(barrierDir, peerId + ".ready");
  const deadline = Date.now() + BARRIER_TIMEOUT_MS;
  const sleeper = new Int32Array(new SharedArrayBuffer(4));
  while (!existsSync(peer)) {
    if (Date.now() > deadline) {
      throw new Error("ort-start-xproc-worker: barrier timed out waiting for " + peer);
    }
    Atomics.wait(sleeper, 0, 0, 5);
  }
}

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

async function main(): Promise<WorkerReport> {
  const root = required("root");
  const graphId = required("graph");
  const id = required("id");
  const peerId = required("peer");
  const barrierDir = required("barrier");
  const mode = required("mode");
  const now = Number(required("now"));
  const plan = buildDeclaredOutcomeGraph({ declaration: declarationFor(graphId) }).plan;
  const baseLedger = await SqliteAcceptanceLedger.create(root);
  const isolation = openTestHostCredentialIsolation(root);
  let barred = false;
  const ledger = new Proxy(baseLedger, {
    get(target, property) {
      if (property === "runInTransaction") {
        return <R>(fn: (tx: AcceptanceLedgerTx) => R, transactionMode?: "immediate"): R => {
          if (!barred) {
            barred = true;
            awaitBarrier(barrierDir, id, peerId);
          }
          return target.runInTransaction(fn, transactionMode);
        };
      }
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as unknown as AcceptanceLedger;
  const requests: OutcomeDispatchRequest[] = [];
  let report: WorkerReport = { ok: true, pid: process.pid, id };
  try {
    const runtime = new OutcomeGraphRuntime({
      plan,
      ledger,
      dispatch: (request) => {
        requests.push(request);
      },
      validators: createValidatorRegistry([]),
      artifactRoot: root,
      clock: () => now,
      mintCredential: (binding) => "credential:" + id + ":" + binding.attemptId,
      credentialIsolation: isolation.capability,
    });
    const result = mode === "start" ? runtime.start(now) : runtime.resume(now);
    const state = result.kind === "refused" ? undefined : result.state;
    const node = state?.nodes.find((entry) => entry.nodeId === "work");
    const dispatched =
      result.kind === "started" || result.kind === "resumed" ? result.dispatched : [];
    report = {
      ok: true,
      pid: process.pid,
      id,
      resultKind: result.kind,
      refusals: result.kind === "refused" ? result.refusals.map((entry) => entry.code) : [],
      stateAttemptId: node?.attemptId ?? null,
      stateDigest:
        node !== undefined && "attemptCredentialDigest" in node
          ? (node.attemptCredentialDigest ?? null)
          : null,
      dispatchedAttempts: dispatched.map((entry) => entry.attemptId),
      requestAttempts: requests.map((entry) => entry.attemptId),
      requestDigest:
        requests[0] === undefined ? null : attemptCredentialDigest(requests[0].credential),
    };
  } catch (error) {
    report = { ok: false, pid: process.pid, id, error: errorText(error) };
  } finally {
    isolation.close();
    baseLedger.close();
  }
  return report;
}

main().then(
  (report) => {
    process.stdout.write(JSON.stringify(report) + "\n");
    if (!report.ok) process.exitCode = 1;
  },
  (error) => {
    process.stdout.write(
      JSON.stringify({
        ok: false,
        pid: process.pid,
        id: arg("id") ?? "unknown",
        error: errorText(error),
      }) + "\n",
    );
    process.exitCode = 1;
  },
);
