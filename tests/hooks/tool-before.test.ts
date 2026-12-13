import { describe, it, expect, beforeEach, vi } from "vitest";
import { z } from "zod";
import { clearToolRegistrations, handleToolBefore, registerDeprecatedTool, registerToolSchema } from "../../src/hooks/tool-before.ts";
import { HookState } from "../../src/hooks/state.ts";
import type { HookDeps } from "../../src/hooks/deps.ts";
import type { HookEvent, HookContext } from "../../src/hooks/custom/types.ts";

// ── Reset schema registry between tests ─────────────────────────────────────

const schemaRegistry = new Map<string, z.ZodRawShape>();

beforeEach(() => {
  schemaRegistry.clear();
});

// ── Helper: minimal deps ─────────────────────────────────────────────────────

// Doubles for the `runHooks` port on `HookDeps.customHooks` / `HookDeps.builtInHooks`.
// The parameter lists mirror the production methods (`CustomHookRegistry.runHooks`
// in src/hooks/custom/registry.ts, `BuiltInHookRegistry.runHooks` in
// src/recovery/builtin/registry.ts) so that `mock.calls` records the real argument
// tuple; a bare `vi.fn(() => ...)` records `[]` and every `calls[0][n]` read fails.
function makeCustomRunHooks() {
  return vi.fn(
    (
      _event: HookEvent,
      _phase: "before" | "after",
      _ctxFactory: () => HookContext,
      _input: unknown,
    ) => Promise.resolve(),
  );
}

function makeBuiltInRunHooks() {
  return vi.fn(
    (
      _event: HookEvent,
      _phase: "before" | "after",
      _ctxFactory: () => HookContext,
      _input: unknown,
      _builtinConfig: Record<string, boolean>,
    ) => Promise.resolve(),
  );
}

function minimalDeps(overrides?: Partial<HookDeps>): HookDeps {
  return {
    session: {} as any,
    roleFunctionsMap: new Map(),
    roleMap: new Map(),
    dir: "/tmp/test",
    dispatchManager: {} as any,
    loopManager: {} as any,
    customHooks: { runHooks: vi.fn(() => Promise.resolve()) } as any,
    ...overrides,
  };
}

// ── Tests ────────────────────────────────────────────────────────────────────

describe("registerToolSchema", () => {
  it("registers a schema enforced by handleToolBefore", async () => {
    registerToolSchema("bash", { command: z.string() });
    const invalid: { args: unknown } = { args: { command: 42 } };
    await expect(handleToolBefore(
      { tool: "bash", sessionID: "sess-1", callID: "call-1" },
      invalid,
      new HookState(),
      minimalDeps(),
    )).rejects.toThrow("Parameter validation errors");

    const valid: { args: unknown } = { args: { command: "ls" } };
    await handleToolBefore(
      { tool: "bash", sessionID: "sess-1", callID: "call-1" },
      valid,
      new HookState(),
      minimalDeps(),
    );
    expect(valid.args).toEqual({ command: "ls" });
  });

  it("overwrites an existing schema when re-registered", async () => {
    registerToolSchema("bash", { command: z.string() });
    registerToolSchema("bash", { command: z.string(), timeout: z.number().optional() });

    const accepted: { args: unknown } = { args: { command: "ls", timeout: 5 } };
    await handleToolBefore(
      { tool: "bash", sessionID: "sess-1", callID: "call-1" },
      accepted,
      new HookState(),
      minimalDeps(),
    );
    expect(accepted.args).toEqual({ command: "ls", timeout: 5 });

    const rejected: { args: unknown } = { args: { command: "ls", timeout: "5" } };
    await expect(handleToolBefore(
      { tool: "bash", sessionID: "sess-1", callID: "call-1" },
      rejected,
      new HookState(),
      minimalDeps(),
    )).rejects.toThrow("Parameter validation errors");
  });
});

describe("handleToolBefore — parameter validation", () => {
  it("passes validation and normalizes args for a known tool", async () => {
    registerToolSchema("bash", { command: z.string() });

    const output = { args: { command: "ls -la" } };
    await handleToolBefore(
      { tool: "bash", sessionID: "sess-1", callID: "call-1" },
      output,
      new HookState(),
      minimalDeps(),
    );

    expect(output.args).toEqual({ command: "ls -la" });
  });

  it("rejects unknown keys with strict mode", async () => {
    registerToolSchema("bash", { command: z.string() });

    const output = { args: { command: "ls", block: true, extra: "nope" } };

    await expect(
      handleToolBefore(
        { tool: "bash", sessionID: "sess-1", callID: "call-1" },
        output,
        new HookState(),
        minimalDeps(),
      ),
    ).rejects.toThrow("Invalid tool call");
  });

  it("includes valid parameter names in the error message", async () => {
    registerToolSchema("bash", { command: z.string(), timeout: z.number().optional() });

    const output = { args: { command: "ls", bogus: true } };

    try {
      await handleToolBefore(
        { tool: "bash", sessionID: "sess-1", callID: "call-1" },
        output,
        new HookState(),
        minimalDeps(),
      );
      expect.unreachable("Should have thrown");
    } catch (err) {
      const msg = (err as Error).message;
      expect(msg).toContain("Valid parameters");
      expect(msg).toContain("command");
      expect(msg).toContain("timeout");
    }
  });

  it("passes unknown tools through without validation", async () => {
    // No schema registered for "unknown_tool"
    const output = { args: { anything: "goes" } };

    await handleToolBefore(
      { tool: "unknown_tool", sessionID: "sess-1", callID: "call-1" },
      output,
      new HookState(),
      minimalDeps(),
    );

    expect(output.args).toEqual({ anything: "goes" });
  });

  it("reports other validation errors (type mismatches, not just unknown keys)", async () => {
    registerToolSchema("write", { filePath: z.string(), content: z.string() });

    const output = { args: { filePath: "/test.txt", content: 42 as any } };

    try {
      await handleToolBefore(
        { tool: "write", sessionID: "sess-1", callID: "call-1" },
        output,
        new HookState(),
        minimalDeps(),
      );
      expect.unreachable("Should have thrown");
    } catch (err) {
      const msg = (err as Error).message;
      expect(msg).toContain("Parameter validation errors");
      expect(msg).toContain("content");
    }
  });

  it("applies default values from zod schema", async () => {
    registerToolSchema("read", {
      filePath: z.string(),
      limit: z.number().default(100),
    });

    // `handleToolBefore` replaces `output.args` with the parsed zod result, so the
    // fixture types it as the open record it becomes (a closed literal type would
    // reject the `limit` default the schema injects).
    const output: { args: Record<string, unknown> } = { args: { filePath: "/test.txt" } };
    await handleToolBefore(
      { tool: "read", sessionID: "sess-1", callID: "call-1" },
      output,
      new HookState(),
      minimalDeps(),
    );

    // Default is applied
    expect(output.args).toEqual({ filePath: "/test.txt", limit: 100 });
  });

  it("rejects undefined required fields", async () => {
    registerToolSchema("write", { filePath: z.string() });

    const output = { args: {} };

    try {
      await handleToolBefore(
        { tool: "write", sessionID: "sess-1", callID: "call-1" },
        output,
        new HookState(),
        minimalDeps(),
      );
      expect.unreachable("Should have thrown");
    } catch (err) {
      expect((err as Error).message).toContain("Parameter validation errors");
    }
  });
});

describe("handleToolBefore — dispatch_output guard", () => {
  it("blocks dispatch_output on a running task", async () => {
    registerToolSchema("dispatch_output", { task_id: z.string() });

    const mockManager = {
      getTask: vi.fn((_id: string) => ({ status: "running" })),
    };

    const output = { args: { task_id: "bg_123" } };

    await expect(
      handleToolBefore(
        { tool: "dispatch_output", sessionID: "sess-1", callID: "call-1" },
        output,
        new HookState(),
        minimalDeps({ dispatchManager: mockManager as any }),
      ),
    ).rejects.toThrow("dispatch_output blocked");
  });

  it("blocks dispatch_output on a pending task", async () => {
    registerToolSchema("dispatch_output", { task_id: z.string() });

    const mockManager = {
      getTask: vi.fn((_id: string) => ({ status: "pending" })),
    };

    const output = { args: { task_id: "bg_123" } };

    await expect(
      handleToolBefore(
        { tool: "dispatch_output", sessionID: "sess-1", callID: "call-1" },
        output,
        new HookState(),
        minimalDeps({ dispatchManager: mockManager as any }),
      ),
    ).rejects.toThrow("dispatch_output blocked");
  });

  it("allows dispatch_output on a completed task", async () => {
    registerToolSchema("dispatch_output", { task_id: z.string() });

    const mockManager = {
      getTask: vi.fn((_id: string) => ({ status: "completed" })),
    };

    const output = { args: { task_id: "bg_123" } };
    await handleToolBefore(
      { tool: "dispatch_output", sessionID: "sess-1", callID: "call-1" },
      output,
      new HookState(),
      minimalDeps({ dispatchManager: mockManager as any }),
    );

    // Should not throw — completed is fine
    expect(output.args).toEqual({ task_id: "bg_123" });
  });

  it("allows dispatch_output when dispatchManager has no task (unknown task_id)", async () => {
    registerToolSchema("dispatch_output", { task_id: z.string() });

    const mockManager = {
      getTask: vi.fn((_id: string) => null),
    };

    const output = { args: { task_id: "bg_unknown" } };
    await handleToolBefore(
      { tool: "dispatch_output", sessionID: "sess-1", callID: "call-1" },
      output,
      new HookState(),
      minimalDeps({ dispatchManager: mockManager as any }),
    );

    expect(output.args).toEqual({ task_id: "bg_unknown" });
  });

  it("allows dispatch_output when dispatchManager is undefined", async () => {
    registerToolSchema("dispatch_output", { task_id: z.string() });

    const output = { args: { task_id: "bg_123" } };
    await handleToolBefore(
      { tool: "dispatch_output", sessionID: "sess-1", callID: "call-1" },
      output,
      new HookState(),
      minimalDeps({ dispatchManager: undefined as any }),
    );

    expect(output.args).toEqual({ task_id: "bg_123" });
  });
});

describe("handleToolBefore — hook lifecycle phases", () => {
  it("calls built-in hooks in before and after phases", async () => {
    const builtInRunHooks = makeBuiltInRunHooks();
    const customRunHooks = makeCustomRunHooks();

    registerToolSchema("bash", { command: z.string() });

    const output = { args: { command: "ls" } };
    await handleToolBefore(
      { tool: "bash", sessionID: "sess-1", callID: "call-1" },
      output,
      new HookState(),
      minimalDeps({
        builtInHooks: { runHooks: builtInRunHooks } as any,
        customHooks: { runHooks: customRunHooks } as any,
      }),
    );

    expect(builtInRunHooks).toHaveBeenCalledTimes(2);
    expect(builtInRunHooks.mock.calls.map((call) => [call[0], call[1]])).toEqual([
      ["tool.execute.before", "before"],
      ["tool.execute.before", "after"],
    ]);
  });

  it("calls custom hooks in before and after phases", async () => {
    const customRunHooks = makeCustomRunHooks();

    registerToolSchema("bash", { command: z.string() });

    const output = { args: { command: "ls" } };
    await handleToolBefore(
      { tool: "bash", sessionID: "sess-1", callID: "call-1" },
      output,
      new HookState(),
      minimalDeps({ customHooks: { runHooks: customRunHooks } as any }),
    );

    // custom hooks should be called 2 times: before + after
    expect(customRunHooks).toHaveBeenCalledTimes(2);
    expect(customRunHooks.mock.calls[0][1]).toBe("before");
    expect(customRunHooks.mock.calls[1][1]).toBe("after");
  });

  it("does not throw when deps and state are undefined", async () => {
    // This edge case tests the optional params
    const output = { args: { command: "ls" } };
    await handleToolBefore(
      { tool: "bash", sessionID: "sess-1", callID: "call-1" },
      output,
      undefined as any,
      undefined as any,
    );

    // Should not throw — the function handles undefined gracefully
    expect(output.args).toEqual({ command: "ls" });
  });

  it("passes the correct event type and input to runHooks", async () => {
    const customRunHooks = makeCustomRunHooks();

    registerToolSchema("bash", { command: z.string() });

    const output = { args: { command: "ls" } };
    await handleToolBefore(
      { tool: "bash", sessionID: "sess-1", callID: "call-1" },
      output,
      new HookState(),
      minimalDeps({ customHooks: { runHooks: customRunHooks } as any }),
    );

    // Check before phase event
    const beforeCall = customRunHooks.mock.calls[0];
    expect(beforeCall[0]).toBe("tool.execute.before");
    expect(beforeCall[3]).toMatchObject({ tool: "bash", args: { command: "ls" } });
  });
});

describe("tool schema registry replacement", () => {
  it("clearToolRegistrations removes schemas and deprecation markers", async () => {
    registerToolSchema("clear_me", { command: z.string() });
    registerDeprecatedTool("clear_me", "deprecated");
    clearToolRegistrations();
    const output: { args: Record<string, unknown> } = { args: { bogus: true } };
    await handleToolBefore(
      { tool: "clear_me", sessionID: "sess-1", callID: "call-1" },
      output,
      new HookState(),
      minimalDeps(),
    );
    expect(output.args).toEqual({ bogus: true });
  });
});

describe("handleToolBefore — combined validation failures", () => {
  it("reports unknown keys and value errors together before running after hooks", async () => {
    const customRunHooks = makeCustomRunHooks();
    registerToolSchema("combined", { command: z.string() });
    const output = { args: { command: 42, bogus: true } };
    let message = "";
    try {
      await handleToolBefore(
        { tool: "combined", sessionID: "sess-1", callID: "call-1" },
        output,
        new HookState(),
        minimalDeps({ customHooks: { runHooks: customRunHooks } as any }),
      );
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toContain("Invalid tool call: 'combined' does not accept parameter(s): 'bogus'.");
    expect(message).toContain("Parameter validation errors:");
    expect(message).toContain("command: Invalid input: expected string");
    expect(customRunHooks).toHaveBeenCalledTimes(1);
    expect(customRunHooks.mock.calls[0][1]).toBe("before");
  });
});
