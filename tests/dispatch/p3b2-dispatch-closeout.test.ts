import { afterEach, describe, expect, it, vi } from "vitest";
import { DispatchManager } from "../../src/dispatch/core/manager.ts";
import {
  DEFAULT_BUDGET_SAMPLE_INTERVAL_MS,
  DEFAULT_CONFIG,
  type DispatchManagerConfig,
} from "../../src/dispatch/config.ts";
import {
  effectiveBudgetSampleIntervalMs,
  effectiveConfigForAgent,
  hasConfiguredBudgetLimits,
} from "../../src/dispatch/completion/orchestrator-config.ts";
import { createDispatchTestHarness } from "../helpers/dispatch.ts";
import { createMockClient } from "./helpers.ts";

const harness = createDispatchTestHarness({ prefix: "p3b2-dispatch-closeout-" });

afterEach(async () => {
  await harness.disposeAll();
  vi.restoreAllMocks();
});

function makeManager(config: Partial<DispatchManagerConfig> = {}): DispatchManager {
  return harness.newManager(createMockClient(), config);
}

describe("orchestrator config DI helpers", () => {
  it("falls back to the manager base config when role callbacks are absent", () => {
    const base: DispatchManagerConfig = { ...DEFAULT_CONFIG, budgetSampleIntervalMs: 1234 };
    const deps = { config: base };
    expect(effectiveConfigForAgent(deps, "helper")).toBe(base);
    expect(effectiveBudgetSampleIntervalMs(deps)).toBe(1234);
    expect(hasConfiguredBudgetLimits(deps)).toBe(false);

    const withLimit = {
      config: { ...DEFAULT_CONFIG, maxCostPerRequest: 1, budgetSampleIntervalMs: undefined },
    };
    expect(hasConfiguredBudgetLimits(withLimit)).toBe(true);
    expect(effectiveBudgetSampleIntervalMs(withLimit)).toBe(DEFAULT_BUDGET_SAMPLE_INTERVAL_MS);
  });

  it("delegates to live role-scoped lookups instead of snapshotting config", () => {
    const base: DispatchManagerConfig = { ...DEFAULT_CONFIG };
    const helperConfig: DispatchManagerConfig = { ...DEFAULT_CONFIG, materializeTimeoutMs: 42 };
    let currentConfig = helperConfig;
    let budgetLimited = false;
    let interval = 123;
    const roleConfig = {
      resolveConfigForAgent: vi.fn((agentId: string) => (agentId === "helper" ? currentConfig : base)),
      hasAnyBudgetLimits: vi.fn(() => budgetLimited),
      getBudgetSampleIntervalMs: vi.fn(() => interval),
    };
    const deps = { config: base, roleConfig };

    expect(effectiveConfigForAgent(deps, "helper")).toBe(helperConfig);
    expect(effectiveConfigForAgent(deps, "other")).toBe(base);
    expect(hasConfiguredBudgetLimits(deps)).toBe(false);
    expect(effectiveBudgetSampleIntervalMs(deps)).toBe(123);

    const reloaded = { ...DEFAULT_CONFIG, materializeTimeoutMs: 7 };
    currentConfig = reloaded;
    budgetLimited = true;
    interval = 55;
    expect(effectiveConfigForAgent(deps, "helper")).toBe(reloaded);
    expect(hasConfiguredBudgetLimits(deps)).toBe(true);
    expect(effectiveBudgetSampleIntervalMs(deps)).toBe(55);
    expect(roleConfig.resolveConfigForAgent).toHaveBeenCalledWith("helper");
  });
});

describe("DispatchManager budget sampler contract", () => {
  it("reports and stops the config-gated budget sampler without stopping the sweeper", () => {
    const manager = makeManager({ maxCostPerRequest: 1 });
    expect(manager.isBudgetSamplerArmed()).toBe(true);
    expect(manager.sweeperTimer).toBeDefined();
    expect(manager.isOperational()).toBe(true);

    manager.stopBudgetSampler();
    expect(manager.isBudgetSamplerArmed()).toBe(false);
    expect(manager.sweeperTimer).toBeDefined();
    expect(manager.isOperational()).toBe(false);
  });

  it("leaves the sampler unarmed without budget limits and remains operational", () => {
    const manager = makeManager();
    expect(manager.isBudgetSamplerArmed()).toBe(false);
    expect(manager.isOperational()).toBe(true);
  });

  it("re-arms from hot-reloaded role configs through the grouped roleConfig callbacks", () => {
    const manager = makeManager();
    expect(manager.isBudgetSamplerArmed()).toBe(false);

    manager.updateDispatchConfigs(
      new Map<string, DispatchManagerConfig>([
        ["root-role", { ...DEFAULT_CONFIG, maxCostPerRequest: 1, budgetSampleIntervalMs: 250 }],
      ]),
      new Map<string, string>([["helper", "root-role"]]),
    );
    expect(manager.isBudgetSamplerArmed()).toBe(true);
    expect(manager.getEffectiveConfigForAgent("helper").maxCostPerRequest).toBe(1);

    manager.updateDispatchConfigs(new Map<string, DispatchManagerConfig>(), new Map<string, string>());
    expect(manager.isBudgetSamplerArmed()).toBe(false);
    expect(manager.isOperational()).toBe(true);
  });
});
