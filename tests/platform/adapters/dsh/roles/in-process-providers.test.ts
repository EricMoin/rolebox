import { describe, expect, it } from "vitest";
import { loadDshInProcessProviders } from "../../../../../src/platform/adapters/dsh/roles/in-process-providers.ts";
import type { DshSubagentProvider } from "../../../../../src/platform/adapters/dsh/roles/agent-registrar.ts";
import type { DshWorkerExecutorContext } from "../../../../../src/platform/adapters/dsh/execution/worker-executor.ts";

function providerDouble(): DshSubagentProvider {
  return {
    name: "spawn",
    capabilities: { agentOptions: false, agentPreset: false, outputSchema: false, depthLimit: false },
    inheritsParentContext: false,
  };
}

describe("loadDshInProcessProviders", () => {
  it("captures in-process provider prototypes through the host loader", async () => {
    class SpawnProvider {
      async prepareContinuable() { return {}; }
    }
    class ForkProvider {
      async prepareContinuable() { return {}; }
    }
    const loader = {
      async import(name: string) {
        const Provider = name.endsWith("-fork-in-process") ? ForkProvider : SpawnProvider;
        return {
          apply(owner: { subagents: { registerProvider(provider: unknown): void } }, config: { providerName: string }) {
            owner.subagents.registerProvider(Object.assign(new Provider(), { name: config.providerName }));
          },
        };
      },
    };
    const ctx: DshWorkerExecutorContext = {
      get: (name: string) => name === "loader" ? loader : undefined,
      inject: async (_services, callback) => {
        await callback(ctx);
      },
    };

    const isInProcess = await loadDshInProcessProviders(ctx);

    expect(isInProcess(new SpawnProvider() as unknown as DshSubagentProvider)).toBe(true);
    expect(isInProcess(new ForkProvider() as unknown as DshSubagentProvider)).toBe(true);
    expect(isInProcess(providerDouble())).toBe(false);
    expect(isInProcess()).toBe(false);
  });

  it("degrades without throwing when loader.import is missing", async () => {
    const ctx: DshWorkerExecutorContext = {
      get: (name: string) => name === "loader" ? {} : undefined,
      inject: async (_services, callback) => {
        await callback(ctx);
      },
    };

    const isInProcess = await loadDshInProcessProviders(ctx);

    expect(isInProcess(providerDouble())).toBe(false);
  });

  it("contains import and apply failures from the in-process plugins", async () => {
    const loader = {
      async import(name: string) {
        if (name.includes("fork")) return { apply() { throw new Error("apply failed"); } };
        throw new Error("plugin unavailable");
      },
    };
    const ctx: DshWorkerExecutorContext = {
      get: (name: string) => name === "loader" ? loader : undefined,
      inject: async (_services, callback) => {
        await callback(ctx);
      },
    };

    const isInProcess = await loadDshInProcessProviders(ctx);

    expect(isInProcess(providerDouble())).toBe(false);
  });
});
