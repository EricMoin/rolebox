import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { resolveProjectRoot, truncate } from "../../../src/cli/commands/memory/memory-helpers.ts";
import { normalizeWorkspaceDir } from "../../../src/utils/state-paths.ts";

let tmpDir: string;

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), "memory-helpers-"));
});

afterEach(() => {
  rmSync(tmpDir, { recursive: true, force: true });
});

describe("resolveProjectRoot", () => {
  it("keeps an uninitialized project under the shared role memory directory's parent independent", () => {
    const roleMemoryDir = join(tmpDir, ".rolebox");
    const project = join(tmpDir, "projects", "demo");
    mkdirSync(roleMemoryDir);
    mkdirSync(project, { recursive: true });
    vi.stubEnv("ROLEBOX_ROLE_MEMORY_DIR", roleMemoryDir);
    try {
      expect(resolveProjectRoot(project)).toBe(normalizeWorkspaceDir(project));
      expect(resolveProjectRoot(tmpDir)).toBe(normalizeWorkspaceDir(tmpDir));
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("returns the directory containing .rolebox when found above the start path", () => {
    mkdirSync(join(tmpDir, "a", "b", ".rolebox"), { recursive: true });
    const start = join(tmpDir, "a", "b", "c", "d");
    expect(resolveProjectRoot(start)).toBe(normalizeWorkspaceDir(join(tmpDir, "a", "b")));
  });

  it("returns the start path when .rolebox is not found anywhere", () => {
    const start = join(tmpDir, "some", "deep", "path");
    mkdirSync(start, { recursive: true });
    expect(resolveProjectRoot(start)).toBe(normalizeWorkspaceDir(start));
  });

  it("returns start path when .rolebox is not found and start is a temp dir", () => {
    // tmpDir itself has no .rolebox, walking up hits root boundary or 64-iteration limit
    expect(resolveProjectRoot(tmpDir)).toBe(normalizeWorkspaceDir(tmpDir));
  });

  it("handles filesystem root boundary without infinite loop", () => {
    expect(resolveProjectRoot("/")).toBe(normalizeWorkspaceDir("/"));
  });

  it("stops at the nearest .rolebox ancestor, not the first parent", () => {
    // .rolebox exists at tmpDir/a and tmpDir/a/b
    mkdirSync(join(tmpDir, "a", ".rolebox"), { recursive: true });
    mkdirSync(join(tmpDir, "a", "b", ".rolebox"), { recursive: true });
    const start = join(tmpDir, "a", "b", "c", "d");
    // Should return tmpDir/a/b (nearest ancestor), not tmpDir/a
    expect(resolveProjectRoot(start)).toBe(normalizeWorkspaceDir(join(tmpDir, "a", "b")));
  });
});

describe("truncate", () => {
  it("returns the string as-is when shorter than maxLen", () => {
    expect(truncate("hello", 10)).toBe("hello");
  });

  it("returns the string as-is when length equals maxLen", () => {
    expect(truncate("hello", 5)).toBe("hello");
  });

  it("truncates and appends ellipsis when longer than maxLen", () => {
    const result = truncate("hello world", 5);
    expect(result).toBe("hell\u2026");
    expect(result.length).toBe(5);
  });

  it("handles empty string", () => {
    expect(truncate("", 5)).toBe("");
  });

  it("handles maxLen of 1 with a single character (no truncation)", () => {
    expect(truncate("a", 1)).toBe("a");
  });

  it("handles maxLen of 1 with a longer string (result is just ellipsis)", () => {
    const result = truncate("ab", 1);
    expect(result).toBe("\u2026");
    expect(result.length).toBe(1);
  });

  it("replaces the last character with ellipsis, not appends", () => {
    // slice(0, maxLen - 1) then append ellipsis means total length == maxLen
    const result = truncate("abcdef", 4);
    expect(result).toBe("abc\u2026");
    expect(result.length).toBe(4);
  });
});
