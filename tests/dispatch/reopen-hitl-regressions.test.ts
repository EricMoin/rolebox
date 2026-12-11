import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DispatchManager } from "../../src/dispatch/core/manager.ts";
import { sessionSignalLedger } from "../../src/signal/session-signal-ledger.ts";
import type { Message } from "../../src/session/types.ts";
import { createMockClient, makeIdleStatus, makeMessage, parentContext } from "./helpers.ts";

const dirs: string[] = [];
const managers: DispatchManager[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const manager of managers.splice(0)) {
    try { await manager.dispose(); } catch { /* already disposed */ }
  }
  sessionSignalLedger.resetAll();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeManager(client: ReturnType<typeof createMockClient>): DispatchManager {
  const dir = mkdtempSync(join(tmpdir(), "dispatch-regression-"));
  dirs.push(dir);
  const manager = new DispatchManager(client, { taskTtlMs: 60_000 });
  manager.setStoreDirectory(dir);
  managers.push(manager);
  return manager;
}

async function waitFor(condition: () => boolean, timeoutMs = 1000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("timed out waiting for condition");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

interface RecordedPrompt {
  id: string;
  body: {
    noReply?: boolean;
    parts?: Array<{ text?: string }>;
  };
}

function recordPrompts(): { prompts: RecordedPrompt[]; override: (call: any) => Promise<{ id: string }> } {
  const prompts: RecordedPrompt[] = [];
  return {
    prompts,
    override: (call: any) => {
      prompts.push({ id: call?.path?.id ?? "", body: call?.body ?? {} });
      return Promise.resolve({ id: `prompt-${prompts.length}` });
    },
  };
}

describe("reopen notification dedup (RS-01)", () => {
  it("sends a second completion reminder after reopen and drops the stale outbox entry", async () => {
    let messages: Message[] = [makeMessage("assistant", "first answer")];
    const recorded = recordPrompts();
    const client = createMockClient({
      sessionMessages: () => Promise.resolve(messages),
      sessionPromptAsync: recorded.override,
    });
    const manager = makeManager(client);
    const internals = manager as any;

    const task = await manager.launch(
      { subagent: "helper", prompt: "work", run_in_background: true },
      parentContext(),
    );
    await manager.handleTaskCompleted(task.id);

    const finalNotices = () => recorded.prompts.filter(
      (p) => p.id === "parent-session-1"
        && p.body.noReply === false
        && (p.body.parts?.[0]?.text ?? "").includes("[ALL BACKGROUND TASKS COMPLETE]"),
    );
    await waitFor(() => manager.hasFinalNotificationBeenSent(task.id) && finalNotices().length === 1);
    // Completion #1 leaves its outbox entry queued until the sweeper tick.
    expect(internals.notifyOutbox.has(task.id)).toBe(true);

    const reopened = await manager.reopenForContinuation(
      task.id,
      { subagent: "helper", prompt: "continue", run_in_background: true },
      parentContext(),
    );
    expect(reopened.status).toBe("running");
    expect(manager.hasFinalNotificationBeenSent(task.id)).toBe(false);
    expect(internals.notifyOutbox.has(task.id)).toBe(false);

    messages = [...messages, makeMessage("assistant", "second answer")];
    await manager.handleTaskCompleted(task.id);
    await waitFor(() => manager.hasFinalNotificationBeenSent(task.id) && finalNotices().length === 2);

    const notices = finalNotices();
    expect(notices).toHaveLength(2);
    expect(notices[1]!.body.parts?.[0]?.text).toContain("<system-reminder>");
    expect(notices[1]!.body.parts?.[0]?.text).toContain("second answer");
  });
});

describe("HITL pause/approve/reject lifecycle (RS-02/RS-03)", () => {
  function makeHitlFixture() {
    let messages: Message[] = [makeMessage("assistant", "approval needed")];
    const recorded = recordPrompts();
    const client = createMockClient({
      sessionMessages: () => Promise.resolve(messages),
      sessionStatus: () => Promise.resolve(makeIdleStatus()),
      sessionPromptAsync: recorded.override,
    });
    const manager = makeManager(client);
    return {
      manager,
      recorded,
      setMessages(next: Message[]) { messages = next; },
      getMessages() { return messages; },
    };
  }

  it("emits no terminal event at pause and exactly one at approve", async () => {
    const fixture = makeHitlFixture();
    const task = await fixture.manager.launch(
      { subagent: "helper", prompt: "work", run_in_background: true },
      parentContext(),
    );
    const events: Array<[string, string]> = [];
    // Register before the pause as a loop/graph consumer does to prove the
    // pause keeps the listener and does not consume it.
    fixture.manager.onTaskTerminated(task.id, (id: string, status: string) => {
      events.push([id, status]);
    });
    sessionSignalLedger.record(task.sessionId, "need_approval", { reason: "deploy" });
    const pausedAt = fixture.recorded.prompts.length;
    await (fixture.manager as any).evaluateAndComplete(task.id, "watchdog-reconcile");
    expect(task.status).toBe("awaiting_approval");
    expect(events).toEqual([]);
    expect((fixture.manager as any).taskTerminatedListeners.get(task.id)?.size).toBe(1);
    expect(sessionSignalLedger.getHitlSignal(task.sessionId)?.type).toBe("need_approval");
    expect(fixture.recorded.prompts.slice(pausedAt).some((p) =>
      (p.body.parts?.[0]?.text ?? "").includes("[HITL APPROVAL REQUIRED]"),
    )).toBe(true);

    expect(await fixture.manager.approveTask(task.id)).toBe(true);
    expect(task.status).toBe("completed");
    expect(events).toEqual([[task.id, "completed"]]);
    expect((fixture.manager as any).taskTerminatedListeners.has(task.id)).toBe(false);
    expect(sessionSignalLedger.getHitlSignal(task.sessionId)).toBeNull();
    // A second resolve is a no-op and never re-fires the terminal event.
    expect(await fixture.manager.approveTask(task.id)).toBe(false);
    expect(events).toHaveLength(1);
  });

  it("emits exactly one terminal event at reject with error status", async () => {
    const fixture = makeHitlFixture();
    const task = await fixture.manager.launch(
      { subagent: "helper", prompt: "work", run_in_background: true },
      parentContext(),
    );
    const events: Array<[string, string]> = [];
    fixture.manager.onTaskTerminated(task.id, (id: string, status: string) => {
      events.push([id, status]);
    });
    sessionSignalLedger.record(task.sessionId, "need_approval", { reason: "deploy" });
    await (fixture.manager as any).evaluateAndComplete(task.id, "watchdog-reconcile");
    expect(task.status).toBe("awaiting_approval");
    expect(events).toEqual([]);

    expect(await fixture.manager.rejectTask(task.id, "denied")).toBe(true);
    expect(task.status).toBe("error");
    expect(task.error).toBe("denied");
    expect(events).toEqual([[task.id, "error"]]);
    expect(sessionSignalLedger.getHitlSignal(task.sessionId)).toBeNull();
    expect(await fixture.manager.rejectTask(task.id, "again")).toBe(false);
    expect(events).toHaveLength(1);
  });

  it("continuation after approve does not re-pause on the cleared HITL signal", async () => {
    const fixture = makeHitlFixture();
    const task = await fixture.manager.launch(
      { subagent: "helper", prompt: "work", run_in_background: true },
      parentContext(),
    );
    sessionSignalLedger.record(task.sessionId, "need_approval", { reason: "deploy" });
    await (fixture.manager as any).evaluateAndComplete(task.id, "watchdog-reconcile");
    expect(task.status).toBe("awaiting_approval");
    expect(await fixture.manager.approveTask(task.id)).toBe(true);
    expect(task.status).toBe("completed");
    expect(sessionSignalLedger.getHitlSignal(task.sessionId)).toBeNull();

    const reopened = await fixture.manager.reopenForContinuation(
      task.id,
      { subagent: "helper", prompt: "continue", run_in_background: true },
      parentContext(),
    );
    expect(reopened.status).toBe("running");
    fixture.setMessages([...fixture.getMessages(), makeMessage("assistant", "continued")]);
    await (fixture.manager as any).evaluateAndComplete(task.id, "watchdog-reconcile");
    expect(task.status).toBe("completed");
    expect(sessionSignalLedger.getHitlSignal(task.sessionId)).toBeNull();
  });
});
