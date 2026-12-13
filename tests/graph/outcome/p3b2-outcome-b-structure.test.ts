/**
 * Phase 3B2 outcome structure (second node) — equivalence coverage:
 *   - OutcomeDispatchRecovery exposes only its runtime-facing method surface;
 *     implementation steps are private and exercised through launch/reconcile;
 *   - the four closed-envelope readers share one envelope discipline while
 *     keeping their issue codes, issue order and diagnostics;
 *   - runtime-resume report builders accept one object input and every report
 *     array is a frozen copy (covered beside in runtime-resume.test.ts).
 */
import { describe, expect, expectTypeOf, it } from "vitest";

import type { OutcomeDispatchRecovery } from "../../../src/graph/outcome/runtime-recovery.ts";
import { readHostDerivedCompletionFact } from "../../../src/graph/outcome/host-derived.ts";
import { readNaturalCompletionDelivery } from "../../../src/graph/outcome/natural-completion.ts";
import { readOutcomeProposal } from "../../../src/graph/outcome/proposal.ts";
import { readHostCompletionFact } from "../../../src/graph/outcome/runtime-readings.ts";

type Issue = { readonly code: string; readonly path?: string; readonly message: string };

function issuesOf(reading: { kind: string; issues?: readonly Issue[] }): readonly Issue[] {
  if (reading.kind !== "malformed") throw new Error(`expected malformed, got ${reading.kind}`);
  return reading.issues ?? [];
}

describe("P3B2 OutcomeDispatchRecovery method surface", () => {
  it("keeps only the runtime-facing methods public", () => {
    expectTypeOf<keyof OutcomeDispatchRecovery>().toEqualTypeOf<
      | "dispatchCapabilityRefusal"
      | "launch"
      | "reconcile"
      | "unsettledEffectReading"
      | "requestOf"
      | "dispatchPayloadOf"
      | "dispatchTargetOf"
      | "dispatchRequestOf"
    >();
  });
});

describe("P3B2 closed-envelope reader equivalence", () => {
  const readers = [
    { name: "proposal", read: readOutcomeProposal, code: "malformed-proposal", subject: "proposal" },
    {
      name: "natural completion",
      read: readNaturalCompletionDelivery,
      code: "malformed-natural-delivery",
      subject: "natural-completion delivery",
    },
    {
      name: "host completion",
      read: readHostCompletionFact,
      code: "malformed-host-completion",
      subject: "host-completion delivery",
    },
    {
      name: "host-derived completion",
      read: readHostDerivedCompletionFact,
      code: "malformed-host-derived-completion",
      subject: "host-derived completion",
    },
  ] as const;

  it.each(readers)("refuses a non-record root with one root issue ($name)", ({ read, code }) => {
    for (const value of [null, [], "done", 7]) {
      const issues = issuesOf(read(value));
      expect(issues).toHaveLength(1);
      expect(issues[0]?.code).toBe(code);
      expect(issues[0]?.path).toBe("$");
    }
  });

  it.each(readers)("contains a throwing property read as one root issue ($name)", ({ read, code, subject }) => {
    const hostile = {};
    Object.defineProperty(hostile, "nodeId", {
      enumerable: true,
      get() {
        throw new Error("hostile accessor");
      },
    });
    const issues = issuesOf(read(hostile));
    expect(issues).toEqual([
      {
        code,
        path: "$",
        message: `the ${subject} could not be read (hostile accessor)`,
      },
    ]);
  });

  it("orders unknown-key issues before declared-field issues", () => {
    expect(issuesOf(readOutcomeProposal({
      extraB: 1,
      nodeId: "",
      outcomeId: 7,
      credential: "",
      evidenceRefs: ["ok", 2],
      extraA: 3,
    })).map((issue) => issue.path)).toEqual([
      "$.extraB",
      "$.extraA",
      "$.nodeId",
      "$.outcomeId",
      "$.credential",
      "$.evidenceRefs[1]",
    ]);

    expect(issuesOf(readNaturalCompletionDelivery({
      extraB: 1,
      nodeId: "",
      attemptId: "",
      credential: "",
      extraA: 2,
    })).map((issue) => issue.path)).toEqual([
      "$.extraB",
      "$.extraA",
      "$.nodeId",
      "$.attemptId",
      "$.credential",
    ]);

    expect(issuesOf(readHostCompletionFact({
      extraB: 1,
      nodeId: "",
      attemptId: "",
      executionId: "",
      extraA: 2,
    })).map((issue) => issue.path)).toEqual([
      "$.extraB",
      "$.extraA",
      "$.nodeId",
      "$.attemptId",
      "$.executionId",
    ]);

    expect(issuesOf(readHostDerivedCompletionFact({
      extraB: 1,
      nodeId: "",
      attemptId: "",
      executionId: "",
      outcomeId: "",
      evidenceRefs: ["ok", 2],
      derivation: { eventIndex: -1, turnIndex: "x", extra: 1 },
      extraA: 2,
    })).map((issue) => issue.path)).toEqual([
      "$.extraB",
      "$.extraA",
      "$.nodeId",
      "$.attemptId",
      "$.executionId",
      "$.outcomeId",
      "$.evidenceRefs[1]",
      "$.derivation.extra",
      "$.derivation.eventIndex",
      "$.derivation.turnIndex",
    ]);
  });

  it("refuses every unknown key by name, even when all known fields are valid", () => {
    const proposal = issuesOf(readOutcomeProposal({
      nodeId: "work", outcomeId: "done", credential: "c", extra: 1,
    }));
    expect(proposal.map((issue) => issue.path)).toEqual(["$.extra"]);

    const natural = issuesOf(readNaturalCompletionDelivery({
      nodeId: "work", attemptId: "work#1", outcomeId: "done",
    }));
    expect(natural.map((issue) => issue.path)).toEqual(["$.outcomeId"]);

    const hostCompletion = issuesOf(readHostCompletionFact({
      nodeId: "work", attemptId: "work#1", executionId: "exec-1", credential: "c",
    }));
    expect(hostCompletion.map((issue) => issue.path)).toEqual(["$.credential"]);

    const derived = issuesOf(readHostDerivedCompletionFact({
      nodeId: "work",
      attemptId: "work#1",
      executionId: "exec-1",
      outcomeId: "done",
      credential: "c",
    }));
    expect(derived.map((issue) => issue.path)).toEqual(["$.credential"]);
  });

  it("reads every field exactly once across getter-backed records", () => {
    function getterRecord(values: Record<string, unknown>): {
      record: Record<string, unknown>;
      counts: Record<string, number>;
    } {
      const counts: Record<string, number> = {};
      const record: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(values)) {
        Object.defineProperty(record, key, {
          enumerable: true,
          get() {
            counts[key] = (counts[key] ?? 0) + 1;
            return value;
          },
        });
      }
      return { record, counts };
    }

    const proposal = getterRecord({
      nodeId: "work", outcomeId: "done", credential: "c",
      evidenceRefs: ["a"], data: { kept: true },
    });
    expect(readOutcomeProposal(proposal.record).kind).toBe("ok");
    expect(proposal.counts).toEqual({
      nodeId: 1, outcomeId: 1, credential: 1, evidenceRefs: 1, data: 1,
    });

    const natural = getterRecord({ nodeId: "work", attemptId: "work#1", credential: "c" });
    expect(readNaturalCompletionDelivery(natural.record).kind).toBe("ok");
    expect(natural.counts).toEqual({ nodeId: 1, attemptId: 1, credential: 1 });

    const host = getterRecord({ nodeId: "work", attemptId: "work#1", executionId: "exec-1" });
    expect(readHostCompletionFact(host.record).kind).toBe("ok");
    expect(host.counts).toEqual({ nodeId: 1, attemptId: 1, executionId: 1 });

    const derived = getterRecord({
      nodeId: "work",
      attemptId: "work#1",
      executionId: "exec-1",
      outcomeId: "done",
      evidenceRefs: ["a"],
      derivation: { eventIndex: 1, turnIndex: 0 },
      data: { ok: true },
    });
    expect(readHostDerivedCompletionFact(derived.record).kind).toBe("ok");
    expect(derived.counts).toEqual({
      nodeId: 1,
      attemptId: 1,
      executionId: 1,
      outcomeId: 1,
      evidenceRefs: 1,
      derivation: 1,
      data: 1,
    });
  });

  it("keeps the frozen-value and open-data boundaries of each reader", () => {
    const proposal = readOutcomeProposal({
      nodeId: "work", outcomeId: "done", evidenceRefs: ["a", "b"], data: { kept: true },
    });
    expect(proposal.kind).toBe("ok");
    if (proposal.kind === "ok") {
      expect(proposal.proposal.evidenceRefs).toEqual(["a", "b"]);
      expect(proposal.proposal.data).toEqual({ kept: true });
      expect("credential" in proposal.proposal).toBe(false);
    }

    const natural = readNaturalCompletionDelivery({ nodeId: "work", attemptId: "work#1" });
    expect(natural.kind).toBe("ok");
    if (natural.kind === "ok") {
      expect(Object.isFrozen(natural.delivery)).toBe(true);
      expect("credential" in natural.delivery).toBe(false);
    }

    const host = readHostCompletionFact({ nodeId: "work", attemptId: "work#1", executionId: "exec-1" });
    expect(host.kind).toBe("ok");
    if (host.kind === "ok") {
      expect(Object.isFrozen(host.fact)).toBe(true);
      expect(host.fact).toEqual({ nodeId: "work", attemptId: "work#1", executionId: "exec-1" });
    }

    const derived = readHostDerivedCompletionFact({
      nodeId: "work",
      attemptId: "work#1",
      executionId: "exec-1",
      outcomeId: "done",
      data: { deep: [1, 2, 3] },
      evidenceRefs: ["a"],
      derivation: { eventIndex: 2, turnIndex: 1 },
    });
    expect(derived.kind).toBe("ok");
    if (derived.kind === "ok") {
      expect(Object.isFrozen(derived.fact)).toBe(true);
      expect(Object.isFrozen(derived.fact.evidenceRefs)).toBe(true);
      expect(Object.isFrozen(derived.fact.derivation)).toBe(true);
      expect(derived.fact.data).toEqual({ deep: [1, 2, 3] });
    }
  });
});
