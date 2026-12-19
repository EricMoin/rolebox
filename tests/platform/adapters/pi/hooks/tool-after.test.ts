/**
 * Pi tool_result → shared handleToolAfter pipeline tests.
 *
 * Proves a custom `tool.execute.after` hook fires once per tool result, a
 * function's `tool_after` observe updates evidence and `onToolAfter` handlers
 * run, the output projection is consistent, errors are contained, and the Pi
 * tool result is never mutated (handler resolves undefined).
 */

import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createPiHookPipeline } from "../../../../../src/platform/adapters/pi/hooks/hook-pipeline.ts";
import { PiEventBridge } from "../../../../../src/platform/adapters/pi/hooks/event-bridge.ts";
import {
  runPiToolAfter,
  wirePiToolAfter,
} from "../../../../../src/platform/adapters/pi/hooks/tool-after.ts";
import { functionSessionState } from "../../../../../src/function/session-state.ts";
import { functionRuntime } from "../../../../../src/function/runtime-state.ts";
import type { ResolvedFunction, ResolvedRole } from "../../../../../src/types.ts";
import type { DispatchManager } from "../../../../../src/dispatch/core/manager.ts";
import type { LoopCoordinator } from "../../../../../src/loop/coordinator.ts";

function makeRole(overrides?: Partial<ResolvedRole>): ResolvedRole {
  return {
    id: "agent-a",
    config: { name: "Agent A", description: "A", prompt: "You are A." },
    prompt: "You are A.",
    skills: [],
    functions: [],
    references: [],
    subagents: [],
    ...overrides,
  };
}

function makeFunction(name: string, overrides?: Partial<ResolvedFunction>): ResolvedFunction {
  return {
    name,
    description: `${name} description`,
    content: `${name} content`,
    filePath: `/tmp/${name}.md`,
    source: "role-local",
    ...overrides,
  };
}

const TempDirs: string[] = [];
const SessionIds = ["sess-after-hook", "sess-after-fn", "sess-after-error"];

afterEach(() => {
  functionRuntime.resetAll();
  for (const sid of SessionIds) functionSessionState.clear(sid);
  delete (globalThis as Record<string, unknown>).__piAfterHook;
  delete (globalThis as Record<string, unknown>).__piOnToolAfter;
  for (const dir of TempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function buildPipeline(
  dir: string,
  role: ResolvedRole,
  functions: ResolvedFunction[] = [],
) {
  return createPiHookPipeline({
    eventBridge: new PiEventBridge(),
    session: { messages: async () => [] } as never,
    resolvedRoles: [role],
    roleFunctionsMap: new Map(functions.length > 0 ? [[role.id, functions]] : []),
    dispatchManager: {} as DispatchManager,
    loopManager: {} as LoopCoordinator,
    dir,
  });
}

function mockPi() {
  const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
  const unsubscribed: string[] = [];
  const pi = {
    on(event: string, handler: (event: unknown, ctx: unknown) => unknown) {
      handlers.set(event, handler);
      return () => {
        unsubscribed.push(event);
      };
    },
  };
  return { pi, handlers, unsubscribed };
}

describe("Pi tool-after wiring", () => {
  it("fires a custom tool.execute.after hook once per tool result and never mutates the result", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-tool-after-hook-"));
    TempDirs.push(dir);
    writeFileSync(
      join(dir, "after-hook.ts"),
      [
        "export const onToolAfter = (ctx: any, input: any): void => {",
        "  const g = globalThis as any;",
        "  g.__piAfterHook ??= [];",
        "  g.__piAfterHook.push({",
        "    tool: input.tool,",
        "    args: input.args,",
        "    output: input.output,",
        "    sessionID: ctx.sessionID,",
        "    agent: ctx.agent,",
        "    hookName: ctx.hookName,",
        "  });",
        "};",
      ].join("\n"),
    );
    const role = makeRole({
      config: {
        name: "Agent A",
        description: "A",
        prompt: "You are A.",
        hooks: {
          custom: [{ name: "after-hook", events: ["tool.execute.after"], module: "./after-hook.ts" }],
        },
      },
    });
    const pipeline = await buildPipeline(dir, role);
    pipeline.state.sessionAgentRegistry.set("sess-after-hook", "agent-a");
    const { pi, handlers, unsubscribed } = mockPi();
    const wiring = wirePiToolAfter({ pi, state: pipeline.state, deps: pipeline.deps });
    try {
      const handler = handlers.get("tool_result");
      expect(handler).toBeFunction();
      const event = {
        type: "tool_result",
        toolCallId: "call-1",
        toolName: "edit",
        input: { path: "src/a.ts", text: "x" },
        content: [
          { type: "text", text: "edited" },
          { type: "image", data: "abc", mimeType: "image/png" },
        ],
        isError: false,
      };
      const snapshot = JSON.stringify(event);
      const result = await handler!(event, {
        sessionManager: { getSessionId: () => "sess-after-hook" },
      });
      expect(result).toBeUndefined();
      expect(JSON.stringify(event)).toBe(snapshot);
      const fired = (globalThis as Record<string, unknown>).__piAfterHook as Array<
        Record<string, unknown>
      >;
      expect(fired).toHaveLength(1);
      expect(fired[0]).toEqual({
        tool: "edit",
        args: { path: "src/a.ts", text: "x" },
        output: "edited",
        sessionID: "sess-after-hook",
        agent: "agent-a",
        hookName: "[custom.after]",
      });
      wiring.unsubscribe();
      expect(unsubscribed).toContain("tool_result");
      // After unsubscribe the handler is inert and does not run the hook again.
      await handler!(event, { sessionManager: { getSessionId: () => "sess-after-hook" } });
      expect(fired).toHaveLength(1);
    } finally {
      wiring.unsubscribe();
      await pipeline.dispose();
    }
  });

  it("updates function tool_after evidence using the normalized error-aware output and runs onToolAfter handlers", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-tool-after-fn-"));
    TempDirs.push(dir);
    writeFileSync(
      join(dir, "fn-handlers.ts"),
      [
        "export async function onToolAfter(ctx: any, ev: any) {",
        "  const g = globalThis as any;",
        "  g.__piOnToolAfter ??= [];",
        "  g.__piOnToolAfter.push({ tool: ev.tool, args: ev.args });",
        "  ctx.inject('ON_TOOL_AFTER_NOTE');",
        "}",
      ].join("\n"),
    );
    const verify = makeFunction("verify", {
      observe: [
        {
          on: "tool_after",
          tool: "edit",
          when_output: { contains: "PASS" },
          set_evidence: "verified",
        },
      ],
    });
    const handlerFn = makeFunction("handled", {
      filePath: join(dir, "handled.md"),
      handlers: "fn-handlers.ts",
    });
    const role = makeRole();
    const pipeline = await buildPipeline(dir, role, [verify, handlerFn]);
    pipeline.state.sessionAgentRegistry.set("sess-after-fn", "agent-a");
    functionSessionState.activate("sess-after-fn", ["verify", "handled"]);
    functionRuntime.init("sess-after-fn", "verify", 1);
    functionRuntime.init("sess-after-fn", "handled", 1);
    try {
      await runPiToolAfter(
        {
          type: "tool_result",
          toolCallId: "call-2",
          toolName: "edit",
          input: { path: "src/a.ts" },
          content: [{ type: "text", text: "PASS: applied" }],
          isError: false,
        },
        {
          state: pipeline.state,
          deps: pipeline.deps,
          ctx: { sessionManager: { getSessionId: () => "sess-after-fn" } },
        },
      );
      const verifyState = functionRuntime.get("sess-after-fn", "verify")!;
      expect(verifyState.evidenceObserved.verified).toBe(true);
      expect(verifyState.toolsObserved).toContain("edit");
      expect((globalThis as Record<string, unknown>).__piOnToolAfter).toEqual([
        { tool: "edit", args: { path: "src/a.ts" } },
      ]);
      expect(pipeline.state.pendingCorrections.get("sess-after-fn")).toContain("ON_TOOL_AFTER_NOTE");

      // An error result carries the shared error marker into custom-hook output.
      const captured: unknown[] = [];
      const originalRunHooks = pipeline.deps.customHooks.runHooks.bind(pipeline.deps.customHooks);
      pipeline.deps.customHooks.runHooks = async (_event, _phase, _ctxFactory, input) => {
        captured.push((input as { output?: unknown }).output);
        return originalRunHooks(_event, _phase, _ctxFactory, input);
      };
      await runPiToolAfter(
        {
          type: "tool_result",
          toolCallId: "call-3",
          toolName: "edit",
          input: {},
          content: [{ type: "text", text: "FAILED" }],
          isError: true,
        },
        {
          state: pipeline.state,
          deps: pipeline.deps,
          ctx: { sessionManager: { getSessionId: () => "sess-after-fn" } },
        },
      );
      expect(captured[0]).toBe("[tool error]\nFAILED");
    } finally {
      await pipeline.dispose();
    }
  });

  it("contains handler failures and returns undefined without touching the result", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-tool-after-error-"));
    TempDirs.push(dir);
    const role = makeRole();
    const pipeline = await buildPipeline(dir, role);
    pipeline.deps.customHooks.runHooks = () => {
      throw new Error("hook pipeline exploded");
    };
    try {
      const event = {
        type: "tool_result",
        toolCallId: "call-4",
        toolName: "bash",
        input: { command: "true" },
        content: [{ type: "text", text: "ok" }],
        isError: false,
      };
      const snapshot = JSON.stringify(event);
      const result = await runPiToolAfter(event, {
        state: pipeline.state,
        deps: pipeline.deps,
        ctx: { sessionManager: { getSessionId: () => "sess-after-error" } },
      });
      expect(result).toBeUndefined();
      expect(JSON.stringify(event)).toBe(snapshot);
    } finally {
      await pipeline.dispose();
    }
  });
});
