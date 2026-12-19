/**
 * Pi hook pipeline tests (subtask S6).
 *
 * Verifies `src/platform/adapters/pi/hooks/hook-pipeline.ts`:
 *   1. **session.idle** through the bridge triggers
 *      dispatchManager.handleSessionIdle and then, for an active function
 *      whose continue_until is unmet, a continuation prompt — a
 *      `session.prompt` call whose text contains the auto-continue
 *      `<system-reminder>`.
 *   2. A **custom hook** declared in a role's `config.hooks.custom` is
 *      registered into the pipeline's CustomHookRegistry and fires on the
 *      matching event.
 *   3. **functionRuntime state persistence**: state written under the
 *      pipeline dir is recovered by a fresh pipeline pointed at the same
 *      dir (setStoreDirectory + recover, hook-service.ts:59-66 pattern).
 *   4. The pipeline is the single dispatch path: session.status /
 *      session.error / message.updated canonical events route through
 *      handleEvent into the dispatchManager (no ad-hoc handlers remain).
 *   5. The assembled HookDeps shape: session = the provided client,
 *      dir, role maps, loopManager, notificationManager passthrough,
 *      builtInHooks/recoveryEngine omitted.
 *
 * @module
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { createPiHookPipeline } from "../../../../../src/platform/adapters/pi/hooks/hook-pipeline.ts";
import { PiEventBridge } from "../../../../../src/platform/adapters/pi/hooks/event-bridge.ts";
import {
  FunctionRuntimeManager,
  functionRuntime,
} from "../../../../../src/function/runtime-state.ts";
import { SessionSignalLedger } from "../../../../../src/signal/session-signal-ledger.ts";
import { functionSessionState } from "../../../../../src/function/session-state.ts";
import { runPiSystemTransform } from "../../../../../src/platform/adapters/pi/hooks/system-transform.ts";
import { HookState } from "../../../../../src/hooks/state.ts";
import { MemoryStore } from "../../../../../src/memory/store.ts";
import type { ISessionClient } from "../../../../../src/platform/ports/session-client.ts";
import type { DispatchManager } from "../../../../../src/dispatch/core/manager.ts";
import type { LoopCoordinator } from "../../../../../src/loop/coordinator.ts";
import type { ResolvedRole, ResolvedFunction } from "../../../../../src/types.ts";

// ── Fixtures ────────────────────────────────────────────────────────────────

interface PromptRecord {
  id: string;
  text: string;
  agent?: string;
}

/** Recordable ISessionClient — prompt() captures calls, others are inert. */
function makeSessionClient(): ISessionClient & { prompts: PromptRecord[] } {
  const prompts: PromptRecord[] = [];
  const client = {
    prompts,
    async prompt(
      id: string,
      options: {
        parts: Array<{ type: string; text: string }>;
        agent?: string;
      },
    ): Promise<{ id: string } | null> {
      prompts.push({
        id,
        text: options.parts.map((p) => p.text).join("\n"),
        agent: options.agent,
      });
      return { id };
    },
    async messages(): Promise<never[]> {
      return [];
    },
    async list(): Promise<never[]> {
      return [];
    },
    async get(): Promise<null> {
      return null;
    },
    async children(): Promise<never[]> {
      return [];
    },
    async todo(): Promise<never[]> {
      return [];
    },
    async diff(): Promise<never[]> {
      return [];
    },
    async fork(): Promise<null> {
      return null;
    },
    async status(): Promise<{ type: string } | null> {
      return { type: "idle" };
    },
    async promptSync(): Promise<{ parts: [] } | null> {
      return { parts: [] };
    },
    async create(): Promise<null> {
      return null;
    },
    async abort(): Promise<boolean> {
      return true;
    },
  } as ISessionClient & { prompts: PromptRecord[] };
  return client;
}

/** DispatchManager spy covering the handleEvent lifecycle surface. */
function makeDispatchManager(): {
  calls: {
    idle: string[];
    status: Array<[string, string]>;
    error: Array<[string, unknown]>;
    deleted: string[];
    messageUpdated: string[];
  };
  manager: DispatchManager;
} {
  const calls = {
    idle: [] as string[],
    status: [] as Array<[string, string]>,
    error: [] as Array<[string, unknown]>,
    deleted: [] as string[],
    messageUpdated: [] as string[],
  };
  const manager = {
    handleSessionIdle: async (sid: string) => {
      calls.idle.push(sid);
    },
    handleSessionStatus: async (sid: string, statusType: string) => {
      calls.status.push([sid, statusType]);
    },
    handleSessionError: async (sid: string, err: unknown) => {
      calls.error.push([sid, err]);
    },
    handleSessionDeleted: async (sid: string) => {
      calls.deleted.push(sid);
    },
    handleMessageUpdated: (sid: string) => {
      calls.messageUpdated.push(sid);
    },
    isSyncSession: () => false,
    getInflightCount: () => 0,
    getTasksByParent: () => [],
  } as unknown as DispatchManager;
  return { calls, manager };
}

/** Minimal LoopCoordinator stub — never a loop origin, no loop state. */
function makeLoopManager(): LoopCoordinator {
  return {
    isActiveLoopOrigin: () => false,
    isLoopSession: () => false,
    getLoopState: () => undefined,
  } as unknown as LoopCoordinator;
}

function makeRole(overrides?: Partial<ResolvedRole>): ResolvedRole {
  return {
    id: "test-role",
    config: {
      name: "Test Role",
      description: "A test role for the Pi hook pipeline",
      prompt: "You are a test role.",
    },
    prompt: "You are a test role.",
    skills: [],
    functions: [],
    references: [],
    subagents: [],
    ...overrides,
  };
}

function makeFunction(
  name: string,
  overrides?: Partial<ResolvedFunction>,
): ResolvedFunction {
  return {
    name,
    description: "test function",
    content: "test content",
    filePath: `/tmp/${name}.ts`,
    source: "role-local",
    ...overrides,
  };
}

interface BuildOptions {
  bridge: PiEventBridge;
  client: ISessionClient;
  roles: ResolvedRole[];
  roleFunctionsMap: Map<string, ResolvedFunction[]>;
  dispatch: DispatchManager;
  dir: string;
  notificationManager?: unknown;
}

/** Assemble a pipeline with the standard fixture set. */
function buildPipeline(opts: BuildOptions) {
  return createPiHookPipeline({
    eventBridge: opts.bridge,
    session: opts.client,
    resolvedRoles: opts.roles,
    roleFunctionsMap: opts.roleFunctionsMap,
    dispatchManager: opts.dispatch,
    loopManager: makeLoopManager(),
    notificationManager: opts.notificationManager as never,
    dir: opts.dir,
  });
}

let tmpDir: string;

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), "pi-hook-pipeline-"));
});

afterEach(() => {
  functionRuntime.resetAll();
  vi.restoreAllMocks();
  rmSync(tmpDir, { recursive: true, force: true });
});

// ── (a) session.idle → handleSessionIdle + continuation prompt ──────────────

describe("Pi hook pipeline — session.idle", () => {
  it("triggers dispatchManager.handleSessionIdle then a continuation prompt with a reminder for an active function with unmet continue_until", async () => {
    const sid = "sess-cont";
    const fnName = "cont-fn";
    const testFn = makeFunction(fnName, { continue_until: "never_satisfied" });
    const roleFunctionsMap = new Map([["test-role", [testFn]]]);

    const bridge = new PiEventBridge();
    const client = makeSessionClient();
    const { manager, calls } = makeDispatchManager();
    const pipeline = await buildPipeline({
      bridge,
      client,
      roles: [makeRole()],
      roleFunctionsMap,
      dispatch: manager,
      dir: tmpDir,
    });

    // Pre-arm function state the way the chat-message/auto-activate path does.
    functionRuntime.resetAll();
    functionSessionState.clear(sid);
    functionSessionState.activate(sid, [fnName]);
    functionRuntime.init(sid, fnName, 1); // phase "active"

    try {
      await bridge.emit({
        type: "session.idle",
        rawType: "agent_end",
        properties: { sessionID: sid },
      });

      // (1) Dispatch manager sees the idle.
      expect(calls.idle).toEqual([sid]);

      // (2) Exactly ONE continuation prompt with the auto-continue reminder.
      expect(client.prompts).toHaveLength(1);
      expect(client.prompts[0].id).toBe(sid);
      expect(client.prompts[0].text).toContain("<system-reminder>");
      expect(client.prompts[0].text).toContain("[auto-continue");
      expect(functionRuntime.get(sid, fnName)!.continuationCount).toBe(1);
    } finally {
      await pipeline.dispose();
      functionRuntime.resetAll();
      functionSessionState.clear(sid);
    }
  });

  it("does not continue when the active function's continue_until is already met", async () => {
    const sid = "sess-done";
    const fnName = "done-fn";
    // tool_observed("done") is satisfied because toolsObserved contains it.
    const testFn = makeFunction(fnName, { continue_until: "tool_observed(done)" });
    const roleFunctionsMap = new Map([["test-role", [testFn]]]);

    const bridge = new PiEventBridge();
    const client = makeSessionClient();
    const { manager, calls } = makeDispatchManager();
    const pipeline = await buildPipeline({
      bridge,
      client,
      roles: [makeRole()],
      roleFunctionsMap,
      dispatch: manager,
      dir: tmpDir,
    });

    functionRuntime.resetAll();
    functionSessionState.clear(sid);
    functionSessionState.activate(sid, [fnName]);
    const st = functionRuntime.init(sid, fnName, 1);
    st.toolsObserved = ["done"];

    try {
      await bridge.emit({
        type: "session.idle",
        rawType: "agent_end",
        properties: { sessionID: sid },
      });

      expect(calls.idle).toEqual([sid]);
      expect(client.prompts).toHaveLength(0);
      // Satisfied continue_until completes the function.
      expect(functionRuntime.get(sid, fnName)!.phase).toBe("complete");
    } finally {
      await pipeline.dispose();
      functionRuntime.resetAll();
      functionSessionState.clear(sid);
    }
  });
});

// ── (b) custom hooks from role config hooks.custom ──────────────────────────

describe("Pi hook pipeline — custom hooks", () => {
  it("fires a custom hook declared in a role's config.hooks.custom", async () => {
    writeFileSync(
      join(tmpDir, "record-hook.ts"),
      [
        `export const onEvent = (ctx: any, input: any): void => {`,
        `  const g = globalThis as any;`,
        `  g.__piHookFired ??= [];`,
        `  g.__piHookFired.push({ type: input.type, sessionID: ctx.sessionID });`,
        `};`,
      ].join("\n"),
    );

    const role = makeRole({
      config: {
        name: "Test Role",
        description: "A test role for the Pi hook pipeline",
        prompt: "You are a test role.",
        hooks: {
          custom: [
            {
              name: "record-hook",
              events: ["event"],
              module: "./record-hook.ts",
            },
          ],
        },
      },
    });

    const bridge = new PiEventBridge();
    const client = makeSessionClient();
    const { manager } = makeDispatchManager();
    const pipeline = await buildPipeline({
      bridge,
      client,
      roles: [role],
      roleFunctionsMap: new Map(),
      dispatch: manager,
      dir: tmpDir,
    });

    try {
      (globalThis as Record<string, unknown>).__piHookFired = [];
      await bridge.emit({
        type: "session.idle",
        rawType: "agent_end",
        properties: { sessionID: "sess-hook" },
      });

      const fired = (globalThis as Record<string, unknown>).__piHookFired as
        | Array<{ type: string; sessionID?: string }>
        | undefined;
      expect(fired).toBeDefined();
      expect(fired!).toHaveLength(1);
      expect(fired![0]).toEqual({
        type: "session.idle",
        sessionID: "sess-hook",
      });
    } finally {
      delete (globalThis as Record<string, unknown>).__piHookFired;
      await pipeline.dispose();
    }
  });

  it("resolves a custom hook module relative to the role directory instead of the pipeline dir", async () => {
    const roleDir = join(tmpDir, "roles", "probe-role");
    const pipelineDir = join(tmpDir, "workspace");
    mkdirSync(join(roleDir, "hooks"), { recursive: true });
    mkdirSync(pipelineDir, { recursive: true });
    writeFileSync(
      join(roleDir, "hooks", "probe.mjs"),
      [
        `export const onEvent = (ctx, input) => {`,
        `  globalThis.__piRoleRelativeHookFired = { type: input.type, sessionID: ctx.sessionID };`,
        `};`,
      ].join("\n"),
    );

    const role = makeRole({
      directory: roleDir,
      config: {
        name: "Probe Role",
        description: "A role whose hook lives under its own directory",
        prompt: "You are a test role.",
        hooks: {
          custom: [
            {
              name: "probe-hook",
              events: ["event"],
              module: "./hooks/probe.mjs",
            },
          ],
        },
      },
    });

    const bridge = new PiEventBridge();
    const pipeline = await buildPipeline({
      bridge,
      client: makeSessionClient(),
      roles: [role],
      roleFunctionsMap: new Map(),
      dispatch: makeDispatchManager().manager,
      dir: pipelineDir,
    });

    try {
      (globalThis as Record<string, unknown>).__piRoleRelativeHookFired = undefined;
      await bridge.emit({
        type: "session.idle",
        rawType: "agent_end",
        properties: { sessionID: "sess-role-hook" },
      });
      expect((globalThis as Record<string, unknown>).__piRoleRelativeHookFired).toEqual({
        type: "session.idle",
        sessionID: "sess-role-hook",
      });
    } finally {
      delete (globalThis as Record<string, unknown>).__piRoleRelativeHookFired;
      await pipeline.dispose();
    }
  });

  it("registers no hooks when a role has no hooks.custom config", async () => {
    const bridge = new PiEventBridge();
    const client = makeSessionClient();
    const { manager } = makeDispatchManager();
    const pipeline = await buildPipeline({
      bridge,
      client,
      roles: [makeRole()],
      roleFunctionsMap: new Map(),
      dispatch: manager,
      dir: tmpDir,
    });

    try {
      expect(pipeline.deps.customHooks.getHooks("event", "after")).toHaveLength(0);
    } finally {
      await pipeline.dispose();
    }
  });

  it("disposes already-registered custom hooks when a later registration fails", async () => {
    writeFileSync(
      join(tmpDir, "dispose-hook.ts"),
      [
        `export const onDispose = (): void => {`,
        `  const g = globalThis as any;`,
        `  g.__piHookDisposed = (g.__piHookDisposed ?? 0) + 1;`,
        `};`,
      ].join("\n"),
    );
    const role = makeRole({
      config: {
        name: "Test Role",
        description: "A test role for the Pi hook pipeline",
        prompt: "You are a test role.",
        hooks: {
          custom: [
            { name: "dispose-hook", events: ["event"], module: "./dispose-hook.ts" },
            {
              name: "broken-hook",
              events: 5 as never,
              module: "./missing-hook.ts",
            },
          ],
        },
      },
    });
    (globalThis as Record<string, unknown>).__piHookDisposed = 0;
    try {
      await expect(
        buildPipeline({
          bridge: new PiEventBridge(),
          client: makeSessionClient(),
          roles: [role],
          roleFunctionsMap: new Map(),
          dispatch: makeDispatchManager().manager,
          dir: tmpDir,
        }),
      ).rejects.toThrow();
      expect((globalThis as Record<string, unknown>).__piHookDisposed).toBe(1);
    } finally {
      delete (globalThis as Record<string, unknown>).__piHookDisposed;
    }
  });
});

// ── (c) functionRuntime persistence + recovery ──────────────────────────────

describe("Pi hook pipeline — persistent state recovery", () => {
  it("persists functionRuntime state under the pipeline dir and recovers it on a fresh pipeline", async () => {
    const sid = "sess-persist";
    const fnName = "persist-fn";
    const roleFunctionsMap = new Map([["test-role", [makeFunction(fnName)]]]);

    const bridge1 = new PiEventBridge();
    const pipeline1 = await buildPipeline({
      bridge: bridge1,
      client: makeSessionClient(),
      roles: [makeRole()],
      roleFunctionsMap,
      dispatch: makeDispatchManager().manager,
      dir: tmpDir,
    });

    try {
      functionRuntime.resetAll();
      const st = functionRuntime.init(sid, fnName, 1);
      st.phase = "active";
      st.continuationCount = 2;
      functionRuntime.markDirty();
      functionRuntime.flushSync();

      // State file landed under the dir.
      const stateDir = join(tmpDir, ".rolebox", "state");
      expect(existsSync(stateDir)).toBe(true);
      const files = readdirSync(stateDir).filter((f) => f.startsWith("fnstate-"));
      expect(files.length).toBeGreaterThan(0);

      // A second pipeline against the same dir recovers the persisted state.
      const bridge2 = new PiEventBridge();
      const pipeline2 = await buildPipeline({
        bridge: bridge2,
        client: makeSessionClient(),
        roles: [makeRole()],
        roleFunctionsMap,
        dispatch: makeDispatchManager().manager,
        dir: tmpDir,
      });

      try {
        const restored = functionRuntime.get(sid, fnName);
        expect(restored).toBeDefined();
        expect(restored!.phase).toBe("active");
        expect(restored!.continuationCount).toBe(2);
      } finally {
        await pipeline2.dispose();
      }
    } finally {
      await pipeline1.dispose();
      functionRuntime.resetAll();
      functionSessionState.clear(sid);
    }
  });
});

// ── single dispatch path (replaces the five ad-hoc bridge handlers) ─────────

describe("Pi hook pipeline — single handleEvent dispatch", () => {
  it("routes session.status through handleEvent to dispatchManager.handleSessionStatus", async () => {
    const bridge = new PiEventBridge();
    const { manager, calls } = makeDispatchManager();
    const pipeline = await buildPipeline({
      bridge,
      client: makeSessionClient(),
      roles: [makeRole()],
      roleFunctionsMap: new Map(),
      dispatch: manager,
      dir: tmpDir,
    });

    try {
      await bridge.emit({
        type: "session.status",
        rawType: "agent_settled",
        properties: { sessionID: "sess-status", status: "idle" },
      });
      expect(calls.status).toEqual([["sess-status", "idle"]]);
    } finally {
      await pipeline.dispose();
    }
  });

  it("routes session.error and message.updated into the dispatchManager", async () => {
    const bridge = new PiEventBridge();
    const { manager, calls } = makeDispatchManager();
    const pipeline = await buildPipeline({
      bridge,
      client: makeSessionClient(),
      roles: [makeRole()],
      roleFunctionsMap: new Map(),
      dispatch: manager,
      dir: tmpDir,
    });

    try {
      await bridge.emit({
        type: "session.error",
        rawType: "process.error",
        properties: { sessionID: "sess-err", error: "boom" },
      });
      expect(calls.error).toEqual([["sess-err", "boom"]]);

      await bridge.emit({
        type: "message.updated",
        rawType: "message_update",
        properties: { info: { sessionID: "sess-msg" } },
      });
      expect(calls.messageUpdated).toEqual(["sess-msg"]);
    } finally {
      await pipeline.dispose();
    }
  });

  it("unsubscribe() detaches the bridge — later events never reach handleEvent", async () => {
    const bridge = new PiEventBridge();
    const { manager, calls } = makeDispatchManager();
    const pipeline = await buildPipeline({
      bridge,
      client: makeSessionClient(),
      roles: [makeRole()],
      roleFunctionsMap: new Map(),
      dispatch: manager,
      dir: tmpDir,
    });

    pipeline.unsubscribe();
    await bridge.emit({
      type: "session.error",
      rawType: "process.error",
      properties: { sessionID: "sess-unsub", error: "late" },
    });
    expect(calls.error).toEqual([]);
  });
});

// ── HookDeps shape ──────────────────────────────────────────────────────────

describe("Pi hook pipeline — HookDeps assembly", () => {
  it("assembles the full HookDeps from the provided options (builtInHooks omitted)", async () => {
    const bridge = new PiEventBridge();
    const client = makeSessionClient();
    const { manager } = makeDispatchManager();
    const notificationManager = { mock: true };
    const roleFunctionsMap = new Map<string, ResolvedFunction[]>();
    const pipeline = await buildPipeline({
      bridge,
      client,
      roles: [makeRole()],
      roleFunctionsMap,
      dispatch: manager,
      dir: tmpDir,
      notificationManager,
    });

    try {
      expect(pipeline.deps.session).toBe(client);
      expect(pipeline.deps.dir).toBe(tmpDir);
      expect(pipeline.deps.dispatchManager).toBe(manager);
      expect(pipeline.deps.loopManager).toBeDefined();
      expect(pipeline.deps.roleMap.get("test-role")).toBeDefined();
      expect(pipeline.deps.roleFunctionsMap).toBe(roleFunctionsMap);
      expect(pipeline.deps.customHooks).toBeDefined();
      expect(pipeline.deps.notificationManager).toBe(notificationManager as never);
      // Recovery/built-in engine is opencode-only — omitted on Pi.
      expect(pipeline.deps.builtInHooks).toBeUndefined();
      expect(pipeline.deps.recoveryEngine).toBeUndefined();
    } finally {
      await pipeline.dispose();
    }
  });
});


describe("Pi hook pipeline — memory store lifecycle", () => {
  function roleWithMemory(inject: boolean): ResolvedRole {
    return makeRole({
      config: {
        name: "Test Role",
        description: "memory role",
        prompt: "You are a test role.",
        // Focus/recall are independent of summary injection; disable them in
        // the `inject: false` case so this test isolates summary-store reuse.
        memory: {
          inject,
          max_inject: 5,
          min_relevance: "medium",
          scope: "both",
          ...(inject ? {} : { session_focus: false, recall: false }),
        },
      },
    });
  }

  it("opens one lazy store across system transforms and closes it on dispose", async () => {
    const open = vi.spyOn(MemoryStore, "open");
    const sid = "sess-pipeline-memory";
    const disabledBridge = new PiEventBridge();
    const disabled = await buildPipeline({
      bridge: disabledBridge,
      client: makeSessionClient(),
      roles: [roleWithMemory(false)],
      roleFunctionsMap: new Map(),
      dispatch: makeDispatchManager().manager,
      dir: tmpDir,
    });
    try {
      await runPiSystemTransform(
        { event: { systemPrompt: "base", sessionID: sid }, activeAgent: { get: () => "test-role" } },
        new HookState(),
        disabled.deps,
      );
      expect(open).not.toHaveBeenCalled();
    } finally {
      await disabled.dispose();
    }

    const bridge = new PiEventBridge();
    const pipeline = await buildPipeline({
      bridge,
      client: makeSessionClient(),
      roles: [roleWithMemory(true)],
      roleFunctionsMap: new Map(),
      dispatch: makeDispatchManager().manager,
      dir: tmpDir,
    });
    try {
      for (let i = 0; i < 2; i++) {
        const prompt = await runPiSystemTransform(
          { event: { systemPrompt: "base", sessionID: sid }, activeAgent: { get: () => "test-role" } },
          new HookState(),
          pipeline.deps,
        );
        expect(prompt).toContain("## Memory workflow");
      }
      expect(open).toHaveBeenCalledTimes(1);
      const first = pipeline.deps.memoryStoreProvider!();
      const second = pipeline.deps.memoryStoreProvider!();
      expect(first).toBe(second);
      const close = vi.spyOn(first as MemoryStore, "close");
      await pipeline.dispose();
      expect(close).toHaveBeenCalledTimes(1);
    } finally {
      await pipeline.dispose();
    }
  });
});

describe("Pi hook pipeline — persistent store DI and cleanup", () => {
  it("defaults to the shared runtime/ledger instances exposed on the pipeline", async () => {
    const pipeline = await buildPipeline({
      bridge: new PiEventBridge(),
      client: makeSessionClient(),
      roles: [makeRole()],
      roleFunctionsMap: new Map(),
      dispatch: makeDispatchManager().manager,
      dir: tmpDir,
    });
    try {
      expect(pipeline.stores.functionRuntime).toBe(functionRuntime);
    } finally {
      await pipeline.dispose();
    }
  });

  it("wires/recover injected stores, routes them to custom hook deps, and flushes them on dispose", async () => {
    const sid = "sess-injected";
    const fnName = "injected-fn";
    // Seed persisted state for the injected runtime to recover from disk.
    const seed = new FunctionRuntimeManager();
    seed.setStoreDirectory(tmpDir);
    const seeded = seed.init(sid, fnName, 1);
    seeded.phase = "gated";
    seeded.evidenceObserved["paused"] = true;
    seed.markDirty();
    seed.flushSync();

    functionRuntime.resetAll();
    const injectedRuntime = new FunctionRuntimeManager();
    const injectedLedger = new SessionSignalLedger();
    writeFileSync(
      join(tmpDir, "read-fn-state.ts"),
      [
        "export const onEvent = (ctx: any): void => {",
        "  const g = globalThis as any;",
        '  g.__piInjectedFnPhase = ctx.getFunctionState?.("injected-fn")?.phase;',
        "};",
      ].join("\n"),
    );
    const role = makeRole({
      config: {
        name: "Test Role",
        description: "A test role",
        prompt: "You are a test role.",
        hooks: {
          custom: [
            { name: "read-fn-state", events: ["event"], module: "./read-fn-state.ts" },
          ],
        },
      },
    });
    const bridge = new PiEventBridge();
    const pipeline = await createPiHookPipeline({
      eventBridge: bridge,
      session: makeSessionClient(),
      resolvedRoles: [role],
      roleFunctionsMap: new Map(),
      dispatchManager: makeDispatchManager().manager,
      loopManager: makeLoopManager(),
      dir: tmpDir,
      stores: { functionRuntime: injectedRuntime, sessionSignalLedger: injectedLedger },
    });
    try {
      expect(pipeline.stores.functionRuntime).toBe(injectedRuntime);
      expect(pipeline.stores.sessionSignalLedger).toBe(injectedLedger);
      expect(injectedRuntime.get(sid, fnName)?.phase).toBe("gated");
      // The shared process singleton is untouched by the injected pipeline.
      expect(functionRuntime.get(sid, fnName)).toBeUndefined();

      (globalThis as Record<string, unknown>).__piInjectedFnPhase = undefined;
      await bridge.emit({
        type: "session.status",
        rawType: "agent_settled",
        properties: { sessionID: sid, status: "idle" },
      });
      expect((globalThis as Record<string, unknown>).__piInjectedFnPhase).toBe("gated");

      const runtimeFlush = vi.spyOn(injectedRuntime, "flushSync");
      const ledgerFlush = vi.spyOn(injectedLedger, "flushSync");
      injectedRuntime.markDirty();
      await pipeline.dispose();
      expect(runtimeFlush).toHaveBeenCalled();
      expect(ledgerFlush).toHaveBeenCalled();
    } finally {
      delete (globalThis as Record<string, unknown>).__piInjectedFnPhase;
      await pipeline.dispose();
    }
  });
});
