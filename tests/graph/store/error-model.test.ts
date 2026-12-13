import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { GraphStore } from "../../../src/graph/store/graph-store.ts";
import { GraphStoreWriteError, readChangedRowCount } from "../../../src/graph/store/errors.ts";
import { loadGraphStoreSync } from "../../../src/graph/store/load.ts";
import { LowLevelAccess } from "../../../src/graph/store/store-low-level.ts";
import type { StoreOperations } from "../../../src/graph/store/store-types.ts";
import type { DatabaseDriver } from "../../../src/memory/db-driver.ts";
import { GRAPH_STORE_TABLES } from "../../../src/graph/store/schema.ts";
import type { ApprovalRequestRecord } from "../../../src/graph/ledger/types.ts";
import type { StoreEffectKey } from "../../../src/graph/store/records.ts";
import { removeTempTrees } from "../helpers/temp-dirs.ts";

const stores: GraphStore[] = [];
const dirs: string[] = [];

afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  removeTempTrees(dirs);
});

function memory(): GraphStore {
  const store = GraphStore.openMemory();
  stores.push(store);
  return store;
}

const EFFECT: StoreEffectKey = Object.freeze({
  graphId: "graph-1",
  effectId: "dispatch:work#1",
  attemptId: "work#1",
});

function writeRefusal(run: () => unknown): GraphStoreWriteError {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(GraphStoreWriteError);
    return error as GraphStoreWriteError;
  }
  throw new Error("expected a GraphStoreWriteError");
}

describe("store error model — raw driver and plain failures are normalized", () => {
  it("wraps a raw driver error from an execution write as write-rejected", () => {
    const store = memory();
    const claim = store.claimExecution(EFFECT, "owner-a", 10, 1_000);
    expect(claim.kind).toBe("claimed");
    store.run(
      `CREATE TEMP TRIGGER fail_mark BEFORE UPDATE ON ${GRAPH_STORE_TABLES.executions} ` +
      "BEGIN SELECT RAISE(ABORT, 'injected driver failure'); END",
    );
    const error = writeRefusal(() =>
      store.markExecutionCreating(EFFECT, "owner-a", claim.kind === "claimed" ? claim.generation : 1, 20),
    );
    expect(error.problem).toBe("write-rejected");
    expect(error.message).toContain("markExecutionCreating");
    expect(error.message).toContain("injected driver failure");
  });

  it("wraps a raw driver error from a ledger effect transition as write-rejected", () => {
    const store = memory();
    store.writeEffect({
      graphId: "graph-1",
      effectId: "effect-1",
      attemptId: "work#1",
      kind: "work",
      payload: { ok: true },
      createdAt: 1,
      status: "pending",
    });
    store.run(
      `CREATE TEMP TRIGGER fail_transition BEFORE UPDATE ON ${GRAPH_STORE_TABLES.pendingEffects} ` +
      "BEGIN SELECT RAISE(ABORT, 'injected transition failure'); END",
    );
    const error = writeRefusal(() => store.markEffectStarted("graph-1", "effect-1"));
    expect(error.problem).toBe("write-rejected");
    expect(error.message).toContain("injected transition failure");
  });

  it("refuses recordUnprovenFailure for a missing binding instead of silently writing nothing", () => {
    const store = memory();
    const error = writeRefusal(() =>
      store.recordUnprovenFailure(
        { graphId: "graph-1", effectId: "missing", attemptId: "work#1" },
        "owner-a",
        1,
        10,
      ),
    );
    expect(error.problem).toBe("invalid-record");
    expect(error.message).toContain("execution binding does not exist");
  });

  it("replaces plain validation Errors with typed invalid-record errors", () => {
    const store = memory();
    expect(
      writeRefusal(() =>
        store.rememberExecutionObservation("", { kind: "completed", reason: "done", observedAt: 1 }),
      ).problem,
    ).toBe("invalid-record");
    expect(
      writeRefusal(() =>
        store.rememberWorkerChannel({
          tokenDigest: "short",
          sessionId: "worker-session",
          agent: "worker",
        }),
      ).problem,
    ).toBe("invalid-record");
    const invalidApproval = {
      graphId: "graph-1",
      runId: "run-1",
      nodeId: "work",
      attemptId: "work#1",
      status: "pending",
      reason: "pause",
      requestedAt: 1,
      requestedBy: { sessionId: "requester" },
      approverSessionId: "approver",
      authority: { not: "a grant" },
      expiresAt: 100,
    } as unknown as ApprovalRequestRecord;
    const authorityError = writeRefusal(() =>
      store.approvals.raiseApprovalRequest(invalidApproval),
    );
    expect(authorityError.problem).toBe("invalid-record");
    expect(authorityError.message).toContain("approval authority");
  });

  it("types a conflicting terminal observation as invalid-record", () => {
    const store = memory();
    store.rememberExecutionObservation("exec-1", {
      kind: "completed",
      reason: "done",
      observedAt: 1,
    });
    const error = writeRefusal(() =>
      store.rememberExecutionObservation("exec-1", {
        kind: "failed",
        reason: "late",
        observedAt: 2,
      }),
    );
    expect(error.problem).toBe("invalid-record");
    expect(error.message).toContain("Conflicting terminal execution observation");
  });

  it("refuses observer registration on a read-only store with a typed error", () => {
    const dir = mkdtempSync(join(tmpdir(), "store-readonly-observer-"));
    dirs.push(dir);
    GraphStore.openFile(dir).close();
    const loaded = loadGraphStoreSync(dir);
    expect(loaded.kind).toBe("valid");
    if (loaded.kind !== "valid") return;
    stores.push(loaded.value);
    const error = writeRefusal(() =>
      loaded.value.observeTransactions({ beforeCommit() {}, afterCommit() {} }),
    );
    expect(error.problem).toBe("invalid-record");
    expect(error.message).toContain("writable");
  });

  it("reads changed-row counts strictly across the shared store surface", () => {
    expect(readChangedRowCount({ changed: 2 }, "test write")).toBe(2);
    for (const row of [undefined, null, {}, { changed: "1" }, { changed: 1.5 }, { changed: -1 }]) {
      const error = writeRefusal(() => readChangedRowCount(row, "test write"));
      expect(error.problem).toBe("invalid-record");
      expect(error.message).toContain("test write");
    }
    const lowLevel = (row: unknown): LowLevelAccess => {
      const db = {
        exec() {},
        run() {},
        query: () => ({ get: () => row, all: () => [], run() {} }),
        transaction: <R>(fn: () => R) => () => fn(),
        close() {},
      } satisfies DatabaseDriver;
      const ops = { assertOpen() {} } as unknown as StoreOperations;
      return new LowLevelAccess(db, "/synthetic/graph-store.db", ops);
    };
    expect(lowLevel({ changed: 0 }).changes()).toBe(0);
    const error = writeRefusal(() => lowLevel({ changed: "NaN" }).changes());
    expect(error.problem).toBe("invalid-record");
  });
});
