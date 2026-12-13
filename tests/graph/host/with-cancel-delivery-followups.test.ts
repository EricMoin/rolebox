import { describe, expect, it, vi } from "vitest";
import { withCancelDelivery } from "../../../src/graph/host/tool-binding.ts";
import type { CanonicalToolDef } from "../../../src/platform/types.ts";
import { subscribeLogRecords } from "../../../src/log/index.ts";

function appliedAnswer(command: string): string {
  return JSON.stringify({
    kind: "applied",
    graphId: "graph.a",
    runId: "graph.a@1",
    command,
    scope: "attempt",
    minted: [],
    decided: [],
    skipped: [],
    unsettledEffects: [],
    unconfirmedExecutions: [],
    expiredApprovals: [],
  });
}

function toolsReturning(answer: string): Record<string, CanonicalToolDef> {
  return {
    graph_control: {
      description: "control stub",
      args: {},
      async execute(): Promise<string> {
        return answer;
      },
    },
  };
}

const context = { sessionID: "session-1" } as never;

describe("withCancelDelivery isolates control follow-up steps", () => {
  it("still delivers cancels and continues a retry when release throws", async () => {
    const release = vi.fn(async () => { throw new Error("release failed"); });
    const deliver = vi.fn(async (graphId: string) => ({
      graphId,
      entries: Object.freeze([]),
    }));
    const continueAfter = vi.fn(async () => {});
    const tools = withCancelDelivery(toolsReturning(appliedAnswer("retry")), {
      releaseControlTerminatedAttempts: release,
      deliverCancelIntents: deliver,
      continueAfterControl: continueAfter,
    });
    const records: string[] = [];
    const unsubscribe = subscribeLogRecords((record) => {
      records.push(record.fields ? JSON.stringify(record.fields) : record.message);
    });
    try {
      const result = await tools.graph_control!.execute(
        { graph_id: "graph.a", command: "retry" },
        context,
      );
      expect(result).toBe(appliedAnswer("retry"));
      expect(release).toHaveBeenCalledWith("graph.a");
      expect(deliver).toHaveBeenCalledWith("graph.a");
      expect(continueAfter).toHaveBeenCalledWith("graph.a");
      expect(records.some((text) => text.includes("release") && text.includes("release failed"))).toBe(true);
    } finally {
      unsubscribe();
    }
  });

  it("still continues a retry when cancel delivery throws", async () => {
    const release = vi.fn(async () => {});
    const deliver = vi.fn(async () => { throw new Error("delivery failed"); });
    const continueAfter = vi.fn(async () => {});
    const tools = withCancelDelivery(toolsReturning(appliedAnswer("retry")), {
      releaseControlTerminatedAttempts: release,
      deliverCancelIntents: deliver,
      continueAfterControl: continueAfter,
    });
    const result = await tools.graph_control!.execute(
      { graph_id: "graph.a", command: "retry" },
      context,
    );
    expect(result).toBe(appliedAnswer("retry"));
    expect(release).toHaveBeenCalledTimes(1);
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(continueAfter).toHaveBeenCalledWith("graph.a");
  });

  it("never turns a throwing continuation into a failed tool result", async () => {
    const tools = withCancelDelivery(toolsReturning(appliedAnswer("retry")), {
      releaseControlTerminatedAttempts: async () => {},
      deliverCancelIntents: async (graphId) => ({ graphId, entries: Object.freeze([]) }),
      continueAfterControl: async () => { throw new Error("continue failed"); },
    });
    await expect(
      tools.graph_control!.execute({ graph_id: "graph.a", command: "retry" }, context),
    ).resolves.toBe(appliedAnswer("retry"));
  });
});
