import { describe, expect, it, vi } from "vitest";
import { createBrowseRuntime, BROWSE_MAX_CACHED_MANAGERS } from "../../src/browse/tool-helpers.ts";
import { BrowseSessionManager } from "../../src/browse/session.ts";
import { isBrowseError } from "../../src/browse/types.ts";

describe("browse runtime manager lifecycle", () => {
  it("isolates managers between runtime instances for the same worktree", async () => {
    const first = createBrowseRuntime();
    const second = createBrowseRuntime();
    const a = first.manager("/worktree-a");
    const b = second.manager("/worktree-a");
    expect(a).not.toBe(b);
    expect(first.manager("/worktree-a")).toBe(a);
    await first.dispose();
    await second.dispose();
  });

  it("evicts and disposes the least-recently-used manager at the cap", async () => {
    const runtime = createBrowseRuntime({ maxCachedManagers: 1 });
    const old = runtime.manager("/worktree-a");
    const dispose = vi.spyOn(old, "dispose").mockResolvedValue();
    const fresh = runtime.manager("/worktree-b");
    expect(fresh).not.toBe(old);
    expect(dispose).toHaveBeenCalledTimes(1);
    await runtime.dispose();
  });

  it("has a bounded default cap", () => {
    expect(BROWSE_MAX_CACHED_MANAGERS).toBeGreaterThan(0);
  });

  it("disposes every cached manager once and refuses later lookups", async () => {
    const runtime = createBrowseRuntime();
    const first = runtime.manager("/worktree-a");
    const second = runtime.manager("/worktree-b");
    const firstDispose = vi.spyOn(first, "dispose").mockResolvedValue();
    const secondDispose = vi.spyOn(second, "dispose").mockResolvedValue();
    await runtime.dispose();
    await runtime.dispose();
    expect(firstDispose).toHaveBeenCalledTimes(1);
    expect(secondDispose).toHaveBeenCalledTimes(1);
    try {
      runtime.manager("/worktree-c");
      throw new Error("expected disposed runtime to refuse");
    } catch (error) {
      expect(isBrowseError(error)).toBe(true);
      expect(isBrowseError(error) && error.code).toBe("protocol_error");
    }
  });

  it("leaves injected managers owned by the host", async () => {
    const injected = new BrowseSessionManager({ worktree: "/worktree-a" });
    const dispose = vi.spyOn(injected, "dispose").mockResolvedValue();
    const runtime = createBrowseRuntime({ manager: injected });
    expect(runtime.manager("/anything")).toBe(injected);
    await runtime.dispose();
    expect(dispose).not.toHaveBeenCalled();
  });
});
