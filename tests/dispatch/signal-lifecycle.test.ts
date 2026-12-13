import { describe, expect, it } from "vitest";
import { DispatchManager } from "../../src/dispatch/core/manager.ts";
import { sessionSignalLedger } from "../../src/signal/session-signal-ledger.ts";
import { useDispatchTestHarness } from "../helpers/dispatch.ts";
import { createMockClient, parentContext } from "./helpers.ts";

const harness = useDispatchTestHarness({ prefix: "dispatch-signal-lifecycle-" });

function makeManager(): DispatchManager {
  return harness.newManager(createMockClient(), { taskTtlMs: 60_000 } as never);
}

describe("signal ledger lifecycle cleanup", () => {
  it("clears session and task-scoped signals on deletion/cleanup", async () => {
    const manager = makeManager();
    sessionSignalLedger.record("session-deleted", "answer", { ok: true });
    await manager.handleSessionDeleted("session-deleted");
    expect(sessionSignalLedger.hasSignal("session-deleted", "answer")).toBe(false);

    const task = await manager.launch(
      { subagent: "helper", prompt: "work", run_in_background: true },
      parentContext(),
    );
    sessionSignalLedger.record(task.sessionId, "answer", { ok: true });
    manager.cleanupTask(task.id);
    expect(sessionSignalLedger.hasSignal(task.sessionId, "answer")).toBe(false);
  });
});
