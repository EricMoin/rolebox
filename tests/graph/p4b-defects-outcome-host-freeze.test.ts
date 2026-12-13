import { describe, expect, it, vi } from "vitest";

import { completedCancelDeliveryReport } from "../../src/graph/host/outcome-host-cancel.ts";
import type { OutcomeCancelDeliveryEntry } from "../../src/graph/host/cancel-types.ts";
import {
  reconcileRecoveredArmedAttempts,
  type RecoveryArmedAttemptContext,
  type RecoveryReportAccumulator,
} from "../../src/graph/host/outcome-host-recovery.ts";
import type {
  HostExecutionObservation,
  HostFinishedAttemptReport,
  OutcomeHostEffectRefusal,
} from "../../src/graph/host/outcome-host-types.ts";

const ENTRY: OutcomeCancelDeliveryEntry = {
  graphId: "graph-1",
  nodeId: "work",
  attemptId: "work#1",
  effectId: "cancel:work#1",
  state: "confirmed",
  reason: "platform confirmed",
};

describe("completedCancelDeliveryReport caller-array immutability (P4B defects)", () => {
  it("snapshots and freezes its own copy without freezing the caller's array", () => {
    const entries: OutcomeCancelDeliveryEntry[] = [ENTRY];

    const report = completedCancelDeliveryReport("graph-1", "run-1", entries);

    expect(report.entries).toEqual([ENTRY]);
    expect(report.entries).not.toBe(entries);
    expect(Object.isFrozen(report)).toBe(true);
    expect(Object.isFrozen(report.entries)).toBe(true);
    expect(Object.isFrozen(entries)).toBe(false);

    entries.push({ ...ENTRY, attemptId: "work#2", effectId: "cancel:work#2" });
    expect(entries).toHaveLength(2);
    expect(report.entries).toHaveLength(1);
    expect(report.entries[0]).toBe(ENTRY);

    expect(() => {
      (report.entries as OutcomeCancelDeliveryEntry[]).push(ENTRY);
    }).toThrow(TypeError);
  });

  it("copies an empty caller array for reports carrying a blocked reason", () => {
    const entries: OutcomeCancelDeliveryEntry[] = [];

    const report = completedCancelDeliveryReport("graph-1", undefined, entries, "cascade failed");

    expect(report.entries).toEqual([]);
    expect(report.entries).not.toBe(entries);
    expect(Object.isFrozen(report.entries)).toBe(true);
    expect(Object.isFrozen(entries)).toBe(false);
    expect("runId" in report).toBe(false);
    expect(report.blocked).toBe("cascade failed");
  });
});

describe("failed-execution-without-binding refusal freeze (P4B defects)", () => {
  it("records the completion-unsettled refusal as a frozen flat entry", async () => {
    const recorded: OutcomeHostEffectRefusal[] = [];
    const context = {
      bindingOf: vi.fn(() => ({ executionId: "exec-1" })),
      observe: vi.fn((): HostExecutionObservation => ({ kind: "failed", reason: "exit 1" })),
      fail: vi.fn(async () => undefined),
      settle: vi.fn(async () => ({} as HostFinishedAttemptReport)),
      recorder: {
        recordEffectRefusal(entry: OutcomeHostEffectRefusal) {
          recorded.push(entry);
        },
      } as unknown as RecoveryReportAccumulator,
    } as unknown as RecoveryArmedAttemptContext;

    const settled = await reconcileRecoveredArmedAttempts(
      "graph-1",
      [{ nodeId: "work", attemptId: "work#1" }],
      context,
    );

    expect(settled).toBe(false);
    expect(recorded).toHaveLength(1);
    const refusal = recorded[0]!;
    expect(refusal).toEqual({
      graphId: "graph-1",
      code: "completion-unsettled",
      path: "$.executionId",
      message: "The failed execution has no confirmed binding for a durable failure decision",
    });
    expect(Object.isFrozen(refusal)).toBe(true);
    expect(Object.values(refusal).every((value) => typeof value !== "object" || value === null)).toBe(true);
    expect(() => {
      (refusal as { message: string }).message = "mutated";
    }).toThrow(TypeError);
  });
});
