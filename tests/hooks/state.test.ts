import { describe, it, expect } from "vitest";
import { HookState, hookState } from "../../src/hooks/state.ts";
import { createHookContext } from "../../src/hooks/context.ts";
import type { DispatchManager } from "../../src/dispatch/core/manager.ts";
import type { LoopCoordinator } from "../../src/loop/coordinator.ts";
import type { LoopStore } from "../../src/loop/loop-store.ts";

function fake<T>(label: string): T {
  return { label } as unknown as T;
}

describe("HookState", () => {
  it("initializes with empty collections and defaults", () => {
    const state = new HookState();
    expect(state.managerMap.size).toBe(0);
    expect(state.loopManagerMap.size).toBe(0);
    expect(state.loopStoreMap.size).toBe(0);
    expect(state.pendingCorrections.size).toBe(0);
    expect(state.userMessagedSessions.size).toBe(0);
    expect(state.userMessagedThisTurn.size).toBe(0);
    expect(state.sessionAgentRegistry.size).toBe(0);
    expect(state.roleAutoActivateMap.size).toBe(0);
    expect(state.roleLockedMap.size).toBe(0);
    expect(state.autoActivatedSessions.size).toBe(0);
    expect(state.activeLoopManager).toBeUndefined();
    expect(state.shutdownRegistered).toBe(false);
  });

  it("clearSession drops only the deleted session's hook state", () => {
    const state = new HookState();
    for (const sid of ["delete-me", "keep-me"]) {
      state.pendingCorrections.set(sid, "correction");
      state.userMessagedSessions.add(sid);
      state.userMessagedThisTurn.add(sid);
      state.sessionAgentRegistry.set(sid, "agent");
      state.autoActivatedSessions.add(sid);
    }
    state.roleAutoActivateMap.set("role-a", ["fn1"]);
    state.roleLockedMap.set("role-a", true);

    state.clearSession("delete-me");

    expect(state.pendingCorrections.has("delete-me")).toBe(false);
    expect(state.userMessagedSessions.has("delete-me")).toBe(false);
    expect(state.userMessagedThisTurn.has("delete-me")).toBe(false);
    expect(state.sessionAgentRegistry.has("delete-me")).toBe(false);
    expect(state.autoActivatedSessions.has("delete-me")).toBe(false);

    expect(state.pendingCorrections.get("keep-me")).toBe("correction");
    expect(state.userMessagedSessions.has("keep-me")).toBe(true);
    expect(state.userMessagedThisTurn.has("keep-me")).toBe(true);
    expect(state.sessionAgentRegistry.get("keep-me")).toBe("agent");
    expect(state.autoActivatedSessions.has("keep-me")).toBe(true);

    // Role-scoped and runtime-owned state is outside clearSession's scope.
    expect(state.roleAutoActivateMap.get("role-a")).toEqual(["fn1"]);
    expect(state.roleLockedMap.get("role-a")).toBe(true);
  });

  it("clearRole drops only the requested role's configuration snapshots", () => {
    const state = new HookState();
    state.roleAutoActivateMap.set("role-a", ["fn1"]);
    state.roleAutoActivateMap.set("role-b", ["fn2"]);
    state.roleLockedMap.set("role-a", true);
    state.roleLockedMap.set("role-b", false);

    state.clearRole("role-a");

    expect(state.roleAutoActivateMap.has("role-a")).toBe(false);
    expect(state.roleLockedMap.has("role-a")).toBe(false);
    expect(state.roleAutoActivateMap.get("role-b")).toEqual(["fn2"]);
    expect(state.roleLockedMap.get("role-b")).toBe(false);
  });

  it("clearDirectory drops runtime caches for one directory and its active loop manager", () => {
    const state = new HookState();
    const managerA = fake<DispatchManager>("manager-a");
    const managerB = fake<DispatchManager>("manager-b");
    const loopA = fake<LoopCoordinator>("loop-a");
    const loopB = fake<LoopCoordinator>("loop-b");
    const storeA = fake<LoopStore>("store-a");
    const storeB = fake<LoopStore>("store-b");
    state.managerMap.set("dir-a", managerA);
    state.managerMap.set("dir-b", managerB);
    state.loopManagerMap.set("dir-a", loopA);
    state.loopManagerMap.set("dir-b", loopB);
    state.loopStoreMap.set("dir-a", storeA);
    state.loopStoreMap.set("dir-b", storeB);
    state.activeLoopManager = loopA;

    state.clearDirectory("dir-a");

    expect(state.managerMap.has("dir-a")).toBe(false);
    expect(state.loopManagerMap.has("dir-a")).toBe(false);
    expect(state.loopStoreMap.has("dir-a")).toBe(false);
    expect(state.managerMap.get("dir-b")).toBe(managerB);
    expect(state.loopManagerMap.get("dir-b")).toBe(loopB);
    expect(state.loopStoreMap.get("dir-b")).toBe(storeB);
    expect(state.activeLoopManager).toBeUndefined();

    state.activeLoopManager = loopB;
    state.clearDirectory("dir-a");
    expect(state.activeLoopManager).toBe(loopB);
  });

  it("clearAll clears every collection in place and resets lifecycle flags", () => {
    const state = new HookState();
    const liveViews = {
      managerMap: state.managerMap,
      loopManagerMap: state.loopManagerMap,
      loopStoreMap: state.loopStoreMap,
      pendingCorrections: state.pendingCorrections,
      userMessagedSessions: state.userMessagedSessions,
      userMessagedThisTurn: state.userMessagedThisTurn,
      sessionAgentRegistry: state.sessionAgentRegistry,
      roleAutoActivateMap: state.roleAutoActivateMap,
      roleLockedMap: state.roleLockedMap,
      autoActivatedSessions: state.autoActivatedSessions,
    };
    const loop = fake<LoopCoordinator>("loop");
    state.managerMap.set("dir", fake<DispatchManager>("manager"));
    state.loopManagerMap.set("dir", loop);
    state.loopStoreMap.set("dir", fake<LoopStore>("store"));
    state.activeLoopManager = loop;
    state.pendingCorrections.set("sid", "correction");
    state.userMessagedSessions.add("sid");
    state.userMessagedThisTurn.add("sid");
    state.sessionAgentRegistry.set("sid", "role");
    state.roleAutoActivateMap.set("role", ["fn1"]);
    state.roleLockedMap.set("role", true);
    state.autoActivatedSessions.add("sid");
    state.shutdownRegistered = true;

    state.clearAll();
    state.clearAll();

    for (const collection of Object.values(liveViews)) {
      expect(collection.size).toBe(0);
    }
    expect(state.managerMap).toBe(liveViews.managerMap);
    expect(state.loopManagerMap).toBe(liveViews.loopManagerMap);
    expect(state.loopStoreMap).toBe(liveViews.loopStoreMap);
    expect(state.pendingCorrections).toBe(liveViews.pendingCorrections);
    expect(state.userMessagedSessions).toBe(liveViews.userMessagedSessions);
    expect(state.userMessagedThisTurn).toBe(liveViews.userMessagedThisTurn);
    expect(state.sessionAgentRegistry).toBe(liveViews.sessionAgentRegistry);
    expect(state.roleAutoActivateMap).toBe(liveViews.roleAutoActivateMap);
    expect(state.roleLockedMap).toBe(liveViews.roleLockedMap);
    expect(state.autoActivatedSessions).toBe(liveViews.autoActivatedSessions);
    expect(state.activeLoopManager).toBeUndefined();
    expect(state.shutdownRegistered).toBe(false);

    // Live views keep working after a reset.
    state.pendingCorrections.set("sid", "after-reset");
    expect(liveViews.pendingCorrections.get("sid")).toBe("after-reset");
  });

  it("isolates independent instances and the default compatibility singleton", () => {
    expect(hookState).toBeInstanceOf(HookState);
    const stateA = new HookState();
    const stateB = new HookState();
    const managerA = fake<DispatchManager>("manager-a");
    const managerB = fake<DispatchManager>("manager-b");
    for (const [state, suffix] of [[stateA, "a"], [stateB, "b"]] as const) {
      state.managerMap.set(`dir-${suffix}`, suffix === "a" ? managerA : managerB);
      state.pendingCorrections.set("shared-session", suffix);
      state.sessionAgentRegistry.set("shared-session", `role-${suffix}`);
      state.roleAutoActivateMap.set(`role-${suffix}`, [`fn-${suffix}`]);
      state.roleLockedMap.set(`role-${suffix}`, suffix === "a");
      state.autoActivatedSessions.add("shared-session");
    }

    stateA.clearSession("shared-session");
    stateA.clearRole("role-a");
    stateA.clearDirectory("dir-a");

    expect(stateB.managerMap.get("dir-b")).toBe(managerB);
    expect(stateB.pendingCorrections.get("shared-session")).toBe("b");
    expect(stateB.sessionAgentRegistry.get("shared-session")).toBe("role-b");
    expect(stateB.roleAutoActivateMap.get("role-b")).toEqual(["fn-b"]);
    expect(stateB.roleLockedMap.get("role-b")).toBe(false);
    expect(stateB.autoActivatedSessions.has("shared-session")).toBe(true);
  });

  it("keeps concurrently injected corrections isolated per instance", async () => {
    const stateA = new HookState();
    const stateB = new HookState();
    const contextA = createHookContext(stateA, {
      hookName: "[custom.before]",
      logName: "hook:test-a",
      sessionID: "shared-session",
    });
    const contextB = createHookContext(stateB, {
      hookName: "[custom.before]",
      logName: "hook:test-b",
      sessionID: "shared-session",
    });

    const injectAll = async (ctx: { inject(text: string): void }, prefix: string) => {
      for (let index = 0; index < 5; index += 1) {
        ctx.inject(`${prefix}-${index}`);
        await Promise.resolve();
      }
    };
    await Promise.all([injectAll(contextA, "a"), injectAll(contextB, "b")]);

    expect(stateA.pendingCorrections.get("shared-session")).toBe("a-0\na-1\na-2\na-3\na-4");
    expect(stateB.pendingCorrections.get("shared-session")).toBe("b-0\nb-1\nb-2\nb-3\nb-4");
    expect(hookState.pendingCorrections.has("shared-session")).toBe(false);
  });
});
