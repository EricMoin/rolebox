/**
 * Role-side model helpers — `scanRoleModels`, `isPlaceholderModel` and
 * `findPlaceholderRoles`.
 *
 * These read rolebox's own `role.yaml` files and classify models as
 * placeholders; per-harness catalog readers live in
 * tests/platform/model-catalog/index.test.ts.
 */
import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from "vitest";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  rmSync,
  readFileSync,
  readdirSync,
  symlinkSync,
  lstatSync,
  readlinkSync,
  chmodSync,
  statSync,
} from "node:fs";
import * as realFs from "node:fs";
import { inspect } from "node:util";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  scanRoleModels,
  isPlaceholderModel,
  findPlaceholderRoles,
  validateModelId,
  updateRoleModelFile,
  updateRoleModelFiles,
} from "../../src/cli/role-models.ts";
import { load as parseYaml } from "js-yaml";

const RAW_CONTROL_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u2028\u2029]/;

function visibleErrorText(error: unknown): string {
  const inspected = inspect(error, { depth: 20, breakLength: Infinity, maxStringLength: Infinity });
  const stack = error instanceof Error ? String(error.stack ?? "") : "";
  return `${inspected}\n${stack}`;
}

function thrownError(fn: () => void): Error {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(Error);
    return error as Error;
  }
  throw new Error("expected the call to throw");
}

// Delegating node:fs overrides driven by per-test faults. The concrete
// role-models instance under test is imported with a cache-busting query after
// vi.doMock registers this factory, so the production module itself is
// unmodified. Every test resets the faults and the mock is removed afterAll.
const fsFaults: {
  rename?: (oldPath: string, newPath: string) => Error | undefined;
  write?: (path: string) => Error | undefined;
  read?: (path: string) => Error | undefined;
} = {};
const realRenameSync = realFs.renameSync;
const realWriteFileSync = realFs.writeFileSync;
const realReadFileSync = realFs.readFileSync;

vi.doMock("node:fs", () => ({
  ...realFs,
  renameSync: (oldPath: string, newPath: string) => {
    const fault = fsFaults.rename?.(oldPath, newPath);
    if (fault) throw fault;
    realRenameSync(oldPath, newPath);
  },
  writeFileSync: (path: Parameters<typeof writeFileSync>[0], ...rest: unknown[]) => {
    const fault = fsFaults.write?.(String(path));
    if (fault) throw fault;
    return (realWriteFileSync as (...args: unknown[]) => unknown)(path, ...rest);
  },
  readFileSync: (path: Parameters<typeof readFileSync>[0], ...rest: unknown[]) => {
    const fault = fsFaults.read?.(String(path));
    if (fault) throw fault;
    return (realReadFileSync as (...args: unknown[]) => unknown)(path, ...rest);
  },
}));

const FAULT_MODULE = "../../src/cli/role-models.ts?fault-injection";
type RoleModelsModule = typeof import("../../src/cli/role-models.ts");
let faultedRoleModels: RoleModelsModule | undefined;
async function loadFaultedRoleModels(): Promise<RoleModelsModule> {
  faultedRoleModels ??= (await import(FAULT_MODULE)) as RoleModelsModule;
  return faultedRoleModels;
}

let tmpDir: string;

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), "rolebox-role-models-"));
});

afterEach(() => {
  delete fsFaults.rename;
  delete fsFaults.write;
  delete fsFaults.read;
  rmSync(tmpDir, { recursive: true, force: true });
});

afterAll(() => {
  vi.doUnmock("node:fs");
  vi.restoreAllMocks();
});

/** Write a `role.yaml` at `<roleDir>/<relative>` and return the role dir. */
function writeRole(roleDir: string, relative: string, content: string): void {
  const dir = join(roleDir, relative, "..");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(roleDir, relative), content, "utf-8");
}

describe("scanRoleModels", () => {
  it("returns [] when the role directory does not exist", () => {
    expect(scanRoleModels(join(tmpDir, "missing-role"))).toEqual([]);
  });

  it("reads the root role.yaml and a nested subagent role.yaml", () => {
    const roleDir = join(tmpDir, "demo");
    writeRole(roleDir, "role.yaml", "name: demo\nmodel: openrouter/anthropic/claude-sonnet-4\n");
    writeRole(
      roleDir,
      "subagents/helper/role.yaml",
      "name: helper\nmodel: openrouter/openai/gpt-4o\n",
    );

    const entries = scanRoleModels(roleDir)
      .map((e) => ({ ...e, path: e.path.replace(roleDir, "<roleDir>") }))
      .sort((a, b) => a.path.localeCompare(b.path));

    // scanRoleModels returns the host's own separators, so the expected spelling
    // is built with the host's join() instead of hardcoded "/" segments.
    expect(entries).toEqual([
      { path: join("<roleDir>", "role.yaml"), name: "demo", model: "openrouter/anthropic/claude-sonnet-4" },
      { path: join("<roleDir>", "subagents", "helper", "role.yaml"), name: "helper", model: "openrouter/openai/gpt-4o" },
    ]);
  });

  it("defaults an absent name to 'unnamed' and an absent model to an empty string", () => {
    const roleDir = join(tmpDir, "no-fields");
    writeRole(roleDir, "role.yaml", "description: no name or model\n");

    const [entry] = scanRoleModels(roleDir);

    expect(entry.name).toBe("unnamed");
    expect(entry.model).toBe("");
  });

  it("skips a malformed role.yaml and still returns its siblings", () => {
    const roleDir = join(tmpDir, "mixed");
    writeRole(roleDir, "role.yaml", "name: [unterminated\n");
    writeRole(roleDir, "subagents/ok/role.yaml", "name: ok\nmodel: p/m\n");

    const entries = scanRoleModels(roleDir);

    expect(entries).toHaveLength(1);
    expect(entries[0].name).toBe("ok");
  });

  it("skips a role.yaml whose document is not a mapping", () => {
    const roleDir = join(tmpDir, "scalar");
    writeRole(roleDir, "role.yaml", "just a scalar\n");

    expect(scanRoleModels(roleDir)).toEqual([]);
  });
});

describe("isPlaceholderModel", () => {
  const qualified = "openrouter/anthropic/claude-sonnet-4";

  it("matches knownModels against the original string, not the trimmed one", () => {
    expect(isPlaceholderModel(qualified, [qualified])).toBe(false);
    // A padded value is not a configured id and cannot resolve, so it stays
    // flagged instead of being trimmed into a membership match.
    expect(isPlaceholderModel(` ${qualified} `, [qualified])).toBe(true);
  });

  it("treats an empty known-model list as no information", () => {
    expect(isPlaceholderModel(qualified, [])).toBe(false);
    expect(isPlaceholderModel(` ${qualified} `, [])).toBe(false);
    expect(isPlaceholderModel(qualified, undefined)).toBe(false);
    expect(isPlaceholderModel(qualified, ["other/x"])).toBe(true);
  });

  it("still flags placeholder literals and bare names", () => {
    expect(isPlaceholderModel("TODO", [])).toBe(true);
    expect(isPlaceholderModel("CHANGE_ME", ["other/x"])).toBe(true);
    expect(isPlaceholderModel("gpt-4o", [])).toBe(true);
    expect(isPlaceholderModel("   ", [])).toBe(true);
  });

  it("accepts bare harness-native tier IDs when present in knownModels", () => {
    const tiers = ["flash", "flash_lite", "pro"];
    expect(isPlaceholderModel("pro", tiers)).toBe(false);
    expect(isPlaceholderModel("flash", tiers)).toBe(false);
    expect(isPlaceholderModel("flash_lite", tiers)).toBe(false);
    // Still rejects whitespace-padded or unknown bare names.
    expect(isPlaceholderModel(" pro ", tiers)).toBe(true);
    expect(isPlaceholderModel("gpt-4o", tiers)).toBe(true);
  });
});

describe("findPlaceholderRoles", () => {
  it("flags only the roles whose model is unconfigured", () => {
    const roleDir = join(tmpDir, "flags");
    writeRole(roleDir, "role.yaml", "name: demo\nmodel: PLACEHOLDER\n");
    writeRole(roleDir, "subagents/ok/role.yaml", "name: ok\nmodel: openrouter/x\n");

    const flagged = findPlaceholderRoles(roleDir, ["openrouter/x"]);

    expect(flagged.map((e) => e.name)).toEqual(["demo"]);
  });

  it("does not flag a fully-qualified model when no known list is given", () => {
    const roleDir = join(tmpDir, "qualified");
    writeRole(roleDir, "role.yaml", "name: demo\nmodel: openrouter/x\n");

    expect(findPlaceholderRoles(roleDir)).toEqual([]);
  });
});


describe("validateModelId", () => {
  it("trims and accepts provider/model characters", () => {
    for (const input of [
      "  provider/model  ",
      "provider/model:tag",
      "provider/model#variant",
      'provider/"quoted"',
      "provider/back\\slash",
      "user@example.com/model",
      "a".repeat(500),
    ]) {
      const result = validateModelId(input);
      expect(result.ok, input).toBe(true);
      if (result.ok) expect(result.value).toBe(input.trim());
    }
  });

  it("rejects empty, control characters and overlong values", () => {
    expect(validateModelId("   ").ok).toBe(false);
    for (const input of ["a\nb", "a\rb", "a\u0000b", "a\tb", "a\u007fb", "a\u0085b"]) {
      const result = validateModelId(input);
      expect(result.ok, JSON.stringify(input)).toBe(false);
    }
    expect(validateModelId("a".repeat(501)).ok).toBe(false);
  });
});

describe("updateRoleModelFile", () => {
  function write(content: string, relative = "role.yaml"): { dir: string; file: string } {
    const dir = join(tmpDir, "role");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, relative);
    writeFileSync(file, content, "utf-8");
    return { dir, file };
  }

  it("replaces a simple top-level model line preserving comments and other bytes", () => {
    const original = [
      "# header comment",
      "name: demo",
      "model: old/model # keep this comment",
      "description: test # another comment",
      "subagents:",
      "  - name: child",
      "    model: nested/model",
      "",
    ].join("\n");
    const { file } = write(original);
    updateRoleModelFile(file, "provider/new-model");
    const updated = readFileSync(file, "utf-8");
    const beforeLines = original.split("\n");
    const afterLines = updated.split("\n");
    expect(afterLines[0]).toBe(beforeLines[0]);
    expect(afterLines[1]).toBe(beforeLines[1]);
    expect(afterLines[2]).toBe("model: provider/new-model # keep this comment");
    expect(afterLines.slice(3)).toEqual(beforeLines.slice(3));
    const doc = parseYaml(updated) as Record<string, any>;
    expect(doc.model).toBe("provider/new-model");
    expect(doc.subagents[0].model).toBe("nested/model");
  });

  it("appends a top-level model when only nested models exist", () => {
    const original = [
      "name: demo",
      "subagents:",
      "  - name: child",
      "    model: nested/model",
    ].join("\n") + "\n";
    const { file } = write(original);
    updateRoleModelFile(file, "provider/new");
    const updated = readFileSync(file, "utf-8");
    expect(updated.startsWith(original)).toBe(true);
    const doc = parseYaml(updated) as Record<string, any>;
    expect(doc.model).toBe("provider/new");
    expect(doc.subagents[0].model).toBe("nested/model");
  });

  it("handles missing trailing newline when appending", () => {
    const { file } = write("name: demo");
    updateRoleModelFile(file, "provider/new");
    const updated = readFileSync(file, "utf-8");
    expect(updated).toBe("name: demo\nmodel: provider/new\n");
    expect((parseYaml(updated) as any).model).toBe("provider/new");
  });

  it("falls back to a YAML dump for flow mappings and quoted keys", () => {
    const flow = write('{"name": "demo", "model": "old"}').file;
    updateRoleModelFile(flow, "provider/new");
    const flowDoc = parseYaml(readFileSync(flow, "utf-8")) as Record<string, any>;
    expect(flowDoc).toMatchObject({ name: "demo", model: "provider/new" });

    const quotedDir = join(tmpDir, "quoted");
    mkdirSync(quotedDir);
    const quoted = join(quotedDir, "role.yaml");
    writeFileSync(quoted, '"model": old\nname: demo\n', "utf-8");
    updateRoleModelFile(quoted, "provider/new");
    expect(parseYaml(readFileSync(quoted, "utf-8"))).toMatchObject({
      name: "demo",
      model: "provider/new",
    });
  });

  it("falls back for a multiline scalar model", () => {
    const { file } = write("model: >\n  old\n  value\nname: demo\n");
    updateRoleModelFile(file, "provider/new");
    expect(parseYaml(readFileSync(file, "utf-8"))).toMatchObject({
      name: "demo",
      model: "provider/new",
    });
  });

  it("round-trips special characters through YAML parsing", () => {
    const values = [
      "provider/model:tag#1",
      "a: b",
      '"quoted"',
      "back\\slash",
      "hash#tag",
      "mail@example.com",
    ];
    for (const value of values) {
      const { file } = write("name: demo\nmodel: old\n");
      updateRoleModelFile(file, value);
      const doc = parseYaml(readFileSync(file, "utf-8")) as Record<string, any>;
      expect(doc.model, value).toBe(value);
    }
  });

  it("rejects invalid YAML, multi-document files and non-mappings without writing", () => {
    const cases = [
      "name: [unterminated\n",
      "model: old\n---\nname: second\n",
      "- just\n- a\n- list\n",
      "model: 1\nmodel: 2\n",
    ];
    for (const content of cases) {
      const { dir, file } = write(content);
      expect(() => updateRoleModelFile(file, "provider/new")).toThrow(/cannot update model in/);
      expect(readFileSync(file, "utf-8")).toBe(content);
      expect(readdirSync(dir).filter((entry) => entry.startsWith("."))).toEqual([]);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects an invalid model id before reading or writing", () => {
    const { file } = write("name: demo\nmodel: old\n");
    expect(() => updateRoleModelFile(file, "bad\nmodel")).toThrow(/cannot update model in/);
    expect(readFileSync(file, "utf-8")).toBe("name: demo\nmodel: old\n");
  });

  it.skipIf(process.platform === "win32")("preserves the file mode across the atomic rename", () => {
    const { file } = write("name: demo\nmodel: old\n");
    chmodSync(file, 0o600);
    updateRoleModelFile(file, "provider/new");
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it.skipIf(process.platform === "win32")("updates through a symlink without replacing the link", () => {
    const dir = join(tmpDir, "symlink");
    mkdirSync(dir);
    const real = join(dir, "real.yaml");
    writeFileSync(real, "name: demo\nmodel: old\n");
    const link = join(dir, "role.yaml");
    symlinkSync(real, link);
    updateRoleModelFile(link, "provider/new");
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(readlinkSync(link)).toBe(real);
    expect((parseYaml(readFileSync(real, "utf-8")) as any).model).toBe("provider/new");
  });

  it("applies a batch atomically enough and stages nothing on validation failure", () => {
    const aDir = join(tmpDir, "a");
    const bDir = join(tmpDir, "b");
    mkdirSync(aDir);
    mkdirSync(bDir);
    const a = join(aDir, "role.yaml");
    const b = join(bDir, "role.yaml");
    writeFileSync(a, "name: a\nmodel: old\n");
    writeFileSync(b, "name: b\nmodel: old\n");
    updateRoleModelFiles([
      { path: a, model: "provider/one" },
      { path: b, model: "provider/two" },
    ]);
    expect((parseYaml(readFileSync(a, "utf-8")) as any).model).toBe("provider/one");
    expect((parseYaml(readFileSync(b, "utf-8")) as any).model).toBe("provider/two");

    const valid = "name: a\nmodel: old\n";
    const invalid = "name: [unterminated\n";
    writeFileSync(a, valid);
    writeFileSync(b, invalid);
    expect(() => updateRoleModelFiles([
      { path: a, model: "provider/new" },
      { path: b, model: "provider/new" },
    ])).toThrow(/cannot update model in/);
    expect(readFileSync(a, "utf-8")).toBe(valid);
    expect(readFileSync(b, "utf-8")).toBe(invalid);
    expect(readdirSync(aDir).filter((entry) => entry.startsWith("."))).toEqual([]);
    expect(readdirSync(bDir).filter((entry) => entry.startsWith("."))).toEqual([]);
  });

  it("keeps the full thrown YAML error graph display-safe (H4)", () => {
    // js-yaml snippets are windowed around the parse error: a long userinfo
    // loses its scheme before the error while the password stays inside the
    // snippet, so the wrapper must not rely on the URL regex seeing a whole URL.
    const hostile = `x: [https://${"a".repeat(40)}:EXAMPLE_SECRET@example.com/\u001b[31m\u2028\n`;
    const { dir, file } = write(hostile);
    const error = thrownError(() => updateRoleModelFile(file, "provider/new"));
    const text = visibleErrorText(error);

    expect(RAW_CONTROL_RE.test(text)).toBe(false);
    expect(text).not.toContain("EXAMPLE_SECRET");
    expect(text).toContain("cannot update model in");
    expect(text).toContain("the stream contains non-printable characters");
    expect(error.cause).toBeInstanceOf(Error);
    expect(visibleErrorText(error.cause)).not.toContain("EXAMPLE_SECRET");
    expect(readFileSync(file, "utf-8")).toBe(hostile);
    expect(readdirSync(dir)).toEqual(["role.yaml"]);
  });
});

describe("updateRoleModel* failure rollback (M12 fault injection)", () => {
  function makeRoleFile(dirName: string, content: string): { dir: string; file: string } {
    const dir = join(tmpDir, dirName);
    mkdirSync(dir);
    const file = join(dir, "role.yaml");
    writeFileSync(file, content, "utf-8");
    return { dir, file };
  }

  function hiddenEntries(dir: string): string[] {
    return readdirSync(dir).filter((entry) => entry !== "role.yaml");
  }

  it("keeps the original file and removes the temp when a single-file rename fails", async () => {
    const { updateRoleModelFile } = await loadFaultedRoleModels();
    const { dir, file } = makeRoleFile("single", "name: demo\nmodel: old # keep\n");
    if (process.platform !== "win32") chmodSync(file, 0o640);
    const hostiles: string[] = [];
    fsFaults.rename = (oldPath, newPath) => {
      hostiles.push(`rename ${oldPath} -> ${newPath}`);
      return new Error("EIO injected rename failure");
    };

    const error = thrownError(() => updateRoleModelFile(file, "provider/new"));

    expect(hostiles).toHaveLength(1);
    expect(error.message).toContain("cannot update model in");
    expect(error.message).toContain(file);
    expect(error.message).toContain("EIO injected rename failure");
    expect(error.cause).toBeInstanceOf(Error);
    expect(readFileSync(file, "utf-8")).toBe("name: demo\nmodel: old # keep\n");
    expect(hiddenEntries(dir)).toEqual([]);
    if (process.platform !== "win32") {
      expect(statSync(file).mode & 0o777).toBe(0o640);
    }
  });

  it("restores committed files (bytes and mode), leaves the failed file and cleans every temp when a batch rename fails", async () => {
    const { updateRoleModelFiles } = await loadFaultedRoleModels();
    const originals = {
      a: "name: a\nmodel: old-a # comment\n",
      b: "name: b\nmodel: old-b\n",
      c: "name: c\nmodel: old-c\n",
    };
    const a = makeRoleFile("a", originals.a);
    const b = makeRoleFile("b", originals.b);
    const c = makeRoleFile("c", originals.c);
    if (process.platform !== "win32") {
      chmodSync(a.file, 0o640);
      chmodSync(b.file, 0o600);
      chmodSync(c.file, 0o644);
    }
    const renameDestinations: string[] = [];
    fsFaults.rename = (_oldPath, newPath) => {
      renameDestinations.push(newPath);
      if (newPath.endsWith(join("b", "role.yaml"))) {
        return new Error("EIO injected batch rename failure");
      }
      return undefined;
    };

    const error = thrownError(() => updateRoleModelFiles([
      { path: a.file, model: "provider/one" },
      { path: b.file, model: "provider/two" },
      { path: c.file, model: "provider/three" },
    ]));
    const text = visibleErrorText(error);

    expect(renameDestinations).toHaveLength(2);
    expect(text).toContain("cannot update model in");
    expect(text).toContain(b.file);
    expect(text).toContain("EIO injected batch rename failure");
    expect(text).toContain("already updated (restored best-effort)");
    expect(text).toContain(a.file);
    expect(text).not.toContain(c.file);
    expect(readFileSync(a.file, "utf-8")).toBe(originals.a);
    expect(readFileSync(b.file, "utf-8")).toBe(originals.b);
    expect(readFileSync(c.file, "utf-8")).toBe(originals.c);
    expect(hiddenEntries(a.dir)).toEqual([]);
    expect(hiddenEntries(b.dir)).toEqual([]);
    expect(hiddenEntries(c.dir)).toEqual([]);
    if (process.platform !== "win32") {
      expect(statSync(a.file).mode & 0o777).toBe(0o640);
      expect(statSync(b.file).mode & 0o777).toBe(0o600);
      expect(statSync(c.file).mode & 0o777).toBe(0o644);
    }
  });

  it("aborts staging without touching files and cleans staged temps when a batch temp write fails", async () => {
    const { updateRoleModelFiles } = await loadFaultedRoleModels();
    const a = makeRoleFile("sa", "name: a\nmodel: old-a\n");
    const b = makeRoleFile("sb", "name: b\nmodel: old-b\n");
    fsFaults.write = (path) => {
      if (path.includes(`${b.dir}`) || path.endsWith(join("sb", ".role.yaml.tmp-probe"))) {
        return new Error("ENOSPC injected staging failure");
      }
      if (path.endsWith(join("sb", "role.yaml"))) {
        return new Error("ENOSPC injected staging failure");
      }
      if (path.includes(`${join("sb", ".role.yaml.tmp-")}`)) {
        return new Error("ENOSPC injected staging failure");
      }
      return undefined;
    };

    const error = thrownError(() => updateRoleModelFiles([
      { path: a.file, model: "provider/one" },
      { path: b.file, model: "provider/two" },
    ]));

    expect(error.message).toContain("cannot update model in");
    expect(error.message).toContain(b.file);
    expect(error.message).toContain("ENOSPC injected staging failure");
    expect(readFileSync(a.file, "utf-8")).toBe("name: a\nmodel: old-a\n");
    expect(readFileSync(b.file, "utf-8")).toBe("name: b\nmodel: old-b\n");
    expect(hiddenEntries(a.dir)).toEqual([]);
    expect(hiddenEntries(b.dir)).toEqual([]);
  });

  it("keeps an injected fs wrapper error chain display-safe (H4)", async () => {
    const { updateRoleModelFile } = await loadFaultedRoleModels();
    const { dir, file } = makeRoleFile("fs-hostile", "name: demo\nmodel: old\n");
    const inner = new Error("inner https://user:INNER_SECRET@example.com/x\u2028");
    const outer = new Error("read failed for https://user:EXAMPLE_SECRET@example.com/a/../b\u001b[31m", {
      cause: inner,
    });
    outer.name = "Hostile\u0007Error";
    Object.assign(outer, { path: "/private/EXAMPLE_SECRET/role.yaml", code: "EIO" });
    fsFaults.read = (path) => (path === file ? outer : undefined);

    const error = thrownError(() => updateRoleModelFile(file, "provider/new"));
    const text = visibleErrorText(error);

    expect(RAW_CONTROL_RE.test(text)).toBe(false);
    expect(text).not.toContain("EXAMPLE_SECRET");
    expect(text).not.toContain("INNER_SECRET");
    expect(text).not.toContain("/private/EXAMPLE_SECRET/role.yaml");
    expect(text).toContain("cannot update model in");
    expect(text).toContain("***@example.com");
    expect(error.cause).toBeInstanceOf(Error);
    expect((error.cause as Error).cause).toBeInstanceOf(Error);
    expect(visibleErrorText(error.cause)).not.toContain("EXAMPLE_SECRET");
    expect(readFileSync(file, "utf-8")).toBe("name: demo\nmodel: old\n");
    expect(hiddenEntries(dir)).toEqual([]);
  });
});
