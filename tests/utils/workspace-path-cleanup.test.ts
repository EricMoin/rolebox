import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const cleanupFailure = vi.hoisted(() => ({ enabled: false }));
vi.mock("node:fs", async () => {
  const actual = await vi.importActual<typeof import("node:fs")>("node:fs");
  return {
    ...actual,
    rmSync: (...args: Parameters<typeof actual.rmSync>) => {
      if (cleanupFailure.enabled) throw new Error("cleanup failed");
      return actual.rmSync(...args);
    },
  };
});

const { writeFileWithinRoot } = await import("../../src/utils/workspace-path.ts");

const roots: string[] = [];
afterEach(() => {
  cleanupFailure.enabled = false;
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("writeFileWithinRoot error preservation", () => {
  it("keeps the write/rename failure when temp cleanup also fails", () => {
    const base = mkdtempSync(join(tmpdir(), "workspace-cleanup-"));
    roots.push(base);
    // Targeting an existing non-empty directory makes the final rename fail.
    const directoryTarget = join(base, "target");
    mkdirSync(directoryTarget, { recursive: true });
    mkdirSync(join(directoryTarget, "child"), { recursive: true });

    cleanupFailure.enabled = true;
    let thrown: unknown;
    try {
      writeFileWithinRoot(base, "target", "data");
    } catch (error) {
      thrown = error;
    } finally {
      cleanupFailure.enabled = false;
    }
    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).message).not.toContain("cleanup failed");
    expect(((thrown as Error).cause as Error | undefined)?.message).toBe("cleanup failed");
  });
});
