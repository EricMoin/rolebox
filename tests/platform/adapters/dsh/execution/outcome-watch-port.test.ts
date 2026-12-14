/**
 * Unit coverage for the extracted dsh outcome completion watch port
 * (`src/platform/adapters/dsh/execution/outcome-watch-port.ts`).
 */

import { describe, expect, it, vi } from "vitest";
import {
  createCompletionWatchPort,
  stopCompletionWatchers,
  type DshOutcomeWatchPortDeps,
} from "../../../../../src/platform/adapters/dsh/execution/outcome-watch-port.ts";
import {
  dispatchEffectIdOf,
  dispatchIdempotencyKeyOf,
} from "../../../../../src/graph/outcome/dispatch-effects.ts";
import type { HostDerivedOutcome } from "../../../../../src/graph/host/outcome-host.ts";
import type { DshRunObservation } from "../../../../../src/platform/adapters/dsh/execution/outcome-dispatch-contracts.ts";
import type { DshSessionEventLike } from "../../../../../src/platform/adapters/dsh/session/session.ts";

const entry = {
  graphId: "graph.watch",
  nodeId: "work",
  attemptId: "work#1",
  executionId: "run-1",
  status: "running" as const,
  reason: "running",
};

const label = dispatchIdempotencyKeyOf({
  graphId: entry.graphId,
  attemptId: entry.attemptId,
  effectId: dispatchEffectIdOf(entry.attemptId),
});

function events(kind: "completed" | "error", outcomeId = "done"): DshSessionEventLike[] {
  return [
    { type: "subagent/descriptor", data: { version: 2, mode: "one-shot", label }, time: 1 },
    { type: "turn/start", data: { turn: 1 }, time: 2 },
    ...(kind === "completed"
      ? [{ type: "assistant/message", data: { message: { content: [
          { type: "text", text: `\`\`\`json\n{"outcome_id":"${outcomeId}"}\n\`\`\`` },
        ] } }, time: 3 } satisfies DshSessionEventLike]
      : []),
    { type: "turn/end", data: { reason: { kind } }, time: 4 },
  ];
}

function setup(overrides: {
  readonly subscribeExecutionEvents?: DshOutcomeWatchPortDeps["opts"]["subscribeExecutionEvents"];
  readonly readExecutionEvents?: DshOutcomeWatchPortDeps["opts"]["readExecutionEvents"];
  readonly closed?: boolean;
} = {}) {
  const warn = vi.fn();
  const terminalRuns = new Map<string, DshRunObservation>();
  const derivedOutcomes = new Map<string, HostDerivedOutcome>();
  const watchers = new Set<() => void>();
  let closed = overrides.closed ?? false;
  const watch = createCompletionWatchPort({
    opts: {
      subscribeExecutionEvents: overrides.subscribeExecutionEvents,
      readExecutionEvents: overrides.readExecutionEvents,
    },
    log: { warn },
    isClosed: () => closed,
    terminalRuns,
    derivedOutcomes,
    watchers,
    maxRetainedExecutions: 10,
  });
  return {
    watch,
    warn,
    terminalRuns,
    derivedOutcomes,
    watchers,
    closeSynchronously: () => {
      closed = true;
    },
  };
}

describe("dsh outcome watch port", () => {
  it("answers unsupported without a subscription seam or after close", () => {
    const noSub = setup();
    expect(noSub.watch(entry, () => {})).toBe("unsupported");
    const closed = setup({ subscribeExecutionEvents: () => () => {} });
    closed.closeSynchronously();
    expect(closed.watch(entry, () => {})).toBe("unsupported");
  });

  it("records a completed announcement, keeps its reading and stops itself once", () => {
    let listener: ((events: readonly DshSessionEventLike[]) => void) | undefined;
    const stop = vi.fn();
    const ended = vi.fn();
    const fixture = setup({
      subscribeExecutionEvents: (_id, next) => {
        listener = next;
        return stop;
      },
    });

    expect(fixture.watch(entry, ended)).toBe("watching");
    expect(fixture.watchers.has(stop)).toBe(true);
    listener?.(events("completed", "done"));

    expect(fixture.terminalRuns.get("run-1")).toEqual({ stopReason: "completed" });
    expect(fixture.derivedOutcomes.get("run-1")).toMatchObject({
      kind: "declared",
      outcomeId: "done",
    });
    expect(stop).toHaveBeenCalledTimes(1);
    expect(ended).toHaveBeenCalledTimes(1);
    expect(fixture.watchers.size).toBe(0);

    // Late announcements after the end are ignored (and do not re-fire callbacks).
    listener?.(events("completed", "later"));
    expect(ended).toHaveBeenCalledTimes(1);
    expect(fixture.derivedOutcomes.get("run-1")).toMatchObject({ outcomeId: "done" });
  });

  it("records failed announcements without a reading", () => {
    let listener: ((events: readonly DshSessionEventLike[]) => void) | undefined;
    const ended = vi.fn();
    const fixture = setup({
      subscribeExecutionEvents: (_id, next) => {
        listener = next;
        return () => {};
      },
    });
    fixture.watch(entry, ended);
    listener?.(events("error"));
    expect(fixture.terminalRuns.get("run-1")).toEqual({ failure: "dsh execution ended: error" });
    expect(fixture.derivedOutcomes.has("run-1")).toBe(false);
    expect(ended).toHaveBeenCalledTimes(1);
  });

  it("contains hostile or unreadable events, leaving the watcher armed for a later announcement", () => {
    let listener: ((events: readonly DshSessionEventLike[]) => void) | undefined;
    const ended = vi.fn();
    const fixture = setup({
      subscribeExecutionEvents: (_id, next) => {
        listener = next;
        return () => {};
      },
    });
    fixture.watch(entry, ended);
    expect(() => listener?.(null as never)).not.toThrow();
    expect(() => listener?.([null, { type: 7 }] as unknown as DshSessionEventLike[])).not.toThrow();
    expect(fixture.terminalRuns.has("run-1")).toBe(false);
    expect(fixture.watchers.size).toBe(1);
    expect(ended).not.toHaveBeenCalled();

    listener?.(events("completed"));
    expect(fixture.terminalRuns.get("run-1")).toEqual({ stopReason: "completed" });
    expect(ended).toHaveBeenCalledTimes(1);
  });

  it("contains stop and end-callback failures inside the platform callback", () => {
    let listener: ((events: readonly DshSessionEventLike[]) => void) | undefined;
    const fixture = setup({
      subscribeExecutionEvents: (_id, next) => {
        listener = next;
        return () => {
          throw new Error("stop failed");
        };
      },
    });
    const ended = vi.fn(() => {
      throw new Error("onEnded failed");
    });
    expect(fixture.watch(entry, ended)).toBe("watching");
    expect(() => listener?.(events("completed"))).not.toThrow();
    expect(ended).toHaveBeenCalledTimes(1);
    expect(fixture.warn).toHaveBeenCalledWith(
      "dsh outcome dispatch: stopping a completion watcher failed",
      expect.objectContaining({ executionId: "run-1" }),
    );
    expect(fixture.warn).toHaveBeenCalledWith(
      "dsh outcome dispatch: completion watch end callback failed",
      expect.objectContaining({ executionId: "run-1" }),
    );
    expect(fixture.terminalRuns.get("run-1")).toEqual({ stopReason: "completed" });
  });

  it("handles a synchronous end delivered before the unsubscribe function is returned", () => {
    const stop = vi.fn();
    const ended = vi.fn();
    const fixture = setup({
      subscribeExecutionEvents: (_id, next) => {
        next(events("completed"));
        return stop;
      },
    });
    expect(fixture.watch(entry, ended)).toBe("watching");
    expect(ended).toHaveBeenCalledTimes(1);
    expect(stop).toHaveBeenCalledTimes(1);
    expect(fixture.watchers.size).toBe(0);
  });

  it("reconciles an end that arrived before the watch was armed", async () => {
    const stop = vi.fn();
    const ended = vi.fn();
    const fixture = setup({
      subscribeExecutionEvents: () => stop,
      readExecutionEvents: async () => events("completed", "done"),
    });
    expect(fixture.watch(entry, ended)).toBe("watching");
    await vi.waitFor(() => expect(ended).toHaveBeenCalledTimes(1));
    expect(fixture.terminalRuns.get("run-1")).toEqual({ stopReason: "completed" });
    expect(fixture.derivedOutcomes.get("run-1")).toMatchObject({
      kind: "declared",
      outcomeId: "done",
    });
    expect(stop).toHaveBeenCalledTimes(1);
    expect(fixture.watchers.size).toBe(0);
  });

  it("keeps the watch armed when the reconcile read fails", async () => {
    let listener: ((events: readonly DshSessionEventLike[]) => void) | undefined;
    const ended = vi.fn();
    const fixture = setup({
      subscribeExecutionEvents: (_id, next) => {
        listener = next;
        return () => {};
      },
      readExecutionEvents: async () => {
        throw new Error("unreadable");
      },
    });
    expect(fixture.watch(entry, ended)).toBe("watching");
    await vi.waitFor(() => expect(fixture.warn).toHaveBeenCalledWith(
      "dsh outcome dispatch: reading execution events while arming the watch failed",
      expect.objectContaining({ executionId: "run-1", error: "unreadable" }),
    ));
    expect(fixture.watchers.size).toBe(1);
    listener?.(events("completed"));
    expect(ended).toHaveBeenCalledTimes(1);
  });

  it("stops immediately and answers unsupported when close races subscription setup", () => {
    const stop = vi.fn();
    const fixture = setup({
      subscribeExecutionEvents: () => {
        fixture.closeSynchronously();
        return stop;
      },
    });
    expect(fixture.watch(entry, () => {})).toBe("unsupported");
    expect(stop).toHaveBeenCalledTimes(1);
    expect(fixture.watchers.size).toBe(0);
  });

  it("stops every watcher on close and contains individual stop failures", () => {
    const stopped: string[] = [];
    const warn = vi.fn();
    const watchers = new Set<() => void>();
    watchers.add(() => {
      stopped.push("w1");
      throw new Error("stop failed");
    });
    watchers.add(() => {
      stopped.push("w2");
    });
    expect(() => stopCompletionWatchers(watchers, { warn })).not.toThrow();
    expect(stopped).toEqual(["w1", "w2"]);
    expect(watchers.size).toBe(0);
    expect(warn).toHaveBeenCalledWith(
      "dsh outcome dispatch: stopping a completion watcher failed",
      expect.objectContaining({ error: "stop failed" }),
    );
  });
});
