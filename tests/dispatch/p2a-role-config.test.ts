import { describe, expect, it, vi } from "vitest";
import { DispatchManager } from "../../src/dispatch/core/manager.ts";
import { DEFAULT_CONFIG, type DispatchManagerConfig } from "../../src/dispatch/config.ts";
import { buildRoleConfigs } from "../../src/dispatch/factory.ts";
import { RoleMode } from "../../src/constants.ts";
import type { ResolvedRole } from "../../src/types.ts";
import { useDispatchTestHarness } from "../helpers/dispatch.ts";
import { createMockClient, parentContext } from "./helpers.ts";

const harness = useDispatchTestHarness({ prefix: "p2a-role-config-" });

function makeManager(
  client: ReturnType<typeof createMockClient>,
  roleConfig: Partial<DispatchManagerConfig>,
  baseConfig: Partial<DispatchManagerConfig> = {},
): DispatchManager {
  const roleConfigs = new Map<string, DispatchManagerConfig>([
    ["root-role", { ...DEFAULT_CONFIG, ...roleConfig }],
  ]);
  const subagentRoleKey = new Map<string, string>([
    ["helper", "root-role"],
    ["root-role", "root-role"],
  ]);
  return harness.newManager(
    client,
    { taskTtlMs: 60_000, ...baseConfig },
    undefined,
    roleConfigs,
    subagentRoleKey,
  );
}

describe("P2-3 role-scoped dispatch config consumption", () => {
  it("uses the role create retry settings instead of manager-level defaults", async () => {
    let calls = 0;
    const client = createMockClient({
      sessionCreate: () => {
        calls++;
        if (calls === 1) throw new Error("transient");
        return Promise.resolve({
          id: "ses_role",
          projectID: "/tmp",
          directory: "/tmp",
          summary: { additions: 0, deletions: 0, files: 0 },
          title: "s",
          version: "1",
          time: { created: 0, updated: 0 },
        });
      },
    });
    const manager = makeManager(
      client,
      { createRetryAttempts: 3, createRetryBackoffMs: 0 },
      { createRetryAttempts: 1, createRetryBackoffMs: 0 },
    );
    const task = await manager.launch(
      { subagent: "helper", prompt: "work", run_in_background: true },
      parentContext(),
    );
    expect(task.status).toBe("running");
    expect(calls).toBe(2);
  });

  it("enforces role budget limits and picks up hot-reloaded role configs", async () => {
    const client = createMockClient();
    const manager = makeManager(
      client,
      { maxInputTokensPerRequest: 100, budgetSampleIntervalMs: 123 },
      { maxInputTokensPerRequest: undefined, budgetSampleIntervalMs: 30_000 },
    );
    expect(manager.getEffectiveBudgetSampleIntervalMs()).toBe(123);
    manager.getBudgetTracker().recordUsage("old", "parent-session-1", { input: 10, output: 0 }, 0);
    const okTask = await manager.launch(
      { subagent: "helper", prompt: "work", run_in_background: true },
      parentContext(),
    );
    expect(okTask.status).toBe("running");

    manager.updateDispatchConfigs(
      new Map([["root-role", { ...DEFAULT_CONFIG, maxInputTokensPerRequest: 5, taskTtlMs: 60_000 }]]),
      new Map([["helper", "root-role"], ["root-role", "root-role"]]),
    );
    const rejected = await manager.launch(
      { subagent: "helper", prompt: "work2", run_in_background: true },
      parentContext(),
    );
    expect(rejected.status).toBe("error");
    expect(rejected.error).toContain("Request budget exhausted");
  });

  it("uses the role materialize timeout and stale timeout in completion paths", async () => {
    const client = createMockClient({
      sessionMessages: () => new Promise(() => {}),
    });
    const manager = makeManager(
      client,
      { materializeTimeoutMs: 20, backgroundStaleTimeoutMs: 10 },
      { materializeTimeoutMs: 10_000, backgroundStaleTimeoutMs: 900_000 },
    );
    const task = await manager.launch(
      { subagent: "helper", prompt: "work", run_in_background: true },
      parentContext(),
    );
    vi.useFakeTimers();
    try {
      const completing = manager.handleTaskCompleted(task.id);
      let settled = false;
      void completing.then(() => { settled = true; });

      await vi.advanceTimersByTimeAsync(19);
      expect(settled).toBe(false);

      await vi.advanceTimersByTimeAsync(1);
      await completing;
      expect(settled).toBe(true);
      expect(task.result?.fetchError).toBe("timeout");
    } finally {
      vi.useRealTimers();
    }

    const client2 = createMockClient({
      sessionMessages: () => Promise.resolve([]),
      sessionStatus: () => Promise.resolve({ type: "idle" }),
    });
    const manager2 = makeManager(
      client2,
      { backgroundStaleTimeoutMs: 10 },
      { backgroundStaleTimeoutMs: 900_000 },
    );
    const task2 = await manager2.launch(
      { subagent: "helper", prompt: "work", run_in_background: true },
      parentContext({ sessionID: "parent-stale" }),
    );
    task2.startedAt = new Date(Date.now() - 1000);
    await (manager2 as any).evaluateAndComplete(task2.id, "watchdog-reconcile");
    expect(task2.status).toBe("timeout");
  });

  it("buildRoleConfigs gives every role its own merged config", () => {
    const role = (id: string, dispatchConfig?: Partial<DispatchManagerConfig>): ResolvedRole => ({
      id,
      config: { name: id, description: id, prompt: "p", mode: RoleMode.Primary },
      prompt: "p",
      skills: [],
      functions: [],
      references: [],
      subagents: [],
      ...(dispatchConfig ? { dispatchConfig } : {}),
    });
    const map = buildRoleConfigs([
      role("alpha", { materializeTimeoutMs: 111 }),
      role("beta"),
    ]);
    expect(map.get("alpha")?.materializeTimeoutMs).toBe(111);
    expect(map.get("beta")?.materializeTimeoutMs).toBe(DEFAULT_CONFIG.materializeTimeoutMs);
  });
});
