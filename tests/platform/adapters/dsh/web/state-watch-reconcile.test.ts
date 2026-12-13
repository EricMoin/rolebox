import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  isWatchedDirectory,
  nearestExistingDirectory,
  resolveWatchTargets,
} from "../../../../../src/platform/adapters/dsh/web/state-watch-reconcile.ts";

describe("dsh state watcher target resolution", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "rolebox-watch-reconcile-"));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("treats missing paths, files and throwing stat as non-directories", () => {
    expect(isWatchedDirectory(join(root, "missing"))).toBe(false);
    const file = join(root, "file.txt");
    writeFileSync(file, "x");
    expect(isWatchedDirectory(file)).toBe(false);
    expect(isWatchedDirectory(root)).toBe(true);
  });

  it("returns the state root and only its existing watched subdirectories", () => {
    const stateRoot = join(root, ".rolebox", "state");
    mkdirSync(join(stateRoot, "progress"), { recursive: true });
    mkdirSync(join(stateRoot, "results"), { recursive: true });
    mkdirSync(join(stateRoot, "other"), { recursive: true });

    expect(resolveWatchTargets(stateRoot)).toEqual({
      rootExists: true,
      targets: [stateRoot, join(stateRoot, "progress"), join(stateRoot, "results")],
    });
  });

  it("falls back to the nearest existing ancestor while the state root is absent", () => {
    const stateRoot = join(root, "nested", ".rolebox", "state");
    mkdirSync(join(root, "nested"), { recursive: true });
    expect(nearestExistingDirectory(stateRoot)).toBe(join(root, "nested"));
    expect(resolveWatchTargets(stateRoot)).toEqual({
      rootExists: false,
      targets: [join(root, "nested")],
    });
  });

  it("falls back to the existing root when the path sits below a file or does not exist", () => {
    const missing = join(root, "late-root");
    // The temp root itself exists, so use an unreachable path below a file.
    const file = join(root, "blocker");
    writeFileSync(file, "x");
    const blocked = join(file, "state");
    expect(resolveWatchTargets(blocked)).toEqual({
      rootExists: false,
      targets: [root],
    });
    expect(resolveWatchTargets(missing)).toEqual({
      rootExists: false,
      targets: [root],
    });
  });
});
