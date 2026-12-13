/**
 * Unit coverage for the extracted dsh run settlement registry
 * (`src/platform/adapters/dsh/execution/dispatch-settlement-registry.ts`).
 *
 * The adapter-level surface stays covered in `dispatch-round.test.ts` and `dispatch-outcome.test.ts`; these tests
 * pin the registry's settlement, listener, timeout, cancellation, pruning and
 * session-chain semantics directly.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  DshRunSettlementRegistry,
} from "../../../../../src/platform/adapters/dsh/execution/dispatch-settlement-registry.ts";
import type { DshSubagentResult, DshSubagentRun } from "../../../../../src/platform/adapters/dsh/roles/agent-registrar.ts";
import { removeTempTree } from "../../../../helpers/temp-dirs.ts";

class FakeRun implements DshSubagentRun {
  readonly id: string;
  disposeCalls = 0;
  dispose: () => Promise<void> = async () => {
    this.disposeCalls++;
  };
  result: Promise<DshSubagentResult>;
  private resolveResult!: (value: DshSubagentResult) => void;
  private rejectResult!: (reason: unknown) => void;

  constructor(id: string) {
    this.id = id;
    this.result = new Promise<DshSubagentResult>((resolve, reject) => {
      this.resolveResult = resolve;
      this.rejectResult = reject;
    });
  }

  resolveWith(result: DshSubagentResult): void {
    this.resolveResult(result);
  }

  rejectWith(reason: unknown): void {
    this.rejectResult(reason);
  }
}

let tmpDir: string;
let warnings: unknown[][];
let registry: DshRunSettlementRegistry;

function makeRegistry(maxRetainedTasks = 10, maxChildParentEntries = 10): DshRunSettlementRegistry {
  return new DshRunSettlementRegistry({
    directory: tmpDir,
    log: {
      warn: (...args: unknown[]) => warnings.push(args),
      debug: () => {},
    },
    maxRetainedTasks,
    maxChildParentEntries,
  });
}

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), "rolebox-dsh-registry-"));
  warnings = [];
  registry = makeRegistry();
});

afterEach(() => {
  removeTempTree(tmpDir);
});

function register(run: FakeRun, parentSessionId = "parent-1", timeoutMs?: number) {
  return registry.registerStartedRun({
    run,
    agent: "worker",
    prompt: "Do the work.",
    description: "round",
    parentSessionId,
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
  });
}

describe("dsh run settlement registry", () => {
  it("settles a completed run, materializes output and fires one-time listeners", async () => {
    const run = new FakeRun("run-1");
    const task = register(run, "parent-1");
    expect(task.status).toBe("running");
    const fired: Array<[string, string]> = [];
    registry.onTaskTerminated("run-1", (id, status) => fired.push([id, status]));

    run.resolveWith({ stopReason: "completed", output: [{ type: "text", text: "hello" }] });

    await expect(registry.getRoundResult("run-1")).resolves.toEqual({ text: "hello", hadError: false });
    expect(task.status).toBe("completed");
    expect(task.completedAt).toBeInstanceOf(Date);
    expect(task.terminatingSignal).toBeDefined();
    expect(fired).toEqual([["run-1", "completed"]]);
    expect(run.disposeCalls).toBe(1);
    expect(registry.getTask("run-1")).toBe(task);
    expect(registry.resolveSessionChain("run-1")).toEqual(["run-1", "parent-1"]);
    await expect(registry.getTaskStatus("run-1")).resolves.toBe("completed");
  });

  it("implements the listen-after-terminate microtask guard and listener removal", async () => {
    const run = new FakeRun("run-2");
    register(run);
    run.resolveWith({ stopReason: "completed", output: [] });
    await vi.waitFor(() => expect(registry.getTask("run-2")?.status).toBe("completed"));

    const immediate = vi.fn();
    registry.onTaskTerminated("run-2", immediate);
    expect(immediate).not.toHaveBeenCalled();
    await Promise.resolve();
    expect(immediate).toHaveBeenCalledExactlyOnceWith("run-2", "completed");

    const run3 = new FakeRun("run-3");
    register(run3);
    const removed = vi.fn();
    registry.onTaskTerminated("run-3", removed);
    registry.removeTaskTerminatedListener("run-3", removed);
    await registry.cancelTask("run-3");
    expect(removed).not.toHaveBeenCalled();
  });

  it("settles rejected results as errors and contains hostile run disposal", async () => {
    const rejected = new FakeRun("run-rejected");
    const rejectedTask = register(rejected);
    rejected.rejectWith(new Error("provider failed"));
    await vi.waitFor(() => expect(rejectedTask.status).toBe("error"));
    expect(rejectedTask.status).toBe("error");
    expect(rejectedTask.error).toBe("provider failed");
    await expect(registry.getRoundResult("run-rejected")).resolves.toEqual({
      text: "",
      hadError: true,
      errorReason: "provider failed",
    });

    const hostile = new FakeRun("run-hostile");
    hostile.dispose = () => {
      throw new Error("dispose failed");
    };
    const hostileTask = register(hostile);
    hostile.resolveWith({ stopReason: "completed", output: [{ type: "text", text: "ok" }] });
    await vi.waitFor(async () => {
      await expect(registry.getTaskStatus("run-hostile")).resolves.toBe("completed");
    });
    expect(hostileTask.status).toBe("completed");
    // The task reaches its terminal state and the disposer failure stays contained.
    expect(warnings).toContainEqual([
      "dsh subagent run dispose failed",
      expect.objectContaining({ id: "run-hostile" }),
    ]);
  });

  it("force-settles a run as timeout when its timer fires", async () => {
    vi.useFakeTimers();
    try {
      const run = new FakeRun("run-timeout");
      const task = register(run, "parent-1", 10);
      const fired = vi.fn();
      registry.onTaskTerminated("run-timeout", fired);
      expect(task.status).toBe("running");
      await vi.advanceTimersByTimeAsync(10);
      expect(task.status).toBe("timeout");
      expect(task.error).toContain("exceeded its 10ms timeout");
      expect(run.disposeCalls).toBe(1);
      expect(fired).toHaveBeenCalledExactlyOnceWith("run-timeout", "timeout");
    } finally {
      vi.useRealTimers();
    }
  });

  it("cancels running tasks exactly once and reports unknown tasks", async () => {
    const run = new FakeRun("run-cancel");
    const task = register(run);
    await expect(registry.cancelTask("run-cancel")).resolves.toBe(true);
    expect(task.status).toBe("cancelled");
    expect(task.error).toBe("dsh subagent run cancelled");
    expect(run.disposeCalls).toBe(1);
    await expect(registry.cancelTask("run-cancel")).resolves.toBe(false);
    await expect(registry.cancelTask("missing")).resolves.toBe(false);
    await expect(registry.getTaskStatus("missing")).resolves.toBeUndefined();
    await expect(registry.getRoundResult("missing")).resolves.toEqual({
      text: "",
      hadError: true,
      errorReason: "unknown worker task",
    });
  });

  it("prunes completed tasks beyond maxRetainedTasks and bounds child-parent entries", async () => {
    const bounded = makeRegistry(1, 1);
    const first = new FakeRun("first");
    bounded.registerStartedRun({
      run: first, agent: "worker", prompt: "one", description: "one", parentSessionId: "parent-1",
    });
    first.resolveWith({ stopReason: "completed", output: [] });
    await vi.waitFor(() => expect(bounded.getTask("first")?.status).toBe("completed"));
    const second = new FakeRun("second");
    bounded.registerStartedRun({
      run: second, agent: "worker", prompt: "two", description: "two", parentSessionId: "parent-2",
    });
    expect(bounded.getTask("first")).toBeUndefined();
    expect(bounded.getTask("second")?.status).toBe("running");
    // The child→parent index is bounded independently.
    const third = new FakeRun("third");
    bounded.registerStartedRun({
      run: third, agent: "worker", prompt: "three", description: "three", parentSessionId: "parent-3",
    });
    expect(bounded.resolveSessionChain("second")).toEqual(["second"]);
    expect(bounded.resolveSessionChain("third")).toEqual(["third", "parent-3"]);
  });

  it("stops walking a malformed cycle in the parent chain", () => {
    register(new FakeRun("a"), "b");
    register(new FakeRun("b"), "a");
    expect(registry.resolveSessionChain("a")).toEqual(["a", "b"]);
    expect(registry.resolveSessionChain("untracked")).toEqual(["untracked"]);
  });
});
