import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DispatchManager } from "../../src/dispatch/core/manager.ts";
import { sessionSignalLedger } from "../../src/signal/session-signal-ledger.ts";
import { createMockClient, parentContext } from "./helpers.ts";

const dirs: string[] = [];
const managers: DispatchManager[] = [];
afterEach(async () => {
  for (const manager of managers.splice(0)) {
    try { await manager.dispose(); } catch {}
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeManager(): DispatchManager {
  const dir = mkdtempSync(join(tmpdir(), "dispatch-signal-lifecycle-"));
  dirs.push(dir);
  const manager = new DispatchManager(createMockClient(), { taskTtlMs: 60_000 } as never);
  manager.setStoreDirectory(dir);
  managers.push(manager);
  return manager;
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
