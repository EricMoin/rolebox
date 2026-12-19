/**
 * Pi `|loop|` activation through the shared chat-message pipeline: once the
 * Pi hook pipeline's HookState carries the active LoopCoordinator, a user
 * message activates the loop function and registers the loop.
 */

import { describe, expect, it, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createPiHookPipeline } from "../../../../../src/platform/adapters/pi/hooks/hook-pipeline.ts";
import { PiEventBridge } from "../../../../../src/platform/adapters/pi/hooks/event-bridge.ts";
import { runPiChatActivation } from "../../../../../src/platform/adapters/pi/hooks/chat-activation.ts";
import { HookState } from "../../../../../src/hooks/state.ts";
import { functionSessionState } from "../../../../../src/function/session-state.ts";
import { functionRuntime } from "../../../../../src/function/runtime-state.ts";
import type { ResolvedRole } from "../../../../../src/types.ts";
import type { DispatchManager } from "../../../../../src/dispatch/core/manager.ts";
import type { LoopCoordinator } from "../../../../../src/loop/coordinator.ts";

function makeRole(): ResolvedRole {
  return {
    id: "agent-a",
    config: { name: "Agent A", description: "A", prompt: "You are A." },
    prompt: "You are A.",
    skills: [],
    functions: [],
    references: [],
    subagents: [],
  };
}

const Dirs: string[] = [];

afterEach(() => {
  functionRuntime.resetAll();
  for (const sid of ["sess-pi-loop-activation"]) functionSessionState.clear(sid);
  for (const dir of Dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("Pi |loop| activation", () => {
  it("starts a loop through the shared chat-message pipeline when HookState has the coordinator", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-loop-activation-"));
    Dirs.push(dir);
    const pipeline = await createPiHookPipeline({
      eventBridge: new PiEventBridge(),
      session: { messages: async () => [] } as never,
      resolvedRoles: [makeRole()],
      roleFunctionsMap: new Map(),
      dispatchManager: {} as DispatchManager,
      loopManager: {} as LoopCoordinator,
      dir,
    });
    const registerCalls: Parameters<LoopCoordinator["register"]>[0][] = [];
    const registerSpy = ((input: Parameters<LoopCoordinator["register"]>[0]) => {
      registerCalls.push(input);
      return { ok: true as const };
    }) as unknown as LoopCoordinator["register"];
    pipeline.state.activeLoopManager = {
      register: registerSpy,
      shouldCancelOnUserMessage: () => false,
      cancelNow: async () => {},
      getLoopState: () => undefined,
      isLoopSession: () => false,
      isActiveLoopOrigin: () => false,
    } as unknown as LoopCoordinator;
    try {
      const result = await runPiChatActivation(
        {
          type: "message_start",
          sessionID: "sess-pi-loop-activation",
          messageID: "msg-1",
          message: { role: "user", content: "|loop:2,fresh| refine the parser" },
        },
        {
          state: pipeline.state,
          deps: pipeline.deps,
          activeAgent: { get: () => "agent-a" },
        },
      );
      expect(result.processed).toBe(true);
      expect(registerCalls).toHaveLength(1);
      expect(registerCalls[0]).toEqual({
        originSessionId: "sess-pi-loop-activation",
        agent: "agent-a",
        prompt: "refine the parser",
        mode: "fresh",
        iterations: 2,
        objective: undefined,
      });
      expect(pipeline.state.pendingCorrections.get("sess-pi-loop-activation") ?? "")
        .not.toContain("Loop manager is not available");
      expect(functionSessionState.getActive("sess-pi-loop-activation").has("loop")).toBe(true);
    } finally {
      await pipeline.dispose();
      expect(pipeline.state.activeLoopManager).toBeUndefined();
    }
  });
});
