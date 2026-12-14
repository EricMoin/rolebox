import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { atomicWrite, atomicWriteSync, uniqueTmpPath } from "../../src/function/fs-util.ts";

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tmpDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "fs-util-test-"));
  dirs.push(dir);
  return dir;
}

describe("atomic writes", () => {
  it("replaces an existing target without a missing-file window", async () => {
    const dir = tmpDir();
    const target = join(dir, "state.json");
    writeFileSync(target, "old", "utf-8");
    const largeContent = "new-content".repeat(64_000);
    let missing = false;
    let stop = false;
    const observed = new Set<string>();
    const reader = (async () => {
      while (!stop) {
        try {
          observed.add(readFileSync(target, "utf-8"));
        } catch (err) {
          const code = (err as NodeJS.ErrnoException).code;
          if (code === "ENOENT") missing = true;
          // Windows cannot replace a file a reader currently holds open; the
          // fallback may briefly deny or remove the target. POSIX keeps the
          // strict no-missing-window assertion.
          else if (process.platform !== "win32" || (code !== "EPERM" && code !== "EACCES" && code !== "EBUSY")) {
            throw err;
          }
        }
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
    })();
    try {
      await atomicWrite(target, largeContent);
    } finally {
      stop = true;
      await reader;
    }
    expect(readFileSync(target, "utf-8")).toBe(largeContent);
    expect(observed.has("old")).toBe(true);
    if (process.platform !== "win32") expect(missing).toBe(false);
    expect(readdirSync(dir).filter((f) => f.endsWith(".tmp"))).toEqual([]);
  });

  it("sync overwrite leaves one complete target and no temp files", () => {
    const dir = tmpDir();
    const target = join(dir, "nested", "state.json");
    atomicWriteSync(target, "one");
    atomicWriteSync(target, "two");
    expect(readFileSync(target, "utf-8")).toBe("two");
    expect(readdirSync(join(dir, "nested"))).toEqual(["state.json"]);
  });

  it("builds unique sibling temp paths", () => {
    const a = uniqueTmpPath("/tmp/x.json");
    const b = uniqueTmpPath("/tmp/x.json");
    expect(a).not.toBe(b);
    expect(a.startsWith("/tmp/x.json.")).toBe(true);
    expect(a.endsWith(".tmp")).toBe(true);
  });
});
