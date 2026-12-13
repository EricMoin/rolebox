/**
 * Pi Loop — LoopCoordinator state machine and recovery scenarios.
 *
 * Split from the former dispatch-loop-full suite so each loop scenario is a
 * focused file; assertions and the mocked IDispatchAdapter contract are
 * unchanged.
 *
 * @module
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";

import { LoopCoordinator } from "../../../../../src/loop/coordinator.ts";
import { LOOP_STATE_SCHEMA_VERSION } from "../../../../../src/loop/constants.ts";
import type { LoopState } from "../../../../../src/loop/types.ts";
import {
  createMockDispatchAdapter,
  waitForLoopCondition,
  waitForPhase,
  type MockDispatchAdapter,
} from "./dispatch-loop-fixture.ts";

// ════════════════════════════════════════════════════════════════════════════
//  Section C: LoopCoordinator — state machine, phase transitions, cancel
// ════════════════════════════════════════════════════════════════════════════

describe("PI Loop — LoopCoordinator State Machine", () => {
  let adapter: MockDispatchAdapter;
  let coordinator: LoopCoordinator;

  beforeEach(() => {
    adapter = createMockDispatchAdapter();
    coordinator = new LoopCoordinator(adapter, { delayMs: 0 });
  });

  afterEach(() => {
    coordinator.dispose();
  });

  // ── C.1: register creates loop in activating, self-kickoff → awaiting_worker ──

  it("register creates loop with activating phase and self-kickoffs to awaiting_worker", async () => {
    coordinator.register({
      originSessionId: "origin-c1",
      agent: "test-agent",
      prompt: "Do the task",
      mode: "inherit",
      iterations: 3,
    });

    // Phase should transition: activating → dispatching → awaiting_worker
    // (driven by _kickoffFromActivating on microtask), then inject the started note.
    const loopAfterKickoff = await waitForLoopCondition(
      coordinator,
      "origin-c1",
      (state) =>
        state.phase === "awaiting_worker" &&
        adapter.injectNoteCalls.some((call) => call.text.includes("loop started")),
      "awaiting_worker with loop-started note",
    );
    expect(loopAfterKickoff.phase).toBe("awaiting_worker");

    const loop = coordinator.getLoopState("origin-c1")!;
    expect(loop.agent).toBe("test-agent");
    expect(loop.total).toBe(3);
    expect(loop.current).toBe(1);
    expect(loop.mode).toBe("inherit");
    expect(loop.cancelRequested).toBe(false);
    expect(loop.schemaVersion).toBe(LOOP_STATE_SCHEMA_VERSION);
    expect(loop.activeWorkerTaskId).toBeDefined();
    expect(loop.rounds).toHaveLength(1);
    expect(loop.rounds![0].status).toBe("running");

    // Dispatch adapter was called exactly once for the first round
    expect(adapter.dispatchRoundCalls).toHaveLength(1);
    expect(adapter.dispatchRoundCalls[0].agent).toBe("test-agent");
    expect(adapter.dispatchRoundCalls[0].description).toBe("Loop round 1/3");

    // injectNote for loop-started marker
    // LOOP_PROGRESS_MARKER is "[loop-progress" (no trailing "]"); the "]" comes
    // from the string literal appended to the marker.
    const startedNotes = adapter.injectNoteCalls.filter(
      (c) => c.text.includes("loop started"),
    );
    expect(startedNotes).toHaveLength(1);
  });

  // ── C.2: Full 2-round loop — complete phase transitions ─────────────────

  it("completes a 2-round loop with correct phase transitions and progress markers", async () => {
    coordinator.register({
      originSessionId: "origin-c2",
      agent: "loop-agent",
      prompt: "Process item",
      mode: "inherit",
      iterations: 2,
    });

    // Wait for kickoff to complete → round 1 awaiting_worker
    await waitForPhase(coordinator, "origin-c2", "awaiting_worker");

    let loop = coordinator.getLoopState("origin-c2")!;
    expect(loop.phase).toBe("awaiting_worker");
    expect(loop.current).toBe(1);

    // ── Complete round 1 ──
    const taskId1 = loop.activeWorkerTaskId!;
    adapter._triggerWorkerCompleted(taskId1, "completed");

    // onWorkerCompleted runs async via fire-and-forget (no await in callback).
    // Wait for the full push-chain: getRoundResult → injectNote → _advanceFromSummarizing
    // → handleSummary (current++, phase=dispatching) → dispatchRound (phase=awaiting_worker)
    await waitForLoopCondition(
      coordinator,
      "origin-c2",
      (state) => state.phase === "awaiting_worker" && state.current === 2,
      "round 2 awaiting_worker",
    );

    loop = coordinator.getLoopState("origin-c2")!;
    expect(loop.current).toBe(2);
    expect(loop.phase).toBe("awaiting_worker");
    expect(loop.rounds).toHaveLength(2);
    expect(loop.rounds![0].status).toBe("completed");
    expect(loop.rounds![0].completedAt).toBeDefined();
    expect(loop.rounds![1].status).toBe("running");

    // injectNote for round-1 progress marker
    const round1Notes = adapter.injectNoteCalls.filter(
      (c) => c.text.includes("round 1/2"),
    );
    expect(round1Notes).toHaveLength(1);

    // ── Complete round 2 (final) ──
    const taskId2 = loop.activeWorkerTaskId!;
    adapter._triggerWorkerCompleted(taskId2, "completed");

    // Round 2 completes → summarizing → finalizing → complete
    await waitForPhase(coordinator, "origin-c2", "complete");

    loop = coordinator.getLoopState("origin-c2")!;
    expect(loop.phase).toBe("complete");
    expect(loop.current).toBe(3); // incremented past total
    expect(loop.rounds).toHaveLength(2);
    expect(loop.rounds![1].status).toBe("completed");

    // Final note with loop complete marker
    const finalNotes = adapter.injectNoteCalls.filter(
      (c) => c.text.includes("loop complete]"),
    );
    expect(finalNotes).toHaveLength(1);
  });

  // ── C.3: Loop state transitions through real phase names ────────────────

  it("loop state transitions through activating → dispatching → awaiting_worker → summarizing → complete", async () => {
    coordinator.register({
      originSessionId: "origin-c3",
      agent: "phase-agent",
      prompt: "Run phase test",
      mode: "fresh",
      iterations: 1,
    });

    // After kickoff, should be awaiting_worker via dispatching
    let phase = await waitForPhase(coordinator, "origin-c3", "awaiting_worker");
    expect(phase).toBe("awaiting_worker");

    let loop = coordinator.getLoopState("origin-c3")!;

    // Complete the single round
    adapter._triggerWorkerCompleted(loop.activeWorkerTaskId!, "completed");

    // Should transition: awaiting_worker → summarizing → finalizing → complete
    phase = await waitForPhase(coordinator, "origin-c3", "complete");
    expect(phase).toBe("complete");

    loop = coordinator.getLoopState("origin-c3")!;
    expect(loop.current).toBe(2); // 1 → 2 (past total of 1)
    expect(loop.phase).toBe("complete");
  });

  // ── C.5: cancelNow cancels loop and active round ────────────────────────

  it("cancelNow cancels an active loop and its worker round", async () => {
    coordinator.register({
      originSessionId: "origin-c5",
      agent: "cancel-agent",
      prompt: "Work to cancel",
      mode: "inherit",
      iterations: 5,
    });

    // Wait for round 1 to be dispatched
    await waitForPhase(coordinator, "origin-c5", "awaiting_worker");

    let loop = coordinator.getLoopState("origin-c5")!;
    expect(loop.phase).toBe("awaiting_worker");

    // ── Cancel the loop ──
    await coordinator.cancelNow("origin-c5");

    loop = coordinator.getLoopState("origin-c5")!;
    expect(loop.phase).toBe("cancelled");
    expect(loop.cancelRequested).toBe(true);

    // cancelRound should have been called for the active worker
    expect(adapter.cancelRoundCalls.length).toBeGreaterThanOrEqual(1);

    // Final cancel note injected
    const cancelNotes = adapter.injectNoteCalls.filter(
      (c) => c.text.includes("loop cancelled]"),
    );
    expect(cancelNotes).toHaveLength(1);
  });

  // ── C.6: requestCancel sets cancelRequested flag ────────────────────────

  it("requestCancel sets cancelRequested flag without immediate cancellation", () => {
    coordinator.register({
      originSessionId: "origin-c6",
      agent: "req-cancel-agent",
      prompt: "p",
      mode: "inherit",
      iterations: 3,
    });

    coordinator.requestCancel("origin-c6");

    const loop = coordinator.getLoopState("origin-c6")!;
    expect(loop.cancelRequested).toBe(true);
    // Should NOT be in a terminal phase yet — requestCancel is non-blocking
    expect(["activating", "dispatching", "awaiting_worker"]).toContain(loop.phase);
  });

  // ── C.7: Mixed terminal/non-terminal loop listing ───────────────────────

  it("getNonTerminalLoops filters terminal loops while getAllLoopStates keeps them", async () => {
    coordinator.register({
      originSessionId: "origin-c7-terminal",
      agent: "t",
      prompt: "terminal loop",
      mode: "inherit",
      iterations: 1,
    });
    coordinator.register({
      originSessionId: "origin-c7-active",
      agent: "t",
      prompt: "active loop",
      mode: "inherit",
      iterations: 3,
    });

    await waitForPhase(coordinator, "origin-c7-terminal", "awaiting_worker");
    await waitForPhase(coordinator, "origin-c7-active", "awaiting_worker");

    const terminalLoop = coordinator.getLoopState("origin-c7-terminal")!;
    adapter._triggerWorkerCompleted(terminalLoop.activeWorkerTaskId!, "completed");
    await waitForPhase(coordinator, "origin-c7-terminal", "complete");

    const nonTerminal = coordinator.getNonTerminalLoops();
    expect(nonTerminal.map((loop) => loop.originSessionId)).toEqual(["origin-c7-active"]);
    expect(nonTerminal[0].phase).toBe("awaiting_worker");

    const allLoops = coordinator.getAllLoopStates();
    expect([...allLoops.keys()].sort()).toEqual(["origin-c7-active", "origin-c7-terminal"]);
    expect(allLoops.get("origin-c7-terminal")!.phase).toBe("complete");
    expect(allLoops.get("origin-c7-active")!.phase).toBe("awaiting_worker");
  });

  // ── C.9: shouldCancelOnUserMessage detects stop-loop signal ─────────────

  it("shouldCancelOnUserMessage detects [rolebox:stop-loop] in awaiting_worker phase", async () => {
    coordinator.register({
      originSessionId: "origin-c9",
      agent: "t",
      prompt: "p",
      mode: "inherit",
      iterations: 5,
    });

    await waitForPhase(coordinator, "origin-c9", "awaiting_worker");

    const shouldCancel = coordinator.shouldCancelOnUserMessage(
      "origin-c9",
      "[rolebox:stop-loop]",
    );
    expect(shouldCancel).toBe(true);

    const loop = coordinator.getLoopState("origin-c9")!;
    expect(loop.cancelRequested).toBe(true);
  });
});


describe("PI Loop — LoopCoordinator Recovery", () => {
  // ── D.5: recovery — restoreState + reSubscribeListeners ─────────────────

  it("restoreState + reSubscribeListeners recovers awaiting_worker loop", async () => {
    const adapter = createMockDispatchAdapter();
    const coordinator = new LoopCoordinator(adapter, { delayMs: 0 });

    // Simulate a persisted loop in awaiting_worker phase
    const now = Date.now();
    const recoveredState: LoopState = {
      originSessionId: "origin-recover",
      agent: "recover-agent",
      basePrompt: "Recover me",
      mode: "inherit",
      total: 1,
      current: 1,
      phase: "awaiting_worker",
      activeWorkerTaskId: "task-recover-1",
      activeWorkerSessionId: "ses-recover-1",
      cancelRequested: false,
      startedAt: now,
      updatedAt: now,
      roundStartedAt: now,
      rounds: [
        {
          round: 1,
          workerTaskId: "task-recover-1",
          workerSessionId: "ses-recover-1",
          startedAt: now,
          status: "running",
        },
      ],
      schemaVersion: LOOP_STATE_SCHEMA_VERSION,
    };

    try {
      // Set task status to completed — worker finished while coordinator was down
      adapter._nextTaskStatus = "completed";

      coordinator.restoreState(recoveredState);

      // Verify state is restored
      const restored = coordinator.getLoopState("origin-recover")!;
      expect(restored.phase).toBe("awaiting_worker");
      expect(restored.activeWorkerTaskId).toBe("task-recover-1");

      // reSubscribeListeners awaits the completion push-chain to terminal phase
      await coordinator.reSubscribeListeners();

      const finalLoop = coordinator.getLoopState("origin-recover")!;
      expect(finalLoop.phase).toBe("complete");

      // injectNote should have been called (progress + complete markers)
      const progressNotes = adapter.injectNoteCalls.filter(
        (c) => c.text.includes("[loop-progress"),
      );
      expect(progressNotes.length).toBeGreaterThanOrEqual(1);
    } finally {
      coordinator.dispose();
    }
  });
});
