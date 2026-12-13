/**
 * Shared fixtures and harness for the outcome-runtime split tests
 * (`outcome-runtime-*.test.ts`).
 *
 * Every case runs in its own mkdtemp directory and removes it in a finally
 * block; nothing here writes outside a temp dir.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  createDatabase,
  type DatabaseDriver,
} from "../../src/memory/db-driver.ts";
import type { GraphDeclarationV3 } from "../../src/graph/compiler/declaration-v3.ts";
import type { CompiledPlan } from "../../src/graph/compiler/plan.ts";
import { buildDeclaredOutcomeGraph } from "../../src/graph/tools/declare-graph.ts";
import {
  SqliteAcceptanceLedger,
  ledgerFilePath,
} from "../../src/graph/ledger/sqlite-ledger.ts";
import {
  OutcomeGraphRuntime,
  type OutcomeDispatchRequest,
} from "../../src/graph/outcome/runtime.ts";
import type { OutcomeGraphState } from "../../src/graph/outcome/graph-state.ts";
import type { AttemptCredentialSource } from "../../src/graph/outcome/attempt-credential.ts";
import type {
  AcceptanceLedger,
  AcceptanceLedgerTx,
  GraphStateRecord,
} from "../../src/graph/ledger/types.ts";
import {
  createValidatorRegistry,
  type ValidationOutcome,
  type ValidatorRegistry,
} from "../../src/graph/outcome/validators.ts";
import type { ExecutionProtocolRegistry } from "../../src/graph/protocol/execution-protocol.ts";
import { testHostCredentialIsolation } from "./helpers/credential-isolation.ts";
import { removeTempTree } from "./helpers/temp-dirs.ts";

// ── Fixtures ────────────────────────────────────────────────────────────────

export const NOW = 1_700_000_000_000;
export const EMPTY_VALIDATORS: ValidatorRegistry = createValidatorRegistry([]);

/** work -> ship: one successor edge, one terminal outcome. */
export const LINEAR: GraphDeclarationV3 = {
  version: 3,
  name: "graph.linear",
  nodes: [
    {
      id: "work",
      agent: "agent.work",
      prompt: "Do the work.",
      outcomes: [{ id: "done" }],
    },
    {
      id: "ship",
      agent: "agent.ship",
      prompt: "Ship it.",
      outcomes: [{ id: "delivered" }],
    },
  ],
  edges: [{ from: "work", to: "ship", outcome: "done" }],
};

/**
 * work -> review -> (revise) -> work, with review.approve as the exit. The
 * continuation edge points BACK at the entry node, which is exactly the shape a
 * naive "no inbound edge" entry rule would fail on.
 */
export function loopDeclaration(maxTraversals: number): GraphDeclarationV3 {
  return {
    version: 3,
    name: "graph.loop",
    nodes: [
      {
        id: "work",
        agent: "agent.work",
        prompt: "Do the work.",
        outcomes: [{ id: "done" }],
      },
      {
        id: "review",
        agent: "agent.review",
        prompt: "Review the work.",
        outcomes: [{ id: "revise" }, { id: "approve" }],
      },
    ],
    edges: [
      { from: "work", to: "review", outcome: "done" },
      { from: "review", to: "work", outcome: "revise" },
    ],
    loop_groups: [
      {
        id: "revise-loop",
        nodes: ["work", "review"],
        max_traversals: maxTraversals,
        continuation_outcome: "revise",
        exit_outcome: "approve",
      },
    ],
  };
}


/**
 * Two loop groups over the same two nodes with DIFFERENT continuation
 * outcomes: the unsound overlap shape GE-01 refuses at compile time (each
 * group's in-group non-continuation subgraph still contains a cycle).
 */
export function overlappingLoopDeclaration(maxInnerTraversals: number): GraphDeclarationV3 {
  return {
    version: 3,
    name: "graph.overlap",
    nodes: [
      {
        id: "work",
        agent: "agent.work",
        prompt: "Do the work.",
        outcomes: [{ id: "done" }, { id: "redo" }],
      },
      {
        id: "review",
        agent: "agent.review",
        prompt: "Review the work.",
        outcomes: [{ id: "revise" }, { id: "approve" }],
      },
    ],
    edges: [
      { from: "work", to: "review", outcome: "done" },
      { from: "work", to: "review", outcome: "redo" },
      { from: "review", to: "work", outcome: "revise" },
    ],
    loop_groups: [
      {
        id: "a-outer",
        nodes: ["work", "review"],
        max_traversals: 3,
        continuation_outcome: "redo",
        exit_outcome: "approve",
      },
      {
        id: "b-inner",
        nodes: ["work", "review"],
        max_traversals: maxInnerTraversals,
        continuation_outcome: "revise",
        exit_outcome: "approve",
      },
    ],
  };
}

/**
 * TWO declared loop groups that BOTH take "revise" as their continuation over
 * the same nodes: one traversal of that edge re-enters both loops, so both
 * counters must advance and the tighter cap must bind.
 */
export function sharedContinuationDeclaration(outerCap: number): GraphDeclarationV3 {
  return {
    version: 3,
    name: "graph.shared-continuation",
    nodes: [
      {
        id: "work",
        agent: "agent.work",
        prompt: "Do the work.",
        outcomes: [{ id: "done" }],
      },
      {
        id: "review",
        agent: "agent.review",
        prompt: "Review the work.",
        outcomes: [{ id: "revise" }, { id: "approve" }],
      },
    ],
    edges: [
      { from: "work", to: "review", outcome: "done" },
      { from: "review", to: "work", outcome: "revise" },
    ],
    loop_groups: [
      {
        id: "a-tight",
        nodes: ["work", "review"],
        max_traversals: outerCap,
        continuation_outcome: "revise",
        exit_outcome: "approve",
      },
      {
        id: "b-loose",
        nodes: ["work", "review"],
        max_traversals: 10,
        continuation_outcome: "revise",
        exit_outcome: "approve",
      },
    ],
  };
}

/**
 * The loop of {@link loopDeclaration} plus an INDEPENDENT branch: "work" also
 * routes to "side", so the run arms a second branch beside the loop.
 *
 * The branch is what makes the stop's SCOPE observable. When the loop hits its
 * cap while "side" is still in flight, the run must decide whether it stops only
 * the loop or the whole run; this build stops the run (see the decision stated
 * in graph-state.ts), so the branch is left in flight rather than settled and no
 * successor of the capped outcome is armed.
 */
export function sideBranchLoopDeclaration(maxTraversals: number): GraphDeclarationV3 {
  const loop = loopDeclaration(maxTraversals);
  return {
    ...loop,
    name: "graph.loop-side",
    nodes: [
      ...loop.nodes,
      { id: "side", agent: "agent.side", prompt: "Side work.", outcomes: [{ id: "finish" }] },
    ],
    edges: [...loop.edges, { from: "work", to: "side", outcome: "done" }],
  };
}

/** work's only outcome is gated by a validator the tests implement. */
export const GATED: GraphDeclarationV3 = {
  version: 3,
  name: "graph.gated",
  nodes: [
    {
      id: "work",
      agent: "agent.work",
      prompt: "Do the work.",
      outcomes: [
        {
          id: "done",
          acceptance: [{ validator: "gate.check", version: 1 }],
        },
      ],
    },
    {
      id: "ship",
      agent: "agent.ship",
      prompt: "Ship it.",
      outcomes: [{ id: "delivered" }],
    },
  ],
  edges: [{ from: "work", to: "ship", outcome: "done" }],
};

export const GATE_ID = "gate.check";
export const GATE_VERSION = 1;

export function gatedRegistry(outcome: ValidationOutcome): ValidatorRegistry {
  return createValidatorRegistry([
    { id: GATE_ID, version: GATE_VERSION, implementation: () => outcome },
  ]);
}

// ── Harness ─────────────────────────────────────────────────────────────────

export interface Harness {
  readonly runtime: OutcomeGraphRuntime;
  readonly plan: CompiledPlan;
  readonly ledger: SqliteAcceptanceLedger;
  /** Every request the scripted dispatch seam received, in order. */
  readonly requests: OutcomeDispatchRequest[];
  readonly graphId: string;
  readonly dir: string;
  /** The credential the given attempt was dispatched with. */
  credentialOf(attemptId: string): string;
}

/**
 * A deterministic credential source for the harness: one credential per
 * attempt, derived from the BINDING the runtime hands the source (not read back
 * out of the state), so a test can name the attempt it is submitting for.
 */
export const TEST_CREDENTIAL_SOURCE: AttemptCredentialSource = (binding) =>
  "test-credential:" + binding.nodeId + "#" + binding.attemptId;

export async function withHarness<T>(
  declaration: GraphDeclarationV3,
  fn: (harness: Harness) => Promise<T> | T,
  options: {
    readonly validators?: ValidatorRegistry;
    readonly supportedValidators?: readonly {
      readonly validator: string;
      readonly version?: number;
    }[];
    readonly protocols?: ExecutionProtocolRegistry;
    readonly mintCredential?: AttemptCredentialSource;
    /** Pre-built plan for runtime fixtures that bypass the compile-time topology gate. */
    readonly plan?: CompiledPlan;
  } = {},
): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "outcome-runtime-"));
  let ledger: SqliteAcceptanceLedger | undefined;
  try {
    ledger = await SqliteAcceptanceLedger.create(dir);
    const declared = options.plan === undefined
      ? buildDeclaredOutcomeGraph({
        declaration,
        ...(options.supportedValidators === undefined
          ? {}
          : { supportedValidators: [...options.supportedValidators] }),
      })
      : { plan: options.plan, graphId: options.plan.graphId };
    const requests: OutcomeDispatchRequest[] = [];
    const runtime = new OutcomeGraphRuntime({
      plan: declared.plan,
      ledger,
      dispatch: (request) => {
        requests.push(request);
      },
      validators: options.validators ?? EMPTY_VALIDATORS,
      artifactRoot: dir,
      credentialIsolation: testHostCredentialIsolation(dir),
      clock: () => NOW,
      mintCredential: options.mintCredential ?? TEST_CREDENTIAL_SOURCE,
      ...(options.protocols === undefined ? {} : { protocols: options.protocols }),
    });
    return await fn({
      runtime,
      plan: declared.plan,
      ledger,
      requests,
      graphId: declared.graphId,
      dir,
      credentialOf: (attemptId) => credentialOf(requests, attemptId),
    });
  } finally {
    if (ledger !== undefined) ledger.close();
    removeTempTree(dir);
  }
}

/** One node's progress in a state, failing the test when it is missing. */
export function nodeOf(state: OutcomeGraphState, nodeId: string) {
  const found = state.nodes.find((node) => node.nodeId === nodeId);
  if (found === undefined) throw new Error("no state for node " + nodeId);
  return found;
}

/** Attempt ids in dispatch order, for compact assertions. */
export function attemptIds(requests: readonly OutcomeDispatchRequest[]): string[] {
  return requests.map((request) => request.attemptId);
}

/** The credential one dispatched attempt carried, failing when it never ran. */
export function credentialOf(
  requests: readonly OutcomeDispatchRequest[],
  attemptId: string,
): string {
  const found = requests.find((request) => request.attemptId === attemptId);
  if (found === undefined) {
    throw new Error(
      "fixture: no dispatch request for attempt " +
        attemptId +
        " (dispatched: " +
        attemptIds(requests).join(", ") +
        ")",
    );
  }
  return found.credential;
}

/** Read one field of an unknown record value, for payload assertions. */
export function fieldOf(value: unknown, field: string): unknown {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return undefined;
  }
  return (value as Record<string, unknown>)[field];
}

/** Count one table through a second connection (the store is the authority). */
export async function countTable(dir: string, table: string): Promise<number> {
  const db: DatabaseDriver = await createDatabase(ledgerFilePath(dir));
  try {
    const row = db.query("SELECT COUNT(*) AS n FROM " + table).get();
    if (typeof row === "object" && row !== null && "n" in row) {
      const value = row.n;
      if (typeof value === "number") return value;
    }
    throw new Error("count query did not answer a number: " + table);
  } finally {
    db.close();
  }
}

/** Delete every acceptance row, leaving the graph state untouched. */
export async function stripAcceptanceRows(dir: string): Promise<void> {
  const db: DatabaseDriver = await createDatabase(ledgerFilePath(dir));
  try {
    db.run("DELETE FROM ledger_accepted_events");
    db.run("DELETE FROM ledger_pending_effects");
  } finally {
    db.close();
  }
}

/**
 * The SAME ledger, with `writeGraphState` refused for the state bodies a
 * predicate names. Every other call — including `runInTransaction`, whose
 * callback receives this wrapper — is the real store's, so a caller's
 * acceptance batch really writes its receipt, accepted event and effects before
 * the refused state write throws and the real transaction rolls the whole batch
 * back. This aims a storage failure at ONE state write (the stop) instead of
 * failing every transaction.
 */
export function ledgerRefusingStateWrites(
  inner: SqliteAcceptanceLedger,
  refuse: (record: GraphStateRecord) => boolean,
): AcceptanceLedger {
  const refuseWrite = (record: GraphStateRecord): void => {
    if (refuse(record)) {
      throw new Error("fixture: the graph-state write was refused (storage failure)");
    }
  };
  const wrapTx = (tx: AcceptanceLedgerTx): AcceptanceLedgerTx => ({
    commitAccepted: (batch) => tx.commitAccepted(batch),
    readGraphState: (graphId) => tx.readGraphState(graphId),
    writeGraphState: (record) => {
      refuseWrite(record);
      tx.writeGraphState(record);
    },
    writeEffect: (record) => tx.writeEffect(record),
    lookupReceipt: (key) => tx.lookupReceipt(key),
    acceptedEvents: (graphId) => tx.acceptedEvents(graphId),
    pendingEffects: (graphId, runId) => tx.pendingEffects(graphId, runId),
    confirmedCancelAttempts: (graphId, runId) =>
      tx.confirmedCancelAttempts(graphId, runId),
    markEffectStarted: (graphId, effectId) => tx.markEffectStarted(graphId, effectId),
    markEffectDone: (graphId, effectId) => tx.markEffectDone(graphId, effectId),
    markEffectFailed: (graphId, effectId) => tx.markEffectFailed(graphId, effectId),
  });
  return {
    ledgerFormatVersion: inner.ledgerFormatVersion,
    commitAccepted: (batch) => inner.commitAccepted(batch),
    readGraphState: (graphId) => inner.readGraphState(graphId),
    writeGraphState: (record) => {
      refuseWrite(record);
      inner.writeGraphState(record);
    },
    writeEffect: (record) => inner.writeEffect(record),
    lookupReceipt: (key) => inner.lookupReceipt(key),
    acceptedEvents: (graphId) => inner.acceptedEvents(graphId),
    pendingEffects: (graphId, runId) => inner.pendingEffects(graphId, runId),
    confirmedCancelAttempts: (graphId, runId) =>
      inner.confirmedCancelAttempts(graphId, runId),
    markEffectStarted: (graphId, effectId) => inner.markEffectStarted(graphId, effectId),
    markEffectDone: (graphId, effectId) => inner.markEffectDone(graphId, effectId),
    markEffectFailed: (graphId, effectId) => inner.markEffectFailed(graphId, effectId),
    runInTransaction: <R>(fn: (tx: AcceptanceLedgerTx) => R): R =>
      inner.runInTransaction((tx) => fn(wrapTx(tx))),
    close: () => inner.close(),
  };
}

