/**
 * Shared fixture and shipped-assembly harness for the terminal-graph
 * re-execution split tests (`run-reexecution-*.test.ts`).
 *
 * P3 item 2 — TERMINAL-GRAPH RE-EXECUTION: a NEW run, the old one untouched.
 *
 * WHAT THIS FILE PROVES BY BEHAVIOUR (plan §3.2 "终态图重新运行创建新 Run；节点重试创建新
 * Attempt", §4 "创建新 run，保留旧 run 和回执；修改有效 plan 形成新 revision，不能改写旧
 * attempt 的语义", §5 A11, and §8.5 G3):
 *
 * - a RUN-SCOPED retry records a durable trusted ORDER to re-execute a terminal run and
 *   CLOSES the run it supersedes (its control fact becomes `retry` when no other command
 *   stopped it first);
 * - the successor is a NEW RUN: a new run identity, the next graph-local `runSeq`, its own
 *   plan revision, its own state snapshot, and attempt ids that CONTINUE the graph-wide
 *   sequence — while the old run's row, state, receipts, accepted events, effects and
 *   decisions stay exactly as they were and stay readable by the old run's own id;
 * - a run that is still executing, or whose external work is unaccounted for, is REFUSED:
 *   re-executing a graph whose side effects may still be live is what §4 forbids — and the
 *   fence holds for a SUCCESSOR-ARMED effect too: in an A→B chain, B's execution is judged
 *   by B's OWN attempt id, never by the settled feeder whose acceptance armed it;
 * - the ORDER is idempotent and outlives the process that decided it: the boot sweep
 *   honours an owed order, and a second sweep does not execute it twice;
 * - a changed effective plan cannot be re-executed in place: the runtime refuses with
 *   `plan-revision-mismatch` and writes nothing, so every run shares the store's persisted
 *   plan revision and no state-plan-mismatch record is minted; the earlier run stays
 *   readable and the owed order is still honoured under that same revision;
 * - G3 IS LIVE HERE: with TWO runs on one graph, the effect and control reads answer ONE
 *   run — the current one by default, any run by its own id.
 *
 * THE ASSEMBLY IS THE SHIPPED ONE: a real OutcomeHost over the workspace's one SQLite
 * store, the real toolset, and the `withCancelDelivery` follow-up both entries install.
 *
 * STRENGTH: adapter + real store, one process. The retry's RESTART half is additionally
 * driven across REAL OS processes by `tests/graph/retry-restart-cross-process.test.ts`,
 * which spawns the checked-in worker with `spawnProcess(process.execPath, …)`. No real dsh/Pi
 * SDK runs here, so nothing in this file is real-host evidence.
 */

import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { GraphDeclarationV3 } from "../../src/graph/compiler/declaration-v3.ts";
import { OutcomeHost, withCancelDelivery } from "../../src/graph/host/outcome-host.ts";
import type { OutcomeExecutionCancellation } from "../../src/graph/outcome/cancel.ts";
import type { OutcomeDispatchRequest } from "../../src/graph/outcome/dispatch-effects.ts";
import { createValidatorRegistry } from "../../src/graph/outcome/validators.ts";
import { GraphStore } from "../../src/graph/store/graph-store.ts";
import { runGraphControlEntry } from "../../src/graph/tools/control-entry.ts";
import { createGraphToolSet, type GraphToolSet } from "../../src/graph/tools/graph-tools.ts";
import { createOutcomeGraphTools } from "../../src/graph/tools/index.ts";
import type {
  CanonicalToolContext,
  CanonicalToolDef,
} from "../../src/platform/types.ts";
import { approvalPolicyFor } from "./helpers/approval-policy.ts";
import { removeTempTrees } from "./helpers/temp-dirs.ts";

// ── Fixtures ────────────────────────────────────────────────────────────────

/** One entry node: the smallest graph with a run worth replacing. */
export const SOLO: GraphDeclarationV3 = {
  version: 3,
  name: "reexecute.solo",
  nodes: [
    { id: "work", agent: "agent.work", prompt: "Do the work.", outcomes: [{ id: "done" }] },
  ],
  edges: [],
};

/**
 * A CHAIN: settling \`work#1\` ARMS \`review#2\`, so the successor-armed effect exists
 * beside the attempt that decided it. Every case above uses the solo graph, whose entry
 * effect happens to be stamped with the submitting attempt — which is exactly why the
 * successor-armed shape needs its own graph.
 */
export const CHAIN: GraphDeclarationV3 = {
  version: 3,
  name: "reexecute.chain",
  nodes: [
    { id: "work", agent: "agent.work", prompt: "Do the work.", outcomes: [{ id: "done" }] },
    {
      id: "review",
      agent: "agent.review",
      prompt: "Review the work.",
      outcomes: [{ id: "approved" }],
    },
  ],
  edges: [{ from: "work", to: "review", outcome: "done" }],
};

export const FIXED_AT = 1_700_000_000_000;
export const ORDER_AT = FIXED_AT + 1_000;
export const REEXECUTE_AT = FIXED_AT + 2_000;

/**
 * A DETERMINISTIC credential source: the successor attempt's value is predictable, so a
 * test can prove a new credential was minted without ever printing one.
 */
export const credentialSource = (binding: { readonly attemptId: string }): string =>
  "credential:" + binding.attemptId;

const tmpDirs: string[] = [];

export function makeTmpDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

/**
 * Remove each fixture tree ONCE, after each case: release the fixture's stores
 * first, and a removal that throws must not leave the directory queued for the
 * next sweep.
 */
export function cleanupReexecTempDirs(): void {
  removeTempTrees(tmpDirs);
}

/** The child session the platform "created" for one attempt (the dsh mapping). */
export function childSessionOf(attemptId: string): string {
  return "child-session:" + attemptId;
}

export function makeContext(sessionID: string, agent: string, directory: string): CanonicalToolContext {
  return {
    sessionID,
    messageID: "m1",
    agent,
    directory,
    worktree: directory,
    abort: new AbortController().signal,
    metadata: () => {},
    ask: async () => {},
  };
}

export interface ReexecFixture {
  readonly host: OutcomeHost;
  readonly toolset: GraphToolSet;
  readonly tools: Record<string, CanonicalToolDef>;
  readonly dispatched: OutcomeDispatchRequest[];
  readonly storeRoot: string;
  readonly workspaceDir: string;
  readonly graphId: string;
  readonly declarer: string;
  readonly contextOf: (sessionID: string, agent: string) => CanonicalToolContext;
}

/**
 * One shipped assembly over a REAL declared graph.
 *
 * `cancelling` installs this host's platform cancel port: WITH it a trusted cancel is
 * PLATFORM-CONFIRMED (the effect becomes `done`, so the execution is accounted for and a
 * re-execution may proceed); WITHOUT it the cancel intent stays unconfirmed and the
 * external execution keeps blocking a re-execution.
 *
 * \`declaration\` defaults to {@link SOLO}, so every case that only needs a run keeps the
 * graph it always had; a case about a SUCCESSOR-ARMED effect passes {@link CHAIN}.
 */
export async function openReexecFixture(options: {
  readonly cancelling?: boolean;
  readonly declaration?: GraphDeclarationV3;
} = {}): Promise<ReexecFixture> {
  const declaration = options.declaration ?? SOLO;
  const dir = makeTmpDir("run-reexecution-");
  const storeRoot = join(dir, "host-store");
  mkdirSync(storeRoot, { recursive: true });
  const dispatched: OutcomeDispatchRequest[] = [];
  let host: OutcomeHost | undefined;
  const cancelPort: OutcomeExecutionCancellation | undefined =
    options.cancelling === true
      ? {
          async cancel() {
            return { kind: "confirmed" as const, reason: "the fake platform confirmed the abort" };
          },
        }
      : undefined;
  const opened = OutcomeHost.open({
    workspaceDir: dir,
    storeRoot,
    deliver: (request, effect) => {
      dispatched.push(request);
      host?.confirmExecution(effect, { executionId: childSessionOf(request.attemptId) });
    },
    validators: createValidatorRegistry([]),
    declareInvocationIdentity: false,
    workerSessionOf: (execution) => execution.executionId,
    ...(cancelPort === undefined ? {} : { cancelExecution: cancelPort }),
  });
  host = opened;
  const toolset = createGraphToolSet({
    approvalPolicy: approvalPolicyFor(declaration.name),
    stateDir: dir,
    credentialIsolation: opened.credentialIsolation,
    hostIdentity: opened.workerIdentity,
    outcomeDispatch: opened.dispatch,
    outcomeValidators: createValidatorRegistry([]),
    outcomeArtifactRoot: dir,
    outcomeMintCredential: credentialSource,
  });
  const declarer = "session.declarer";
  const fixture: ReexecFixture = {
    host: opened,
    toolset,
    tools: opened.bindTools(withCancelDelivery(createOutcomeGraphTools(toolset), opened)),
    dispatched,
    storeRoot,
    workspaceDir: dir,
    graphId: declaration.name,
    declarer,
    contextOf: (sessionID, agent) => makeContext(sessionID, agent, dir),
  };
  const declared = String(
    await fixture.tools.graph_declare.execute(
      { declaration },
      fixture.contextOf(declarer, "agent.declarer"),
    ),
  );
  if (declared.includes("graph_declare failed:")) {
    throw new Error("fixture: graph_declare refused the declaration: " + declared);
  }
  const started = await opened.startDeclaredGraph(declaration.name, {
    sessionId: declarer,
    agent: "agent.declarer",
  });
  if (started.kind !== "started") {
    throw new Error("fixture: the graph did not start (" + started.kind + ")");
  }
  return fixture;
}

/** One control answer, as the tool renders it. */
export interface ControlAnswer {
  readonly kind?: "applied" | "refused";
  readonly graphId?: string;
  readonly runId?: string;
  readonly command?: string;
  readonly scope?: "attempt" | "run";
  readonly minted?: readonly { readonly attemptId: string }[];
  readonly runControl?: { readonly command: string };
  readonly reexecution?: {
    readonly fromRunId: string;
    readonly order: {
      readonly runId: string;
      readonly reason: string;
      readonly successorRunId?: string;
    };
  };
  readonly expiredApprovals?: readonly {
    readonly attemptId: string;
    readonly status: string;
    readonly decisionReason?: string;
    readonly decidedAt?: number;
  }[];
  readonly refusals?: readonly {
    readonly code: string;
    readonly path: string;
    readonly message: string;
  }[];
}

/** Run one command through the SHIPPED `graph_control` tool (and its follow-up). */
export async function control(
  fixture: ReexecFixture,
  args: Record<string, unknown>,
  sessionID: string = fixture.declarer,
  agent = "agent.declarer",
): Promise<ControlAnswer> {
  const raw = String(
    await fixture.tools.graph_control.execute(
      args,
      fixture.contextOf(sessionID, agent),
    ),
  );
  if (raw.startsWith("graph_control failed:")) {
    throw new Error("fixture: graph_control failed: " + raw);
  }
  return JSON.parse(raw) as ControlAnswer;
}

/** Settle `work` through the SHIPPED submission ingress. */
export async function settleWork(fixture: ReexecFixture, attemptId: string): Promise<string> {
  const request = fixture.dispatched.find((candidate) => candidate.attemptId === attemptId);
  if (request === undefined) throw new Error("fixture: no dispatch for attempt " + attemptId);
  const raw = String(
    await fixture.tools.graph_submit_outcome.execute(
      {
        graph_id: fixture.graphId,
        node_id: "work",
        outcome_id: "done",
        credential: request.credential,
      },
      fixture.contextOf(childSessionOf(attemptId), "agent.work"),
    ),
  );
  const answer = JSON.parse(raw) as {
    readonly decision?: string;
    readonly refusals?: readonly { readonly code: string }[];
  };
  return (
    answer.decision ??
    "refused:" + (answer.refusals ?? []).map((refusal) => refusal.code).join(",")
  );
}

/** With one store connection: run the callback over the workspace's store. */
export function withStore<T>(fixture: ReexecFixture, run: (store: GraphStore) => T): T {
  const store = GraphStore.openFile(fixture.storeRoot);
  try {
    return run(store);
  } finally {
    store.close();
  }
}

/** The persisted entry of one node in ONE run's own snapshot. */
export function nodeEntryOf(
  fixture: ReexecFixture,
  runId: string,
  nodeId: string,
): Record<string, unknown> {
  return withStore(fixture, (store) => {
    const record = store.readGraphStateOf(fixture.graphId, runId);
    const body =
      typeof record?.body === "object" && record.body !== null
        ? (record.body as Record<string, unknown>)
        : {};
    const nodes = Array.isArray(body["nodes"])
      ? (body["nodes"] as readonly Record<string, unknown>[])
      : [];
    const entry = nodes.find((node) => node["nodeId"] === nodeId);
    if (entry === undefined) throw new Error("fixture: no entry for " + nodeId + " in " + runId);
    return entry;
  });
}

/** Record ONLY the trusted order (no host follow-up), as a crash window would leave it. */
export function orderReexecution(fixture: ReexecFixture): void {
  const answer = runGraphControlEntry(
    { storeDirectory: fixture.storeRoot, now: ORDER_AT },
    {
      graph_id: fixture.graphId,
      command: "retry",
      reason: "re-run the whole graph",
    },
    fixture.declarer,
    "agent.declarer",
  );
  if (answer.kind !== "applied") {
    throw new Error("fixture: the order was refused (" + JSON.stringify(answer.refusals) + ")");
  }
}

// ── The order and the new run ───────────────────────────────────────────────
