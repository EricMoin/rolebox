/**
 * Behaviour tests for the OutcomeHost unconfirmed-execution projection:
 * dispatch-effect filtering, payload-derived node ids and frozen entries.
 */
import { describe, expect, it, vi } from "vitest";
import { unconfirmedExecutionsOf } from "../../../src/graph/host/outcome-host-recovery.ts";
import type { PendingEffectRecord } from "../../../src/graph/ledger/types.ts";
import type { StoreEffectKey } from "../../../src/graph/store/records.ts";
import { dispatchEffectKeyOf } from "../../../src/graph/outcome/dispatch-effects.ts";

describe("unconfirmedExecutionsOf", () => {
  function target(attemptId: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      graphId: "g",
      planRevision: "rev",
      nodeId: "node-" + attemptId,
      attemptId,
      agent: "agent",
      prompt: "prompt",
      inputs: [],
      ...overrides,
    };
  }

  function effect(
    attemptId: string,
    overrides: Partial<PendingEffectRecord> = {},
  ): PendingEffectRecord {
    return {
      graphId: "g",
      effectId: "dispatch:" + attemptId,
      attemptId,
      kind: "dispatch",
      payload: target(attemptId),
      createdAt: 1,
      status: "pending",
      ...overrides,
    };
  }

  function row(state: "pending" | "creating" | "created", attemptId: string): unknown {
    return {
      graphId: "g",
      effectId: "dispatch:" + attemptId,
      attemptId,
      state,
      ownerId: "owner",
      generation: 1,
      claimedAt: 1,
      updatedAt: 2,
      ...(state === "created" ? { execution: { executionId: "exec-" + attemptId } } : {}),
    };
  }

  function scannedEffects() {
    const effects = [
      { ...effect("non-dispatch"), kind: "cancel" },
      effect("created"),
      effect("missing"),
      effect("throws"),
      effect("pending"),
      effect("creating-malformed", {
        payload: target("creating-malformed", { graphId: "other-graph" }),
        effectId: "custom-effect-id",
      }),
      effect("pending-malformed", { payload: { graphId: "g" } }),
    ];
    const reads: StoreEffectKey[] = [];
    const readExecution = vi.fn((key: StoreEffectKey) => {
      reads.push(key);
      switch (key.attemptId) {
        case "created": return row("created", "created") as never;
        case "missing": return undefined;
        case "throws": throw new Error("read failed");
        case "pending": return row("pending", "pending") as never;
        case "creating-malformed": return row("creating", "creating-malformed") as never;
        case "pending-malformed": return row("pending", "pending-malformed") as never;
        default: throw new Error("unexpected read");
      }
    });
    const unconfirmed = unconfirmedExecutionsOf({
      graphId: "g",
      planRevision: "rev",
      unsettledEffects: effects,
      readExecution,
    });
    return { reads, unconfirmed };
  }

  it("scans dispatch effects in order and skips non-dispatch kinds", () => {
    const { reads } = scannedEffects();
    expect(reads).toEqual([
      dispatchEffectKeyOf("g", "created"),
      dispatchEffectKeyOf("g", "missing"),
      dispatchEffectKeyOf("g", "throws"),
      dispatchEffectKeyOf("g", "pending"),
      dispatchEffectKeyOf("g", "creating-malformed"),
      dispatchEffectKeyOf("g", "pending-malformed"),
    ]);
  });

  it("filters settled or unreadable rows and projects payload-derived node ids", () => {
    const { unconfirmed } = scannedEffects();
    expect(unconfirmed).toEqual([
      {
        graphId: "g",
        nodeId: "node-pending",
        attemptId: "pending",
        effectId: "dispatch:pending",
        state: "pending",
      },
      {
        graphId: "g",
        attemptId: "creating-malformed",
        effectId: "custom-effect-id",
        state: "creating",
      },
      {
        graphId: "g",
        attemptId: "pending-malformed",
        effectId: "dispatch:pending-malformed",
        state: "pending",
      },
    ]);
    // The malformed payload is actually missing everything but graphId, so no
    // node is derived from the attempt id.
    expect(unconfirmed[2]!.nodeId).toBeUndefined();
  });

  it("freezes every unconfirmed execution entry", () => {
    const { unconfirmed } = scannedEffects();
    expect(unconfirmed.every((entry) => Object.isFrozen(entry))).toBe(true);
  });

  it("treats a throwing dispatch-request payload read as malformed and continues", () => {
    const throwsOnRead = new Proxy({}, {
      get(_target, property) {
        if (property === "graphId") throw new Error("payload exploded");
        return undefined;
      },
    });
    const later = effect("later");
    const readExecution = vi.fn(() => row("pending", "payload-throws") as never);
    const unconfirmed = unconfirmedExecutionsOf({
      graphId: "g",
      planRevision: "rev",
      unsettledEffects: [
        effect("payload-throws", { payload: throwsOnRead }),
        later,
      ],
      readExecution,
    });
    expect(readExecution).toHaveBeenCalledTimes(2);
    expect(unconfirmed).toHaveLength(2);
    expect(unconfirmed[0]).toMatchObject({
      graphId: "g",
      attemptId: "payload-throws",
      effectId: "dispatch:payload-throws",
      state: "pending",
    });
    expect(unconfirmed[0]!.nodeId).toBeUndefined();
    expect(unconfirmed[1]).toMatchObject({ attemptId: "later", nodeId: "node-later" });
  });
});
