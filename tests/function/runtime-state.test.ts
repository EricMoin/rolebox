import { describe, it, expect, vi } from "vitest";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { FunctionRuntimeManager } from "../../src/function/runtime-state.js";
import { FunctionRuntimeStore } from "../../src/function/runtime-store.js";
import type { FnState } from "../../src/function/runtime-state.js";

describe("FunctionRuntimeManager", () => {
  it("persists to disk and recovers with kv intact", () => {
    const dir = mkdtempSync(join(tmpdir(), "rt-test-"));
    try {
      const mgr1 = new FunctionRuntimeManager();
      mgr1.setStoreDirectory(dir);
      mgr1.init("sid", "plan", 1);
      const state = mgr1.get("sid", "plan")!;
      state.kv.x = 42;
      state.kv.y = "hello";
      mgr1.flushSync();

      const mgr2 = new FunctionRuntimeManager();
      mgr2.setStoreDirectory(dir);
      mgr2.recover();

      const recovered = mgr2.get("sid", "plan");
      expect(recovered).toBeDefined();
      expect(recovered!.kv.x).toBe(42);
      expect(recovered!.kv.y).toBe("hello");
      expect(recovered!.schemaVersion).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("resets kv on schema skew (different version on re-init)", () => {
    const dir = mkdtempSync(join(tmpdir(), "rt-test-"));
    try {
      const mgr = new FunctionRuntimeManager();
      mgr.setStoreDirectory(dir);

      // Init with version 1, set kv
      const s1 = mgr.init("sid", "plan", 1);
      s1.kv.x = 100;
      s1.phase = "gated";
      mgr.flushSync();

      // Init same fn with version 2 → schema skew → reset
      const s2 = mgr.init("sid", "plan", 2);
      // kv should be reset to empty object, phase back to "active"
      expect(s2.kv).toEqual({});
      expect(s2.phase).toBe("active");
      expect(s2.schemaVersion).toBe(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("markDirty schedules persistence after the debounce window", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rt-test-"));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const saveSpy = vi.spyOn(FunctionRuntimeStore.prototype, "save");
    try {
      const mgr1 = new FunctionRuntimeManager();
      mgr1.setStoreDirectory(dir);
      mgr1.init("sid", "fn-a", 1);
      mgr1.flushSync(); // commit init state so dirty is clear before the mutation
      saveSpy.mockClear();
      mgr1.get("sid", "fn-a")!.kv.count = 1;
      mgr1.markDirty();

      expect(saveSpy).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(499);
      expect(saveSpy).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(saveSpy).toHaveBeenCalledTimes(1);
      expect(await saveSpy.mock.results[0]!.value).toBe(true);

      const mgr2 = new FunctionRuntimeManager();
      mgr2.setStoreDirectory(dir);
      mgr2.recover();
      expect(mgr2.get("sid", "fn-a")!.kv.count).toBe(1);
    } finally {
      saveSpy.mockRestore();
      vi.useRealTimers();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("all returns all functions for a session", () => {
    const mgr = new FunctionRuntimeManager();
    mgr.init("sid", "fn-a", 1);
    mgr.init("sid", "fn-b", 1);
    const all = mgr.all("sid");
    expect(all.size).toBe(2);
    expect(all.has("fn-a")).toBe(true);
    expect(all.has("fn-b")).toBe(true);
  });

  it("all returns empty map for unknown session", () => {
    const mgr = new FunctionRuntimeManager();
    const all = mgr.all("unknown");
    expect(all).toBeInstanceOf(Map);
    expect(all.size).toBe(0);
  });

  it("get returns undefined for unknown session", () => {
    const mgr = new FunctionRuntimeManager();
    expect(mgr.get("unknown", "fn")).toBeUndefined();
  });

  it("clearSession removes state and persists removal", () => {
    const dir = mkdtempSync(join(tmpdir(), "rt-test-"));
    try {
      const mgr1 = new FunctionRuntimeManager();
      mgr1.setStoreDirectory(dir);
      mgr1.init("sid", "plan", 1);
      mgr1.get("sid", "plan")!.kv.x = 99;
      mgr1.flushSync();

      mgr1.clearSession("sid");
      expect(mgr1.get("sid", "plan")).toBeUndefined();
      mgr1.flushSync();

      const mgr2 = new FunctionRuntimeManager();
      mgr2.setStoreDirectory(dir);
      mgr2.recover();
      expect(mgr2.get("sid", "plan")).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("recover is no-op when store not set", () => {
    const mgr = new FunctionRuntimeManager();
    mgr.init("sid", "plan", 1);
    mgr.recover(); // no-op, should not throw
    expect(mgr.get("sid", "plan")).toBeDefined();
  });

  it("recover flushes dirty in-memory state before reloading", () => {
    const dir = mkdtempSync(join(tmpdir(), "rt-recover-dirty-"));
    try {
      const mgr = new FunctionRuntimeManager();
      mgr.setStoreDirectory(dir);
      mgr.init("sid", "plan", 1);
      mgr.get("sid", "plan")!.kv.pending = "kept";
      mgr.markDirty();

      mgr.recover();

      expect(mgr.get("sid", "plan")?.kv.pending).toBe("kept");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("retries a failed async save automatically with backoff", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rt-retry-"));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const saveSpy = vi.spyOn(FunctionRuntimeStore.prototype, "save");
    try {
      const mgr = new FunctionRuntimeManager();
      mgr.setStoreDirectory(dir);
      saveSpy.mockResolvedValueOnce(false);
      mgr.init("sid", "fn", 1);
      mgr.get("sid", "fn")!.kv.value = "retried";

      await vi.advanceTimersByTimeAsync(500);
      expect(saveSpy).toHaveBeenCalledTimes(1);
      await expect(saveSpy.mock.results[0]!.value).resolves.toBe(false);

      await vi.advanceTimersByTimeAsync(1_000);
      expect(saveSpy).toHaveBeenCalledTimes(2);
      await expect(saveSpy.mock.results[1]!.value).resolves.toBe(true);

      const loaded = new FunctionRuntimeStore(dir).load();
      expect(loaded?.get("sid")?.get("fn")?.kv.value).toBe("retried");
    } finally {
      saveSpy.mockRestore();
      vi.useRealTimers();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("FunctionRuntimeManager persistence consistency", () => {
  it("clears old workspace state when the new store has no file", () => {
    const dirA = mkdtempSync(join(tmpdir(), "rt-a-"));
    const dirB = mkdtempSync(join(tmpdir(), "rt-b-"));
    try {
      const mgr = new FunctionRuntimeManager();
      mgr.setStoreDirectory(dirA);
      mgr.init("sid", "fn", 1);
      mgr.flushSync();
      expect(mgr.get("sid", "fn")).toBeDefined();

      mgr.setStoreDirectory(dirB);
      mgr.recover();
      expect(mgr.get("sid", "fn")).toBeUndefined();
      expect(mgr.all("sid").size).toBe(0);
    } finally {
      rmSync(dirA, { recursive: true, force: true });
      rmSync(dirB, { recursive: true, force: true });
    }
  });

  it("flushes the old store before switching directories", () => {
    const dirA = mkdtempSync(join(tmpdir(), "rt-old-"));
    const dirB = mkdtempSync(join(tmpdir(), "rt-new-"));
    try {
      const mgr = new FunctionRuntimeManager();
      mgr.setStoreDirectory(dirA);
      mgr.init("sid", "fn", 1);
      mgr.get("sid", "fn")!.kv.saved = true;
      mgr.setStoreDirectory(dirB);

      const recovered = new FunctionRuntimeManager();
      recovered.setStoreDirectory(dirA);
      recovered.recover();
      expect(recovered.get("sid", "fn")?.kv.saved).toBe(true);
    } finally {
      rmSync(dirA, { recursive: true, force: true });
      rmSync(dirB, { recursive: true, force: true });
    }
  });

  it("keeps dirty memory across a failed recover flush and retries persistence", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rt-recover-retry-"));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const saveSyncSpy = vi.spyOn(FunctionRuntimeStore.prototype, "saveSync").mockReturnValueOnce(false);
    const saveSpy = vi.spyOn(FunctionRuntimeStore.prototype, "save");
    try {
      const mgr = new FunctionRuntimeManager();
      mgr.setStoreDirectory(dir);
      mgr.init("sid", "fn", 1);
      mgr.get("sid", "fn")!.kv.value = "kept";
      mgr.markDirty();

      mgr.recover();
      expect(mgr.get("sid", "fn")?.kv.value).toBe("kept");
      expect(saveSyncSpy).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(1_000);
      expect(saveSpy).toHaveBeenCalledTimes(1);
      await expect(saveSpy.mock.results[0]!.value).resolves.toBe(true);

      const loaded = new FunctionRuntimeStore(dir).load();
      expect(loaded?.get("sid")?.get("fn")?.kv.value).toBe("kept");
    } finally {
      saveSyncSpy.mockRestore();
      saveSpy.mockRestore();
      vi.useRealTimers();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps state dirty after a failed async save and persists it on flush", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rt-fail-"));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const saveSpy = vi.spyOn(FunctionRuntimeStore.prototype, "save");
    try {
      writeFileSync(join(dir, ".rolebox"), "block state directory creation", "utf-8");
      const mgr = new FunctionRuntimeManager();
      mgr.setStoreDirectory(dir);
      mgr.init("sid", "fn", 1);
      mgr.get("sid", "fn")!.kv.value = "kept";
      await vi.advanceTimersByTimeAsync(500);
      expect(saveSpy).toHaveBeenCalledTimes(1);
      expect(await saveSpy.mock.results[0]!.value).toBe(false);

      // The failed async save must leave the state dirty so a later sync flush
      // persists it once the filesystem is writable.
      rmSync(join(dir, ".rolebox"), { force: true });
      mgr.flushSync();

      const recovered = new FunctionRuntimeManager();
      recovered.setStoreDirectory(dir);
      recovered.recover();
      expect(recovered.get("sid", "fn")?.kv.value).toBe("kept");
      expect(existsSync(join(dir, ".rolebox", "state"))).toBe(true);
    } finally {
      saveSpy.mockRestore();
      vi.useRealTimers();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("FunctionRuntimeStore concurrent sync and async persistence", () => {
  function state(value: string): Map<string, Map<string, FnState>> {
    const fn = {
      phase: "active",
      activatedAtTurn: 0,
      currentTurn: 0,
      evidenceObserved: {},
      toolsObserved: [],
      continuationCount: 0,
      cooldownUntilTurn: 0,
      gateSatisfied: false,
      kv: { value },
      schemaVersion: 1,
    } satisfies FnState;
    return new Map([["sid", new Map([["fn", fn]])]]);
  }

  it("does not let a superseded async snapshot overwrite a newer sync save", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rt-race-"));
    try {
      const store = new FunctionRuntimeStore(dir);
      const older = store.save(state("old"));
      expect(store.saveSync(state("new"))).toBe(true);
      const olderOk = await older;
      expect(olderOk).toBe(true);
      expect(store.load()?.get("sid")?.get("fn")?.kv.value).toBe("new");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps the newest async save when saves are queued in order", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rt-race-queue-"));
    try {
      const store = new FunctionRuntimeStore(dir);
      const first = store.save(state("first"));
      const second = store.save(state("second"));
      const [firstOk, secondOk] = await Promise.all([first, second]);
      expect(secondOk).toBe(true);
      expect(firstOk).toBe(false);
      expect(store.load()?.get("sid")?.get("fn")?.kv.value).toBe("second");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("persists the latest sync state after an older async save resolves", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rt-race-order-"));
    try {
      const store = new FunctionRuntimeStore(dir);
      const pending = store.save(state("old"));
      expect(store.saveSync(state("latest"))).toBe(true);
      await pending;
      expect(store.saveSync(state("final"))).toBe(true);
      const loaded = store.load();
      expect(loaded?.get("sid")?.get("fn")?.kv.value).toBe("final");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("FunctionRuntimeStore tolerant loading", () => {
  it("skips malformed sessions and entries while keeping valid state", () => {
    const dir = mkdtempSync(join(tmpdir(), "rt-partial-"));
    try {
      const validFn = {
        phase: "active",
        activatedAtTurn: 0,
        currentTurn: 2,
        evidenceObserved: { plan: true },
        toolsObserved: ["read"],
        continuationCount: 1,
        cooldownUntilTurn: 0,
        gateSatisfied: false,
        kv: { value: "valid" },
        schemaVersion: 1,
      } satisfies FnState;
      const store = new FunctionRuntimeStore(dir);
      expect(store.saveSync(new Map([["sid", new Map([["fn", validFn]])]]))).toBe(true);
      const stateDir = join(dir, ".rolebox", "state");
      const [file] = readdirSync(stateDir);
      const statePath = join(stateDir, file!);
      const parsed = JSON.parse(readFileSync(statePath, "utf-8")) as {
        sessions: unknown[];
      };
      parsed.sessions.push(
        null,
        { sessionId: "bad-session", fns: "not-an-array" },
        {
          sessionId: "partial",
          fns: [
            null,
            { name: "broken", state: null },
            { name: "broken-shape", state: { phase: "active" } },
            { name: "good", state: validFn },
          ],
        },
      );
      writeFileSync(statePath, JSON.stringify(parsed), "utf-8");

      const loaded = store.load();

      expect(loaded?.get("sid")?.get("fn")).toEqual(validFn);
      expect(loaded?.has("bad-session")).toBe(false);
      expect(loaded?.get("partial")?.get("good")).toEqual(validFn);
      expect(loaded?.get("partial")?.has("broken")).toBe(false);
      expect(loaded?.get("partial")?.has("broken-shape")).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
