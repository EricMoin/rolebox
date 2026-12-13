import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  blocksToText,
  materializeDshResult,
  readMaterializedText,
} from "../../../../../src/platform/adapters/dsh/execution/dispatch-results.ts";

const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "dsh-dispatch-results-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("dsh dispatch result helpers", () => {
  it("joins only text content blocks", () => {
    expect(blocksToText(undefined)).toBe("");
    expect(blocksToText("not-an-array")).toBe("");
    expect(blocksToText([
      { type: "text", text: "a" },
      { type: "reasoning", text: "skip" },
      { type: "text", text: "b" },
      null,
      7,
    ])).toBe("ab");
  });

  it("materializes a sidecar and reads it back", () => {
    const dir = tempDir();
    const warnings: unknown[] = [];
    const ref = materializeDshResult("task-1", "```\nhello\n```", dir, {
      warn: (...args) => warnings.push(args),
    });
    expect(warnings).toEqual([]);
    expect(ref.sidecarPath).toBe(join(dir, ".rolebox", "state", "results", "task-1.txt"));
    expect(ref.totalChars).toBe("```\nhello\n```".length);
    expect(readFileSync(ref.sidecarPath, "utf8")).toBe("```\nhello\n```");
    expect(ref.fetchError).toBeUndefined();
    expect(readMaterializedText(ref, "fallback")).toEqual({ text: "```\nhello\n```" });
  });

  it("reports a sidecar write failure and keeps the fallback readable", () => {
    const dir = tempDir();
    const blockingFile = join(dir, "blocked");
    writeFileSync(blockingFile, "not a directory");
    const warnings: unknown[][] = [];
    const ref = materializeDshResult("task-2", "raw output", blockingFile, {
      warn: (...args) => warnings.push(args),
    });
    expect(ref.fetchError).toBeTruthy();
    expect(ref.fetchError).toContain(".rolebox");
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.[0]).toBe("dsh result sidecar write failed");
    expect(readMaterializedText(ref, "raw output")).toEqual({
      text: "raw output",
      error: ref.fetchError,
    });
  });

  it("reports missing refs and unreadable sidecars with the in-memory fallback", () => {
    expect(readMaterializedText(undefined, "kept")).toEqual({
      text: "kept",
      error: "dsh result was not materialized",
    });
    const read = readMaterializedText(
      {
        sidecarPath: join(tempDir(), "missing.txt"),
        totalChars: 1,
        hadFence: false,
        materializedAt: 0,
      },
      undefined,
    );
    expect(read.text).toBe("");
    expect(read.error).toContain("dsh result sidecar read failed");
  });
});
