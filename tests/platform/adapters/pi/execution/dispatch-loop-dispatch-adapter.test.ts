/**
 * Pi DispatchAdapter — injectNote, dispatch round, cancel, result and status.
 *
 * Split from the former dispatch-loop-full suite so each dispatch/loop scenario
 * is a focused file; assertions and client wiring are unchanged.
 *
 * @module
 */
import { describe, it, expect, vi } from "vitest";

import { PiNotificationSessionClient } from "../../../../../src/platform/adapters/pi/session/notification-session.ts";
import { DispatchAdapter } from "../../../../../src/loop/dispatch-adapter.ts";
import {
  createMockInner,
  createMockLogger,
  createMockPi,
} from "../../../../helpers/pi-mocks.ts";

describe("PI Dispatch — DispatchAdapter", () => {
  // ── B.1: injectNote forwards fromLoop:true, noReply:true through the client ─

  it("DispatchAdapter.injectNote prompts the Pi notification client silently with fromLoop:true and noReply:true", async () => {
    const inner = createMockInner();
    const pi = createMockPi().pi;
    const log = createMockLogger();
    const client = new PiNotificationSessionClient(inner as any, pi as any, log);
    const adapter = new DispatchAdapter({} as any, client, "/tmp/test");

    await adapter.injectNote(
      "origin-1",
      "[loop-progress] loop started: 3 rounds, inherit mode]",
    );

    expect(pi.sendMessage).toHaveBeenCalledWith(
      {
        customType: "rolebox-inject",
        content: "[loop-progress] loop started: 3 rounds, inherit mode]",
        display: true,
        details: { source: "rolebox-dispatch" },
      },
      { triggerTurn: false, deliverAs: "followUp" },
    );
  });

  // ── B.2: DispatchAdapter.dispatchRound launches background task ─────────

  it("DispatchAdapter.dispatchRound launches a background task via dispatchManager", async () => {
    const dispatchManager = {
      launch: vi.fn(async (_input: any, _ctx: any) => ({
        id: "task-dispatch-1",
        sessionId: "ses-dispatch-1",
      })),
    } as any;
    const client = {
      prompt: vi.fn(async () => ({ id: "x" })),
      messages: vi.fn(async () => []),
    } as any;

    const adapter = new DispatchAdapter(dispatchManager, client, "/tmp/test");

    const result = await adapter.dispatchRound({
      originSessionId: "origin-1",
      agent: "test-agent",
      prompt: "Execute task",
      description: "Round 1/3",
      timeoutMs: 30000,
    });

    expect(result.workerTaskId).toBe("task-dispatch-1");
    expect(result.workerSessionId).toBe("ses-dispatch-1");
    expect(dispatchManager.launch).toHaveBeenCalledTimes(1);

    const launchCall = (dispatchManager.launch as ReturnType<typeof vi.fn<(...args: any[]) => any>>).mock.calls[0];
    expect(launchCall[0].subagent).toBe("test-agent");
    expect(launchCall[0].prompt).toBe("Execute task");
    expect(launchCall[0].run_in_background).toBe(true);
    expect(launchCall[0].noParentInherit).toBe(true);
    expect(launchCall[0].timeout_ms).toBe(30000);
  });

  // ── B.3: DispatchAdapter.getRoundResult maps dispatch result ────────────

  it("DispatchAdapter.getRoundResult returns text, hadError, errorReason", async () => {
    const dispatchManager = {
      getResult: vi.fn(async (_taskId: string) => ({
        kind: "ok",
        text: "Round output here",
        error: undefined,
      })),
    } as any;
    const client = {
      messages: vi.fn(async () => []),
    } as any;
    const adapter = new DispatchAdapter(dispatchManager, client, "/tmp/test");

    const result = await adapter.getRoundResult("task-1");
    expect(result.text).toBe("Round output here");
    expect(result.hadError).toBe(false);
    expect(result.errorReason).toBeUndefined();
  });

  // ── B.4: DispatchAdapter.getRoundResult with error ──────────────────────

  it("DispatchAdapter.getRoundResult detects hadError from dispatch error", async () => {
    const dispatchManager = {
      getResult: vi.fn(async (_taskId: string) => ({
        kind: "ok",
        text: "",
        error: "Sub-agent crashed",
      })),
    } as any;
    const client = {
      messages: vi.fn(async () => []),
    } as any;
    const adapter = new DispatchAdapter(dispatchManager, client, "/tmp/test");

    const result = await adapter.getRoundResult("task-err");
    expect(result.hadError).toBe(true);
    expect(result.errorReason).toBe("Sub-agent crashed");
  });

  // ── B.5: DispatchAdapter.cancelRound calls cancelTask ───────────────────

  it("DispatchAdapter.cancelRound calls dispatchManager.cancelTask", async () => {
    const dispatchManager = {
      cancelTask: vi.fn(async (_taskId: string) => true),
    } as any;
    const client = { messages: vi.fn(async () => []) } as any;
    const adapter = new DispatchAdapter(dispatchManager, client, "/tmp/test");

    await adapter.cancelRound("task-to-cancel");
    expect(dispatchManager.cancelTask).toHaveBeenCalledWith("task-to-cancel");
  });

  // ── B.6: DispatchAdapter.getTaskStatus returns task status ──────────────

  it("DispatchAdapter.getTaskStatus returns status from dispatchManager", async () => {
    const dispatchManager = {
      getTask: vi.fn((_taskId: string) => ({ status: "running" })),
    } as any;
    const client = { messages: vi.fn(async () => []) } as any;
    const adapter = new DispatchAdapter(dispatchManager, client, "/tmp/test");

    const status = await adapter.getTaskStatus("task-running");
    expect(status).toBe("running");
  });

  // ── B.7: DispatchAdapter.getTaskStatus returns undefined for unknown task ─

  it("DispatchAdapter.getTaskStatus returns undefined for unknown task", async () => {
    const dispatchManager = {
      getTask: vi.fn((_taskId: string) => undefined),
    } as any;
    const client = { messages: vi.fn(async () => []) } as any;
    const adapter = new DispatchAdapter(dispatchManager, client, "/tmp/test");

    const status = await adapter.getTaskStatus("nonexistent");
    expect(status).toBeUndefined();
  });
});
