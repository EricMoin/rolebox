import { describe, expect, it } from "vitest";
import {
  derivedOutcomeOfReading,
  directChildListing,
  isGraphWorkerChild,
  observeRunOutcome,
  settlementFromOutcome,
  unknownAnswer,
} from "../../../../../src/platform/adapters/dsh/execution/outcome-dispatch-contracts.ts";
import type {
  DshOutcomeSubagentRuntime,
  DshSubagentCatalogLike,
} from "../../../../../src/platform/adapters/dsh/execution/outcome-dispatch.ts";
import type { OutcomeDispatchRequest } from "../../../../../src/graph/outcome/dispatch-effects.ts";
import type { DshTurnDeclarationReading } from "../../../../../src/platform/adapters/dsh/execution/graph-observation.ts";

const request = {
  graphId: "g",
  attemptId: "a",
  agent: "worker",
  prompt: "do it",
} as unknown as OutcomeDispatchRequest;

describe("dsh outcome delivery contracts", () => {
  it("identifies graph worker children and projects child listings", async () => {
    expect(isGraphWorkerChild({ id: "1", mode: "one-shot" })).toBe(true);
    expect(isGraphWorkerChild({ id: "2", mode: "continuable" })).toBe(true);
    expect(isGraphWorkerChild({ id: "3", kind: "child" })).toBe(true);
    expect(isGraphWorkerChild({ id: "4", kind: "child", mode: "other" })).toBe(false);

    const direct = viOrManualDirectListing();
    expect(direct).toBeDefined();
    expect(await direct!("parent")).toEqual([{ id: "c1" }]);

    const catalog: DshSubagentCatalogLike = {
      async listDescendants(root, signal) {
        expect(root).toBe("parent");
        expect(signal).toBeUndefined();
        return [
          { kind: "child", parentId: "parent", depth: 1, id: "c1" },
          { kind: "child", parentId: "parent", depth: 2, id: "c2" },
          { kind: "diagnostic", parentId: "parent", depth: 1, id: "d1" },
          { kind: "child", parentId: "other", depth: 1, id: "o1" },
        ];
      },
    };
    const runtime = catalog as unknown as DshOutcomeSubagentRuntime;
    const listing = directChildListing(runtime);
    expect(await listing!("parent")).toEqual([
      { kind: "child", parentId: "parent", depth: 1, id: "c1" },
    ]);
    expect(directChildListing({} as DshOutcomeSubagentRuntime)).toBeUndefined();
  });

  it("projects declared/negative readings and frozen responses", () => {
    const declared: DshTurnDeclarationReading = {
      kind: "declared",
      declaration: {
        outcomeId: "done",
        data: { value: 1 },
        evidenceRefs: ["src/a.ts"],
        derivation: { eventIndex: 2, turnIndex: 1 },
      },
    } as unknown as DshTurnDeclarationReading;
    const projected = derivedOutcomeOfReading(declared);
    expect(projected).toEqual({
      kind: "declared",
      outcomeId: "done",
      data: { value: 1 },
      evidenceRefs: ["src/a.ts"],
      derivation: { eventIndex: 2, turnIndex: 1 },
    });
    expect(Object.isFrozen(projected)).toBe(true);

    const absent: DshTurnDeclarationReading = { kind: "absent", reason: "none" };
    const projectedAbsent = derivedOutcomeOfReading(absent);
    expect(projectedAbsent).toEqual({ kind: "absent", reason: "none" });
    expect(Object.isFrozen(projectedAbsent)).toBe(true);
    expect(unknownAnswer("why")).toEqual({ kind: "unknown", reason: "why" });
  });

  it("observes run outcomes and maps settlement reasons verbatim", async () => {
    const completed = await observeRunOutcome({
      id: "r1",
      result: Promise.resolve({ stopReason: "completed", output: [] }),
    } as never);
    expect(completed).toEqual({ stopReason: "completed" });
    expect(settlementFromOutcome(completed, request)).toEqual({
      kind: "completed",
      request,
    });

    const rejected = await observeRunOutcome({
      id: "r2",
      result: Promise.reject(new Error("boom")),
    } as never);
    expect(rejected).toEqual({ failure: "boom" });
    expect(settlementFromOutcome(rejected, request)).toEqual({
      kind: "failed",
      request,
      reason: "the subagent run result rejected: boom",
    });
    expect(settlementFromOutcome({ stopReason: "aborted" }, request)).toEqual({
      kind: "failed",
      request,
      reason: 'the dsh subagent run ended with stopReason "aborted"',
    });
  });
});

function viOrManualDirectListing(): DshSubagentCatalogLike["listChildren"] {
  const catalog: DshSubagentCatalogLike = {
    async listChildren(parent) {
      expect(this).toBe(catalog);
      expect(parent).toBe("parent");
      return [{ id: "c1" }] as const;
    },
  };
  return directChildListing(catalog as unknown as DshOutcomeSubagentRuntime);
}
