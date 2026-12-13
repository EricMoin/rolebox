import { describe, expect, it, vi } from "vitest";
import { createCancelExecutionPort } from "../../../../../src/platform/adapters/dsh/execution/outcome-cancel-port.ts";
import type { DshOutcomeDeliveryOptions } from "../../../../../src/platform/adapters/dsh/execution/outcome-dispatch.ts";
import type { DshLiveRun } from "../../../../../src/platform/adapters/dsh/execution/outcome-dispatch-contracts.ts";
import type { OutcomeExecutionCancelProbe } from "../../../../../src/graph/outcome/cancel.ts";

function probe(overrides: Partial<OutcomeExecutionCancelProbe> = {}): OutcomeExecutionCancelProbe {
  return {
    effect: { graphId: "g", attemptId: "a1", effectId: "dispatch:a1" },
    nodeId: "n1",
    execution: { executionId: "run-1" },
    invocation: { sessionId: "parent-session" },
    reason: "stop",
    ...overrides,
  } as unknown as OutcomeExecutionCancelProbe;
}

function port(options: {
  liveRuns?: Map<string, DshLiveRun>;
  subagents?: { interrupt?: (id: string, authority: unknown) => void };
  parentResolver?: (sessionId: string) => unknown;
  cancelConfirmTimeoutMs?: number;
}) {
  const warnings: unknown[][] = [];
  return {
    warnings,
    port: createCancelExecutionPort({
      opts: {
        subagents: options.subagents ?? {},
        parentResolver: options.parentResolver,
        cancelConfirmTimeoutMs: options.cancelConfirmTimeoutMs,
      } as unknown as Pick<DshOutcomeDeliveryOptions, "subagents" | "parentResolver" | "cancelConfirmTimeoutMs">,
      liveRuns: options.liveRuns ?? new Map(),
      log: { warn: (...args: unknown[]) => warnings.push(args) },
    }),
  };
}

describe("dsh outcome cancel port", () => {
  it("answers unsupported when no execution id is named", async () => {
    const { port: cancelPort } = port({});
    const answer = await cancelPort.cancel(probe({ execution: undefined }));
    expect(answer.kind).toBe("unsupported");
    expect(answer.reason).toContain("nothing to cancel");
    expect(Object.isFrozen(answer)).toBe(true);
  });

  it("confirms a live run only when its own result reports aborted", async () => {
    const dispose = vi.fn(async () => {});
    const controller = new AbortController();
    const liveRuns = new Map<string, DshLiveRun>([["run-1", {
      controller,
      run: { id: "run-1", dispose } as never,
      observed: Promise.resolve({ stopReason: "aborted" }),
    }]]);
    const { port: cancelPort } = port({ liveRuns });
    const answer = await cancelPort.cancel(probe());
    expect(answer.kind).toBe("confirmed");
    expect(answer.reason).toContain("stopReason 'aborted'");
    expect(controller.signal.aborted).toBe(true);
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it("answers requested when the live run does not confirm within the bound", async () => {
    vi.useFakeTimers();
    try {
      const controller = new AbortController();
      const liveRuns = new Map<string, DshLiveRun>([["run-1", {
        controller,
        run: { id: "run-1", dispose: vi.fn(async () => { throw new Error("dispose failed"); }) } as never,
        observed: new Promise(() => {}),
      }]]);
      const { port: cancelPort, warnings } = port({ liveRuns, cancelConfirmTimeoutMs: 5 });
      let settled = false;
      const pending = cancelPort.cancel(probe()).then((answer) => {
        settled = true;
        return answer;
      });
      // Flush the dispose rejection microtask so the confirmation timer is armed.
      await vi.advanceTimersByTimeAsync(0);
      expect(vi.getTimerCount()).toBe(1);
      await vi.advanceTimersByTimeAsync(4);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      const answer = await pending;
      expect(answer.kind).toBe("requested");
      expect(answer.reason).toContain("CONFIRMED NOTHING");
      expect(answer.reason).toContain("within 5 ms");
      expect(answer.reason).toContain("failed");
      expect(warnings).toHaveLength(1);
      expect(warnings[0]?.[0]).toBe("dsh outcome cancel: disposing the run failed");
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("issues interrupt for a foreign run only with a live declaring ancestor", async () => {
    const interrupt = vi.fn();
    const { port: cancelPort } = port({
      subagents: { interrupt },
      parentResolver: (sessionId) => `agent:${sessionId}`,
    });
    const answer = await cancelPort.cancel(probe());
    expect(answer.kind).toBe("requested");
    expect(interrupt).toHaveBeenCalledWith("run-1", {
      kind: "ancestor",
      agent: "agent:parent-session",
    });

    const missingParent = await port({ subagents: { interrupt } }).port.cancel(probe());
    expect(missingParent.kind).toBe("unsupported");
    expect(missingParent.reason).toContain("owning parent agent is not available");
    expect(interrupt).toHaveBeenCalledTimes(1);
  });

  it("answers unsupported when interrupt is absent, throws, or no execution handle exists", async () => {
    const absent = await port({}).port.cancel(probe());
    expect(absent.kind).toBe("unsupported");
    expect(absent.reason).toContain("no SubagentRuntime.interrupt");

    const throwing = await port({
      subagents: {
        interrupt: () => {
          throw new Error("denied");
        },
      },
      parentResolver: () => ({ id: "p" }),
    }).port.cancel(probe());
    expect(throwing.kind).toBe("unsupported");
    expect(throwing.reason).toContain("threw");
    expect(throwing.reason).toContain("denied");
    expect(Object.isFrozen(throwing)).toBe(true);
  });
});
