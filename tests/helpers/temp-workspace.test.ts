import { beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import {
  createTempWorkspace,
  createTempWorkspaces,
  useTempWorkspaces,
  withTempWorkspace,
} from "./temp-workspace.ts";
import { createTempDir, registerTempTreeCleanup, removeTempTree, trackFixtureStore } from "./temp-dirs.ts";

const autoWorkspaces = useTempWorkspaces();
let autoWorkspaceDir = "";
let unregisterHookReference: (() => void) | undefined;

describe.sequential("temp workspace helper", () => {
  it("creates a workspace, runs disposers LIFO before removal, and disposes idempotently", async () => {
    const workspace = createTempWorkspace({ prefix: "rolebox-ws-test-" });
    expect(existsSync(workspace.dir)).toBe(true);
    expect(workspace.disposed).toBe(false);
    const nested = workspace.path("nested", "file.txt");
    expect(nested.startsWith(workspace.dir)).toBe(true);
    mkdirSync(workspace.path("nested"), { recursive: true });
    writeFileSync(nested, "hello");

    const events: string[] = [];
    workspace.onDispose(() => {
      events.push("first");
    }, "first");
    const unregister = workspace.onDispose(() => {
      events.push("removed");
    }, "removed");
    workspace.trackDisposable(
      {
        dispose() {
          events.push(`resource:${existsSync(nested)}`);
        },
      },
      "resource",
    );
    unregister();

    const firstDispose = workspace.dispose();
    const secondDispose = workspace.dispose();
    expect(secondDispose).toBe(firstDispose);
    await firstDispose;
    expect(workspace.disposed).toBe(true);
    expect(events).toEqual(["resource:true", "first"]);
    expect(existsSync(workspace.dir)).toBe(false);
    // A repeated dispose is a no-op and does not rerun disposers.
    await workspace.dispose();
    expect(events).toEqual(["resource:true", "first"]);
  });

  it("attempts every disposer and still removes the tree, aggregating failures", async () => {
    const workspace = createTempWorkspace();
    const events: string[] = [];
    workspace.onDispose(() => {
      events.push("first");
      throw new Error("first dispose failed");
    }, "first");
    workspace.onDispose(() => {
      events.push("second");
    }, "second");
    trackFixtureStore(workspace.dir, {
      close() {
        events.push("store");
        throw new Error("store close failed");
      },
    });
    unregisterHookReference = registerTempTreeCleanup("test:temp-workspace:failure", () => {
      events.push("hook");
    });

    try {
      const error = await workspace.dispose().catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(AggregateError);
      const aggregate = error as AggregateError;
      expect(aggregate.errors).toHaveLength(2);
      expect(aggregate.message).toContain(workspace.dir);
      expect(aggregate.message).toContain("first dispose failed");
      expect(aggregate.message).toContain("store close failed");
      expect(events).toEqual(["second", "first", "store", "hook"]);
      expect(existsSync(workspace.dir)).toBe(false);
    } finally {
      unregisterHookReference?.();
      unregisterHookReference = undefined;
    }
  });

  it("withTempWorkspace disposes on success and on failure", async () => {
    let dir = "";
    const value = await withTempWorkspace((workspace) => {
      dir = workspace.dir;
      return workspace.path("ok.txt");
    });
    expect(value.endsWith("ok.txt")).toBe(true);
    expect(dir).not.toBe("");
    expect(existsSync(dir)).toBe(false);

    let failedDir = "";
    await expect(
      withTempWorkspace(async (workspace) => {
        failedDir = workspace.dir;
        throw new Error("callback failed");
      }),
    ).rejects.toThrow("callback failed");
    expect(existsSync(failedDir)).toBe(false);

    // Both failures are preserved together when cleanup also fails.
    let conflictDir = "";
    const both = await withTempWorkspace(async (workspace) => {
      conflictDir = workspace.dir;
      workspace.onDispose(() => {
        throw new Error("cleanup failed");
      }, "cleanup");
      throw new Error("callback failed again");
    }).catch((caught: unknown) => caught);
    expect(both).toBeInstanceOf(AggregateError);
    expect((both as AggregateError).errors).toHaveLength(2);
    expect(existsSync(conflictDir)).toBe(false);
  });

  it("TempWorkspaces manages multiple workspaces and adopted directories", async () => {
    const collection = createTempWorkspaces();
    const first = collection.create({ prefix: "rolebox-ws-many-" });
    const second = collection.create();
    const adoptedDir = createTempDir("rolebox-adopted-");
    const pendingDirs = [adoptedDir];
    try {
      const adopted = collection.adopt(adoptedDir);
      adopted.onDispose(() => {
        throw new Error("adopted cleanup failed");
      }, "adopted");
      await expect(collection.disposeAll()).rejects.toThrow();
      expect(existsSync(first.dir)).toBe(false);
      expect(existsSync(second.dir)).toBe(false);
      expect(existsSync(adoptedDir)).toBe(false);
      // Collection is empty after disposeAll.
      await collection.disposeAll();
    } finally {
      for (const dir of pendingDirs) {
        try {
          removeTempTree(dir);
        } catch {
          // already attempted by collection
        }
      }
    }
  });
});

describe.sequential("useTempWorkspaces automatic afterEach cleanup", () => {
  beforeEach(() => {
    // A shuffled run may start with either test. If a workspace was created
    // by the previous test, the helper's afterEach must have removed it.
    if (autoWorkspaceDir !== "") expect(existsSync(autoWorkspaceDir)).toBe(false);
    const workspace = autoWorkspaces.create({ prefix: "rolebox-ws-auto-" });
    autoWorkspaceDir = workspace.dir;
    mkdirSync(join(workspace.dir, "nested"), { recursive: true });
  });

  it("creates a tracked workspace", () => {
    expect(existsSync(autoWorkspaceDir)).toBe(true);
  });

  it("removes the workspace between tests", () => {
    expect(existsSync(autoWorkspaceDir)).toBe(true);
  });
});
