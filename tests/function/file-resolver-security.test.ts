import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { resolveFunctions } from "../../src/function/file-resolver.js";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function tmpDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "rolebox-fn-security-"));
  roots.push(dir);
  return dir;
}

function validFunction(name: string, body = "BODY"): string {
  return `---\nname: ${name}\n---\n${body}`;
}

describe("resolveFunctions path and symlink hardening", () => {
  it("rejects traversal and non-component function names", async () => {
    const roleDir = tmpDir();
    const globalDir = tmpDir();
    const builtinDir = tmpDir();
    mkdirSync(join(roleDir, "functions"), { recursive: true });
    mkdirSync(join(roleDir, "functions", "nested"), { recursive: true });
    writeFileSync(join(roleDir, "escape.md"), validFunction("escape"), "utf-8");
    writeFileSync(join(roleDir, "functions", "nested", "deep.md"), validFunction("deep"), "utf-8");
    writeFileSync(join(roleDir, "functions", "abs.md"), validFunction("abs"), "utf-8");

    const result = await resolveFunctions(
      ["../escape", "../../escape", "nested/deep", "/abs", "..", ".hidden", "", "a\\b"],
      roleDir,
      globalDir,
      builtinDir,
    );
    expect(result).toEqual([]);
  });

  it.skipIf(process.platform === "win32")("rejects a function file symlinked outside its root", async () => {
    const roleDir = tmpDir();
    const globalDir = tmpDir();
    const builtinDir = tmpDir();
    mkdirSync(join(roleDir, "functions"), { recursive: true });
    const outside = join(tmpDir(), "outside.md");
    writeFileSync(outside, validFunction("linked", "OUTSIDE"), "utf-8");
    symlinkSync(outside, join(roleDir, "functions", "linked.md"));
    writeFileSync(join(roleDir, "functions", "safe.md"), validFunction("safe", "SAFE"), "utf-8");

    const result = await resolveFunctions(["linked", "safe"], roleDir, globalDir, builtinDir);
    expect(result.map(fn => fn.name)).toEqual(["safe"]);
    expect(result[0]!.content).toContain("SAFE");
  });

  it.skipIf(process.platform === "win32")("rejects a symlinked functions directory that escapes the role directory", async () => {
    const roleDir = tmpDir();
    const globalDir = tmpDir();
    const builtinDir = tmpDir();
    const outsideFunctions = tmpDir();
    writeFileSync(join(outsideFunctions, "escaped.md"), validFunction("escaped", "SECRET"), "utf-8");
    symlinkSync(outsideFunctions, join(roleDir, "functions"), "dir");

    const result = await resolveFunctions(["escaped"], roleDir, globalDir, builtinDir);
    expect(result).toEqual([]);
  });

  it("still resolves valid function names from all three roots", async () => {
    const roleDir = tmpDir();
    const globalDir = tmpDir();
    const builtinDir = tmpDir();
    mkdirSync(join(roleDir, "functions"), { recursive: true });
    writeFileSync(join(roleDir, "functions", "role-fn.md"), validFunction("role-fn"), "utf-8");
    writeFileSync(join(globalDir, "global-fn.md"), validFunction("global-fn"), "utf-8");
    writeFileSync(join(builtinDir, "builtin-fn.md"), validFunction("builtin-fn"), "utf-8");

    const result = await resolveFunctions(
      ["role-fn", "global-fn", "builtin-fn"],
      roleDir,
      globalDir,
      builtinDir,
    );
    expect(result.map(fn => [fn.name, fn.source])).toEqual([
      ["role-fn", "role-local"],
      ["global-fn", "global"],
      ["builtin-fn", "built-in"],
    ]);
  });
});
