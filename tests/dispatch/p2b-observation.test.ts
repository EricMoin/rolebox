import { describe, expect, it } from "vitest";
import { DispatchManager } from "../../src/dispatch/core/manager.ts";
import {
  countObservedToolCalls,
  recordObservedTranscript,
} from "../../src/dispatch/core/task-observation.ts";
import { createDispatchStatusTool } from "../../src/dispatch/query/task-status.ts";
import type { CanonicalToolContext } from "../../src/platform/ports/tool-factory.ts";
import type { SessionMessageSnapshot } from "../../src/dispatch/types.ts";
import type { ISessionClient } from "../../src/platform/ports/session-client.ts";
import { useDispatchTestHarness } from "../helpers/dispatch.ts";
import { createMockClient, parentContext } from "./helpers.ts";

const harness = useDispatchTestHarness({ prefix: "p2b-observation-" });

function makeManager(client: ISessionClient): DispatchManager {
  return harness.newManager(client, { taskTtlMs: 60_000 } as never);
}

function makeContext(dir: string, sessionID: string): CanonicalToolContext {
  return {
    sessionID,
    messageID: "m",
    agent: "parent-agent",
    directory: dir,
    worktree: dir,
    abort: new AbortController().signal,
    metadata: () => {},
    ask: async () => {},
  };
}

function message(
  role: string,
  parts: Array<{ type: string; id?: string; callID?: string; text?: string; state?: unknown }>,
): SessionMessageSnapshot {
  return {
    info: { role, id: `${role}-${Math.random()}` },
    parts: parts as SessionMessageSnapshot["parts"],
  };
}

const transcript: SessionMessageSnapshot[] = [
  message("user", [{ type: "text", text: "run tools" }]),
  message("assistant", [
    { type: "tool", id: "p1", callID: "call-1", state: { status: "completed" } },
    { type: "tool", id: "p2", callID: "call-2", state: { status: "running" } },
    { type: "text", text: "working" },
  ]),
  message("assistant", [
    { type: "tool", id: "p3", callID: "call-3", state: { status: "completed" } },
    { type: "text", text: "almost done" },
  ]),
];

describe("P2-26 dispatch observation fields", () => {
  it("counts distinct tool calls on assistant messages and scopes by continuation boundary", () => {
    expect(countObservedToolCalls(transcript)).toBe(3);
    // Duplicate snapshots of the same call (same callID) count once.
    expect(countObservedToolCalls([
      message("assistant", [{ type: "tool", id: "a", callID: "same" }]),
      message("assistant", [{ type: "tool", id: "b", callID: "same" }]),
    ])).toBe(1);
    // Non-assistant tool-like parts are ignored.
    expect(countObservedToolCalls([
      message("user", [{ type: "tool", id: "u", callID: "user-call" }]),
    ])).toBe(0);

    const task = {
      id: "bg_obs",
      sessionId: "ses_obs",
      parentSessionId: "parent",
      parentAgent: "parent-agent",
      depth: 0,
      status: "running" as const,
      agent: "helper",
      prompt: "work",
      startedAt: new Date(),
      progress: { lastUpdate: new Date(), toolCalls: 0 },
      messageCountAtStart: 2,
      priority: 0,
    };
    const eventState = {
      lastMessageCount: 0,
      lastProgressUpdate: Date.now(),
      hasProducedOutput: false,
      messageCountAtStart: 2,
      lastEventAt: Date.now(),
      consecutiveFetchFailures: 0,
    };
    recordObservedTranscript(task, eventState, transcript);
    expect(task.progress.toolCalls).toBe(1);
    expect(eventState.lastMessageCount).toBe(3);
  });

  it("updates toolCalls/lastMessageCount from transcript checks and renders them in dispatch_status", async () => {
    const client = createMockClient({
      sessionMessages: () => Promise.resolve(transcript),
    });
    const manager = makeManager(client);
    const task = await manager.launch(
      { subagent: "helper", prompt: "work", run_in_background: true },
      parentContext(),
    );

    expect(task.progress.toolCalls).toBe(0);
    expect(manager.getEventState().get(task.id)?.lastMessageCount).toBe(0);

    await manager.handleSessionStatus(task.sessionId, "idle");
    expect(task.progress.toolCalls).toBe(3);
    expect(manager.getEventState().get(task.id)?.lastMessageCount).toBe(3);

    const dir = harness.tempStoreDir("p2b-observation-tool-");
    const tool = createDispatchStatusTool(manager);
    const ctx = makeContext(dir, parentContext().sessionID);
    const summary = String(await tool.execute({} as never, ctx));
    expect(summary).toContain("| Calls |");
    expect(summary).toContain("| 3 |");
    const detail = String(await tool.execute({ task_id: task.id } as never, ctx));
    expect(detail).toContain("**Tool Calls**: 3");
    expect(detail).toContain("**Last Message Count**: 3");
  });

  it("refreshes observations during watchdog evaluation even while the task stays running", async () => {
    const client = createMockClient({
      sessionMessages: () => Promise.resolve(transcript),
      sessionStatus: () => Promise.resolve({ type: "busy" }),
    });
    const manager = makeManager(client);
    const task = await manager.launch(
      { subagent: "helper", prompt: "work", run_in_background: true },
      parentContext(),
    );

    await (manager as unknown as {
      evaluateAndComplete: (id: string, trigger: "watchdog-reconcile") => Promise<void>;
    }).evaluateAndComplete(task.id, "watchdog-reconcile");

    expect(task.status).toBe("running");
    expect(task.progress.toolCalls).toBe(3);
    expect(manager.getEventState().get(task.id)?.lastMessageCount).toBe(3);
  });
});
