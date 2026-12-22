import { describe, it, expect, afterEach, vi } from "vitest";

afterEach(() => {
  vi.doUnmock("../../../src/platform/registry");
  vi.resetModules();
});

async function importMcp() {
  return await import("../../../src/cli/commands/mcp.ts");
}

type RunContext = { args: Record<string, unknown> };

describe("mcp command harness enumeration", () => {
  it.each([
    [{ harness: "bogus" }],
    [{ target: "bogus" }],
  ])("lists the registry's MCP-capable harnesses for an unknown selection", async (args) => {
    const { default: mcpCommand } = await importMcp();
    const run = mcpCommand.run as (context: RunContext) => Promise<void>;

    await expect(run({ args: { _: [], ...args } })).rejects.toThrow(
      'Unknown MCP harness: "bogus". Supported: codex, antigravity',
    );
  });

  it("dispatches the default harness through its platform descriptor mcpEntry hook", async () => {
    let called = 0;
    vi.doMock("../../../src/platform/registry", async (importOriginal) => {
      const actual = await importOriginal<typeof import("../../../src/platform/registry.ts")>();
      return {
        ...actual,
        PLATFORM_REGISTRY: actual.PLATFORM_REGISTRY.map((platform) =>
          platform.id === "codex"
            ? {
                ...platform,
                mcpEntry: async () => ({
                  main: async () => {
                    called++;
                  },
                }),
              }
            : platform,
        ),
      };
    });
    const { default: mcpCommand } = await importMcp();
    const run = mcpCommand.run as (context: RunContext) => Promise<void>;

    await run({ args: { _: [] } });

    expect(called).toBe(1);
  });

  it("runs a harness added to the platform registry without editing mcp.ts", async () => {
    let called = 0;
    vi.doMock("../../../src/platform/registry", async (importOriginal) => {
      const actual = await importOriginal<typeof import("../../../src/platform/registry.ts")>();
      const base = actual.PLATFORM_REGISTRY[0]!;
      return {
        ...actual,
        PLATFORM_REGISTRY: [
          ...actual.PLATFORM_REGISTRY,
          {
            ...base,
            id: "custom-mcp" as typeof base.id,
            label: "Custom MCP",
            mcpEntry: async () => ({
              main: async () => {
                called++;
              },
            }),
          },
        ],
      };
    });
    const { default: mcpCommand } = await importMcp();
    const run = mcpCommand.run as (context: RunContext) => Promise<void>;

    await run({ args: { _: [], target: "custom-mcp" } });

    expect(called).toBe(1);
  });
});
