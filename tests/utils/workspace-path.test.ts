import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { resolveWithinRoot, writeFileWithinRoot, WorkspacePathError } from "../../src/utils/workspace-path.ts";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function root() { const dir = mkdtempSync(join(tmpdir(), "workspace-path-")); roots.push(dir); return dir; }

describe("workspace path confinement", () => {
  it("accepts relative and absolute paths inside the root", () => {
    const base = root();
    expect(resolveWithinRoot(base, "a/b.json")).toBe(resolve(base, "a/b.json"));
    expect(resolveWithinRoot(base, join(base, "a/b.json"))).toBe(resolve(base, "a/b.json"));
    expect(resolveWithinRoot(base, "..notes.md")).toBe(resolve(base, "..notes.md"));
  });

  it("refuses traversal, outside absolute paths and empty input by stable code", () => {
    const base = root();
    const outside = root();
    for (const [candidate, code] of [
      ["../escape.json", "outside-workspace"],
      ["a/../../escape.json", "outside-workspace"],
      [join(outside, "escape.json"), "outside-workspace"],
      ["", "empty-path"],
      [".", "outside-workspace"],
    ] as const) {
      try {
        resolveWithinRoot(base, candidate);
        expect.unreachable("the path should have been refused");
      } catch (error) {
        expect(error).toBeInstanceOf(WorkspacePathError);
        expect((error as WorkspacePathError).code).toBe(code);
      }
    }
    expect(() => resolveWithinRoot("", "out.json")).toThrowError(WorkspacePathError);
  });

  it.skipIf(process.platform === "win32")("refuses an in-workspace symlink that escapes the root", () => {
    const base = root();
    const outside = root();
    symlinkSync(outside, join(base, "link"), "dir");
    expect(() => resolveWithinRoot(base, "link/escape.json")).toThrowError(WorkspacePathError);
    expect(() => writeFileWithinRoot(base, "link/escape.json", "x")).toThrowError(WorkspacePathError);
    expect(existsSync(join(outside, "escape.json"))).toBe(false);
  });

  it("writes atomically inside the workspace without leaving a fixed tmp", () => {
    const base = root();
    const target = writeFileWithinRoot(base, "nested/report.json", "{\"ok\":true}");
    expect(target).toBe(resolve(base, "nested/report.json"));
    expect(readFileSync(target, "utf8")).toBe("{\"ok\":true}");
    expect(readdirSync(join(base, "nested")).filter(name => name.endsWith(".tmp"))).toEqual([]);
    expect(existsSync(join(base, "escape.json"))).toBe(false);
    expect(() => writeFileWithinRoot(base, "../escape.json", "x")).toThrowError(WorkspacePathError);
  });
});
