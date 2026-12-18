import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { chmod, cp, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dump } from "js-yaml";
import { compareBenchmarkRuns } from "../../src/benchmark/compare.ts";
import { benchmarkSuiteTargets, loadBenchmarkSuite } from "../../src/benchmark/spec.ts";
import { effectiveInteractionScript, foldInteractionScript } from "../../src/benchmark/interaction.ts";
import { describeBenchmarkPresetSelection, loadPresetDialect, selectedBenchmarkPresets } from "../../src/benchmark/preset.ts";
import type {
  BenchmarkCase,
  BenchmarkInteractionMatch,
  BenchmarkInteractionRuleInput,
  BenchmarkInteractionScriptInput,
} from "../../src/benchmark/types.ts";
import { presetDeclaration, PRESET_TOOL_MODULE } from "./fixtures/presets.ts";
import { runRecord, trial } from "./fixtures/records.ts";

const presetDialect = await loadPresetDialect().then(() => true, () => false);
let directory: string;
let source: Record<string, any>;
const exampleCase: BenchmarkCase = { id: "one", prompt: "Say hello", assertions: [{ kind: "equals", value: "hello" }] };

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "rolebox-benchmark-spec-"));
  await mkdir(join(directory, "role"));
  await writeFile(join(directory, "role", "role.yaml"), "name: Example\ndescription: Example role\n");
  source = { schemaVersion: 2, id: "example", target: { host: "dsh", role: "role", teammates: [], provider: "example-provider", model: "model-name" } };
  await writeFile(join(directory, "cases.jsonl"), JSON.stringify(exampleCase) + "\n");
});

afterEach(async () => { await rm(directory, { recursive: true, force: true }); });

async function save(): Promise<void> {
  await writeFile(join(directory, "suite.yaml"), dump(source));
}

describe("benchmark suite validation", () => {
  it("loads a directory or YAML path and supplies explicit execution defaults", async () => {
    await save();
    const loaded = await loadBenchmarkSuite(directory);
    expect(loaded.roleDirectory).toBe(join(directory, "role"));
    expect(loaded.cases).toEqual([exampleCase]);
    expect(loaded.suite.run).toEqual({ repetitions: 1, concurrency: 1, timeoutMs: 120_000 });
    expect(loaded.suite.host).toEqual({ plugins: [], env: [] });
    expect(loaded.suite.target!.teammates).toEqual([]);
    expect(loaded.primaryRoleId).toBe("role");
    expect(loaded.roleDirectories).toEqual([join(directory, "role")]);
    expect(loaded.upgradedFromV1).toBe(false);
    expect((await loadBenchmarkSuite(join(directory, "suite.yaml"))).digest).toBe(loaded.digest);
  });

  it("upgrades a v1 suite in memory while preserving every v1 case behavior", async () => {
    source = { schemaVersion: 1, id: "example", target: { host: "dsh", role: "role", provider: "example-provider", model: "model-name" } };
    await save();
    const loaded = await loadBenchmarkSuite(directory);
    expect(loaded.upgradedFromV1).toBe(true);
    expect(loaded.suite.schemaVersion).toBe(2);
    expect(loaded.suite.target!.teammates).toEqual([]);
    expect(loaded.suite.judge).toBeUndefined();
    expect(loaded.suite.graders).toBeUndefined();
    expect(loaded.cases).toEqual([exampleCase]);
    expect(loaded.digest).toMatch(/^[a-f0-9]{64}$/);
    // The v2 spelling of the same behavior shares one digest.
    source = { schemaVersion: 2, id: "example", target: { host: "dsh", role: "role", teammates: [], provider: "example-provider", model: "model-name" } };
    await save();
    expect((await loadBenchmarkSuite(directory)).digest).toBe(loaded.digest);
  });

  it("rejects unsupported versions, fields and execution limits", async () => {
    for (const changed of [
      { schemaVersion: 3 }, { unknown: true }, { run: { concurrency: 0 } },
      { run: { timeoutMs: 99 } }, { run: { repetitions: 1.5 } },
      { target: { ...source.target, host: "other" } },
      { host: { plugins: [], unexpected: true } },
    ]) {
      const original = source;
      source = { ...source, ...changed };
      await save();
      await expect(loadBenchmarkSuite(directory)).rejects.toThrow("invalid or unsupported fields");
      source = original;
    }
  });

  it("requires a real role file and a nonempty JSONL dataset", async () => {
    await save();
    await writeFile(join(directory, "cases.jsonl"), "\n \n");
    await expect(loadBenchmarkSuite(directory)).rejects.toThrow("at least one case");
    await rm(join(directory, "role", "role.yaml"));
    await expect(loadBenchmarkSuite(directory)).rejects.toThrow("Target role.yaml could not be read");
  });

  it("rejects duplicate case IDs and locates malformed JSON without printing it", async () => {
    await save();
    await writeFile(join(directory, "cases.jsonl"), `${JSON.stringify(exampleCase)}\n${JSON.stringify(exampleCase)}\n`);
    await expect(loadBenchmarkSuite(directory)).rejects.toThrow("Case line 2 has a duplicate ID");
    await writeFile(join(directory, "cases.jsonl"), `${JSON.stringify(exampleCase)}\nnot-json-sensitive-fixture`);
    await expect(loadBenchmarkSuite(directory)).rejects.toThrow("Case line 2 is not valid JSON");
  });

  it("rejects vacuous, unsupported or oversized assertions and prompts", async () => {
    await save();
    for (const changed of [
      { assertions: [] },
      { assertions: [{ kind: "contains", value: "" }] },
      { assertions: [{ kind: "matches", value: "hello" }] },
      { assertions: [{ kind: "equals", value: "a".repeat(16_385) }] },
      { prompt: " " },
      { prompt: "a".repeat(131_073) },
    ]) {
      await writeFile(join(directory, "cases.jsonl"), JSON.stringify({ ...exampleCase, ...changed }));
      await expect(loadBenchmarkSuite(directory)).rejects.toThrow("Case line 1");
    }
  });

  it("accepts an exact empty-output assertion", async () => {
    await save();
    await writeFile(join(directory, "cases.jsonl"), JSON.stringify({ ...exampleCase, assertions: [{ kind: "equals", value: "" }] }));
    expect((await loadBenchmarkSuite(directory)).cases[0]!.assertions[0]).toEqual({ kind: "equals", value: "" });
  });

  it("resolves module locations and keeps credential references unresolved", async () => {
    await mkdir(join(directory, "host"));
    await writeFile(join(directory, "plugin.ts"), "export default {};");
    source.host = { moduleRoot: "host", env: ["EXAMPLE_API_KEY"], plugins: [{ module: "./plugin.ts", config: { apiKey: { $env: "EXAMPLE_API_KEY" }, nested: [{ headers: { Authorization: { $env: "EXAMPLE_API_KEY" } } }] } }] };
    await save();
    const loaded = await loadBenchmarkSuite(directory);
    expect(loaded.suite.host.moduleRoot).toBe(join(directory, "host"));
    expect(loaded.suite.host.plugins[0]!.module).toBe(join(directory, "plugin.ts"));
    expect(loaded.suite.host.plugins[0]!.sourceDigest).toMatch(/^[a-f0-9]{64}$/);
    expect(loaded.suite.host.plugins[0]!.config.apiKey).toEqual({ $env: "EXAMPLE_API_KEY" });
    await writeFile(join(directory, "plugin.ts"), "export default { changed: true };");
    const changed = await loadBenchmarkSuite(directory);
    expect(changed.suite.host.plugins[0]!.sourceDigest).not.toBe(loaded.suite.host.plugins[0]!.sourceDigest);
    expect(changed.digest).not.toBe(loaded.digest);
  });

  it("refuses inline credentials, undeclared environment references, and credentials in URLs", async () => {
    for (const config of [
      { api_key: "secret-fixture" }, { apiToken: "secret-fixture" }, { nested: { password: "secret-fixture" } },
      { headers: { authorization: "secret-fixture" } },
      { token: { $env: "EXAMPLE_API_KEY" } },
      { apiKey: { $env: "EXAMPLE_API_KEY", fallback: "secret-fixture" } },
      { endpoint: "https://example.com/?api_key=secret-fixture" },
      { endpoint: "https://user:secret-fixture@example.com/" },
    ]) {
      source.host = { plugins: [{ module: "example-plugin", config }] };
      await save();
      try { await loadBenchmarkSuite(directory); throw new Error("Accepted invalid config"); }
      catch (error) {
        expect(String(error)).not.toContain("secret-fixture");
        expect(String(error)).not.toContain("Accepted invalid config");
      }
    }
  });

  it("rejects environment overrides of isolation and runtime loading", async () => {
    for (const name of ["HOME", "PATH", "XDG_CONFIG_HOME", "DSH_HOME", "ROLEBOX_LOG_FILE", "NODE_OPTIONS", "NODE_PATH", "BUN_INSTALL", "DYLD_INSERT_LIBRARIES"]) {
      source.host = { env: [name] };
      await save();
      await expect(loadBenchmarkSuite(directory)).rejects.toThrow("isolation variables");
    }
    source.host = { env: ["EXAMPLE_API_KEY", "EXAMPLE_API_KEY"] };
    await save();
    await expect(loadBenchmarkSuite(directory)).rejects.toThrow("duplicate names");
  });

  it("rejects recursive YAML aliases instead of recursing forever", async () => {
    await save();
    await writeFile(join(directory, "suite.yaml"), dump(source) + "host:\n  plugins:\n    - module: example-plugin\n      config: &config\n        nested: *config\n");
    await expect(loadBenchmarkSuite(directory)).rejects.toThrow("cyclic aliases");
  });

  it("hashes semantic settings and cases independently of YAML formatting and source location", async () => {
    source.host = { plugins: [{ module: "example-plugin", config: { second: 2, first: 1 } }], env: ["EXAMPLE_B", "EXAMPLE_A"] };
    await save();
    const initial = await loadBenchmarkSuite(directory);
    source.host = { env: ["EXAMPLE_A", "EXAMPLE_B"], plugins: [{ config: { first: 1, second: 2 }, module: "example-plugin" }] };
    await save();
    expect((await loadBenchmarkSuite(directory)).digest).toBe(initial.digest);
    await mkdir(join(directory, "copied"));
    // A complete copy of the suite at a different absolute location keeps the
    // same digest; the suite may not reference paths outside its own tree.
    await cp(join(directory, "role"), join(directory, "copied", "role"), { recursive: true });
    await writeFile(join(directory, "copied", "cases.jsonl"), JSON.stringify(exampleCase) + "\n");
    await writeFile(join(directory, "copied", "suite.yaml"), dump(source));
    expect((await loadBenchmarkSuite(join(directory, "copied"))).digest).toBe(initial.digest);
    source.run = { repetitions: 2 };
    await save();
    source.target.role = "role";
    source.dataset = "cases.jsonl";
    await save();
    expect((await loadBenchmarkSuite(directory)).digest).not.toBe(initial.digest);
  });

  it("freezes workspace fixtures and checks, supplies command defaults and fingerprints source edits", async () => {
    await mkdir(join(directory, "fixture"));
    await mkdir(join(directory, "checks"));
    await writeFile(join(directory, "fixture", "sum.ts"), "export const sum = () => 0;\n");
    await writeFile(join(directory, "checks", "test.ts"), "throw new Error('test fixture');\n");
    await writeFile(join(directory, "cases.jsonl"), JSON.stringify({
      ...exampleCase, workspace: { fixture: "./fixture", checks: "./checks" },
      assertions: [{ kind: "file_exists", path: "sum.ts" }, { kind: "command", argv: ["node", "{checks}/test.ts", "{workspace}"] }],
    }));
    await save();
    const initial = await loadBenchmarkSuite(directory);
    expect(initial.cases[0]!.workspace).toEqual({ fixture: "./fixture", checks: "./checks" });
    expect(initial.cases[0]!.assertions[1]).toEqual({ kind: "command", argv: ["node", "{checks}/test.ts", "{workspace}"], timeoutMs: 10_000, expectedExitCode: 0 });
    expect(initial.workspaces?.one?.fixture.files[0]!.content).toBe(Buffer.from("export const sum = () => 0;\n").toString("base64"));
    expect(initial.workspaces?.one?.checks?.files[0]!.path).toBe("test.ts");
    await writeFile(join(directory, "fixture", "sum.ts"), "export const sum = () => 1;\n");
    const edited = await loadBenchmarkSuite(directory);
    expect(edited.digest).not.toBe(initial.digest);
    expect(edited.workspaces?.one?.fixture.digest).not.toBe(initial.workspaces?.one?.fixture.digest);
    await writeFile(join(directory, "checks", "test.ts"), "throw new Error('changed fixture');\n");
    expect((await loadBenchmarkSuite(directory)).digest).not.toBe(edited.digest);
    const beforeMode = await loadBenchmarkSuite(directory);
    await chmod(join(directory, "fixture", "sum.ts"), 0o700);
    const afterMode = await loadBenchmarkSuite(directory);
    if (process.platform === "win32") expect(afterMode.digest).toBe(beforeMode.digest);
    else expect(afterMode.digest).not.toBe(beforeMode.digest);
  });

  it("hashes workspace contents independently of fixture and checks directory names", async () => {
    for (const name of ["fixture-a", "fixture-b", "checks-a", "checks-b"]) {
      await mkdir(join(directory, name));
      await writeFile(join(directory, name, "file.txt"), "same content");
    }
    await save();
    await writeFile(join(directory, "cases.jsonl"), JSON.stringify({ ...exampleCase, workspace: { fixture: "fixture-a", checks: "checks-a" } }));
    const initial = await loadBenchmarkSuite(directory);
    await writeFile(join(directory, "cases.jsonl"), JSON.stringify({ ...exampleCase, workspace: { fixture: "fixture-b", checks: "checks-b" } }));
    expect((await loadBenchmarkSuite(directory)).digest).toBe(initial.digest);
  });

  it("counts repeated fixture and checks references against the aggregate suite budget", async () => {
    await save();
    await mkdir(join(directory, "fixture"));
    await writeFile(join(directory, "fixture", "file"), Buffer.alloc(1_048_576));
    async function cases(count: number, checks: boolean): Promise<void> {
      const lines = Array.from({ length: count }, (_, index) => JSON.stringify({
        ...exampleCase, id: `case-${index}`, workspace: { fixture: "fixture", ...(checks ? { checks: "fixture" } : {}) },
      }));
      await writeFile(join(directory, "cases.jsonl"), lines.join("\n"));
    }
    await cases(64, false);
    expect((await loadBenchmarkSuite(directory)).cases).toHaveLength(64);
    await cases(65, false);
    await expect(loadBenchmarkSuite(directory)).rejects.toThrow("64 MiB suite budget");
    await cases(32, true);
    expect((await loadBenchmarkSuite(directory)).cases).toHaveLength(32);
    await cases(33, true);
    await expect(loadBenchmarkSuite(directory)).rejects.toThrow("64 MiB suite budget");
  });

  it("bounds the aggregate file count even for repeatedly referenced empty files", async () => {
    await save();
    await mkdir(join(directory, "fixture"));
    for (let index = 0; index < 100; index++) await writeFile(join(directory, "fixture", `file-${index}`), "");
    async function cases(count: number, checks: boolean): Promise<void> {
      await writeFile(join(directory, "cases.jsonl"), Array.from({ length: count }, (_, index) => JSON.stringify({
        ...exampleCase, id: `case-${index}`, workspace: { fixture: "fixture", ...(checks ? { checks: "fixture" } : {}) },
      })).join("\n"));
    }
    await cases(500, false);
    expect((await loadBenchmarkSuite(directory)).cases).toHaveLength(500);
    await cases(501, false);
    await expect(loadBenchmarkSuite(directory)).rejects.toThrow("50000-file suite budget");
    await cases(250, true);
    expect((await loadBenchmarkSuite(directory)).cases).toHaveLength(250);
    await cases(251, true);
    await expect(loadBenchmarkSuite(directory)).rejects.toThrow("50000-file suite budget");
  });

  it("rejects escaping workspace paths, symlink ancestors and unsupported workspace fields", async () => {
    await save();
    await mkdir(join(directory, "fixture"));
    await mkdir(join(directory, "fixture", "nested"));
    await symlink(join(directory, "fixture"), join(directory, "linked"));
    for (const workspace of [
      { fixture: "../outside" }, { fixture: "/absolute" }, { fixture: "a/../fixture" },
      { fixture: "linked/nested" }, { fixture: "linked" }, { fixture: "fixture", unknown: true },
      { fixture: "fixture", checks: "../outside" }, { fixture: "missing" },
    ]) {
      await writeFile(join(directory, "cases.jsonl"), JSON.stringify({ ...exampleCase, workspace }));
      await expect(loadBenchmarkSuite(directory)).rejects.toThrow();
    }
  });

  it("requires workspace inputs and explicit checks for new assertions", async () => {
    await save();
    await mkdir(join(directory, "fixture"));
    for (const assertions of [
      [{ kind: "file_exists", path: "output.txt" }],
      [{ kind: "file_equals", path: "output.txt", value: "expected" }],
      [{ kind: "file_contains", path: "output.txt", value: "expected" }],
      [{ kind: "command", argv: ["node", "test"] }],
    ]) {
      await writeFile(join(directory, "cases.jsonl"), JSON.stringify({ ...exampleCase, assertions }));
      await expect(loadBenchmarkSuite(directory)).rejects.toThrow("requires a workspace");
    }
    await writeFile(join(directory, "cases.jsonl"), JSON.stringify({ ...exampleCase, workspace: { fixture: "fixture" }, assertions: [{ kind: "command", argv: ["node", "{checks}/test.ts"] }] }));
    await expect(loadBenchmarkSuite(directory)).rejects.toThrow("requires workspace.checks");
  });

  it("reserves the top-level runtime namespace in fixtures, checks and file assertions", async () => {
    await save();
    await mkdir(join(directory, "fixture"));
    await mkdir(join(directory, "checks"));
    await writeFile(join(directory, "cases.jsonl"), JSON.stringify({ ...exampleCase, workspace: { fixture: "fixture", checks: "checks" } }));
    for (const location of ["fixture", "checks"]) {
      await mkdir(join(directory, location, ".rolebox"));
      await expect(loadBenchmarkSuite(directory)).rejects.toThrow("reserved .rolebox runtime state");
      await rm(join(directory, location, ".rolebox"), { recursive: true });
    }
    for (const path of [".rolebox", ".rolebox/state/active.json", ".Rolebox/state.json"]) {
      await writeFile(join(directory, "cases.jsonl"), JSON.stringify({ ...exampleCase, workspace: { fixture: "fixture" }, assertions: [{ kind: "file_exists", path }] }));
      await expect(loadBenchmarkSuite(directory)).rejects.toThrow("invalid or unsupported fields");
    }
  });

  it("strictly validates file and command assertions without accepting shell configuration", async () => {
    await save();
    await mkdir(join(directory, "fixture"));
    for (const assertion of [
      { kind: "file_exists", path: "../outside" }, { kind: "file_exists", path: "file", value: "extra" },
      { kind: "file_contains", path: "file", value: "" }, { kind: "file_equals", path: "file", value: "\ud800" },
      { kind: "command", argv: [] }, { kind: "command", argv: [""] }, { kind: "command", argv: [" "] },
      { kind: "command", argv: Array.from({ length: 65 }, () => "arg") },
      { kind: "command", argv: ["node", "a\0b"] }, { kind: "command", argv: ["node", "\ud800"] },
      { kind: "command", argv: ["node"], timeoutMs: 99 }, { kind: "command", argv: ["node"], timeoutMs: 60_001 },
      { kind: "command", argv: ["node"], expectedExitCode: -1 }, { kind: "command", argv: ["node"], expectedExitCode: 256 },
      { kind: "command", argv: ["node"], shell: true }, { kind: "command", command: "npm test" },
    ]) {
      await writeFile(join(directory, "cases.jsonl"), JSON.stringify({ ...exampleCase, workspace: { fixture: "fixture" }, assertions: [assertion] }));
      await expect(loadBenchmarkSuite(directory)).rejects.toThrow("invalid or unsupported fields");
    }
  });

  it("rejects invalid UTF-8 rather than silently changing input contents", async () => {
    await save();
    await writeFile(join(directory, "cases.jsonl"), Buffer.from([0xff]));
    await expect(loadBenchmarkSuite(directory)).rejects.toThrow("valid UTF-8");
    await writeFile(join(directory, "suite.yaml"), Buffer.from([0xff]));
    await expect(loadBenchmarkSuite(directory)).rejects.toThrow("valid UTF-8");
  });
});

describe("benchmark suite v2 extensions", () => {
  async function roleDirectory(name: string, yaml: string): Promise<string> {
    await mkdir(join(directory, name), { recursive: true });
    await writeFile(join(directory, name, "role.yaml"), yaml);
    return `./${name}`;
  }

  async function saveSuite(overrides: Record<string, unknown> = {}): Promise<void> {
    source = { ...source, ...overrides };
    await save();
  }

  async function saveCase(value: Record<string, unknown>): Promise<void> {
    await writeFile(join(directory, "cases.jsonl"), `${JSON.stringify({ ...exampleCase, ...value })}\n`);
  }

  it("loads ordered episode turns and a deterministic stop condition", async () => {
    await saveSuite();
    await saveCase({ turns: ["Second turn.", "Third turn."], stopWhen: { contains: "DONE" } });
    const loaded = await loadBenchmarkSuite(directory);
    expect(loaded.cases[0]!.turns).toEqual(["Second turn.", "Third turn."]);
    expect(loaded.cases[0]!.stopWhen).toEqual({ contains: "DONE" });
    await saveCase({ turns: ["Second turn."], stopWhen: { regex: "^DONE$" } });
    expect((await loadBenchmarkSuite(directory)).cases[0]!.stopWhen).toEqual({ regex: "^DONE$" });

    for (const stopWhen of [{}, { contains: "" }, { regex: "[" }, { contains: "DONE", unknown: true }]) {
      await saveCase({ stopWhen });
      await expect(loadBenchmarkSuite(directory), JSON.stringify(stopWhen)).rejects.toThrow("Case line 1");
    }
    await saveCase({ turns: Array.from({ length: 20 }, () => "turn") });
    await expect(loadBenchmarkSuite(directory)).rejects.toThrow("Case line 1");
    // 131,072 × 3 exceeds the 256 KiB prompt budget.
    await saveCase({ prompt: "a".repeat(131_072), turns: ["b".repeat(131_072), "c".repeat(131_072)] });
    // The zod-level budget refine is reported at the case line (bounded; the
    // submitted prompt text is never echoed).
    await expect(loadBenchmarkSuite(directory)).rejects.toThrow("Case line 1");
  });

  it("compiles regex assertions and rejects invalid patterns or flags at load", async () => {
    await saveSuite();
    for (const assertion of [
      { kind: "regex", pattern: "(" },
      { kind: "regex", pattern: "a", flags: "g" },
      { kind: "regex", pattern: "a", flags: "y" },
      { kind: "regex", pattern: "a", flags: "ii" },
      { kind: "regex", pattern: "a", flags: "x" },
    ]) {
      await saveCase({ assertions: [assertion] });
      await expect(loadBenchmarkSuite(directory), JSON.stringify(assertion)).rejects.toThrow("Case line 1");
    }
    await saveCase({ assertions: [{ kind: "regex", pattern: "^a.c$", flags: "ims" }] });
    expect((await loadBenchmarkSuite(directory)).cases[0]!.assertions[0]).toEqual({ kind: "regex", pattern: "^a.c$", flags: "ims" });
  });

  it("rejects unsupported JSON Schema keywords and oversized schema documents at load", async () => {
    await saveSuite();
    for (const schema of [
      { $ref: "#/defs/a" },
      { type: "object", patternProperties: { a: { type: "string" } } },
      { type: "object", properties: { a: { if: { type: "string" } } } },
      { type: "string", format: "email" },
      { type: ["string", "string"] },
      { type: "unsupported" },
      { pattern: "[" },
      { anyOf: [] },
    ]) {
      await saveCase({ assertions: [{ kind: "json_schema", schema }] });
      await expect(loadBenchmarkSuite(directory), JSON.stringify(schema)).rejects.toThrow("Case line 1 has an invalid JSON schema");
    }
    await saveCase({ assertions: [{ kind: "json_schema", schema: { type: "object", required: ["status"], properties: { status: { enum: ["ok"] } } } }] });
    expect((await loadBenchmarkSuite(directory)).cases[0]!.assertions[0]!.kind).toBe("json_schema");
  });

  it("validates observed selectors and exactly one comparator at load", async () => {
    await saveSuite();
    for (const assertion of [
      { kind: "observed", selector: "unknown.root", equals: 1 },
      { kind: "observed", selector: "turns.count", gte: 1, lte: 2 },
      { kind: "observed", selector: "turns.count" },
      { kind: "observed", selector: "__proto__.x", equals: 1 },
      { kind: "observed", selector: "turns.count", contains: "" },
      { kind: "observed", selector: `turns.${"x".repeat(200)}`, equals: 1 },
    ]) {
      await saveCase({ assertions: [assertion] });
      await expect(loadBenchmarkSuite(directory), JSON.stringify(assertion)).rejects.toThrow("Case line 1");
    }
    await saveCase({ assertions: [
      { kind: "observed", selector: "turns.count", gte: 1 },
      { kind: "observed", selector: "functions.active", contains: "checkpoint" },
      { kind: "observed", selector: "hooks.record-tool.failures", lte: 0 },
    ] });
    expect((await loadBenchmarkSuite(directory)).cases[0]!.assertions).toHaveLength(3);
  });

  it("accepts valid where predicates and rejects malformed conditions at load", async () => {
    await saveSuite();
    const valid = [
      { kind: "observed", selector: "fileEvents", where: [
        { field: "op", equals: "write" },
        { field: "workspace", equals: true },
        { field: "path", prefix: "src/" },
        { field: "actor.relation", in: ["primary", "descendant"] },
        { field: "actor.roleId", equalsTarget: "role" },
        { field: "actor.session", notEqualsField: "lastMutation.session" },
      ], gte: 1 },
      { kind: "observed", selector: "fileEvents", where: [
        { field: "op", equals: "read" },
        { field: "fresh", equals: true },
        { field: "final", equals: true },
        { field: "independent", equals: true },
        { field: "workspace", equals: true },
        { field: "path", prefix: "src/" },
        { field: "actor.session", notEqualsTarget: "session" },
      ], gte: 1 },
      { kind: "observed", selector: "sessions", where: [
        { field: "relation", notEquals: "primary" },
        { field: "tools.total", gte: 1 },
        { field: "tools.byName.bash", exists: true },
        { field: "roleId", notEqualsTarget: "role" },
      ], lte: 2 },
      { kind: "observed", selector: "graphs", where: [
        { field: "origin.relation", equals: "descendant" },
        { field: "stopReason", exists: false },
      ], equals: 0 },
      { kind: "observed", selector: "trace.sources.fsObserved", equals: true },
      { kind: "observed", selector: "turns.count", equals: 1 },
    ];
    await saveCase({ assertions: valid });
    const loaded = await loadBenchmarkSuite(directory);
    expect(loaded.cases[0]!.assertions).toEqual(valid);

    const invalid = [
      { kind: "observed", selector: "fileEvents", where: [{ field: "op", equals: "write" }], gte: 1, contains: "x" },
      { kind: "observed", selector: "fileEvents", where: [{ field: "op", equals: "write" }], equals: "1" },
      { kind: "observed", selector: "fileEvents", where: [{ field: "op", equals: "write" }] },
      { kind: "observed", selector: "fileEvents", where: [{ field: "op", equals: "write" }], gte: 1, lte: 2 },
      { kind: "observed", selector: "fileEvents", where: [], gte: 1 },
      { kind: "observed", selector: "fileEvents", where: Array.from({ length: 9 }, () => ({ field: "op", equals: "write" })), gte: 1 },
      { kind: "observed", selector: "fileEvents", where: [{ field: "op" }], gte: 1 },
      { kind: "observed", selector: "fileEvents", where: [{ field: "op", equals: "write", gte: 1 }], gte: 1 },
      { kind: "observed", selector: "fileEvents", where: [{ field: "op", equals: "write", extra: true }], gte: 1 },
      { kind: "observed", selector: "fileEvents", where: [{ field: "actor.__proto__.roleId", equals: "x" }], gte: 1 },
      { kind: "observed", selector: "fileEvents", where: [{ field: "__proto__", exists: true }], gte: 1 },
      { kind: "observed", selector: "fileEvents", where: [{ field: "constructor", exists: true }], gte: 1 },
      { kind: "observed", selector: "fileEvents", where: [{ field: "actor..roleId", equals: "x" }], gte: 1 },
      { kind: "observed", selector: "fileEvents", where: [{ field: "fileEvents[100]", exists: true }], gte: 1 },
      { kind: "observed", selector: "fileEvents", where: [{ field: `a.${"b".repeat(120)}`, exists: true }], gte: 1 },
      { kind: "observed", selector: "fileEvents", where: [{ field: "a.b.c.d.e.f.g.h.i", exists: true }], gte: 1 },
      { kind: "observed", selector: "fileEvents", where: [{ field: "op", prefix: "" }], gte: 1 },
      { kind: "observed", selector: "fileEvents", where: [{ field: "op", prefix: "p".repeat(201) }], gte: 1 },
      { kind: "observed", selector: "fileEvents", where: [{ field: "op", in: [] }], gte: 1 },
      { kind: "observed", selector: "fileEvents", where: [{ field: "op", in: ["a", "b", "c", "d", "e", "f", "g", "h", "i"] }], gte: 1 },
      { kind: "observed", selector: "fileEvents", where: [{ field: "op", in: [{}] }], gte: 1 },
      { kind: "observed", selector: "fileEvents", where: [{ field: "op", equals: {} }], gte: 1 },
      { kind: "observed", selector: "fileEvents", where: [{ field: "op", equals: [] }], gte: 1 },
      { kind: "observed", selector: "fileEvents", where: [{ field: "op", gte: "1" }], gte: 1 },
      { kind: "observed", selector: "fileEvents", where: [{ field: "op", exists: "yes" }], gte: 1 },
      { kind: "observed", selector: "fileEvents", where: [{ field: "op", equalsField: "__proto__" }], gte: 1 },
      { kind: "observed", selector: "fileEvents", where: [{ field: "op", notEqualsField: "a..b" }], gte: 1 },
      { kind: "observed", selector: "fileEvents", where: [{ field: "op", equalsTarget: "other" }], gte: 1 },
      { kind: "observed", selector: "fileEvents", where: [{ field: "op", prefix: 5 }], gte: 1 },
      { kind: "observed", selector: "unknown.root", where: [{ field: "op", equals: "write" }], gte: 1 },
    ];
    for (const assertion of invalid) {
      await saveCase({ assertions: [assertion] });
      await expect(loadBenchmarkSuite(directory), JSON.stringify(assertion)).rejects.toThrow("Case line 1");
    }
    // A legacy observed assertion without where still loads with its original comparator rules.
    await saveCase({ assertions: [{ kind: "observed", selector: "turns.count", contains: "1" }] });
    const legacy = await loadBenchmarkSuite(directory);
    expect(legacy.cases[0]!.assertions[0]).toEqual({ kind: "observed", selector: "turns.count", contains: "1" });

    // Grader self-test lines validate the same where contract.
    const grader = (assertion: Record<string, unknown>) => JSON.stringify({
      id: "g1",
      assertion,
      input: { output: "READY" },
      expect: { passed: true, verdict: "pass" },
    });
    await writeFile(join(directory, "graders.jsonl"), `${grader({
      kind: "observed", selector: "turns.count", where: [{ field: "count", gte: 1 }], gte: 1,
    })}\n`);
    await saveSuite({ graders: "graders.jsonl" });
    expect((await loadBenchmarkSuite(directory)).graders?.tests[0]!.assertion).toMatchObject({
      kind: "observed", selector: "turns.count", where: [{ field: "count", gte: 1 }],
    });
    for (const assertion of [
      { kind: "observed", selector: "fileEvents", where: [{ field: "__proto__", exists: true }], gte: 1 },
      { kind: "observed", selector: "fileEvents", where: [{ field: "op", equals: "write" }], contains: "x" },
      { kind: "observed", selector: "fileEvents", where: [{ field: "op", exists: true, prefix: "x" }], gte: 1 },
    ]) {
      await writeFile(join(directory, "graders.jsonl"), `${grader(assertion)}\n`);
      await expect(loadBenchmarkSuite(directory), JSON.stringify(assertion)).rejects.toThrow("Grader line 1");
    }
  });

  it("requires an effective judge for llm_judge and bounds the judge assertion count", async () => {
    await saveSuite();
    await saveCase({ assertions: [{ kind: "llm_judge", rubric: "Be right.", minScore: 0.5, includeWorkspace: false }] });
    await expect(loadBenchmarkSuite(directory)).rejects.toThrow("requires an effective judge");
    const plugin = { module: "example-plugin", config: {} };
    await saveSuite({ host: { plugins: [plugin], env: [] }, judge: { provider: "judge-provider", model: "judge-model" } });
    await saveCase({ assertions: Array.from({ length: 5 }, () => ({ kind: "llm_judge", rubric: "R", minScore: 0.5, includeWorkspace: false })) });
    await expect(loadBenchmarkSuite(directory)).rejects.toThrow("llm_judge assertion limit");
    await saveCase({ assertions: [{ kind: "llm_judge", rubric: "R" }] });
    expect((await loadBenchmarkSuite(directory)).cases[0]!.assertions[0]).toEqual({ kind: "llm_judge", rubric: "R", minScore: 0.5, includeWorkspace: false });
    await saveCase({ assertions: [{ kind: "llm_judge", rubric: "R", minScore: 1.1, includeWorkspace: false }] });
    await expect(loadBenchmarkSuite(directory)).rejects.toThrow("Case line 1");
  });

  it("accepts a rubric at the 20,480-character cap and rejects one character more", async () => {
    await mkdir(join(directory, "host"));
    await writeFile(join(directory, "plugin.ts"), "export default {};");
    await saveSuite({
      host: { plugins: [{ module: "./plugin.ts", config: {} }], env: [] },
      judge: { provider: "judge-provider", model: "judge-model" },
    });
    const atCap = "x".repeat(20_480);
    await saveCase({ assertions: [{ kind: "llm_judge", rubric: atCap, minScore: 0.5, includeWorkspace: false }] });
    const loaded = await loadBenchmarkSuite(directory);
    expect(loaded.cases[0]!.assertions[0]).toMatchObject({ kind: "llm_judge", rubric: atCap });
    await saveCase({ assertions: [{ kind: "llm_judge", rubric: `${atCap}x`, minScore: 0.5, includeWorkspace: false }] });
    await expect(loadBenchmarkSuite(directory)).rejects.toThrow("Case line 1");
  });

  it("inherits host plugins and env for the judge and revalidates inherited configs", async () => {
    await mkdir(join(directory, "host"));
    await writeFile(join(directory, "plugin.ts"), "export default {};");
    await saveSuite({
      host: { env: ["EXAMPLE_API_KEY"], plugins: [{ module: "./plugin.ts", config: { apiKey: { $env: "EXAMPLE_API_KEY" } } }] },
      judge: { provider: "judge-provider", model: "judge-model" },
    });
    const inherited = await loadBenchmarkSuite(directory);
    expect(inherited.judge).toMatchObject({ provider: "judge-provider", model: "judge-model", env: ["EXAMPLE_API_KEY"], timeoutMs: 120_000 });
    expect(inherited.judge?.plugins).toEqual(inherited.suite.host.plugins);
    expect(inherited.suite.judge?.plugins).toEqual([]);

    // Explicit non-empty lists override the inherited ones.
    await writeFile(join(directory, "judge-plugin.mjs"), "export default {};");
    await saveSuite({
      host: { env: ["EXAMPLE_API_KEY"], plugins: [{ module: "./plugin.ts", config: { apiKey: { $env: "EXAMPLE_API_KEY" } } }] },
      judge: { provider: "judge-provider", model: "judge-model", env: ["JUDGE_KEY"], plugins: [{ module: "./judge-plugin.mjs", config: { apiKey: { $env: "JUDGE_KEY" } } }] },
    });
    const overridden = await loadBenchmarkSuite(directory);
    expect(overridden.judge?.env).toEqual(["JUDGE_KEY"]);
    expect(overridden.judge?.plugins[0]!.module).toBe(join(directory, "judge-plugin.mjs"));
    expect(overridden.judge?.plugins[0]!.sourceDigest).toMatch(/^[a-f0-9]{64}$/);
    expect(overridden.digest).not.toBe(inherited.digest);

    await saveSuite({
      host: { env: ["EXAMPLE_API_KEY"], plugins: [{ module: "./plugin.ts", config: { apiKey: { $env: "EXAMPLE_API_KEY" } } }] },
      judge: { provider: "judge-provider", model: "judge-model", plugins: [{ module: "judge-package", config: { apiKey: { $env: "MISSING_KEY" } } }] },
    });
    await expect(loadBenchmarkSuite(directory)).rejects.toThrow("environment variable");
  });

  it("requires judge provider plugins and validates judge environment names and timeout bounds", async () => {
    await saveSuite({ judge: { provider: "judge-provider", model: "judge-model" } });
    await expect(loadBenchmarkSuite(directory)).rejects.toThrow("judge requires provider plugins");
    for (const [judge, message] of [
      [{ provider: "judge-provider", model: "judge-model", env: ["HOME"] }, "isolation variables"],
      [{ provider: "judge-provider", model: "judge-model", env: ["A", "A"] }, "duplicate names"],
      [{ provider: "judge-provider", model: "judge-model", timeoutMs: 999 }, "invalid or unsupported fields"],
      [{ provider: "judge-provider", model: "judge-model", unknown: true }, "invalid or unsupported fields"],
    ] as const) {
      await saveSuite({ host: { plugins: [{ module: "example-plugin", config: {} }], env: [] }, judge });
      await expect(loadBenchmarkSuite(directory), JSON.stringify(judge)).rejects.toThrow(message);
    }
  });

  it("loads up to 16 teammate roles, requires matching models and unique ids", async () => {
    const teammate = await roleDirectory("reviewer", "name: Reviewer\nprompt: Review.\nmodel: example-provider/model-name\n");
    await saveSuite({ target: { ...source.target, teammates: [teammate] } });
    const loaded = await loadBenchmarkSuite(directory);
    expect(loaded.primaryRoleId).toBe("role");
    expect(loaded.roleDirectories).toEqual([join(directory, "role"), join(directory, "reviewer")]);

    await writeFile(join(directory, "reviewer", "role.yaml"), "name: Reviewer\nprompt: Review.\n");
    await expect(loadBenchmarkSuite(directory)).rejects.toThrow("must declare model");
    await writeFile(join(directory, "reviewer", "role.yaml"), "name: Reviewer\nprompt: Review.\nmodel: other-provider/other-model\n");
    await expect(loadBenchmarkSuite(directory)).rejects.toThrow("must declare model");
    await writeFile(join(directory, "reviewer", "role.yaml"), "name: Reviewer\nprompt: Review.\nmodel: model-name\n");
    expect((await loadBenchmarkSuite(directory)).suite.target!.model).toBe("model-name");

    // A teammate with the primary's basename is a duplicate role id.
    await mkdir(join(directory, "nested", "role"), { recursive: true });
    await writeFile(join(directory, "nested", "role", "role.yaml"), "name: Nested\nprompt: Review.\nmodel: model-name\n");
    await saveSuite({ target: { ...source.target, teammates: ["./nested/role"] } });
    await expect(loadBenchmarkSuite(directory)).rejects.toThrow("unique across the primary and teammates");
    await saveSuite({ target: { ...source.target, teammates: ["./role"] } });
    await expect(loadBenchmarkSuite(directory)).rejects.toThrow("unique across the primary and teammates");

    // The reserved -- separator and symlinked teammates are rejected.
    await roleDirectory("bad--id", "name: Bad\nprompt: Review.\nmodel: model-name\n");
    await saveSuite({ target: { ...source.target, teammates: ["./bad--id"] } });
    await expect(loadBenchmarkSuite(directory)).rejects.toThrow("valid role identifier");
    await symlink(join(directory, "reviewer"), join(directory, "linked-team"));
    await saveSuite({ target: { ...source.target, teammates: ["./linked-team"] } });
    await expect(loadBenchmarkSuite(directory)).rejects.toThrow("symlink");
    await saveSuite({ target: { ...source.target, teammates: Array.from({ length: 17 }, () => "./reviewer") } });
    await expect(loadBenchmarkSuite(directory)).rejects.toThrow("invalid or unsupported fields");
  });

  it("validates case-level judgeEvidence selection and summary budgets", async () => {
    await save();
    await mkdir(join(directory, "fixture"));
    await writeFile(join(directory, "fixture", "core.mjs"), "export const core = () => 1;\n");
    const loadCase = async (judgeEvidence?: unknown) => {
      const value = {
        ...exampleCase,
        workspace: { fixture: "fixture" },
        ...(judgeEvidence === undefined ? {} : { judgeEvidence }),
      };
      await writeFile(join(directory, "cases.jsonl"), `${JSON.stringify(value)}\n`);
      await save();
      return loadBenchmarkSuite(directory);
    };
    const loaded = await loadCase({ includePaths: ["src/core.mjs"], summaryMaxChars: 2048 });
    expect(loaded.cases[0]!.judgeEvidence).toEqual({ includePaths: ["src/core.mjs"], summaryMaxChars: 2048 });
    const defaulted = await loadCase({ includePaths: ["src/core.mjs"] });
    expect(defaulted.cases[0]!.judgeEvidence).toEqual({ includePaths: ["src/core.mjs"], summaryMaxChars: 16_384 });
    expect((await loadCase({})).cases[0]!.judgeEvidence).toEqual({ summaryMaxChars: 16_384 });

    const withEvidence = await loadCase({ includePaths: ["src/core.mjs"] });
    const withoutEvidence = await loadCase();
    expect(withEvidence.digest).not.toBe(withoutEvidence.digest);
    // An explicit default budget is normalized to the same digest as omitted.
    expect((await loadCase({ includePaths: ["src/core.mjs"], summaryMaxChars: 16_384 })).digest).toBe(withEvidence.digest);
    expect((await loadCase({ includePaths: ["src/core.mjs"], summaryMaxChars: 2048 })).digest).not.toBe(withEvidence.digest);
    expect((await loadCase({ includePaths: ["src/other.mjs", "src/core.mjs"] })).digest).not.toBe(withEvidence.digest);
    expect((await loadCase({ includePaths: [] })).digest).not.toBe(withoutEvidence.digest);
    expect((await loadCase({ includePaths: [], summaryMaxChars: 16_384 })).digest).toBe((await loadCase({})).digest);

    const invalid: unknown[] = [
      { includePaths: ["src/core.mjs", "src/core.mjs"] },
      { includePaths: ["/absolute/core.mjs"] },
      { includePaths: ["../outside.mjs"] },
      { includePaths: [".rolebox/state.json"] },
      { includePaths: ["src\\core.mjs"] },
      { includePaths: ["src:core.mjs"] },
      { includePaths: ["src/\u0000core.mjs"] },
      { includePaths: Array.from({ length: 65 }, (_, index) => `f${index}.txt`) },
      { summaryMaxChars: 1_023 },
      { summaryMaxChars: 65_537 },
      { summaryMaxChars: 2_048.5 },
      { summaryMaxChars: "2048" },
      { includePaths: "src/core.mjs" },
      { unexpected: true },
    ];
    for (const judgeEvidence of invalid) {
      await expect(loadCase(judgeEvidence), JSON.stringify(judgeEvidence)).rejects.toThrow("Case line 1");
    }
    // judgeEvidence requires a workspace fixture.
    await writeFile(join(directory, "cases.jsonl"), `${JSON.stringify({
      ...exampleCase, judgeEvidence: { includePaths: ["src/core.mjs"] },
    })}\n`);
    await save();
    await expect(loadBenchmarkSuite(directory)).rejects.toThrow("Case line 1");
  });

  it("loads and strictly validates the offline grader self-test file", async () => {
    await saveSuite();
    const grader = (overrides: Record<string, unknown>) => JSON.stringify({
      id: "g1",
      assertion: { kind: "equals", value: "READY" },
      input: { output: "READY" },
      expect: { passed: true, verdict: "pass" },
      ...overrides,
    });
    await writeFile(join(directory, "graders.jsonl"), `${grader({})}\n`);
    await saveSuite({ graders: "graders.jsonl" });
    const loaded = await loadBenchmarkSuite(directory);
    expect(loaded.graders?.tests).toHaveLength(1);
    expect(loaded.graders?.digest).toMatch(/^[a-f0-9]{64}$/);
    expect(loaded.digest).toMatch(/^[a-f0-9]{64}$/);

    // Editing only grader self-tests must not change the suite digest.
    await writeFile(join(directory, "graders.jsonl"), `${grader({ id: "g2" })}\n`);
    const edited = await loadBenchmarkSuite(directory);
    expect(edited.digest).toBe(loaded.digest);
    expect(edited.graders?.digest).not.toBe(loaded.graders?.digest);

    // A legal final reply sample is accepted; malformed samples reject the file.
    await writeFile(join(directory, "graders.jsonl"), `${grader({
      input: {
        turns: [{ index: 0, output: "WAITING" }],
        finalReply: { output: "FINAL", source: "rolebox", turn: 1 },
      },
      assertion: { kind: "equals", value: "FINAL" },
    })}\n`);
    const withFinalReply = await loadBenchmarkSuite(directory);
    expect(withFinalReply.graders?.tests[0]!.input.finalReply).toEqual({
      output: "FINAL", source: "rolebox", turn: 1,
    });
    for (const finalReply of [
      { output: "", source: "rolebox", turn: 1 },
      { output: "FINAL", source: "other", turn: 1 },
      { output: "FINAL", source: "rolebox", turn: -1 },
      { output: "FINAL", source: "rolebox", turn: 1.5 },
      { output: "FINAL", source: "rolebox", turn: 1, truncated: "yes" },
      { output: "FINAL", source: "rolebox", turn: 1, extra: true },
    ]) {
      await writeFile(join(directory, "graders.jsonl"), `${grader({
        input: { turns: [{ index: 0, output: "WAITING" }], finalReply },
        assertion: { kind: "equals", value: "FINAL" },
      })}\n`);
      await expect(loadBenchmarkSuite(directory), JSON.stringify(finalReply)).rejects.toThrow("Grader line 1");
    }

    for (const overrides of [
      { expect: { passed: false, verdict: "pass" } },
      { expect: { passed: false, verdict: "unscored" } },
      { assertion: { kind: "llm_judge", rubric: "R", minScore: 0.5, includeWorkspace: false }, expect: { passed: true, verdict: "pass" } },
      { assertion: { kind: "equals", value: "READY" }, expect: { passed: true, verdict: "pass", judge: { kind: "infra" } } },
    ]) {
      await writeFile(join(directory, "graders.jsonl"), `${grader(overrides)}\n`);
      await expect(loadBenchmarkSuite(directory), JSON.stringify(overrides)).rejects.toThrow("Grader line 1");
    }
    await writeFile(join(directory, "graders.jsonl"), `${grader({ id: "g1" })}\n${grader({ id: "g1" })}\n`);
    await expect(loadBenchmarkSuite(directory)).rejects.toThrow("duplicate ID");
    await saveSuite({ graders: "missing-graders.jsonl" });
    await expect(loadBenchmarkSuite(directory)).rejects.toThrow("Grader self-tests could not be read");
  });

  it("normalizes semantic spellings and keys teammate identity into the suite digest", async () => {
    const teammate = await roleDirectory("reviewer", "name: Reviewer\nprompt: Review.\nmodel: model-name\n");
    await saveSuite();
    const plain = await loadBenchmarkSuite(directory);
    await saveCase({ turns: [], stopWhen: undefined });
    expect((await loadBenchmarkSuite(directory)).digest).toBe(plain.digest);
    await saveCase({ assertions: [{ kind: "regex", pattern: "^READY$", flags: "" }] });
    const regexNoFlags = await loadBenchmarkSuite(directory);
    await saveCase({ assertions: [{ kind: "regex", pattern: "^READY$" }] });
    expect((await loadBenchmarkSuite(directory)).digest).toBe(regexNoFlags.digest);

    await saveSuite({ target: { ...source.target, teammates: [teammate] } });
    const team = await loadBenchmarkSuite(directory);
    expect(team.digest).not.toBe(plain.digest);
    // Teammate file content is the role digest, not the suite digest.
    await writeFile(join(directory, "reviewer", "guide.md"), "review notes");
    expect((await loadBenchmarkSuite(directory)).digest).toBe(team.digest);
    await writeFile(join(directory, "reviewer", "role.yaml"), "name: Reviewer\nprompt: Review harder.\nmodel: model-name\n");
    expect((await loadBenchmarkSuite(directory)).digest).toBe(team.digest);

    // Explicit judge configuration participates in the suite digest.
    await saveSuite({ host: { plugins: [{ module: "example-plugin", config: {} }], env: [] }, judge: { provider: "judge-provider", model: "judge-model" } });
    const judged = await loadBenchmarkSuite(directory);
    await saveSuite({ judge: { provider: "judge-provider", model: "judge-model", timeoutMs: 60_000 } });
    expect((await loadBenchmarkSuite(directory)).digest).not.toBe(judged.digest);
  });

  it("keys run.concurrency into the suite digest and blocks cross-concurrency comparison", async () => {
    await saveSuite();
    const single = await loadBenchmarkSuite(directory);
    expect(single.suite.run.concurrency).toBe(1);
    // Only the concurrency spelling changes; repetitions, timeout and every
    // other frozen field stay identical.
    await saveSuite({ run: { repetitions: 1, concurrency: 2, timeoutMs: 120_000 } });
    const parallel = await loadBenchmarkSuite(directory);
    expect(parallel.suite.run).toEqual({ repetitions: 1, concurrency: 2, timeoutMs: 120_000 });
    expect(parallel.suite).toEqual({ ...single.suite, run: parallel.suite.run });
    expect(parallel.cases).toEqual(single.cases);
    expect(parallel.digest).not.toBe(single.digest);
    expect((await loadBenchmarkSuite(directory)).digest).toBe(parallel.digest);

    // Concurrency is part of the frozen execution condition: two otherwise
    // identical runs are not comparable and need a fresh same-concurrency
    // baseline.
    const plan = { repetitions: 1, plannedTrials: 1, caseIds: ["one"] };
    const baseline = { ...runRecord([trial("one", 0, true)], plan), suiteDigest: single.digest };
    const candidate = { ...runRecord([trial("one", 0, true)], plan), suiteDigest: parallel.digest };
    const comparison = compareBenchmarkRuns(baseline, candidate);
    expect(comparison.comparable).toBe(false);
    expect(comparison.compatibility.status).toBe("incompatible");
    expect(comparison.compatibility.reasons).toContain("Suite identity or frozen non-role conditions differ.");
    expect(comparison.successRateDelta).toBeNull();
  });
});

describe("benchmark judge roles", () => {
  const llm = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({
    kind: "llm_judge", rubric: "The answer is correct.", minScore: 0.5, includeWorkspace: false, ...extra,
  });
  const judgePlugin = { module: "example-plugin", config: {} };

  async function role(name: string, options: { model?: string | null; prompt?: string } = {}): Promise<string> {
    const target = join(directory, name);
    await mkdir(target, { recursive: true });
    await writeFile(join(target, "role.yaml"), [
      `name: ${name}`,
      "description: Fixture judge role.",
      `prompt: ${JSON.stringify(options.prompt ?? `You are the ${name} role.`)}`,
      ...(options.model === null ? [] : [`model: ${options.model ?? "example-provider/model-name"}`]),
      "",
    ].join("\n"));
    return `./${name}`;
  }

  async function load(options: {
    judge: Record<string, unknown>;
    teammates?: string[];
    cases?: unknown[];
    graders?: unknown[];
  }): Promise<Awaited<ReturnType<typeof loadBenchmarkSuite>>> {
    source = {
      ...source,
      target: { ...source.target, teammates: options.teammates ?? [] },
      host: { plugins: [judgePlugin], env: [] },
      judge: options.judge,
    };
    if (options.graders) source.graders = "graders.jsonl";
    else delete source.graders;
    await save();
    await writeFile(join(directory, "cases.jsonl"), `${(options.cases ?? [exampleCase]).map((entry) => JSON.stringify(entry)).join("\n")}\n`);
    if (options.graders) {
      await writeFile(join(directory, "graders.jsonl"), `${options.graders.map((entry) => JSON.stringify(entry)).join("\n")}\n`);
    }
    return loadBenchmarkSuite(directory);
  }

  async function loadError(options: Parameters<typeof load>[0]): Promise<string> {
    try { await load(options); return "the suite was accepted"; }
    catch (error) { return error instanceof Error ? error.message : String(error); }
  }

  it("keeps a roleless judge suite digest byte-identical to the pre-judge-role contract", async () => {
    await writeFile(join(directory, "role", "role.yaml"), "name: Example\ndescription: Example role\n");
    const loaded = await load({ judge: { provider: "judge-provider", model: "judge-model" } });
    expect(loaded.judge?.roles).toEqual([]);
    expect(loaded.judge?.role).toBeUndefined();
    // Golden digest under BENCHMARK_SEMANTICS_VERSION = 2: the semantics
    // version intentionally changes every suite digest, while adding judge
    // roles to an unconfigured suite still must not perturb the digest beyond
    // that version bump.
    expect(loaded.digest).toBe("51428ec1c43e026e415170d15f956df3dc0411893b1bb1ce4127d4166cef96b2");
  });

  it("resolves a default judge role directory and records its reference, source and digest", async () => {
    await role("roles/judge");
    const loaded = await load({ judge: { provider: "example-provider", model: "model-name", role: "./roles/judge" } });
    expect(loaded.judge?.role).toBe("judge");
    expect(loaded.judge?.roles).toEqual([{
      id: "judge", reference: "./roles/judge", source: "directory",
      directory: join(directory, "roles", "judge"), digest: expect.stringMatching(/^[a-f0-9]{64}$/),
    }]);
  });

  it("reuses declared primary and teammate roles without a duplicate directory", async () => {
    await writeFile(join(directory, "role", "role.yaml"), "name: Example\ndescription: Example role\nprompt: Follow instructions.\n");
    const reviewer = await role("roles/reviewer");
    const teammate = await load({ teammates: [reviewer], judge: { provider: "example-provider", model: "model-name", role: "reviewer" } });
    expect(teammate.judge?.role).toBe("reviewer");
    expect(teammate.judge?.roles).toEqual([expect.objectContaining({ id: "reviewer", reference: reviewer, source: "declared" })]);
    const primary = await load({ judge: { provider: "example-provider", model: "model-name", role: "role" } });
    expect(primary.judge?.roles).toEqual([expect.objectContaining({ id: "role", reference: "role", source: "declared" })]);
  });

  it("resolves judge.roles paths then ids and records assertion-only selections", async () => {
    const reviewer = await role("roles/reviewer");
    await role("roles/judge");
    await role("roles/strict-judge");
    const loaded = await load({
      teammates: [reviewer],
      judge: {
        provider: "example-provider", model: "model-name",
        role: "./roles/judge", roles: ["./roles/strict-judge", "reviewer"],
      },
      cases: [exampleCase, { id: "judged", prompt: "Explain.", assertions: [llm({ role: "strict-judge" })] }],
    });
    expect(loaded.judge?.roles.map((entry) => [entry.id, entry.source, entry.reference])).toEqual([
      ["judge", "directory", "./roles/judge"],
      ["reviewer", "declared", reviewer],
      ["strict-judge", "directory", "./roles/strict-judge"],
    ]);

    const assertionOnly = await load({
      teammates: [reviewer],
      judge: { provider: "example-provider", model: "model-name", role: "./roles/judge" },
      cases: [{ id: "judged", prompt: "Explain.", assertions: [llm({ role: "reviewer" })] }],
    });
    expect(assertionOnly.judge?.roles.map((entry) => entry.id)).toEqual(["judge", "reviewer"]);
  });

  it("never resolves a bare id as a path", async () => {
    await role("judge");
    const error = await loadError({ judge: { provider: "example-provider", model: "model-name", role: "judge" } });
    expect(error).toBe('Unknown judge role "judge"; valid judge roles: role');
  });

  it("rejects unknown judge and assertion ids with the valid candidate list", async () => {
    await role("roles/judge");
    expect(await loadError({ judge: { provider: "example-provider", model: "model-name", role: "./roles/judge", roles: ["ghost"] } }))
      .toBe('Unknown judge role "ghost"; valid judge roles: judge, role');
    expect(await loadError({
      judge: { provider: "example-provider", model: "model-name", role: "./roles/judge" },
      cases: [{ id: "judged", prompt: "Explain.", assertions: [llm({ role: "ghost" })] }],
    })).toBe('Case line 1 references unknown judge role "ghost"; valid judge roles: judge, role');
  });

  it("rejects two directories claiming one id and dedupes the same directory", async () => {
    await role("first/dupe");
    await role("second/dupe");
    await role("roles/judge");
    expect(await loadError({
      judge: { provider: "example-provider", model: "model-name", role: "./first/dupe", roles: ["./second/dupe"] },
    })).toBe('Judge role "dupe" is declared by two different directories');
    const deduped = await load({
      judge: { provider: "example-provider", model: "model-name", role: "./roles/judge", roles: ["./roles/judge/"] },
    });
    expect(deduped.judge?.roles.map((entry) => [entry.id, entry.reference])).toEqual([["judge", "./roles/judge"]]);
  });

  it("applies suite path policy to judge role directories", async () => {
    await role("roles/bad--id");
    expect(await loadError({ judge: { provider: "example-provider", model: "model-name", role: "./roles/bad--id" } }))
      .toBe("Judge role directory must have a valid role identifier");
    expect(await loadError({ judge: { provider: "example-provider", model: "model-name", role: "./roles/missing" } }))
      .toBe("judge.role must be an existing directory inside the suite");
    await symlink(join(directory, "role"), join(directory, "linked"));
    expect(await loadError({ judge: { provider: "example-provider", model: "model-name", role: "./linked" } }))
      .toBe("judge.role must be a directory inside the suite without symlinks");
    expect(await loadError({ judge: { provider: "example-provider", model: "model-name", role: "./.rolebox/judge" } }))
      .toBe("judge.role must not use the reserved .rolebox namespace");
    expect(await loadError({ judge: { provider: "example-provider", model: "model-name", role: "../outside" } }))
      .toBe("judge.role must stay inside the suite directory");
    await role("roles/judge");
    expect(await loadError({
      judge: { provider: "example-provider", model: "model-name", roles: ["./roles/judge", "reviewer"] },
    })).toBe("Unknown judge role \"reviewer\"; valid judge roles: judge, role");
  });

  it("enforces the judge role model rule against the effective judge route", async () => {
    for (const [name, model] of [["absent", null], ["bare", "model-name"], ["route", "example-provider/model-name"]] as const) {
      await role(`roles/${name}`, { model });
      const loaded = await load({ judge: { provider: "example-provider", model: "model-name", role: `./roles/${name}` } });
      expect(loaded.judge?.role).toBe(name);
    }
    for (const [name, model] of [["other", "other-provider/other-model"], ["unprefixed", "model-name-other"]] as const) {
      await role(`roles/${name}`, { model });
      expect(await loadError({ judge: { provider: "example-provider", model: "model-name", role: `./roles/${name}` } }))
        .toBe(`Judge role "${name}" declares model "${model}" but the judge route is "example-provider/model-name"`);
    }
  });

  it("bounds judge.roles and the selected judge role set", async () => {
    await role("roles/judge");
    expect(await loadError({
      judge: { provider: "example-provider", model: "model-name", role: "./roles/judge",
        roles: Array.from({ length: 9 }, (_, index) => `./roles/judge-${index}`) },
    })).toContain("invalid or unsupported fields");

    const teammates = [];
    for (let index = 1; index <= 16; index++) teammates.push(await role(`roles/t${index}`));
    const cases = Array.from({ length: 8 }, (_, index) => ({
      id: `judged-${index}`, prompt: "Explain.", assertions: [llm({ role: `t${index + 9}` })],
    }));
    expect(await loadError({
      teammates,
      judge: {
        provider: "example-provider", model: "model-name",
        role: "./roles/judge", roles: teammates.slice(0, 8).map((_reference, index) => `t${index + 1}`),
      },
      cases,
    })).toBe("Judge roles exceed the 16-role limit");
  });

  it("freezes judge role content out of the suite digest while keying ids in", async () => {
    await role("roles/judge");
    await role("roles/strict-judge");
    const base = {
      provider: "example-provider", model: "model-name",
      role: "./roles/judge", roles: ["./roles/strict-judge"],
    };
    const initial = await load({ judge: base });
    await writeFile(join(directory, "roles", "judge", "guide.md"), "judge guidance");
    const editedContent = await load({ judge: base });
    expect(editedContent.digest).toBe(initial.digest);
    expect(editedContent.judge?.roles.find((entry) => entry.id === "judge")!.digest)
      .not.toBe(initial.judge?.roles.find((entry) => entry.id === "judge")!.digest);
    const changedDefault = await load({
      judge: { ...base, role: "./roles/strict-judge", roles: ["./roles/judge"] },
    });
    expect(changedDefault.digest).not.toBe(initial.digest);
    const changedAssertion = await load({
      judge: base,
      cases: [exampleCase, { id: "judged", prompt: "Explain.", assertions: [llm({ role: "strict-judge" })] }],
    });
    expect(changedAssertion.digest).not.toBe(initial.digest);
  });

  it("validates grader sample role expectations against the suite resolution", async () => {
    const reviewer = await role("roles/reviewer");
    await role("roles/judge");
    const sample = (judge: Record<string, unknown>, assertion: Record<string, unknown> = llm()) => ({
      id: "sample",
      assertion,
      input: { output: "x" },
      expect: { passed: true, verdict: "pass", judge },
    });
    const valid = await load({
      teammates: [reviewer],
      judge: { provider: "example-provider", model: "model-name", role: "./roles/judge" },
      graders: [sample({ verdict: "pass", score: 0.9, reason: "ok", evidence: [], role: "reviewer" }, llm({ role: "reviewer" }))],
    });
    // Grader samples validate against the candidates but never enlarge the
    // recorded judge role set.
    expect(valid.judge?.roles.map((entry) => entry.id)).toEqual(["judge"]);

    expect(await loadError({
      teammates: [reviewer],
      judge: { provider: "example-provider", model: "model-name", role: "./roles/judge" },
      graders: [sample({ verdict: "pass", score: 0.9, reason: "ok", evidence: [], role: "judge" }, llm({ role: "reviewer" }))],
    })).toBe('Grader line 1 expects judge role "judge" but the suite resolves "reviewer"');

    expect(await loadError({
      teammates: [reviewer],
      judge: { provider: "example-provider", model: "model-name", role: "./roles/judge" },
      graders: [sample({ verdict: "pass", score: 0.9, reason: "ok", evidence: [], activatedRole: "judge" })],
    })).toBe("Grader line 1 requires expect.judge.role when it declares activatedRole");

    expect(await loadError({
      teammates: [reviewer],
      judge: { provider: "example-provider", model: "model-name", role: "./roles/judge" },
      graders: [sample({ verdict: "pass", score: 0.9, reason: "ok", evidence: [], role: "judge", activatedRole: "ghost" })],
    })).toBe('Grader line 1 references unknown judge role "ghost"; valid judge roles: judge, reviewer, role');

    expect(await loadError({
      teammates: [reviewer],
      judge: { provider: "example-provider", model: "model-name" },
      graders: [sample({ verdict: "pass", score: 0.9, reason: "ok", evidence: [], role: "reviewer" })],
    })).toBe("Grader line 1 expects a judge role but the suite configures none");

    expect(await loadError({
      teammates: [reviewer],
      judge: { provider: "example-provider", model: "model-name", role: "./roles/judge" },
      graders: [sample({ verdict: "pass", score: 0.9, reason: "ok", evidence: [] }, llm({ role: "ghost" }))],
    })).toBe('Grader line 1 references unknown judge role "ghost"; valid judge roles: judge, reviewer, role');
  });
});

describe.skipIf(!presetDialect)("benchmark agent presets", () => {
  const llm = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({
    kind: "llm_judge", rubric: "The answer is correct.", minScore: 0.5, includeWorkspace: false, ...extra,
  });
  const judgePlugin = { module: "example-plugin", config: {} };

  async function localPreset(name: string, id: string, options: { rowId?: string; plugins?: unknown[]; marker?: string } = {}): Promise<string> {
    await mkdir(join(directory, "presets"), { recursive: true });
    const file = join(directory, "presets", `${name}.patch.yml`);
    await writeFile(file, presetDeclaration({ id, rowId: options.rowId, plugins: options.plugins }));
    return `./presets/${name}.patch.yml`;
  }

  async function loadPresetSuite(options: {
    presets?: Record<string, unknown>;
    targetPreset?: string;
    judge?: Record<string, unknown>;
    cases?: unknown[];
    graders?: unknown[];
  } = {}): Promise<Awaited<ReturnType<typeof loadBenchmarkSuite>>> {
    source = {
      ...source,
      target: { ...source.target, ...(options.targetPreset !== undefined ? { preset: options.targetPreset } : {}) },
    };
    if (options.presets === undefined) delete source.presets;
    else source.presets = options.presets;
    if (options.judge === undefined) {
      delete source.judge;
      source.host = { plugins: [], env: [] };
    } else {
      source.judge = options.judge;
      // A judge requires effective provider plugins; the host group supplies
      // them unless the judge declares its own.
      source.host = { plugins: [judgePlugin], env: [] };
    }
    if (options.graders === undefined) delete source.graders;
    else source.graders = "graders.jsonl";
    await save();
    await writeFile(join(directory, "cases.jsonl"), `${(options.cases ?? [exampleCase]).map((entry) => JSON.stringify(entry)).join("\n")}\n`);
    if (options.graders !== undefined) {
      await writeFile(join(directory, "graders.jsonl"), `${options.graders.map((entry) => JSON.stringify(entry)).join("\n")}\n`);
    }
    return loadBenchmarkSuite(directory);
  }

  async function loadPresetError(options: Parameters<typeof loadPresetSuite>[0]): Promise<string> {
    try { await loadPresetSuite(options); return "the suite was accepted"; }
    catch (error) { return error instanceof Error ? error.message : String(error); }
  }

  it("freezes suite-local declarations and resolves the target and judge selections", async () => {
    const focused = await localPreset("focused", "focused");
    const strict = await localPreset("strict", "strict", { rowId: "preset-strict" });
    const loaded = await loadPresetSuite({
      presets: { local: [{ file: focused }, { file: strict }], expectPromptContains: { focused: "Use the read tool" } },
      targetPreset: "focused",
      judge: {
        provider: "example-provider", model: "model-name",
        preset: "strict", presets: ["focused"],
      },
      cases: [exampleCase, { id: "judged", prompt: "Explain.", assertions: [llm({ preset: "focused" })] }],
    });
    expect(loaded.presets?.map((preset) => [preset.id, preset.source, preset.requiredModules]))
      .toEqual([["focused", "suite", [PRESET_TOOL_MODULE]], ["strict", "suite", [PRESET_TOOL_MODULE]]]);
    expect(loaded.presetSelection).toEqual({
      target: "focused",
      judge: { default: "strict", selected: ["focused", "strict"] },
    });
    expect(loaded.judge?.presets?.map((preset) => preset.id)).toEqual(["focused", "strict"]);
    expect(loaded.judge?.presets?.every((preset) => preset.source === "suite" && /^[a-f0-9]{64}$/.test(preset.digest))).toBe(true);
    expect(selectedBenchmarkPresets(loaded).map((preset) => preset.id)).toEqual(["focused", "strict"]);
    expect(describeBenchmarkPresetSelection(loaded).selected.map((preset) => [preset.id, preset.promptVerified]))
      .toEqual([["focused", true], ["strict", false]]);
    expect(JSON.stringify(loaded.judge)).not.toContain(".patch.yml");
  });

  it("rejects unknown, duplicate and unconfigured preset selections at load", async () => {
    const focused = await localPreset("focused", "focused");
    const presets = { local: [{ file: focused }] };
    expect(await loadPresetError({ presets, targetPreset: "ghost" }))
      .toBe('target.preset references unknown agent preset "ghost"; available agent presets: focused');
    expect(await loadPresetError({ targetPreset: "focused" }))
      .toBe("Suite configuration selects an agent preset but declares no presets block");
    expect(await loadPresetError({
      presets, judge: { provider: "example-provider", model: "model-name", preset: "ghost" },
    })).toBe('judge.preset references unknown agent preset "ghost"; available agent presets: focused');
    expect(await loadPresetError({
      presets,
      judge: { provider: "example-provider", model: "model-name" },
      cases: [{ id: "judged", prompt: "Explain.", assertions: [llm({ preset: "ghost" })] }],
    })).toBe('Case line 1 references unknown agent preset "ghost"; available agent presets: focused');
    expect(await loadPresetError({
      presets: { local: [{ file: focused }, { file: focused }] },
    })).toBe('Agent preset "focused" is declared more than once; preset ids must be unique across all sources');
    expect(await loadPresetError({
      presets, judge: { provider: "example-provider", model: "model-name", presets: ["focused", "focused"] },
    })).toBe("judge.presets must not contain duplicate agent preset ids");
    expect(await loadPresetError({ presets: { expectPromptContains: { focused: "MARK" } } }))
      .toContain('presets.expectPromptContains references unknown agent preset "focused"; available agent presets: none');
  });

  it("applies the suite path policy to every local declaration file", async () => {
    await mkdir(join(directory, "presets"), { recursive: true });
    const target = await localPreset("target", "focused");
    await symlink(join(directory, "presets", "target.patch.yml"), join(directory, "linked.patch.yml"));
    const presets = (file: string) => ({ local: [{ file }] });
    expect(await loadPresetError({ presets: presets("./linked.patch.yml") })).toBe("presets.local[0] must not use symlinks");
    expect(await loadPresetError({ presets: presets("../outside.patch.yml") })).toBe("presets.local[0] must stay inside the suite directory");
    expect(await loadPresetError({ presets: presets("./.rolebox/focused.patch.yml") })).toBe("presets.local[0] must not use the reserved .rolebox namespace");
    expect(await loadPresetError({ presets: presets("./presets/missing.patch.yml") })).toBe("presets.local[0] must be an existing file inside the suite directory");
    expect(target).toBe("./presets/target.patch.yml");

    await writeFile(join(directory, "presets", "big.patch.yml"), `# ${"x".repeat(262_144)}\n`);
    expect(await loadPresetError({ presets: presets("./presets/big.patch.yml") })).toBe("presets.local[0] must be a file no larger than 262144 bytes");
  });

  it("loads explicit installed declarations and applies override patches in order", async () => {
    await mkdir(join(directory, "install"), { recursive: true });
    await writeFile(join(directory, "install", "standard.patch.yml"),
      presetDeclaration({ id: "focused", rowId: "preset-standard" }));
    await writeFile(join(directory, "install", "override.patch.yml"), [
      "- id: preset-standard",
      "  config:",
      "    id: focused",
      "    name: Overridden",
      "    plugins:",
      "      - name: \"@deepseek-ai/dsh-tool-todo\"",
      "        config: { allowParallelInProgress: false }",
      "",
    ].join("\n"));
    const loaded = await loadPresetSuite({
      presets: { installed: [{ declaration: "./install/standard.patch.yml", patches: ["./install/override.patch.yml"] }] },
      targetPreset: "focused",
    });
    expect(loaded.presets?.[0]).toMatchObject({
      id: "focused", source: "installed", requiredModules: ["@deepseek-ai/dsh-tool-todo"],
    });
    expect(loaded.presets?.[0]?.definition.name).toBe("Overridden");
    expect(loaded.presets?.[0]?.files.map((file) => file.role)).toEqual(["declaration", "patch"]);
    expect(loaded.digest).toMatch(/^[a-f0-9]{64}$/);
  });

  it("rejects literal credentials and non-reproducible row modules at load", async () => {
    const focused = await localPreset("focused", "focused");
    expect(await loadPresetError({
      presets: { local: [{ file: focused }] },
      targetPreset: "focused",
    })).toBe("the suite was accepted");
    const credential = await localPreset("credential", "credential", {
      plugins: [{ name: PRESET_TOOL_MODULE, config: { apiKey: "literal-secret" } }],
    });
    const credentialError = await loadPresetError({ presets: { local: [{ file: credential }] } });
    expect(credentialError).toContain("credential fields must use environment or loader expression references");
    expect(credentialError).not.toContain("literal-secret");
    const relative = await localPreset("relative", "relative", { plugins: [{ name: "./plugin.ts", config: {} }] });
    expect(await loadPresetError({ presets: { local: [{ file: relative }] } }))
      .toContain("preset plugin rows must name packages resolvable from the configured dsh runtime");
  });

  it("keys selected preset content, selection and markers into the suite digest only when selected", async () => {
    const focused = await localPreset("focused", "focused");
    const strict = await localPreset("strict", "strict", { rowId: "preset-strict" });
    const declarations = { local: [{ file: focused }, { file: strict }] };

    const unselected = await loadPresetSuite({ presets: declarations });
    const plain = await loadPresetSuite({});
    // Declared but unselected presets are syntax-checked yet inert.
    expect(unselected.digest).toBe(plain.digest);
    expect(selectedBenchmarkPresets(unselected)).toEqual([]);

    const target = await loadPresetSuite({ presets: declarations, targetPreset: "focused" });
    expect(target.digest).not.toBe(plain.digest);

    // Editing an unselected declaration keeps the digest; editing the selected
    // one changes it.
    await writeFile(join(directory, "presets", "strict.patch.yml"),
      presetDeclaration({ id: "strict", rowId: "preset-strict", plugins: [{ name: PRESET_TOOL_MODULE, config: { changed: true } }] }));
    expect((await loadPresetSuite({ presets: declarations, targetPreset: "focused" })).digest).toBe(target.digest);
    await writeFile(join(directory, "presets", "focused.patch.yml"),
      presetDeclaration({ id: "focused", plugins: [{ name: PRESET_TOOL_MODULE, config: { changed: true } }] }));
    const changed = await loadPresetSuite({ presets: declarations, targetPreset: "focused" });
    expect(changed.digest).not.toBe(target.digest);

    const marked = await loadPresetSuite({
      presets: { ...declarations, expectPromptContains: { focused: "Use the read tool" } }, targetPreset: "focused",
    });
    expect(marked.digest).not.toBe(changed.digest);
    const remarked = await loadPresetSuite({
      presets: { ...declarations, expectPromptContains: { focused: "Use the read tool." } }, targetPreset: "focused",
    });
    expect(remarked.digest).not.toBe(marked.digest);

    // Judge selection is a condition even when the target is unchanged.
    const judgeBase = await loadPresetSuite({
      presets: declarations, targetPreset: "focused",
      judge: { provider: "example-provider", model: "model-name" },
    });
    const judgeSelected = await loadPresetSuite({
      presets: declarations, targetPreset: "focused",
      judge: { provider: "example-provider", model: "model-name", preset: "focused" },
    });
    expect(judgeSelected.digest).not.toBe(judgeBase.digest);
  });

  it("bounds the marker count, the marker length and the preset id grammar", async () => {
    const focused = await localPreset("focused", "focused");
    const markers = Object.fromEntries(Array.from({ length: 17 }, (_, index) => [`preset-${index}`, "MARK"]));
    expect(await loadPresetError({ presets: { local: [{ file: focused }], expectPromptContains: markers } }))
      .toBe("presets.expectPromptContains exceeds the 16-marker limit");
    expect(await loadPresetError({
      presets: { local: [{ file: focused }], expectPromptContains: { focused: "M".repeat(201) } },
    })).toContain("invalid or unsupported fields");
    const badId = await localPreset("bad", "bad id");
    expect(await loadPresetError({ presets: { local: [{ file: badId }] } }))
      .toContain("declares an invalid agent preset id");
    expect(await loadPresetError({ presets: { local: Array.from({ length: 17 }, () => ({ file: focused })) } }))
      .toContain("invalid or unsupported fields");
    expect(await loadPresetError({
      presets: { installed: [{ declaration: "./install/a.patch.yml", patches: Array.from({ length: 9 }, () => "./install/p.patch.yml") }] },
    })).toContain("invalid or unsupported fields");
  });

  it("rejects a selected assertion or grader preset without a presets block", async () => {
    expect(await loadPresetError({
      judge: { provider: "example-provider", model: "model-name" },
      cases: [{ id: "judged", prompt: "Explain.", assertions: [llm({ preset: "focused" })] }],
    })).toBe("Suite configuration selects an agent preset but declares no presets block");
    expect(await loadPresetError({
      graders: [{
        id: "judge-preset", assertion: llm(), input: { output: "answer" },
        expect: { passed: true, verdict: "pass", judge: { verdict: "pass", score: 0.9, reason: "ok", evidence: [], preset: "focused" } },
      }],
      judge: { provider: "example-provider", model: "model-name" },
    })).toBe('Grader line 1 references unknown agent preset "focused"; available agent presets: none');
  });

  it("lets a grader sample add a judge preset and rejects inconsistent preset expectations", async () => {
    const focused = await localPreset("focused", "focused");
    const strict = await localPreset("strict", "strict", { rowId: "preset-strict" });
    const sample = (expected: Record<string, unknown>, assertion: Record<string, unknown> = llm()): Record<string, unknown> => ({
      id: "judge-preset", assertion, input: { output: "answer" },
      expect: { passed: true, verdict: "pass", judge: { verdict: "pass", score: 0.9, reason: "ok", evidence: [], ...expected } },
    });
    const loaded = await loadPresetSuite({
      presets: { local: [{ file: focused }, { file: strict }] },
      judge: { provider: "example-provider", model: "model-name" },
      graders: [sample({ preset: "focused", activatedPreset: "focused" }, llm({ preset: "focused" }))],
    });
    expect(loaded.presetSelection?.judge).toEqual({ selected: ["focused"] });
    expect(loaded.judge?.presets?.map((preset) => preset.id)).toEqual(["focused"]);

    expect(await loadPresetError({
      presets: { local: [{ file: focused }, { file: strict }] },
      judge: { provider: "example-provider", model: "model-name", preset: "focused" },
      graders: [sample({ preset: "strict" })],
    })).toBe('Grader line 1 expects judge preset "strict" but the suite resolves "focused"');
    expect(await loadPresetError({
      presets: { local: [{ file: focused }] },
      judge: { provider: "example-provider", model: "model-name", preset: "focused" },
      graders: [sample({ activatedPreset: "focused" })],
    })).toBe("Grader line 1 requires expect.judge.preset when it declares activatedPreset");
    expect(await loadPresetError({
      presets: { local: [{ file: focused }] },
      judge: { provider: "example-provider", model: "model-name", preset: "focused" },
      graders: [sample({ preset: "ghost" })],
    })).toBe('Grader line 1 references unknown agent preset "ghost"; available agent presets: focused');
    expect(await loadPresetError({
      presets: { local: [{ file: focused }] },
      judge: { provider: "example-provider", model: "model-name", preset: "focused" },
      graders: [sample({ preset: "focused", activatedPreset: "ghost" })],
    })).toBe('Grader line 1 references unknown agent preset "ghost"; available agent presets: focused');
  });
});

describe("benchmark suite interaction validation", () => {
  const rule = (
    id: string,
    match: BenchmarkInteractionMatch,
    selected: string[] = ["yes"],
  ): BenchmarkInteractionRuleInput => ({
    id, match, answer: { selected },
  });
  const script = (
    rules: BenchmarkInteractionRuleInput[],
    onUnmatched: BenchmarkInteractionScriptInput["onUnmatched"] = "error",
  ): BenchmarkInteractionScriptInput => ({ onUnmatched, rules });
  const simulator = (overrides: Record<string, unknown> = {}) => ({
    provider: "example-provider", model: "model-name", plugins: [], env: [], timeoutMs: 60_000, ...overrides,
  });

  async function role(name: string, options: { model?: string; prompt?: string } = {}): Promise<string> {
    const target = join(directory, name);
    await mkdir(target, { recursive: true });
    await writeFile(join(target, "role.yaml"), [
      `name: ${name}`,
      "description: Fixture simulator role.",
      `prompt: ${JSON.stringify(options.prompt ?? `You are the ${name} role.`)}`,
      ...(options.model === undefined ? [] : [`model: ${options.model}`]),
      "",
    ].join("\n"));
    return `./${name}`;
  }

  async function load(options: {
    interaction?: unknown;
    cases?: unknown[];
    teammates?: string[];
    judge?: unknown;
    presets?: unknown;
    run?: unknown;
    host?: unknown;
    target?: Record<string, unknown>;
  } = {}): Promise<Awaited<ReturnType<typeof loadBenchmarkSuite>>> {
    source = {
      ...source,
      target: { ...source.target, ...(options.target ?? {}), teammates: options.teammates ?? [] },
      host: options.host ?? { plugins: [{ module: "example-plugin", config: {} }], env: [] },
      ...(options.judge !== undefined ? { judge: options.judge } : {}),
      ...(options.presets !== undefined ? { presets: options.presets } : {}),
      ...(options.interaction !== undefined ? { interaction: options.interaction } : {}),
      ...(options.run !== undefined ? { run: options.run } : {}),
    };
    if (options.interaction === undefined) delete source.interaction;
    if (options.judge === undefined) delete source.judge;
    if (options.presets === undefined) delete source.presets;
    if (options.run === undefined) delete source.run;
    await save();
    await writeFile(join(directory, "cases.jsonl"), `${(options.cases ?? [exampleCase]).map((entry) => JSON.stringify(entry)).join("\n")}\n`);
    return loadBenchmarkSuite(directory);
  }

  async function loadError(options: Parameters<typeof load>[0] = {}): Promise<string> {
    try { await load(options); return "the suite was accepted"; }
    catch (error) { return error instanceof Error ? error.message : String(error); }
  }

  it("freezes a script condition, its per-case effective script and the script digest", async () => {
    const override = script([rule("override", { any: true }, ["no"])], "abort");
    const base = script([
      rule("confirm", { questionId: "confirm" }, ["yes"]),
      rule("network", { questionContains: "network" }),
    ], "timeout");
    const loaded = await load({
      interaction: { responder: "script", script: base },
      cases: [exampleCase, { ...exampleCase, id: "two", interaction: { script: override } }],
    });
    expect(loaded.interaction).toMatchObject({
      responder: "script",
      script: base,
      scriptDigest: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    expect(loaded.interaction?.simulator).toBeUndefined();
    expect(loaded.cases[0]!.interaction).toBeUndefined();
    expect(loaded.cases[1]!.interaction?.script).toEqual(override);
    // A case override is a full replacement, not a merge of the two rule sets.
    const effective = effectiveInteractionScript(loaded.interaction!, loaded.cases[1]!.interaction?.script);
    expect(effective).toEqual(foldInteractionScript(override));

    const withDefaultOnly = await load({ interaction: { responder: "script", script: base } });
    expect(withDefaultOnly.interaction?.scriptDigest).not.toBe(loaded.interaction?.scriptDigest);
    await writeFile(join(directory, "cases.jsonl"), `${JSON.stringify({ ...exampleCase, id: "two", interaction: { script: override } })}\n`);
    const overrideOnly = await loadBenchmarkSuite(directory);
    expect(overrideOnly.interaction?.scriptDigest).not.toBe(withDefaultOnly.interaction?.scriptDigest);
  });

  it("changes the suite digest for interaction edits and keeps case overrides out when absent", async () => {
    const base = script([rule("any", { any: true })]);
    const plain = await load({ judge: { provider: "judge-provider", model: "judge-model" } });
    expect(plain.interaction).toBeUndefined();
    expect(plain.digest).toBe("51428ec1c43e026e415170d15f956df3dc0411893b1bb1ce4127d4166cef96b2");
    await writeFile(join(directory, "role", "role.yaml"), "name: Example\ndescription: Example role\n");
    const scripted = await load({ interaction: { responder: "script", script: base } });
    expect(scripted.digest).not.toBe(plain.digest);
    const overridden = await load({
      interaction: { responder: "script", script: base },
      cases: [{ ...exampleCase, interaction: { script: script([rule("other", { any: true })]) } }],
    });
    expect(overridden.digest).not.toBe(scripted.digest);
    // A suite without interaction never gained a digest key for one.
    expect((await load({ judge: { provider: "judge-provider", model: "judge-model" } })).digest).toBe(plain.digest);
  });

  it("rejects every invalid interaction shape at load with a located message", async () => {
    const validScript = script([rule("any", { any: true })]);
    const invalid: Array<[string, string, Parameters<typeof load>[0]]> = [
      ["missing responder", "invalid or unsupported fields", { interaction: { script: validScript } }],
      ["script without script", "requires interaction.script", { interaction: { responder: "script" } }],
      ["script with simulator", "must not configure interaction.simulator", {
        interaction: { responder: "script", script: validScript, simulator: simulator() },
      }],
      ["simulator without simulator", "requires interaction.simulator", { interaction: { responder: "simulator" } }],
      ["simulator with script", "must not configure interaction.script", {
        interaction: { responder: "simulator", script: validScript, simulator: simulator() },
      }],
      ["invalid script", "SCRIPT_INVALID", {
        interaction: { responder: "script", script: script([{ id: "empty", match: {}, answer: { selected: ["yes"] } }]) },
      }],
      ["simulator timeout above half", "must not exceed half of run.timeoutMs", {
        interaction: { responder: "simulator", simulator: simulator({ timeoutMs: 60_001 }) },
      }],
      ["simulator without plugins", "requires provider plugins", {
        interaction: { responder: "simulator", simulator: simulator() }, host: { plugins: [], env: [] },
      }],
      ["duplicate simulator env", "must not contain duplicate names", {
        interaction: { responder: "simulator", simulator: simulator({ env: ["A", "A"] }) },
      }],
      ["reserved simulator env", "isolation variables", {
        interaction: { responder: "simulator", simulator: simulator({ env: ["HOME"] }) },
      }],
      ["case override without a suite responder", "declares interaction but the suite configures none", {
        cases: [{ ...exampleCase, interaction: { script: validScript } }],
      }],
      ["case override under a simulator", "must not declare interaction for a simulator responder", {
        interaction: { responder: "simulator", simulator: simulator() },
        cases: [{ ...exampleCase, interaction: { script: validScript } }],
      }],
    ];
    for (const [label, message, options] of invalid) {
      const error = await loadError(options);
      expect(error, label).toContain(message);
    }
  });

  it("rejects a simulator role that is the target or a teammate, by path or id", async () => {
    const reviewer = await role("roles/reviewer", { model: "example-provider/model-name" });
    await writeFile(join(directory, "role", "role.yaml"),
      "name: Example\ndescription: Example role\nprompt: Target role prompt.\n");
    for (const [label, reference] of [
      ["target directory", "./role"],
      ["target id", "role"],
      ["teammate directory", reviewer],
      ["teammate id", "reviewer"],
    ] as const) {
      const error = await loadError({
        teammates: [reviewer],
        interaction: { responder: "simulator", simulator: simulator({ role: reference }) },
      });
      expect(error, label).toContain("simulated user");
      expect(error, label).toContain("target role");
    }
  });

  it("allows a suite-relative simulator role and a role already declared for the judge", async () => {
    const simulatorRole = await role("roles/sim-user", { model: "example-provider/model-name" });
    const directoryForm = await load({
      interaction: { responder: "simulator", simulator: simulator({ role: simulatorRole }) },
    });
    expect(directoryForm.interaction).toMatchObject({
      responder: "simulator",
      simulator: {
        provider: "example-provider",
        model: "model-name",
        role: { id: "sim-user", reference: simulatorRole, source: "directory", digest: expect.stringMatching(/^[a-f0-9]{64}$/) },
      },
    });
    expect(directoryForm.interaction?.simulator?.plugins).toEqual([{ module: "example-plugin", config: {} }]);
    expect(directoryForm.interaction?.simulator?.env).toEqual([]);

    const judgeRole = await role("roles/judge", { model: "example-provider/model-name" });
    const declared = await load({
      judge: { provider: "example-provider", model: "model-name", roles: [judgeRole] },
      interaction: { responder: "simulator", simulator: simulator({ role: "judge" }) },
    });
    expect(declared.interaction?.simulator?.role).toMatchObject({ id: "judge", source: "declared" });
  });

  it("rejects unknown, escaping, symlinked and model-conflicting simulator roles", async () => {
    const outside = await mkdtemp(join(tmpdir(), "rolebox-benchmark-outside-"));
    try {
      await writeFile(join(outside, "role.yaml"), "name: Outside\nprompt: Outside role.\n");
      expect(await loadError({
        interaction: { responder: "simulator", simulator: simulator({ role: `../${outside.split("/").pop()}` }) },
      })).toContain("inside the suite directory");

      await mkdir(join(directory, "roles"), { recursive: true });
      await symlink(outside, join(directory, "roles", "linked"));
      expect(await loadError({
        interaction: { responder: "simulator", simulator: simulator({ role: "./roles/linked" }) },
      })).toContain("without symlinks");
    } finally {
      await rm(outside, { recursive: true, force: true });
    }

    expect(await loadError({
      interaction: { responder: "simulator", simulator: simulator({ role: "missing-role" }) },
    })).toContain("Unknown simulator role");

    await role("roles/conflict", { model: "other-provider/other-model" });
    expect(await loadError({
      interaction: { responder: "simulator", simulator: simulator({ role: "./roles/conflict" }) },
    })).toContain("declares model");
  });

  it("inherits host plugins and env only when the simulator omits them, and digests the revision", async () => {
    const host = { plugins: [{ module: "example-plugin", config: { marker: 1 } }], env: ["EXAMPLE_KEY"] };
    const inherited = await load({
      host,
      interaction: { responder: "simulator", simulator: simulator({ plugins: [], env: [] }) },
    });
    expect(inherited.interaction?.simulator?.plugins).toEqual([{ module: "example-plugin", config: { marker: 1 } }]);
    expect(inherited.interaction?.simulator?.env).toEqual(["EXAMPLE_KEY"]);

    const explicit = await load({
      host,
      interaction: { responder: "simulator", simulator: simulator({
        plugins: [{ module: "other-plugin", config: {} }],
        env: ["OTHER_KEY"],
      }) },
    });
    expect(explicit.interaction?.simulator?.plugins).toEqual([{ module: "other-plugin", config: {} }]);
    expect(explicit.interaction?.simulator?.env).toEqual(["OTHER_KEY"]);
    expect(explicit.digest).not.toBe(inherited.digest);

    // A simulator-role revision is a role digest, not a suite-condition change.
    const simulatorRole = await role("roles/sim-user", { prompt: "First prompt." });
    const first = await load({ interaction: { responder: "simulator", simulator: simulator({ role: simulatorRole }) } });
    await writeFile(join(directory, "roles", "sim-user", "role.yaml"),
      "name: sim-user\ndescription: Fixture simulator role.\nprompt: Second prompt.\n");
    const revised = await load({ interaction: { responder: "simulator", simulator: simulator({ role: simulatorRole }) } });
    expect(revised.digest).toBe(first.digest);
    expect(revised.interaction?.simulator?.role?.digest).not.toBe(first.interaction?.simulator?.role?.digest);
  });

  it.skipIf(!presetDialect)("selects and verifies a declared simulator preset", async () => {
    const root = join(directory, "presets");
    await mkdir(root, { recursive: true });
    await writeFile(join(root, "sim.patch.yml"), presetDeclaration({ id: "sim-preset", rowId: "preset-sim" }));
    const loaded = await load({
      presets: { local: [{ file: "./presets/sim.patch.yml" }] },
      interaction: { responder: "simulator", simulator: simulator({ preset: "sim-preset" }) },
    });
    expect(loaded.presetSelection?.simulator).toBe("sim-preset");
    expect(selectedBenchmarkPresets(loaded).map((preset) => preset.id)).toEqual(["sim-preset"]);
    expect(loaded.interaction?.simulator?.preset).toMatchObject({
      id: "sim-preset", source: "suite", digest: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    expect(await loadError({
      presets: { local: [{ file: "./presets/sim.patch.yml" }] },
      interaction: { responder: "simulator", simulator: simulator({ preset: "undeclared" }) },
    })).toContain("unknown agent preset");
  });

  it.skipIf(!presetDialect)("loads a selected preset that mounts the ask tool without a responder and reports a non-fatal diagnostic", async () => {
    const root = join(directory, "presets");
    await mkdir(root, { recursive: true });
    await writeFile(join(root, "ask.patch.yml"), presetDeclaration({
      id: "ask-preset", rowId: "preset-ask", plugins: [{ name: "@deepseek-ai/dsh-tool-ask-user", config: {} }],
    }));
    // A legacy suite must keep loading: the tool row never activates without a
    // `userQuestions` service, which is the documented DSH no-answerer semantic.
    const legacy = await load({
      presets: { local: [{ file: "./presets/ask.patch.yml" }] },
      target: { preset: "ask-preset" },
    });
    expect(legacy.digest).toMatch(/^[a-f0-9]{64}$/);
    expect(legacy.presetsMountingAskToolWithoutResponder).toEqual(["ask-preset"]);
    expect(legacy.interaction).toBeUndefined();
    const answered = await load({
      presets: { local: [{ file: "./presets/ask.patch.yml" }] },
      interaction: { responder: "script", script: script([rule("any", { any: true })]) },
      target: { preset: "ask-preset" },
    });
    expect(answered.interaction?.responder).toBe("script");
    expect(answered.presetsMountingAskToolWithoutResponder).toBeUndefined();
  });
});


describe("benchmark candidate matrices", () => {
  async function roleDir(name: string, options: { model?: string; prompt?: string } = {}): Promise<string> {
    const target = join(directory, name);
    await mkdir(target, { recursive: true });
    await writeFile(join(target, "role.yaml"), [
      `name: ${name.replace(/[^a-zA-Z0-9_-]/g, "-")}`,
      "description: Fixture matrix role.",
      `prompt: ${JSON.stringify(options.prompt ?? `You are the ${name} role.`)}`,
      ...(options.model === undefined ? [] : [`model: ${options.model}`]),
      "",
    ].join("\n"));
    return `./${name}`;
  }

  const candidate = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
    id: "concise",
    role: "role",
    teammates: [],
    provider: "example-provider",
    model: "model-name",
    ...overrides,
  });

  async function loadMatrix(options: {
    candidates?: Record<string, unknown>[] | undefined;
    withTarget?: boolean;
    schedule?: unknown;
    judge?: unknown;
    interaction?: unknown;
    presets?: unknown;
    host?: unknown;
    run?: unknown;
    cases?: unknown[];
    schemaVersion?: number;
  } = {}): Promise<Awaited<ReturnType<typeof loadBenchmarkSuite>>> {
    const next: Record<string, unknown> = {
      schemaVersion: options.schemaVersion ?? 2,
      id: "matrix-fixture",
      host: options.host ?? { plugins: [], env: [] },
      dataset: "cases.jsonl",
      run: options.run ?? { repetitions: 1, concurrency: 1, timeoutMs: 120_000 },
    };
    if (options.withTarget) next.target = source.target;
    if (options.candidates !== undefined) next.candidates = options.candidates;
    else if (!options.withTarget) next.candidates = [candidate()];
    if (options.schedule !== undefined) next.schedule = options.schedule;
    if (options.judge !== undefined) next.judge = options.judge;
    if (options.interaction !== undefined) next.interaction = options.interaction;
    if (options.presets !== undefined) next.presets = options.presets;
    const stored = next;
    await writeFile(join(directory, "suite.yaml"), dump(stored));
    const cases = options.cases ?? [exampleCase];
    await writeFile(join(directory, "cases.jsonl"), `${cases.map((entry) => JSON.stringify(entry)).join("\n")}\n`);
    return loadBenchmarkSuite(directory);
  }

  async function loadMatrixError(options: Parameters<typeof loadMatrix>[0] = {}): Promise<string> {
    try { await loadMatrix(options); return "the suite was accepted"; }
    catch (error) { return error instanceof Error ? error.message : String(error); }
  }

  it("loads sorted candidates, shared conditions, the legacy view and matrix-aware targets", async () => {
    const concise = await roleDir("roles/concise");
    const thorough = await roleDir("roles/thorough");
    const reviewer = await roleDir("roles/reviewer", { model: "example-provider/model-name" });
    const loaded = await loadMatrix({
      candidates: [
        candidate({ id: "thorough", role: thorough, teammates: [reviewer] }),
        candidate({ id: "concise", role: concise }),
      ],
      host: { plugins: [{ module: "example-plugin", config: {} }], env: [] },
      judge: { provider: "example-provider", model: "model-name", role: "reviewer" },
      run: { repetitions: 2, concurrency: 2, timeoutMs: 60_000 },
    });
    expect(loaded.suite.target).toBeUndefined();
    // The authored suite keeps its order; only canonical loaded/output views sort candidates.
    expect(loaded.suite.candidates?.map((entry) => entry.id)).toEqual(["thorough", "concise"]);
    expect(loaded.candidates?.map((entry) => entry.id)).toEqual(["concise", "thorough"]);
    expect(loaded.schedule).toEqual({ mode: "interleaved" });
    // The legacy fields are only a compatibility view over the lexicographically first candidate.
    expect(loaded.primaryRoleId).toBe("concise");
    expect(loaded.roleDirectory).toBe(join(directory, "roles", "concise"));
    expect(loaded.roleDirectories).toEqual([join(directory, "roles", "concise")]);
    expect(loaded.candidates![1]).toMatchObject({
      id: "thorough",
      primaryRoleId: "thorough",
      provider: "example-provider",
      model: "model-name",
    });
    expect(loaded.candidates![1]!.roleDirectories).toEqual([
      join(directory, "roles", "thorough"), join(directory, "roles", "reviewer"),
    ]);
    // Judge role reuse resolves across every candidate's declared roles.
    expect(loaded.judge?.role).toBe("reviewer");
    expect(loaded.judge?.roles).toEqual([expect.objectContaining({ id: "reviewer", source: "declared" })]);
    expect(benchmarkSuiteTargets(loaded)).toEqual([
      {
        candidateId: "concise",
        primaryRoleId: "concise",
        roleDirectory: join(directory, "roles", "concise"),
        roleDirectories: [join(directory, "roles", "concise")],
        provider: "example-provider",
        model: "model-name",
      },
      {
        candidateId: "thorough",
        primaryRoleId: "thorough",
        roleDirectory: join(directory, "roles", "thorough"),
        roleDirectories: [join(directory, "roles", "thorough"), join(directory, "roles", "reviewer")],
        provider: "example-provider",
        model: "model-name",
      },
    ]);
    // The single-target view keeps its legacy shape and no candidate id.
    source = {
      schemaVersion: 2, id: "single-fixture", target: { ...source.target },
      host: { plugins: [], env: [] }, dataset: "cases.jsonl", run: { repetitions: 1, concurrency: 1, timeoutMs: 120_000 },
    };
    await writeFile(join(directory, "suite.yaml"), dump(source));
    const single = await loadBenchmarkSuite(directory);
    expect(single.candidates).toBeUndefined();
    expect(single.schedule).toBeUndefined();
    expect(benchmarkSuiteTargets(single)).toEqual([{
      primaryRoleId: "role",
      roleDirectory: join(directory, "role"),
      roleDirectories: [join(directory, "role")],
      provider: "example-provider",
      model: "model-name",
    }]);
  });

  it("rejects target/candidates exclusivity, candidate schema limits and schedule rules", async () => {
    await writeFile(join(directory, "suite.yaml"), dump(source));
    const base = { schemaVersion: 2, id: "example", host: { plugins: [], env: [] }, dataset: "cases.jsonl", run: { repetitions: 1, concurrency: 1, timeoutMs: 120_000 } };
    expect(await loadMatrixError({ candidates: undefined, withTarget: true })).toBe("the suite was accepted");
    // Neither target nor candidates.
    await writeFile(join(directory, "suite.yaml"), dump(base));
    await expect(loadBenchmarkSuite(directory)).rejects.toThrow("exactly one of target or candidates");
    // Both target and candidates.
    await expect(loadMatrix({ withTarget: true, candidates: [candidate()] })).rejects.toThrow("exactly one of target or candidates");
    // Candidate schema: empty list, too many candidates, bad id, unknown field, missing route.
    expect(await loadMatrixError({ candidates: [] })).toContain("invalid or unsupported fields");
    expect(await loadMatrixError({ candidates: Array.from({ length: 9 }, (_, index) => candidate({ id: `c${index}` })) }))
      .toContain("invalid or unsupported fields");
    expect(await loadMatrixError({ candidates: [candidate({ id: "-bad" })] })).toContain("invalid or unsupported fields");
    expect(await loadMatrixError({ candidates: [candidate({ extra: true })] })).toContain("invalid or unsupported fields");
    expect(await loadMatrixError({ candidates: [candidate({ provider: "" })] })).toContain("invalid or unsupported fields");
    expect(await loadMatrixError({ candidates: [candidate({ id: "a" }), candidate({ id: "a", role: "role" })] }))
      .toBe("Candidate ids must be unique");
    // Schedule requires candidates and only with a matrix; seeds belong to random only.
    source = { ...base, target: { ...source.target }, schedule: { mode: "sequential" } };
    await writeFile(join(directory, "suite.yaml"), dump(source));
    await expect(loadBenchmarkSuite(directory)).rejects.toThrow("Suite configuration schedule requires candidates");
    expect(await loadMatrixError({ schedule: { mode: "random" } })).toBe("Suite configuration random schedule requires a seed");
    for (const mode of ["interleaved", "sequential"]) {
      expect(await loadMatrixError({ schedule: { mode, seed: 7 } })).toBe("Suite configuration schedule seed is only valid for random mode");
    }
    for (const schedule of [
      { mode: "random", seed: -1 }, { mode: "random", seed: 4_294_967_296 }, { mode: "random", seed: 1.5 },
      { mode: "random", seed: "7" }, { mode: "shuffled" }, { mode: "interleaved", extra: true },
    ]) {
      expect(await loadMatrixError({ schedule }), JSON.stringify(schedule)).toContain("invalid or unsupported fields");
    }
    const random = await loadMatrix({ schedule: { mode: "random", seed: 4_294_967_295 } });
    expect(random.schedule).toEqual({ mode: "random", seed: 4_294_967_295 });
    // v1 suites cannot declare candidates.
    expect(await loadMatrixError({ schemaVersion: 1, candidates: [candidate()] })).toBe("Suite configuration candidates require schemaVersion 2");
  });

  it("validates each candidate's role directories, teammate models and role-id reuse", async () => {
    const teammate = await roleDir("roles/reviewer-mismatch", { model: "other-provider/other-model" });
    const candidateRole = await roleDir("roles/concise");
    // A teammate must match its own candidate's route/model.
    expect(await loadMatrixError({
      candidates: [candidate({ role: candidateRole, teammates: [teammate] })],
    })).toContain("must declare model");
    // A candidate with a different model can declare that teammate model.
    const otherRole = await roleDir("roles/other", { model: "other-model" });
    const otherTeammate = await roleDir("roles/other-reviewer", { model: "other-model" });
    const other = await loadMatrix({
      candidates: [candidate({ id: "other", role: otherRole, model: "other-model", teammates: [otherTeammate] })],
    });
    expect(other.candidates![0]!.model).toBe("other-model");
    // Two directories with the same basename inside one candidate are duplicate ids.
    const sharedA = await roleDir("one/shared");
    await roleDir("two/shared");
    expect(await loadMatrixError({
      candidates: [candidate({ role: sharedA, teammates: ["./two/shared"] })],
    })).toBe("Role ids must be unique across the primary and teammates");
    // Two candidates claiming one role id from different directories conflict.
    const x1 = await roleDir("roles/x");
    const x2 = await roleDir("other/x");
    expect(await loadMatrixError({
      candidates: [candidate({ id: "one", role: x1 }), candidate({ id: "two", role: x2 })],
    })).toBe('Role id "x" is declared by two candidates with different directories');
    // The same directory shared by several candidates (primary or teammate) is allowed.
    const sharedReviewer = await roleDir("roles/shared-reviewer", { model: "example-provider/model-name" });
    const shared = await loadMatrix({
      candidates: [
        candidate({ id: "one", role: candidateRole, teammates: [sharedReviewer] }),
        candidate({ id: "two", role: candidateRole, teammates: [sharedReviewer] }),
      ],
    });
    expect(shared.candidates!.map((entry) => entry.primaryRoleId)).toEqual(["concise", "concise"]);
    expect(shared.candidates!.map((entry) => entry.roleDirectories)).toEqual([
      [join(directory, "roles", "concise"), join(directory, "roles", "shared-reviewer")],
      [join(directory, "roles", "concise"), join(directory, "roles", "shared-reviewer")],
    ]);
    // Candidate paths follow the same safety rules as target paths.
    expect(await loadMatrixError({ candidates: [candidate({ role: "../outside" })] }))
      .toContain("candidates[0].role must stay inside the suite directory");
    expect(await loadMatrixError({ candidates: [candidate({ teammates: ["../outside"] })] }))
      .toContain("invalid or unsupported fields");
    expect(await loadMatrixError({ candidates: [candidate({ role: "./.rolebox/role" })] }))
      .toContain("candidates[0].role must not use the reserved .rolebox namespace");
    expect(await loadMatrixError({ candidates: [candidate({ teammates: ["./.rolebox/reviewer"] })] }))
      .toContain("candidates[0].teammates[0] must not use the reserved .rolebox namespace");
    expect(await loadMatrixError({ candidates: [candidate({ role: "./roles/missing" })] }))
      .toContain("candidates[0].role must be an existing directory inside the suite");
    const outside = await mkdtemp(join(tmpdir(), "rolebox-bench-matrix-outside-"));
    try {
      await writeFile(join(outside, "role.yaml"), "name: Outside\ndescription: Outside role\n");
      await symlink(outside, join(directory, "linked-role"));
      expect(await loadMatrixError({ candidates: [candidate({ role: "./linked-role" })] }))
        .toContain("candidates[0].role must be a directory inside the suite without symlinks");
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });

  it("unions candidate roles for judge references and keeps the simulator independent of every candidate", async () => {
    const roleA = await roleDir("roles/alpha-role");
    const roleB = await roleDir("roles/beta-role");
    const reviewer = await roleDir("roles/reviewer", { model: "example-provider/model-name" });
    const host = { plugins: [{ module: "example-plugin", config: {} }], env: [] };
    const candidates = [
      candidate({ id: "a", role: roleA, teammates: [reviewer] }),
      candidate({ id: "b", role: roleB }),
    ];
    const judgeCase = {
      id: "judged", prompt: "Explain.", assertions: [{
        kind: "llm_judge", rubric: "Clear.", minScore: 0.5, includeWorkspace: false, role: "reviewer",
      }],
    };
    const loaded = await loadMatrix({
      candidates, host, judge: { provider: "example-provider", model: "model-name" },
      cases: [judgeCase],
    });
    expect(loaded.judge?.roles).toEqual([expect.objectContaining({ id: "reviewer", source: "declared" })]);
    // Unknown judge role diagnostics list roles declared by every candidate.
    expect(await loadMatrixError({
      candidates, host, judge: { provider: "example-provider", model: "model-name" },
      cases: [{ ...judgeCase, assertions: [{ ...judgeCase.assertions[0], role: "ghost" }] }],
    })).toContain("valid judge roles: alpha-role, beta-role, reviewer");
    // The simulator may not resolve to any candidate primary role or teammate.
    const simulator = (role: string) => ({
      responder: "simulator",
      simulator: {
        provider: "example-provider", model: "model-name", plugins: [], env: [], timeoutMs: 60_000, role,
      },
    });
    for (const role of ["alpha-role", "beta-role", "reviewer", "./roles/alpha-role", "./roles/reviewer"]) {
      expect(await loadMatrixError({
        candidates, host, judge: { provider: "example-provider", model: "model-name", role: "reviewer" },
        interaction: simulator(role),
      }), role).toContain("must be independent");
    }
    // A distinct declared judge role remains a valid simulator role.
    const independent = await roleDir("roles/simulator", { model: "example-provider/model-name" });
    const accepted = await loadMatrix({
      candidates, host,
      judge: { provider: "example-provider", model: "model-name", roles: [independent] },
      interaction: simulator("./roles/simulator"),
    });
    expect(accepted.interaction?.simulator?.role?.id).toBe("simulator");
  });

  it.skipIf(!presetDialect)("resolves candidate presets and reports them separately from the target selection", async () => {
    await mkdir(join(directory, "presets"), { recursive: true });
    const focusedFile = join(directory, "presets", "focused.patch.yml");
    const strictFile = join(directory, "presets", "strict.patch.yml");
    await writeFile(focusedFile, presetDeclaration({ id: "focused" }));
    await writeFile(strictFile, presetDeclaration({ id: "strict", rowId: "preset-strict" }));
    const presets = { local: [{ file: "./presets/focused.patch.yml" }, { file: "./presets/strict.patch.yml" }] };
    // Selecting a candidate preset requires a presets block and a declared id.
    expect(await loadMatrixError({
      candidates: [candidate({ preset: "focused" })],
    })).toBe("Suite configuration selects an agent preset but declares no presets block");
    expect(await loadMatrixError({
      candidates: [candidate({ preset: "ghost" })], presets,
    })).toBe('candidate "concise" preset references unknown agent preset "ghost"; available agent presets: focused, strict');
    const loaded = await loadMatrix({
      candidates: [
        candidate({ id: "two", preset: "strict" }),
        candidate({ id: "one", preset: "focused" }),
        candidate({ id: "three" }),
      ],
      presets,
    });
    // Candidate selection is keyed by sorted candidate id and only includes selecting candidates.
    expect(loaded.presetSelection).toMatchObject({
      candidates: { one: "focused", two: "strict" },
    });
    expect(loaded.presetSelection?.target).toBeUndefined();
    expect(selectedBenchmarkPresets(loaded).map((entry) => entry.id)).toEqual(["focused", "strict"]);
    const described = describeBenchmarkPresetSelection(loaded);
    expect(described.target).toBeNull();
    expect(described.candidates).toEqual({ one: "focused", two: "strict" });
    expect(described.selected.map((entry) => entry.id)).toEqual(["focused", "strict"]);
    expect(Object.keys(described)).toContain("candidates");
    // A single-target suite never gains the candidates key.
    const single = describeBenchmarkPresetSelection({ presets: [], presetSelection: { judge: { selected: [] } } });
    expect(single).not.toHaveProperty("candidates");
  });

  it("caps the matrix plan at cases × repetitions × candidates ≤ 20,000", async () => {
    const cases = (count: number) => Array.from({ length: count }, (_, index) => ({
      id: `case-${index}`, prompt: "Say hello", assertions: [{ kind: "equals", value: "hello" }],
    }));
    const candidates = Array.from({ length: 8 }, (_, index) => candidate({ id: `c${index}` }));
    const loaded = await loadMatrix({
      candidates, run: { repetitions: 20, concurrency: 1, timeoutMs: 120_000 }, cases: cases(125),
    });
    expect(loaded.cases).toHaveLength(125);
    expect(loaded.candidates).toHaveLength(8);
    expect(await loadMatrixError({
      candidates, run: { repetitions: 20, concurrency: 1, timeoutMs: 120_000 }, cases: cases(126),
    })).toBe("Benchmark plan exceeds the 20000-trial limit");
  });
});

describe("benchmark suite run budget and stall schema", () => {
  it("accepts optional budget and stallTimeoutMs ranges and keeps them absent when not authored", async () => {
    await save();
    const plain = await loadBenchmarkSuite(directory);
    expect(plain.suite.run).toEqual({ repetitions: 1, concurrency: 1, timeoutMs: 120_000 });
    expect(plain.suite.run).not.toHaveProperty("budget");
    expect(plain.suite.run).not.toHaveProperty("stallTimeoutMs");

    source = {
      ...source,
      run: {
        repetitions: 2, concurrency: 2, timeoutMs: 60_000, stallTimeoutMs: 1_000,
        budget: { wallMs: 100, inputTokens: 1, outputTokens: 1_000_000_000_000, costUsd: 1_000_000_000 },
      },
    };
    await save();
    const loaded = await loadBenchmarkSuite(directory);
    expect(loaded.suite.run).toEqual({
      repetitions: 2, concurrency: 2, timeoutMs: 60_000, stallTimeoutMs: 1_000,
      budget: { wallMs: 100, inputTokens: 1, outputTokens: 1_000_000_000_000, costUsd: 1_000_000_000 },
    });
    expect(loaded.digest).not.toBe(plain.digest);

    source = {
      ...source,
      run: {
        repetitions: 1, concurrency: 1, timeoutMs: 120_000, stallTimeoutMs: 3_600_000,
        budget: { wallMs: 2_147_483_647, costUsd: 0.000001 },
      },
    };
    await save();
    expect((await loadBenchmarkSuite(directory)).suite.run.budget).toEqual({ wallMs: 2_147_483_647, costUsd: 0.000001 });
  });

  it("rejects empty, out-of-range, malformed or unknown budget and stall fields", async () => {
    const invalidRuns: unknown[] = [
      { budget: {} },
      { budget: { unknown: 1 } },
      { budget: null },
      { budget: { wallMs: 99 } },
      { budget: { wallMs: 2_147_483_648 } },
      { budget: { wallMs: 100.5 } },
      { budget: { inputTokens: 0 } },
      { budget: { inputTokens: -1 } },
      { budget: { inputTokens: 1.5 } },
      { budget: { inputTokens: 1_000_000_000_001 } },
      { budget: { outputTokens: 0 } },
      { budget: { costUsd: 0 } },
      { budget: { costUsd: -1 } },
      { budget: { costUsd: 1_000_000_001 } },
      { budget: { costUsd: Number.POSITIVE_INFINITY } },
      { stallTimeoutMs: 999 },
      { stallTimeoutMs: 3_600_001 },
      { stallTimeoutMs: 1_000.5 },
      { stallTimeoutMs: null },
      { budget: { inputTokens: 1 }, stallTimeoutMs: "1000" },
    ];
    for (const run of invalidRuns) {
      source = { ...source, run: { repetitions: 1, concurrency: 1, timeoutMs: 120_000, ...(run as object) } };
      await save();
      await expect(loadBenchmarkSuite(directory), JSON.stringify(run)).rejects.toThrow("invalid or unsupported fields");
    }
  });
});
