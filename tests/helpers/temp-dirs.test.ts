import { afterEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";

import {
  closeTrackedFixtureStores,
  createTempDir,
  isAtOrUnder,
  registerTempTreeCleanup,
  releaseTempTreeResources,
  removeTempTree,
  removeTempTrees,
  trackFixtureStore,
} from "./temp-dirs.ts";

const pendingDirs: string[] = [];
const unregisters: Array<() => void> = [];

function dir(prefix = "rolebox-temp-dirs-test-"): string {
  const created = createTempDir(prefix);
  pendingDirs.push(created);
  return created;
}

afterEach(() => {
  for (const unregister of unregisters.splice(0)) unregister();
  removeTempTrees(pendingDirs);
  // Tracked stores registered in a test must not leak into later tests.
  closeTrackedFixtureStores();
});

describe("shared temp-dirs helper", () => {
  it("creates and removes nested temp trees, tolerating an already removed path", () => {
    const root = dir();
    const nested = `${root}/nested`;
    mkdirSync(nested, { recursive: true });
    writeFileSync(`${nested}/file.txt`, "data");
    expect(existsSync(`${nested}/file.txt`)).toBe(true);

    removeTempTree(root);
    expect(existsSync(root)).toBe(false);
    expect(() => removeTempTree(root)).not.toThrow();
  });

  it("checks containment with path boundaries", () => {
    expect(isAtOrUnder("/tmp/root/child", "/tmp/root")).toBe(true);
    expect(isAtOrUnder("/tmp/root", "/tmp/root")).toBe(true);
    expect(isAtOrUnder("/tmp/root-other", "/tmp/root")).toBe(false);
    expect(isAtOrUnder("/tmp/other", "/tmp/root")).toBe(false);
  });

  it("closes only tracked stores at or under the root, and reports the first close failure", () => {
    const root = dir();
    const nested = `${root}/store`;
    const outside = dir();
    mkdirSync(nested, { recursive: true });

    const closed: string[] = [];
    trackFixtureStore(nested, { close: () => closed.push("nested") });
    trackFixtureStore(root, { close: () => { closed.push("root"); throw new Error("close failed"); } });
    trackFixtureStore(outside, { close: () => closed.push("outside") });

    expect(() => closeTrackedFixtureStores(root)).toThrow("close failed");
    // Both matching stores were attempted even though one threw; the outside
    // store remains tracked until its own sweep.
    expect(closed.sort()).toEqual(["nested", "root"]);
    expect(closeTrackedFixtureStores(outside)).toBe(1);
    expect(closed).toContain("outside");
    // A failed release is removed from the registry (not sticky).
    expect(closeTrackedFixtureStores(root)).toBe(0);
  });

  it("runs registered cleanup hooks before tree removal and survives hook failures", () => {
    const root = dir();
    const nested = `${root}/data`;
    mkdirSync(nested, { recursive: true });
    writeFileSync(`${nested}/keep.txt`, "x");

    const events: string[] = [];
    const unregister = registerTempTreeCleanup("test:temp-dirs:order", (target) => {
      events.push(`hook:${existsSync(target)}`);
      throw new Error("hook failed");
    });
    unregisters.push(unregister);
    trackFixtureStore(root, { close: () => events.push(`store:${existsSync(nested)}`) });

    expect(() => removeTempTree(root)).toThrow("hook failed");
    expect(events).toEqual(["store:true", "hook:true"]);
    expect(existsSync(root)).toBe(false);
  });

  it("replaces duplicate hook names and unregisters idempotently", () => {
    const root = dir();
    const calls: string[] = [];
    const disposeFirst = registerTempTreeCleanup("test:temp-dirs:replace", () => calls.push("first"));
    const disposeSecond = registerTempTreeCleanup("test:temp-dirs:replace", () => calls.push("second"));
    releaseTempTreeResources(root);
    expect(calls).toEqual(["second"]);
    disposeFirst();
    disposeSecond();
    disposeSecond();
    releaseTempTreeResources(root);
    expect(calls).toEqual(["second"]);
  });

  it("removeTempTrees empties the pending list, attempts every tree, and rethrows the first failure", () => {
    const first = dir();
    const second = dir();
    const dirs = [first, second];
    const events: string[] = [];
    trackFixtureStore(first, { close: () => { events.push("first"); throw new Error("first failed"); } });
    trackFixtureStore(second, { close: () => events.push("second") });

    expect(() => removeTempTrees(dirs)).toThrow("first failed");
    expect(dirs).toEqual([]);
    expect(events).toEqual(["first", "second"]);
    expect(existsSync(first)).toBe(false);
    expect(existsSync(second)).toBe(false);
  });

  it("removes the tree even when releasing tracked resources fails", () => {
    const root = dir();
    const close = vi.fn(() => {
      throw new Error("still open");
    });
    trackFixtureStore(root, { close });
    expect(() => removeTempTree(root)).toThrow("still open");
    expect(close).toHaveBeenCalledTimes(1);
    expect(existsSync(root)).toBe(false);
    expect(closeTrackedFixtureStores(root)).toBe(0);
  });
});
