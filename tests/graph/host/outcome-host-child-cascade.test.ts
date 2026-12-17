/**
 * Parent STOP cascades finalization into every child graph.
 *
 * WHAT THIS FILE PROVES BY BEHAVIOUR.
 *
 * A run-wide `cancel` / `budget-stop` on a parent graph stops its declared
 * child graph(s) through the real HostCancelCoordinator cascade. A child
 * attempt whose execution already has a terminal observation (`completed` /
 * `failed`) cached by the host, but which never submitted an accepted outcome,
 * must close BOTH its dispatch effect and its still-unconfirmed cancel effect
 * as `failed` and release its budget reservation — without fabricating a
 * platform confirmation, an accepted event, a receipt or an accepted result.
 * The platform answers `requested` / `unsupported` for every delivery in the
 * main cases: NOTHING is confirmed there.
 *
 * The cascade is recursive (three levels) and sibling-independent: a child
 * without terminal evidence stays visibly unsettled (dispatch/cancel still
 * `started`, reservation still `reserved`), and a failure while finalizing one
 * child does not discard the other child's result, the parent's result or the
 * control answer (which stays `applied` and never rejects).
 *
 * THE ASSEMBLY IS THE SHIPPED ONE: a real OutcomeHost over the workspace's ONE
 * SQLite store, the real graph toolset with role delegation, and a scripted
 * platform cancel port. Terminal observations are cached through the store's
 * own `rememberExecutionObservation` (the fact the DSH `onSettled` path records
 * before settling), not fabricated through a fake observation port.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { removeTempTrees } from "../helpers/temp-dirs.ts";
import type { GraphDeclarationV3 } from "../../../src/graph/compiler/declaration-v3.ts";
import {
  OutcomeHost,
  withCancelDelivery,
} from "../../../src/graph/host/outcome-host.ts";
import { GraphWait } from "../../../src/graph/application/graph-wait.ts";
import { createGraphToolSet } from "../../../src/graph/tools/graph-tools.ts";
import { createOutcomeGraphTools } from "../../../src/graph/tools/index.ts";
import { createGraphWaitTool } from "../../../src/graph/tools/wait.ts";
import type { OutcomeDispatchRequest } from "../../../src/graph/outcome/dispatch-effects.ts";
import { createValidatorRegistry } from "../../../src/graph/outcome/validators.ts";
import { bindRoleVisibility } from "../../../src/platform/role-visibility.ts";
import { workerDelegationToolsForRole } from "../../../src/graph/policy/worker-delegation.ts";
import { GraphStore } from "../../../src/graph/store/graph-store.ts";
import { GRAPH_STORE_TABLES } from "../../../src/graph/store/schema.ts";
import { queryGraphs } from "../../../src/graph/query/graph-query.ts";
import type { CanonicalToolContext, CanonicalToolDef } from "../../../src/platform/types.ts";
import type { ResolvedRole, ResolvedSubAgent } from "../../../src/types.ts";

const EMPTY_VALIDATORS = createValidatorRegistry([]);
const OBSERVED_AT = 1_700_000_000_000;

const tmpDirs: string[] = [];

afterEach(() => {
  removeTempTrees(tmpDirs);
});

function makeRoles(): ResolvedRole[] {
  const base = (id: string, subagents: ResolvedSubAgent[] = []): ResolvedRole => ({
    id,
    config: { name: id, description: id, prompt: id },
    prompt: id,
    skills: [],
    functions: [],
    references: [],
    subagents,
  });
  const child = (id: string, subagents: ResolvedSubAgent[] = []): ResolvedSubAgent => ({
    ...base(id, subagents),
    parentId: id.split("--").slice(0, -1).join("--"),
    inheritedFrom: {},
  });
  return [
    base("emperor"),
    base("engineer", [
      child("engineer--lead", [
        child("engineer--lead--leaf"),
      ]),
    ]),
  ];
}

function makeContext(sessionID: string, directory: string): CanonicalToolContext {
  return {
    sessionID,
    messageID: "m1",
    agent: "",
    directory,
    worktree: directory,
    abort: new AbortController().signal,
    metadata: () => {},
    ask: async () => {},
  };
}

/** ONE node with a declared ceiling, so its dispatch owns a budget reservation. */
function oneNodeGraph(
  name: string,
  nodeId: string,
  agent: string,
  budget?: { readonly max_input_tokens: number },
): GraphDeclarationV3 {
  return {
    version: 3,
    name,
    nodes: [{
      id: nodeId,
      agent,
      prompt: `Run ${nodeId}`,
      outcomes: [{ id: "done" }],
      ...(budget === undefined ? {} : { budget }),
    }],
    edges: [],
  };
}

const BUDGET = { max_input_tokens: 500 } as const;
type CancelAnswerKind = "requested" | "unsupported";

interface AskedCancel {
  readonly graphId: string;
  readonly attemptId: string;
  readonly executionId: string | undefined;
  readonly answer: CancelAnswerKind;
}

interface CascadeFixture {
  readonly dir: string;
  readonly storeRoot: string;
  readonly host: OutcomeHost;
  readonly waiter: GraphWait;
  readonly tools: Record<string, CanonicalToolDef>;
  readonly dispatched: readonly { readonly request: OutcomeDispatchRequest; readonly sessionId: string }[];
  readonly asked: readonly AskedCancel[];
  readonly contextOf: (sessionId: string) => CanonicalToolContext;
  readonly close: () => void;
}

/**
 * A shipped host assembly whose platform CANNOT confirm anything: every cancel
 * probe is answered with the configured `requested` / `unsupported`.
 */
function createFixture(answer: CancelAnswerKind): CascadeFixture {
  const dir = mkdtempSync(join(tmpdir(), "child-cascade-finalize-"));
  tmpDirs.push(dir);
  const storeRoot = join(dir, "host-store");
  mkdirSync(storeRoot, { recursive: true });

  const roles = makeRoles();
  const dispatched: Array<{ request: OutcomeDispatchRequest; sessionId: string }> = [];
  const asked: AskedCancel[] = [];
  const sessionRoles = new Map<string, string>([["session-root", "emperor"]]);
  let host: OutcomeHost | undefined;
  const opened = OutcomeHost.open({
    workspaceDir: dir,
    storeRoot,
    deliver: (request, effect) => {
      const workerSessionId = `worker:${request.graphId}:${request.attemptId}`;
      sessionRoles.set(workerSessionId, request.agent);
      dispatched.push({ request, sessionId: workerSessionId });
      host?.confirmExecution(effect, { executionId: workerSessionId });
    },
    cancelExecution: {
      cancel: async probe => {
        const executionId = probe.execution?.executionId;
        asked.push({
          graphId: probe.effect.graphId,
          attemptId: probe.effect.attemptId,
          executionId,
          answer,
        });
        if (executionId === undefined) {
          return { kind: "unsupported", reason: "no confirmed execution" };
        }
        return { kind: answer, reason: `the fake platform answered ${answer}` };
      },
    },
    validators: EMPTY_VALIDATORS,
    declareInvocationIdentity: false,
    workerSessionOf: execution => execution.executionId,
    workerDelegationToolsOf: (_invocation, workerAgent) =>
      workerDelegationToolsForRole(roles, workerAgent),
  });
  host = opened;

  const waiter = new GraphWait(storeRoot);
  const toolset = createGraphToolSet({
    stateDir: dir,
    credentialIsolation: opened.credentialIsolation,
    hostIdentity: opened.workerIdentity,
    outcomeDispatch: opened.dispatch,
    outcomeValidators: EMPTY_VALIDATORS,
    outcomeArtifactRoot: dir,
    onGraphDeclared: (graphId, sessionId, agent) =>
      opened.startDeclaredGraph(graphId, { sessionId, agent }),
  });
  const roleOf = (sessionId?: string) => (sessionId ? sessionRoles.get(sessionId) : undefined);
  const agentOf = (sessionId?: string) => roleOf(sessionId) ?? "";
  const rawTools: Record<string, CanonicalToolDef> = {
    ...withCancelDelivery(createOutcomeGraphTools(toolset, { getEffectiveAgent: agentOf }), opened),
    graph_wait: createGraphWaitTool(waiter),
  };
  const bound = opened.bindTools(rawTools, agentOf);
  const tools = bindRoleVisibility(
    bound,
    roles,
    roleOf,
    sessionId => Boolean(sessionId && opened.workerPrincipalOf(sessionId)),
  );

  return {
    dir,
    storeRoot,
    host: opened,
    waiter,
    tools,
    dispatched,
    asked,
    contextOf: (sessionId) => makeContext(sessionId, dir),
    close: () => {
      waiter.close();
      opened.close();
    },
  };
}

async function declareGraph(
  fixture: CascadeFixture,
  declaration: GraphDeclarationV3,
  sessionId: string,
): Promise<void> {
  const raw = String(
    await fixture.tools["graph_declare"]!.execute(
      { declaration },
      fixture.contextOf(sessionId),
    ),
  );
  const parsed = JSON.parse(raw) as { start?: { kind?: string } };
  if (parsed.start?.kind !== "started") {
    throw new Error("fixture: graph_declare did not start " + declaration.name + ": " + raw);
  }
}

function dispatchOf(fixture: CascadeFixture, graphId: string) {
  const found = fixture.dispatched.find(entry => entry.request.graphId === graphId);
  if (found === undefined) throw new Error("fixture: no dispatch for graph " + graphId);
  return found;
}

/** Record the terminal fact the host's `onSettled` path commits BEFORE settling. */
function cacheTerminalObservation(
  fixture: CascadeFixture,
  dispatch: { readonly sessionId: string },
  kind: "completed" | "failed",
): void {
  const store = GraphStore.openFile(fixture.storeRoot);
  try {
    store.rememberExecutionObservation(dispatch.sessionId, {
      kind,
      reason: "the worker's own turn ended",
      observedAt: OBSERVED_AT,
    });
  } finally {
    store.close();
  }
}

async function control(
  fixture: CascadeFixture,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const raw = String(
    await fixture.tools["graph_control"]!.execute(args, fixture.contextOf("session-root")),
  );
  if (raw.startsWith("graph_control failed:")) {
    throw new Error("fixture: graph_control failed: " + raw);
  }
  return JSON.parse(raw) as Record<string, unknown>;
}

function graphView(fixture: CascadeFixture, graphId: string) {
  const inventory = queryGraphs(fixture.storeRoot);
  expect(inventory.blocked).toBeUndefined();
  expect(inventory.refused).toEqual([]);
  const view = inventory.graphs.find(graph => graph.graphId === graphId);
  if (view === undefined) throw new Error("fixture: no graph view for " + graphId);
  return view;
}

interface GraphRows {
  readonly pending: readonly {
    readonly effectId: string;
    readonly status: string;
    readonly kind: string;
    readonly attemptId: string;
  }[];
  readonly statuses: Readonly<Record<string, string>>;
  readonly events: number;
  readonly receipts: number;
  readonly acceptedResult: unknown;
  readonly reservationStatus: string | undefined;
  readonly reservationSettledAt: number | undefined;
}

function readGraphRows(
  fixture: CascadeFixture,
  graphId: string,
  attemptId: string,
): GraphRows {
  const store = GraphStore.openFile(fixture.storeRoot);
  try {
    const pending = store.pendingEffects(graphId).map(row => ({
      effectId: row.effectId,
      status: row.status,
      kind: row.kind,
      attemptId: row.attemptId,
    }));
    const statuses: Record<string, string> = {};
    for (const row of store.all(
      "SELECT effect_id, status FROM " + GRAPH_STORE_TABLES.pendingEffects + " WHERE graph_id = ?",
      graphId,
    )) {
      statuses[String(row["effect_id"])] = String(row["status"]);
    }
    const events = store.acceptedEvents(graphId).length;
    const receipts = store.all(
      "SELECT COUNT(*) AS n FROM " + GRAPH_STORE_TABLES.receipts + " WHERE graph_id = ?",
      graphId,
    )[0]?.["n"] as number;
    const reservation = store.budget.readReservation(graphId, attemptId);
    return {
      pending,
      statuses,
      events,
      receipts,
      acceptedResult: store.readAcceptedResult(graphId, attemptId),
      reservationStatus: reservation?.status,
      reservationSettledAt:
        reservation?.status === "released" || reservation?.status === "reconciled"
          ? reservation.settledAt
          : undefined,
    };
  } finally {
    store.close();
  }
}

interface AttemptTarget {
  readonly graphId: string;
  readonly nodeId: string;
  readonly attemptId: string;
}

/** A child attempt WITH terminal evidence: both effects close failed, nothing is faked. */
function expectFinalized(fixture: CascadeFixture, target: AttemptTarget): void {
  const label = target.graphId + "/" + target.attemptId;
  const view = graphView(fixture, target.graphId);
  expect(view.phase, label).toBe("stopped");
  expect(view.current?.recordedPhase, label).toBe("stopped");
  // The cascade itself is a cancel, whatever command stopped the parent.
  expect(view.current?.stop, label).toMatchObject({ reason: "control-stopped", command: "cancel" });
  const node = view.nodes.find(item => item.nodeId === target.nodeId);
  expect(node, label).toMatchObject({ status: "cancelled", attemptId: target.attemptId });
  expect(node?.outcomeId, label).toBeUndefined();
  expect(node?.settledAt, label).toBeUndefined();
  expect(view.current?.unsettledEffects, label).toEqual([]);

  const rows = readGraphRows(fixture, target.graphId, target.attemptId);
  expect(rows.pending, label).toEqual([]);
  expect(rows.statuses["dispatch:" + target.attemptId], label).toBe("failed");
  // CLOSED FAILED, NEVER DONE: a host observation is not the platform's confirmation.
  expect(rows.statuses["cancel:" + target.attemptId], label).toBe("failed");
  expect(rows.events, label).toBe(0);
  expect(rows.receipts, label).toBe(0);
  expect(rows.acceptedResult, label).toBeUndefined();
  expect(rows.reservationStatus, label).toBe("released");
  expect(rows.reservationSettledAt, label).toEqual(expect.any(Number));
}

/** A stopped attempt WITHOUT terminal evidence: still visible, honestly unsettled. */
function expectUnsettled(
  fixture: CascadeFixture,
  target: AttemptTarget,
  expectedStopCommand: string,
): void {
  const label = target.graphId + "/" + target.attemptId;
  const view = graphView(fixture, target.graphId);
  expect(view.phase, label).toBe("stopped");
  expect(view.current?.recordedPhase, label).toBe("stopped");
  expect(view.current?.stop, label).toMatchObject({
    reason: "control-stopped",
    command: expectedStopCommand,
  });
  const node = view.nodes.find(item => item.nodeId === target.nodeId);
  expect(node, label).toMatchObject({ status: "cancelled", attemptId: target.attemptId });
  expect(node?.outcomeId, label).toBeUndefined();
  expect(node?.settledAt, label).toBeUndefined();

  const rows = readGraphRows(fixture, target.graphId, target.attemptId);
  expect(rows.statuses["dispatch:" + target.attemptId], label).toBe("started");
  expect(rows.statuses["cancel:" + target.attemptId], label).toBe("started");
  expect(
    rows.pending.map(row => row.effectId).sort(),
    label,
  ).toEqual(["cancel:" + target.attemptId, "dispatch:" + target.attemptId]);
  expect(rows.events, label).toBe(0);
  expect(rows.receipts, label).toBe(0);
  expect(rows.acceptedResult, label).toBeUndefined();
  expect(rows.reservationStatus, label).toBe("reserved");
  expect(rows.reservationSettledAt, label).toBeUndefined();
}

describe("parent stop cascades finalization into child graphs", () => {
  it.each([
    ["cancel", "requested"],
    ["cancel", "unsupported"],
    ["budget-stop", "requested"],
    ["budget-stop", "unsupported"],
  ] as const)(
    "closes every nested child attempt with terminal evidence after a parent %s (platform answers %s)",
    async (command, answer) => {
      const fixture = createFixture(answer);
      try {
        // g-root -> g-eng -> { g-done, g-failed }: three levels, two sibling
        // grandchildren, every attempt carrying a budget reservation.
        await declareGraph(fixture, oneNodeGraph("g-root", "eng", "engineer", BUDGET), "session-root");
        const eng = dispatchOf(fixture, "g-root");
        await declareGraph(
          fixture,
          oneNodeGraph("g-eng", "lead", "engineer--lead", BUDGET),
          eng.sessionId,
        );
        const lead = dispatchOf(fixture, "g-eng");
        await declareGraph(
          fixture,
          oneNodeGraph("g-done", "sub", "engineer--lead--leaf", BUDGET),
          lead.sessionId,
        );
        await declareGraph(
          fixture,
          oneNodeGraph("g-failed", "sub", "engineer--lead--leaf", BUDGET),
          lead.sessionId,
        );
        const done = dispatchOf(fixture, "g-done");
        const failed = dispatchOf(fixture, "g-failed");

        // The host has observed every CHILD/GrandCHILD execution end, but none
        // of them submitted an accepted outcome; the PARENT attempt has no
        // terminal evidence at all.
        cacheTerminalObservation(fixture, lead, "completed");
        cacheTerminalObservation(fixture, done, "completed");
        cacheTerminalObservation(fixture, failed, "failed");

        // BEFORE the stop the child dispatch effects are live and their
        // reservations are held.
        for (const target of [
          { graphId: "g-eng", nodeId: "lead", attemptId: "lead#1" },
          { graphId: "g-done", nodeId: "sub", attemptId: "sub#1" },
          { graphId: "g-failed", nodeId: "sub", attemptId: "sub#1" },
        ]) {
          const before = readGraphRows(fixture, target.graphId, target.attemptId);
          expect(before.statuses["dispatch:" + target.attemptId]).toBe("started");
          expect(before.reservationStatus).toBe("reserved");
        }

        const stopped = await control(fixture, {
          graph_id: "g-root",
          command,
          reason: "operator stops the whole run",
        });
        expect(stopped["kind"]).toBe("applied");

        // Every cascaded level with terminal evidence closed BOTH effects and
        // released its reservation, in the SAME delivery window that cascaded.
        expectFinalized(fixture, { graphId: "g-eng", nodeId: "lead", attemptId: "lead#1" });
        expectFinalized(fixture, { graphId: "g-done", nodeId: "sub", attemptId: "sub#1" });
        expectFinalized(fixture, { graphId: "g-failed", nodeId: "sub", attemptId: "sub#1" });

        // The parent has NO terminal evidence: it keeps its effects visible and
        // its reservation held, and carries the exact command that stopped it.
        expectUnsettled(
          fixture,
          { graphId: "g-root", nodeId: "eng", attemptId: "eng#1" },
          command,
        );

        // The platform was asked for every child execution and NEVER confirmed
        // it (the script answers requested/unsupported only).
        for (const entry of [
          { graphId: "g-eng", executionId: lead.sessionId, attemptId: "lead#1" },
          { graphId: "g-done", executionId: done.sessionId, attemptId: "sub#1" },
          { graphId: "g-failed", executionId: failed.sessionId, attemptId: "sub#1" },
        ]) {
          expect(
            fixture.asked.some(asked =>
              asked.graphId === entry.graphId &&
              asked.attemptId === entry.attemptId &&
              asked.executionId === entry.executionId &&
              asked.answer === answer),
          ).toBe(true);
        }
        expect(fixture.asked.every(asked => asked.answer === answer)).toBe(true);
        // Every cancel row the delivery wrote is terminal `failed` (children)
        // or still `started` (the parent) — NEVER `done`, because the platform
        // never confirmed anything.
        const store = GraphStore.openFile(fixture.storeRoot);
        try {
          const cancelRows = store.all(
            "SELECT effect_id, status FROM " + GRAPH_STORE_TABLES.pendingEffects +
              " WHERE kind = 'cancel' AND graph_id IN ('g-root', 'g-eng', 'g-done', 'g-failed')",
          );
          expect(cancelRows).toHaveLength(4);
          for (const row of cancelRows) {
            expect(String(row["status"])).not.toBe("done");
            expect(["failed", "started"]).toContain(String(row["status"]));
          }
        } finally {
          store.close();
        }
      } finally {
        fixture.close();
      }
    },
  );

  it("leaves a child without terminal evidence unsettled while closing its evidenced sibling", async () => {
    const fixture = createFixture("unsupported");
    try {
      await declareGraph(fixture, oneNodeGraph("g-root", "eng", "engineer", BUDGET), "session-root");
      const eng = dispatchOf(fixture, "g-root");
      await declareGraph(
        fixture,
        oneNodeGraph("g-eng", "lead", "engineer--lead", BUDGET),
        eng.sessionId,
      );
      const lead = dispatchOf(fixture, "g-eng");
      await declareGraph(
        fixture,
        oneNodeGraph("g-ready", "sub", "engineer--lead--leaf", BUDGET),
        lead.sessionId,
      );
      await declareGraph(
        fixture,
        oneNodeGraph("g-blind", "sub", "engineer--lead--leaf", BUDGET),
        lead.sessionId,
      );
      const ready = dispatchOf(fixture, "g-ready");
      const blind = dispatchOf(fixture, "g-blind");
      expect(blind.sessionId).not.toBe(ready.sessionId);

      cacheTerminalObservation(fixture, lead, "completed");
      cacheTerminalObservation(fixture, ready, "completed");
      // g-blind deliberately has NO terminal observation.

      const stopped = await control(fixture, {
        graph_id: "g-root",
        command: "cancel",
        reason: "stop the parent",
      });
      expect(stopped["kind"]).toBe("applied");

      // The child attempt and the evidenced sibling close; the blind sibling
      // stays visible as unsettled work (never rounded into confirmed/cancelled).
      expectFinalized(fixture, { graphId: "g-eng", nodeId: "lead", attemptId: "lead#1" });
      expectFinalized(fixture, { graphId: "g-ready", nodeId: "sub", attemptId: "sub#1" });
      expectUnsettled(
        fixture,
        { graphId: "g-blind", nodeId: "sub", attemptId: "sub#1" },
        "cancel",
      );
      expectUnsettled(
        fixture,
        { graphId: "g-root", nodeId: "eng", attemptId: "eng#1" },
        "cancel",
      );

      // The blind attempt WAS asked and answered `unsupported`; its effects
      // remain started, never failed/done.
      expect(
        fixture.asked.some(asked =>
          asked.graphId === "g-blind" &&
          asked.attemptId === "sub#1" &&
          asked.executionId === blind.sessionId &&
          asked.answer === "unsupported"),
      ).toBe(true);
      const blindRows = readGraphRows(fixture, "g-blind", "sub#1");
      expect(Object.values(blindRows.statuses)).not.toContain("done");
      expect(Object.values(blindRows.statuses)).not.toContain("failed");
    } finally {
      fixture.close();
    }
  });

  it("keeps the sibling and parent results when finalizing one cascaded child throws", async () => {
    const fixture = createFixture("requested");
    try {
      await declareGraph(fixture, oneNodeGraph("g-root", "eng", "engineer", BUDGET), "session-root");
      const eng = dispatchOf(fixture, "g-root");
      await declareGraph(
        fixture,
        oneNodeGraph("g-eng", "lead", "engineer--lead", BUDGET),
        eng.sessionId,
      );
      const lead = dispatchOf(fixture, "g-eng");
      await declareGraph(
        fixture,
        oneNodeGraph("g-broken", "sub", "engineer--lead--leaf", BUDGET),
        lead.sessionId,
      );
      await declareGraph(
        fixture,
        oneNodeGraph("g-ok", "sub", "engineer--lead--leaf", BUDGET),
        lead.sessionId,
      );
      const broken = dispatchOf(fixture, "g-broken");
      const ok = dispatchOf(fixture, "g-ok");
      cacheTerminalObservation(fixture, lead, "completed");
      cacheTerminalObservation(fixture, broken, "completed");
      cacheTerminalObservation(fixture, ok, "completed");

      const finalized: string[] = [];
      const original = fixture.host.finalizeStoppedAttempts.bind(fixture.host);
      const spy = vi
        .spyOn(fixture.host, "finalizeStoppedAttempts")
        .mockImplementation(async (graphId: string) => {
          finalized.push(graphId);
          if (graphId === "g-broken") {
            throw new Error("test: finalize exploded for this child");
          }
          await original(graphId);
        });

      // The control answer must still be applied, not rejected, even though one
      // child's finalize fails inside the cascade.
      const stopped = await control(fixture, {
        graph_id: "g-root",
        command: "cancel",
        reason: "stop the parent",
      });
      expect(stopped["kind"]).toBe("applied");
      expect(spy).toHaveBeenCalled();

      // The cascade reached and finalized the grandchildren before their parent
      // child, and the parent lasts; every child is attempted exactly once.
      expect(new Set(finalized)).toEqual(new Set(["g-broken", "g-ok", "g-eng", "g-root"]));
      expect(finalized).toHaveLength(4);
      expect(finalized.indexOf("g-broken")).toBeLessThan(finalized.indexOf("g-eng"));
      expect(finalized.indexOf("g-ok")).toBeLessThan(finalized.indexOf("g-eng"));
      expect(finalized.indexOf("g-eng")).toBeLessThan(finalized.indexOf("g-root"));

      // The throwing child is the ONLY one left unsettled; its sibling, its
      // parent child, and the root's delivery results were not discarded.
      expectUnsettled(
        fixture,
        { graphId: "g-broken", nodeId: "sub", attemptId: "sub#1" },
        "cancel",
      );
      expectFinalized(fixture, { graphId: "g-ok", nodeId: "sub", attemptId: "sub#1" });
      expectFinalized(fixture, { graphId: "g-eng", nodeId: "lead", attemptId: "lead#1" });
      expectUnsettled(
        fixture,
        { graphId: "g-root", nodeId: "eng", attemptId: "eng#1" },
        "cancel",
      );

      // The platform was still asked for the throwing child (delivery precedes
      // finalization), and no completion was fabricated for it.
      expect(
        fixture.asked.some(asked =>
          asked.graphId === "g-broken" &&
          asked.attemptId === "sub#1" &&
          asked.executionId === broken.sessionId),
      ).toBe(true);
      expect(
        fixture.asked.some(asked =>
          asked.graphId === "g-ok" &&
          asked.attemptId === "sub#1" &&
          asked.executionId === ok.sessionId),
      ).toBe(true);
      const brokenRows = readGraphRows(fixture, "g-broken", "sub#1");
      expect(brokenRows.statuses["dispatch:sub#1"]).toBe("started");
      expect(brokenRows.statuses["cancel:sub#1"]).toBe("started");

      // The failure was only the injected error boundary: the evidence is
      // sufficient, so the ordinary finalize closes it once allowed to run.
      spy.mockRestore();
      await fixture.host.finalizeStoppedAttempts("g-broken");
      expectFinalized(fixture, { graphId: "g-broken", nodeId: "sub", attemptId: "sub#1" });
    } finally {
      fixture.close();
    }
  });
});
