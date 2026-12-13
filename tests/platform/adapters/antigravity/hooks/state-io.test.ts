/**
 * Antigravity state-io atomic write failure boundaries.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

const fsFailure = vi.hoisted(() => ({ rename: undefined as unknown, unlink: undefined as unknown }));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    renameSync: (...args: Parameters<typeof actual.renameSync>) => {
      if (fsFailure.rename !== undefined) throw fsFailure.rename;
      return actual.renameSync(...args);
    },
    unlinkSync: (...args: Parameters<typeof actual.unlinkSync>) => {
      if (fsFailure.unlink !== undefined && String(args[0]).endsWith(".tmp")) throw fsFailure.unlink;
      return actual.unlinkSync(...args);
    },
  };
});

import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeAtomic } from "../../../../../src/platform/adapters/antigravity/hooks/state-io.ts";

const dirs: string[] = [];
afterEach(() => {
  fsFailure.rename = undefined;
  fsFailure.unlink = undefined;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("Antigravity state-io writeAtomic", () => {
  it("preserves the original write/rename failure when temp cleanup also fails", () => {
    const dir = mkdtempSync(join(tmpdir(), "rolebox-agy-state-io-"));
    dirs.push(dir);
    const primary = new Error("rename failed");
    fsFailure.rename = primary;
    fsFailure.unlink = Object.assign(new Error("cleanup failed"), { code: "EACCES" });
    let caught: unknown;
    try {
      writeAtomic(join(dir, "state.json"), "{}\n");
    } catch (error) {
      caught = error;
    }
    expect(caught).toBe(primary);
    expect(readdirSync(dir).some((name) => name.endsWith(".tmp"))).toBe(true);
  });
});
