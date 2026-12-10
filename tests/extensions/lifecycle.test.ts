import { describe, it, expect, afterEach, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ExtensionRegistry } from "../../src/extensions/registry.ts";
import { loadExtensionModule, clearExtensionModuleCache } from "../../src/extensions/loader.ts";
import { KNOWN_CONDITIONS, evaluateCondition, type CondEnv } from "../../src/function/conditions.ts";
import { registerObserveHandler, runCustomObserve } from "../../src/function/observe.ts";
import { KNOWN_STRATEGIES } from "../../src/recovery/config.ts";
import { createChannel } from "../../src/notifications/channels.ts";
import { functionRuntime } from "../../src/function/runtime-state.ts";
import { ArtifactStore } from "../../src/function/artifact-store.ts";
import { ExtensionService } from "../../src/core/services/extension-service.ts";
import { RecoveryEngine } from "../../src/recovery/engine.ts";
import { RecoveryStateStore } from "../../src/recovery/state.ts";

const dirs: string[] = [];
afterEach(() => {
  clearExtensionModuleCache();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function tmpDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "ext-life-"));
  dirs.push(dir);
  return dir;
}
function moduleFile(dir: string, name: string, content: string): string {
  const path = join(dir, name);
  writeFileSync(path, content, "utf-8");
  return path;
}

function env(): CondEnv {
  return {
    sessionID: "s",
    fnName: "f",
    state: functionRuntime.init("s", "f", 1),
    artifacts: new ArtifactStore("/tmp"),
    requiredEvidence: [],
    userMessagedThisTurn: false,
    workspaceDir: "/tmp",
  };
}

describe("ExtensionRegistry lifecycle", () => {
  it("unregisters conditions when disposed", async () => {
    const dir = tmpDir();
    const mod = moduleFile(dir, "condition.ts", "export function handler(){ return true }");
    const registry = new ExtensionRegistry();
    await registry.loadExtensions({ conditions: [{ name: "ext_cond_life", module: mod }] }, dir);
    expect(KNOWN_CONDITIONS.has("ext_cond_life")).toBe(true);
    expect(evaluateCondition("ext_cond_life", env())).toBe(true);
    await registry.dispose();
    expect(KNOWN_CONDITIONS.has("ext_cond_life")).toBe(false);
    functionRuntime.clearSession("s");
  });

  it("unregisters observe handlers, channels and strategies when disposed", async () => {
    const dir = tmpDir();
    const observe = moduleFile(dir, "observe.ts", "export function handle(){ return ['ext-inject'] }");
    const channel = moduleFile(dir, "channel.ts",
      "export function create(){ return { kind: 'ext_channel', send: async () => {}, dispose: async () => {} } }");
    const strategy = moduleFile(dir, "strategy.ts",
      "export const name = 'ext_strategy_life';\nexport async function execute(){ return { status: 'success' } }");
    const registry = new ExtensionRegistry();
    await registry.loadExtensions({
      observe_events: [{ name: "ext_event_life", module: observe }],
      notification_channels: [{ kind: "ext_channel_life", module: channel }],
      recovery_strategies: [{ name: "ext_strategy_life", module: strategy }],
    } as never, dir);

    const fn = {
      name: "f",
      description: "",
      content: "",
      filePath: "/tmp/f.md",
      source: "built-in" as const,
      observe: [{ on: "ext_event_life", inject: "x" }],
    };
    functionRuntime.init("s2", "f", 1);
    expect(runCustomObserve({ sessionID: "s2", eventName: "ext_event_life", activeFns: [fn] }))
      .toEqual(["ext-inject"]);
    expect(await createChannel({ kind: "ext_channel_life", enabled: true } as never)).not.toBeNull();
    expect(KNOWN_STRATEGIES.has("ext_strategy_life")).toBe(true);

    await registry.dispose();

    expect(runCustomObserve({ sessionID: "s2", eventName: "ext_event_life", activeFns: [fn] }))
      .toEqual([]);
    expect(await createChannel({ kind: "ext_channel_life", enabled: true } as never)).toBeNull();
    expect(KNOWN_STRATEGIES.has("ext_strategy_life")).toBe(false);
    functionRuntime.clearSession("s2");
  });

  it("restores previous condition registration when an overriding extension is removed", async () => {
    const dir = tmpDir();
    const mod = moduleFile(dir, "override.ts", "export function handler(){ return false }");
    const original = () => true;
    const { registerCondition } = await import("../../src/function/conditions.ts");
    const disposeOriginal = registerCondition("ext_override_cond", original);
    const registry = new ExtensionRegistry();
    await registry.loadExtensions({ conditions: [{ name: "ext_override_cond", module: mod }] }, dir);
    expect(evaluateCondition("ext_override_cond", env())).toBe(false);
    await registry.dispose();
    expect(evaluateCondition("ext_override_cond", env())).toBe(true);
    disposeOriginal();
    functionRuntime.clearSession("s");
  });

  it("loads fresh extension module code after cache clear", async () => {
    const dir = tmpDir();
    const path = moduleFile(dir, "fresh.ts", "export const value = 1;");
    expect((await loadExtensionModule(path, dir) as { value: number }).value).toBe(1);
    writeFileSync(path, "export const value = 2;", "utf-8");
    clearExtensionModuleCache();
    expect((await loadExtensionModule(path, dir) as { value: number }).value).toBe(2);
  });
});

describe("ExtensionService engine bridge lifecycle", () => {
  it("removes bridged strategies/patterns and extension registrations on dispose", async () => {
    const dir = tmpDir();
    const strategy = moduleFile(dir, "svc-strategy.ts",
      "export const name = 'svc_strategy';\nexport async function execute(){ return { status: 'success' } }");
    const condition = moduleFile(dir, "svc-condition.ts", "export function handler(){ return true }");
    const engine = new RecoveryEngine(
      { enabled: true, maxTotalAttempts: 5, persistState: false, collectMetrics: false, chains: {} },
      new RecoveryStateStore(dir),
      { pendingCorrections: new Map() },
    );
    const dispatchManager = { setRecoverySnapshotProvider: vi.fn() };
    const services = new Map<string, unknown>([
      ["recovery-service", { getRecoveryEngine: () => engine }],
      ["dispatch-service", { getDispatchManager: () => dispatchManager }],
    ]);
    const svc = new ExtensionService();
    const ctx = {
      directory: dir,
      resolvedRoles: [{
        id: "role",
        config: {
          name: "r", description: "", prompt: "",
          extensions: {
            recovery_strategies: [{ name: "svc_strategy", module: strategy }],
            conditions: [{ name: "svc_cond", module: condition }],
          },
        },
        prompt: "",
        skills: [],
        functions: [],
        references: [],
        subagents: [],
      }],
      core: { getService: (name: string) => services.get(name) },
    };
    await svc.init(ctx as never);
    expect(engine.getStrategyRegistry().has("svc_strategy")).toBe(true);
    expect(KNOWN_CONDITIONS.has("svc_cond")).toBe(true);
    expect(KNOWN_STRATEGIES.has("svc_strategy")).toBe(true);

    await svc.dispose();
    expect(engine.getStrategyRegistry().has("svc_strategy")).toBe(false);
    expect(KNOWN_CONDITIONS.has("svc_cond")).toBe(false);
    expect(KNOWN_STRATEGIES.has("svc_strategy")).toBe(false);
  });
});
