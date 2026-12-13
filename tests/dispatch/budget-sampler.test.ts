import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { sampleBudgetUsage } from "../../src/dispatch/budget/budget-sampler.ts";
import { BudgetTracker } from "../../src/dispatch/budget/budget-tracker.ts";
import { DEFAULT_CONFIG } from "../../src/dispatch/config.ts";
import type { BudgetSamplerDeps } from "../../src/dispatch/budget/budget-sampler.ts";
import type { DispatchTask } from "../../src/dispatch/types.ts";

const dirs: string[] = [];
const trackers: BudgetTracker[] = [];

afterEach(() => {
  for (const tracker of trackers.splice(0)) tracker.dispose();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fixture(messages: () => Promise<unknown[]>, configOverrides: Record<string, number> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "budget-sampler-"));
  dirs.push(dir);
  const tracker = new BudgetTracker({ ...DEFAULT_CONFIG, ...configOverrides }, dir);
  trackers.push(tracker);
  const task: DispatchTask = {
    id: "bg_sampled",
    sessionId: "child-session",
    parentSessionId: "parent",
    depth: 0,
    status: "running",
    agent: "helper",
    prompt: "work",
    startedAt: new Date(),
    progress: { lastUpdate: new Date(), toolCalls: 0 },
    priority: 0,
  };
  const tasks = new Map([[task.id, task]]);
  const cancelTask = vi.fn(async () => true);
  const deps = {
    tasks,
    sessionToTask: new Map([[task.sessionId, task.id]]),
    budgetTracker: tracker,
    client: { messages: vi.fn(messages) },
    config: { ...DEFAULT_CONFIG, ...configOverrides },
    cancelTask,
  } as unknown as BudgetSamplerDeps;
  return { deps, task, tracker, cancelTask };
}

const msg = (input: number, output: number, cost: number) => ({
  parts: [],
  info: { tokens: { input, output }, cost },
});

describe("sampleBudgetUsage", () => {
  it("records only the delta of cumulative transcript usage across samples", async () => {
    const transcript: unknown[] = [msg(3, 2, 0.1)];
    const { deps, task, tracker } = fixture(async () => transcript);

    await sampleBudgetUsage(deps);
    expect(tracker.getSessionUsage(task.sessionId)).toEqual({ inputTokens: 3, outputTokens: 2, cost: 0.1 });

    await sampleBudgetUsage(deps);
    expect(tracker.getSessionUsage(task.sessionId)).toEqual({ inputTokens: 3, outputTokens: 2, cost: 0.1 });

    transcript.push(msg(4, 1, 0.05));
    await sampleBudgetUsage(deps);
    const usage = tracker.getSessionUsage(task.sessionId);
    expect(usage.inputTokens).toBe(7);
    expect(usage.outputTokens).toBe(3);
    expect(usage.cost).toBeCloseTo(0.15);
    expect(tracker.getRequestUsage("parent").inputTokens).toBe(7);
  });

  it("skips overlapping sampler passes while one pass is in flight", async () => {
    let resolveMessages!: (value: unknown[]) => void;
    const pending = new Promise<unknown[]>((resolve) => { resolveMessages = resolve; });
    const { deps } = fixture(() => pending);

    const first = sampleBudgetUsage(deps);
    await Promise.resolve();
    expect(deps.client.messages).toHaveBeenCalledTimes(1);
    await sampleBudgetUsage(deps);
    expect(deps.client.messages).toHaveBeenCalledTimes(1);
    resolveMessages([]);
    await first;
  });

  it("rebaselines on a shorter transcript without recording negative usage", async () => {
    let transcript: unknown[] = [msg(10, 10, 1)];
    const { deps, task, tracker } = fixture(async () => transcript);
    await sampleBudgetUsage(deps);
    transcript = [msg(1, 1, 0.1)];
    await sampleBudgetUsage(deps);
    expect(tracker.getSessionUsage(task.sessionId).inputTokens).toBe(10);
    transcript.push(msg(2, 1, 0.05));
    await sampleBudgetUsage(deps);
    expect(tracker.getSessionUsage(task.sessionId).inputTokens).toBe(12);
  });

  it("cancels every running task of a parent when the request budget is exceeded", async () => {
    const { deps, task, tracker, cancelTask } = fixture(
      async () => [msg(10, 0, 0)],
      { maxInputTokensPerRequest: 5 },
    );
    await sampleBudgetUsage(deps);
    expect(tracker.getRequestUsage("parent").inputTokens).toBe(10);
    expect(cancelTask).toHaveBeenCalledWith(task.id);
  });

  it("marks no sample when a task terminated while messages were in flight", async () => {
    let resolveMessages!: (value: unknown[]) => void;
    const pending = new Promise<unknown[]>((resolve) => { resolveMessages = resolve; });
    const { deps, task, tracker } = fixture(() => pending);
    const processing = sampleBudgetUsage(deps);
    task.status = "completed";
    resolveMessages([msg(5, 5, 0.5)]);
    await processing;
    expect(tracker.getSessionUsage(task.sessionId).inputTokens).toBe(0);
  });

  it("evaluates budget limits with the injected role-scoped config", async () => {
    const { deps, task, cancelTask } = fixture(async () => [msg(10, 0, 0)]);
    const roleConfig = { ...DEFAULT_CONFIG, maxInputTokensPerRequest: 5 };
    const roleDeps: BudgetSamplerDeps = {
      ...deps,
      roleConfig: {
        resolveConfigForAgent: vi.fn(() => roleConfig),
        hasAnyBudgetLimits: vi.fn(() => true),
        getBudgetSampleIntervalMs: vi.fn(() => 60_000),
      },
    };
    await sampleBudgetUsage(roleDeps);
    expect(cancelTask).toHaveBeenCalledWith(task.id);
  });

  it("throttles per-role sampling only when role config callbacks are wired", async () => {
    const { deps: plainDeps } = fixture(async () => [msg(1, 1, 0)]);
    await sampleBudgetUsage(plainDeps);
    await sampleBudgetUsage(plainDeps);
    expect(plainDeps.client.messages).toHaveBeenCalledTimes(2);

    const { deps: roleDeps } = fixture(async () => [msg(1, 1, 0)]);
    const withRoleConfig: BudgetSamplerDeps = {
      ...roleDeps,
      roleConfig: {
        resolveConfigForAgent: vi.fn(() => ({ ...DEFAULT_CONFIG, budgetSampleIntervalMs: 60_000 })),
        hasAnyBudgetLimits: vi.fn(() => false),
        getBudgetSampleIntervalMs: vi.fn(() => 60_000),
      },
    };
    await sampleBudgetUsage(withRoleConfig);
    await sampleBudgetUsage(withRoleConfig);
    expect(withRoleConfig.client.messages).toHaveBeenCalledTimes(1);
  });
});
