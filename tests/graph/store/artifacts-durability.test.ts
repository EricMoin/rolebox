import { afterEach, describe, expect, it, vi } from "vitest";

const controls = vi.hoisted(() => ({
  failWriteAfterPartial: false,
  fsyncCalls: 0,
}));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    writeFileSync: ((
      ...args: Parameters<typeof actual.writeFileSync>
    ) => {
      const [target] = args;
      if (controls.failWriteAfterPartial && typeof target === "number") {
        actual.writeFileSync(target, Buffer.from("partial-write"));
        throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
      }
      return actual.writeFileSync(...args);
    }) as typeof actual.writeFileSync,
    fsyncSync: ((fd: number) => {
      controls.fsyncCalls += 1;
      return actual.fsyncSync(fd);
    }) as typeof actual.fsyncSync,
  };
});

import { mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getSystem } from "../../../src/platform/system/index.ts";
import { putArtifact, readArtifactById } from "../../../src/graph/store/artifacts.ts";

const roots: string[] = [];
afterEach(() => {
  controls.failWriteAfterPartial = false;
  controls.fsyncCalls = 0;
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

describe("artifact deposit durability", () => {
  it("discards the temporary file when the write fails after creating it", () => {
    const root = mkdtempSync(join(tmpdir(), "artifact-partial-write-"));
    roots.push(root);
    mkdirSync(join(root, "artifacts"), { recursive: true });
    controls.failWriteAfterPartial = true;
    const bytes = Buffer.from("bytes that collide with a full disk", "utf-8");
    const result = putArtifact(root, bytes);
    expect(result.kind).toBe("problem");
    if (result.kind !== "problem") return;
    expect(result.reason).toContain("ENOSPC");
    expect(readdirSync(join(root, "artifacts"))).toEqual([]);
  });

  it("fsyncs the temporary object and (where supported) its directory before reporting success", () => {
    const root = mkdtempSync(join(tmpdir(), "artifact-fsync-"));
    roots.push(root);
    const bytes = Buffer.from("durable bytes", "utf-8");
    const result = putArtifact(root, bytes);
    expect(result.kind).toBe("deposited");
    if (result.kind !== "deposited") return;
    // One file fsync before publication; a directory fsync after the link when
    // the platform exposes directory syncing.
    const expected = getSystem().canSyncDirectoryEntries ? 2 : 1;
    expect(controls.fsyncCalls).toBeGreaterThanOrEqual(expected);
    const read = readArtifactById(root, result.artifactId);
    expect(read.kind).toBe("read");
  });
});
