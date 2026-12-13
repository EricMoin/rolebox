/**
 * Unit coverage for the extracted dsh outcome query/observation/reading ports
 * (`src/platform/adapters/dsh/execution/outcome-query-port.ts`).
 */

import { describe, expect, it, vi } from "vitest";
import {
  createOutcomeQueryPorts,
  type DshOutcomeQueryPortDeps,
} from "../../../../../src/platform/adapters/dsh/execution/outcome-query-port.ts";
import {
  dispatchIdempotencyKeyOf,
  type OutcomeDispatchEffectKey,
} from "../../../../../src/graph/outcome/dispatch-effects.ts";
import type { DshRunObservation } from "../../../../../src/platform/adapters/dsh/execution/outcome-dispatch-contracts.ts";
import type { HostDerivedOutcome } from "../../../../../src/graph/host/outcome-host.ts";
import type { DshLiveRun } from "../../../../../src/platform/adapters/dsh/execution/outcome-dispatch-contracts.ts";
import type {
  DshOutcomeSubagentRuntime,
  DshSubagentChildRow,
} from "../../../../../src/platform/adapters/dsh/execution/outcome-dispatch.ts";
import type { DshSessionEventLike } from "../../../../../src/platform/adapters/dsh/session/session.ts";

const effect: OutcomeDispatchEffectKey = {
  graphId: "graph.query",
  attemptId: "work#1",
  effectId: "dispatch:work#1",
};
const label = dispatchIdempotencyKeyOf(effect);

function eventsFor(outcomeId = "done"): DshSessionEventLike[] {
  return [
    { type: "subagent/descriptor", data: { version: 2, mode: "one-shot", label }, time: 1 },
    { type: "turn/start", data: { turn: 1 }, time: 2 },
    { type: "assistant/message", data: { message: { content: [
      { type: "text", text: `\`\`\`json\n{"outcome_id":"${outcomeId}"}\n\`\`\`` },
    ] } }, time: 3 },
    { type: "turn/end", data: { reason: { kind: "completed" } }, time: 4 },
  ];
}

function createPorts(options: {
  readonly subagents?: Partial<DshOutcomeSubagentRuntime>;
  readonly readExecutionEvents?: (id: string) => Promise<readonly DshSessionEventLike[] | undefined>;
  readonly closed?: boolean;
  readonly terminalRuns?: Map<string, DshRunObservation>;
  readonly derivedOutcomes?: Map<string, HostDerivedOutcome>;
  readonly childListings?: Map<string, readonly DshSubagentChildRow[]>;
  readonly liveRuns?: Map<string, DshLiveRun>;
} = {}) {
  const warn = vi.fn();
  const childListings = options.childListings ?? new Map<string, readonly DshSubagentChildRow[]>();
  const derivedOutcomes = options.derivedOutcomes ?? new Map<string, HostDerivedOutcome>();
  const terminalRuns = options.terminalRuns ?? new Map<string, DshRunObservation>();
  const liveRuns = options.liveRuns ?? new Map<string, DshLiveRun>();
  let closed = options.closed ?? false;
  const deps: DshOutcomeQueryPortDeps = {
    opts: {
      subagents: options.subagents as DshOutcomeSubagentRuntime ?? ({} as DshOutcomeSubagentRuntime),
      readExecutionEvents: options.readExecutionEvents,
    },
    log: { warn },
    isClosed: () => closed,
    childListings,
    derivedOutcomes,
    terminalRuns,
    liveRuns,
    maxRetainedExecutions: 10,
    maxChildListings: 5,
  };
  const ports = createOutcomeQueryPorts(deps);
  return {
    ...ports,
    warn,
    childListings,
    derivedOutcomes,
    terminalRuns,
    liveRuns,
    closeSynchronously: () => {
      closed = true;
    },
  };
}

describe("dsh outcome query ports", () => {
  it("answers unknown for missing catalogs, missing declarations and unprimed parents", () => {
    const noCatalog = createPorts();
    expect(noCatalog.executionQuery.lookup({ effect, invocation: { sessionId: "p1", agent: "emperor" } }))
      .toMatchObject({ kind: "unknown", reason: expect.stringContaining("neither ctx.subagents.listChildren") });

    const listing = createPorts({ subagents: { listChildren: async () => [] } });
    expect(listing.executionQuery.lookup({ effect, invocation: undefined }))
      .toMatchObject({ kind: "unknown", reason: expect.stringContaining("declaring invocation is not recorded") });
    expect(listing.executionQuery.lookup({ effect, invocation: { sessionId: "p1", agent: "emperor" } }))
      .toMatchObject({ kind: "unknown", reason: expect.stringContaining("no child listing has been read") });
  });

  it("primes listings, correlates a matching worker child and records its terminal reading", async () => {
    const children: DshSubagentChildRow[] = [
      { id: "child-other", label: "other", mode: "one-shot" },
      { id: "child-match", label, mode: "one-shot" },
    ];
    const readExecutionEvents = vi.fn(async (id: string) => (
      id === "child-match" ? eventsFor("done") : undefined
    ));
    const ports = createPorts({
      subagents: { listChildren: async () => children },
      readExecutionEvents,
    });
    const probe = { effect, invocation: { sessionId: "p1", agent: "emperor" } };
    await ports.executionQuery.prime?.([probe]);

    expect(readExecutionEvents).toHaveBeenCalledWith("child-match");
    expect(ports.childListings.get("p1")).toEqual(children);
    expect(Object.isFrozen(ports.childListings.get("p1"))).toBe(true);
    expect(ports.derivedOutcomeOf({ executionId: "child-match" })).toMatchObject({
      kind: "declared",
      outcomeId: "done",
    });
    expect(ports.observeExecution({ executionId: "child-match" })).toEqual({ kind: "completed" });
    expect(ports.executionQuery.lookup(probe)).toEqual({
      kind: "created",
      execution: { executionId: "child-match" },
    });
  });

  it("uses listDescendants as the direct-child fallback and reports ambiguity", async () => {
    const ports = createPorts({
      subagents: {
        listDescendants: async () => [
          { kind: "child", parentId: "p1", depth: 1, id: "c1", label, mode: "one-shot" },
          { kind: "child", parentId: "p1", depth: 1, id: "c2", label, mode: "one-shot" },
          { kind: "child", parentId: "p1", depth: 2, id: "grandchild", label, mode: "one-shot" },
        ],
      },
    });
    const probe = { effect, invocation: { sessionId: "p1", agent: "emperor" } };
    await ports.executionQuery.prime?.([probe]);
    expect(ports.childListings.get("p1")?.map(child => child.id)).toEqual(["c1", "c2"]);
    expect(ports.executionQuery.lookup(probe)).toMatchObject({
      kind: "unknown",
      reason: expect.stringContaining("more than one child"),
    });
  });

  it("drops a parent's listing and warns when listing fails", async () => {
    const ports = createPorts({
      subagents: {
        listChildren: async () => {
          throw new Error("listing down");
        },
      },
    });
    const probe = { effect, invocation: { sessionId: "p1", agent: "emperor" } };
    await ports.executionQuery.prime?.([probe]);
    expect(ports.childListings.has("p1")).toBe(false);
    expect(ports.warn).toHaveBeenCalledWith(
      "dsh outcome dispatch: child listing failed",
      expect.objectContaining({ parentSessionId: "p1" }),
    );
    expect(ports.executionQuery.lookup(probe)).toMatchObject({
      kind: "unknown",
      reason: expect.stringContaining("no child listing has been read"),
    });
  });

  it("primes confirmed executions directly and clears stale readings before re-reading", async () => {
    const terminalRuns = new Map<string, DshRunObservation>([["exec-1", { stopReason: "completed" }]]);
    const derivedOutcomes = new Map<string, HostDerivedOutcome>([["exec-1", { kind: "declared", outcomeId: "stale", derivation: { eventIndex: 1, turnIndex: 1 } }]]);
    const readExecutionEvents = vi.fn(async () => undefined);
    const ports = createPorts({
      subagents: { listChildren: async () => [] },
      readExecutionEvents,
      terminalRuns,
      derivedOutcomes,
    });
    await ports.executionQuery.prime?.([{ effect, execution: { executionId: "exec-1" } } as never]);
    expect(readExecutionEvents).toHaveBeenCalledWith("exec-1");
    expect(terminalRuns.has("exec-1")).toBe(false);
    expect(derivedOutcomes.has("exec-1")).toBe(false);
  });

  it("reads observations from terminal runs, live runs or unknown", () => {
    const liveRun = {} as DshLiveRun;
    const ports = createPorts({
      terminalRuns: new Map([
        ["done", { stopReason: "completed" }],
        ["failed", { failure: "boom" }],
        ["ended", { stopReason: "aborted" }],
      ]),
      liveRuns: new Map([["live", liveRun]]),
    });
    expect(ports.observeExecution({ executionId: "done" })).toEqual({ kind: "completed" });
    expect(ports.observeExecution({ executionId: "failed" })).toEqual({ kind: "failed", reason: "boom" });
    expect(ports.observeExecution({ executionId: "ended" })).toEqual({
      kind: "failed",
      reason: "dsh execution ended: aborted",
    });
    expect(ports.observeExecution({ executionId: "live" })).toEqual({ kind: "running" });
    expect(ports.observeExecution({ executionId: "missing" })).toEqual({
      kind: "unknown",
      reason: "The dsh runtime has no durable outcome read for this execution",
    });
    expect(ports.derivedOutcomeOf({ executionId: "missing" }).kind).toBe("unavailable");
  });

  it("skips prime work once closed or when events are unreadable", async () => {
    const readExecutionEvents = vi.fn(async () => eventsFor());
    const closedPorts = createPorts({
      subagents: { listChildren: async () => [] },
      readExecutionEvents,
      closed: true,
    });
    await closedPorts.executionQuery.prime?.([{ effect, invocation: { sessionId: "p1", agent: "emperor" } }]);
    expect(readExecutionEvents).not.toHaveBeenCalled();

    const unreadable = createPorts({
      subagents: { listChildren: async () => [{ id: "child", label, mode: "one-shot" }] },
      readExecutionEvents: async () => {
        throw new Error("read failed");
      },
    });
    await unreadable.executionQuery.prime?.([{ effect, invocation: { sessionId: "p1", agent: "emperor" } }]);
    expect(unreadable.warn).toHaveBeenCalledWith(
      "dsh outcome dispatch: execution events unreadable",
      expect.objectContaining({ executionId: "child" }),
    );
    expect(unreadable.derivedOutcomeOf({ executionId: "child" }).kind).toBe("unavailable");
    expect(unreadable.terminalRuns.has("child")).toBe(false);
  });
});
