import { afterEach, describe, expect, it } from "vitest";
import { lstat, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  assertBenchmarkPresets,
  BENCHMARK_PRESET_ID_PATTERN,
  describeBenchmarkPresetModules,
  describeBenchmarkPresetSelection,
  dshRuntimeRoot,
  isBenchmarkPresetId,
  loadBenchmarkPresets,
  loadPresetDialect,
  materializeBenchmarkPresets,
  presetDigestRef,
  presetRef,
  requiredPresetModuleNames,
  resolveBenchmarkPresetSelection,
  sanitizePresetDiagnostic,
  selectedBenchmarkPresets,
  type PresetLoaderDialect,
} from "../../src/benchmark/preset.ts";
import { canonicalJson, sha256Hex } from "../../src/benchmark/digest.ts";
import { BenchmarkSpecError } from "../../src/benchmark/errors.ts";
import type { BenchmarkPreset, LoadedBenchmarkSuite } from "../../src/benchmark/types.ts";
import { presetDeclaration, PRESET_TOOL_MODULE } from "./fixtures/presets.ts";

const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });

async function suiteRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "rolebox-benchmark-preset-"));
  roots.push(root);
  return root;
}

async function declarationFile(root: string, name: string, content: string): Promise<string> {
  await mkdir(join(root, "presets"), { recursive: true });
  await writeFile(join(root, "presets", name), content);
  return join(root, "presets", name);
}

async function errorOf(action: () => Promise<unknown>): Promise<string> {
  try { await action(); return "the operation succeeded"; }
  catch (error) { return error instanceof Error ? error.message : String(error); }
}

/** The rejection itself, for structured-error assertions. */
async function rejectionOf(action: () => Promise<unknown>): Promise<unknown> {
  try { await action(); } catch (error) { return error; }
  return undefined;
}

/** The real Loader YAML dialect (a dev dependency); skip when it is not installed. */
const dialect: PresetLoaderDialect | undefined = await loadPresetDialect().catch(() => undefined);
const whenDialect = dialect === undefined ? describe.skip : describe;

describe("agent preset identity", () => {
  it("accepts bounded ids and rejects punctuation-led, spaced and overlong ids", () => {
    for (const id of ["focused", "F0", "a.b-c_d", "a".repeat(100)]) expect(isBenchmarkPresetId(id), id).toBe(true);
    for (const id of ["", "-focused", ".focused", "a b", "a/b", "a".repeat(101), "é"]) {
      expect(isBenchmarkPresetId(id), id).toBe(false);
    }
    expect(BENCHMARK_PRESET_ID_PATTERN.source).toContain("{0,99}");
  });

  it("keeps the serialized reference free of declaration paths and file provenance", () => {
    const preset: BenchmarkPreset = {
      id: "focused", source: "installed",
      definition: { id: "focused", plugins: [{ name: PRESET_TOOL_MODULE, config: {} }] },
      digest: "a".repeat(64), requiredModules: [PRESET_TOOL_MODULE],
      promptContains: "MARKER",
      files: [{ path: "/hidden/declaration.patch.yml", role: "declaration" }],
    };
    expect(presetRef(preset)).toEqual({
      id: "focused", source: "installed", digest: "a".repeat(64), promptContains: "MARKER",
    });
    expect(presetDigestRef(preset)).toEqual({ id: "focused", digest: "a".repeat(64), promptContains: "MARKER" });
    expect(JSON.stringify(presetRef(preset))).not.toContain("declaration");
  });

  it("checks the dsh runtime root and sanitizes diagnostics without leaking paths", () => {
    expect(dshRuntimeRoot("/opt/dsh/node_modules/@deepseek-ai/dsh-agent-loop/lib/index.js"))
      .toBe("/opt/dsh");
    expect(dshRuntimeRoot("/opt/dsh/lib/index.js")).toBe("/opt/dsh/lib");
    const diagnostic = sanitizePresetDiagnostic(
      "cannot import /home/person/project/module.js from file:///home/person/profile.yml\nsecond line\u0001",
    );
    expect(diagnostic).not.toContain("/home/person");
    expect(diagnostic).not.toContain("file://");
    expect(diagnostic).not.toContain("\n");
    expect(diagnostic).not.toContain("\u0001");
    expect(diagnostic.length).toBeLessThanOrEqual(1_024);
    expect(sanitizePresetDiagnostic("x".repeat(2_000))).toHaveLength(1_024);
  });
});

whenDialect("agent preset declaration loading", () => {
  it("freezes a suite-local declaration with provenance, modules and a prompt marker", async () => {
    const root = await suiteRoot();
    await declarationFile(root, "focused.patch.yml", presetDeclaration());
    const presets = await loadBenchmarkPresets({
      local: [{ file: "./presets/focused.patch.yml" }],
      expectPromptContains: { focused: "Use the read tool" },
    }, { suiteDirectory: root, dialect: dialect! });
    expect(presets).toHaveLength(1);
    const preset = presets[0]!;
    expect(preset).toMatchObject({
      id: "focused", source: "suite", requiredModules: [PRESET_TOOL_MODULE], promptContains: "Use the read tool",
    });
    expect(preset.digest).toBe(sha256Hex(canonicalJson(preset.definition)));
    expect(preset.files).toEqual([{ path: join(root, "presets", "focused.patch.yml"), role: "declaration" }]);
    expect(preset.definition.plugins).toEqual([{ name: PRESET_TOOL_MODULE, config: {} }]);
  });

  it("is content-addressed: formatting is inert while a configuration or marker change is not", async () => {
    const root = await suiteRoot();
    const file = await declarationFile(root, "focused.patch.yml", presetDeclaration());
    const load = () => loadBenchmarkPresets({ local: [{ file: "./presets/focused.patch.yml" }] },
      { suiteDirectory: root, dialect: dialect! });
    const first = (await load())[0]!;
    await writeFile(file, `# reformatted\n${presetDeclaration()}\n\n`);
    const formatted = (await load())[0]!;
    expect(formatted.digest).toBe(first.digest);

    await writeFile(file, presetDeclaration({ plugins: [{ name: PRESET_TOOL_MODULE, config: { limit: 5 } }] }));
    const changed = (await load())[0]!;
    expect(changed.digest).not.toBe(first.digest);
    expect(changed.requiredModules).toEqual([PRESET_TOOL_MODULE]);

    const marker = await loadBenchmarkPresets({
      local: [{ file: "./presets/focused.patch.yml" }], expectPromptContains: { focused: "Use the read tool" },
    }, { suiteDirectory: root, dialect: dialect! });
    expect(marker[0]!.digest).toBe(changed.digest);
    expect(presetDigestRef(marker[0]!)).toEqual({ id: "focused", digest: changed.digest, promptContains: "Use the read tool" });
  });

  it("accepts a declaration that names the preset row directly instead of wrapping it in insert", async () => {
    // Architecture §7.1: a declaration file may declare the preset row through
    // `insert` *or* as a direct row. A direct row is not a patch and must not be
    // dropped by the insert-expansion step.
    const root = await suiteRoot();
    await mkdir(join(root, "presets"), { recursive: true });
    await writeFile(join(root, "presets", "focused.patch.yml"), [
      '- name: "@deepseek-ai/dsh-agent-preset"',
      "  config:",
      "    id: focused",
      "    plugins:",
      '      - name: "@deepseek-ai/dsh-tool-fs"',
      "        config: {}",
      "",
    ].join("\n"));
    const presets = await loadBenchmarkPresets({ local: [{ file: "./presets/focused.patch.yml" }] },
      { suiteDirectory: root, dialect: dialect! });
    expect(presets).toHaveLength(1);
    expect(presets[0]).toMatchObject({ id: "focused", source: "suite", requiredModules: [PRESET_TOOL_MODULE] });
  });

  it("keeps both declaration forms when one file mixes a direct row with an insert row", async () => {
    const root = await suiteRoot();
    await mkdir(join(root, "presets"), { recursive: true });
    await writeFile(join(root, "presets", "mixed.patch.yml"), [
      '- name: "@deepseek-ai/dsh-agent-preset"',
      "  config:",
      "    id: focused",
      "    plugins:",
      `      - name: "${PRESET_TOOL_MODULE}"`,
      "        config: {}",
      "- insert:",
      "    - id: preset-reviewer",
      '      name: "@deepseek-ai/dsh-agent-preset"',
      "      config:",
      "        id: reviewer",
      "        plugins:",
      '          - name: "@deepseek-ai/dsh-tool-todo"',
      "            config: {}",
      "",
    ].join("\n"));
    const presets = await loadBenchmarkPresets({ local: [{ file: "./presets/mixed.patch.yml" }] },
      { suiteDirectory: root, dialect: dialect! });
    expect(presets.map((preset) => [preset.id, preset.requiredModules])).toEqual([
      ["focused", [PRESET_TOOL_MODULE]],
      ["reviewer", ["@deepseek-ai/dsh-tool-todo"]],
    ]);
  });

  it("applies an override patch on top of a directly declared installed row", async () => {
    const root = await suiteRoot();
    const install = await mkdtemp(join(tmpdir(), "rolebox-dsh-profile-"));
    roots.push(install);
    const declaration = join(install, "standard.patch.yml");
    await writeFile(declaration, [
      "- id: preset-standard",
      '  name: "@deepseek-ai/dsh-agent-preset"',
      "  config:",
      "    id: focused",
      "    plugins:",
      `      - name: "${PRESET_TOOL_MODULE}"`,
      "        config: {}",
      "",
    ].join("\n"));
    const patch = join(install, "override.patch.yml");
    await writeFile(patch, [
      "- id: preset-standard",
      "  config:",
      "    id: focused",
      "    name: Overridden",
      "    plugins:",
      '      - name: "@deepseek-ai/dsh-tool-todo"',
      "        config: { allowParallelInProgress: false }",
      "",
    ].join("\n"));
    const presets = await loadBenchmarkPresets({ installed: [{ declaration, patches: [patch] }] },
      { suiteDirectory: root, dialect: dialect! });
    expect(presets[0]).toMatchObject({
      id: "focused", source: "installed", requiredModules: ["@deepseek-ai/dsh-tool-todo"],
    });
    expect(presets[0]!.definition.name).toBe("Overridden");
  });

  it("rejects a patch that matches no declared entry instead of leaving the definition unpatched", async () => {
    const root = await suiteRoot();
    const install = await mkdtemp(join(tmpdir(), "rolebox-dsh-profile-"));
    roots.push(install);
    const declaration = join(install, "standard.patch.yml");
    await writeFile(declaration, presetDeclaration({ rowId: "preset-standard" }));
    const typo = join(install, "typo.patch.yml");
    await writeFile(typo, [
      "- id: preset-standrad",
      "  config:",
      "    id: focused",
      "    plugins:",
      `      - name: "${PRESET_TOOL_MODULE}"`,
      "        config: {}",
      "",
    ].join("\n"));
    const message = await errorOf(() => loadBenchmarkPresets(
      { installed: [{ declaration, patches: [typo] }] },
      { suiteDirectory: root, dialect: dialect! },
    ));
    expect(message).toBe('presets.installed[0].patches[0] cannot override entry "preset-standrad"; every preset patch must match a declared entry');
    expect(message).not.toContain(install);
  });

  it("rejects a later explicit override patch that misses after an earlier one applied, leaking no path", async () => {
    // Attack: the first patch applies cleanly, the second targets a typo id. A
    // loader that only collects warnings would hand back a half-patched
    // definition — a different model condition than the suite declared.
    const root = await suiteRoot();
    const install = await mkdtemp(join(tmpdir(), "rolebox-install-path-marker-"));
    roots.push(install);
    const declaration = join(install, "declaration-path-marker.patch.yml");
    await writeFile(declaration, presetDeclaration({ rowId: "preset-standard" }));
    const applied = join(install, "applied-path-marker.patch.yml");
    await writeFile(applied, [
      "- id: preset-standard",
      "  config:",
      "    id: focused",
      "    name: Overridden",
      "    plugins:",
      '      - name: "@deepseek-ai/dsh-tool-todo"',
      "        config: {}",
      "",
    ].join("\n"));
    const miss = join(install, "miss-path-marker.patch.yml");
    await writeFile(miss, [
      "- id: preset-standrad",
      "  config:",
      "    id: focused",
      "    name: Typo",
      "",
    ].join("\n"));

    // Guard the setup: the first patch really is applicable on its own, so the
    // rejection below is caused by the second patch alone.
    const onlyApplied = await loadBenchmarkPresets({ installed: [{ declaration, patches: [applied] }] },
      { suiteDirectory: root, dialect: dialect! });
    expect(onlyApplied[0]!.definition.name).toBe("Overridden");
    expect(onlyApplied[0]!.requiredModules).toEqual(["@deepseek-ai/dsh-tool-todo"]);

    const error = await rejectionOf(() => loadBenchmarkPresets(
      { installed: [{ declaration, patches: [applied, miss] }] },
      { suiteDirectory: root, dialect: dialect! },
    ));
    expect(error).toBeInstanceOf(BenchmarkSpecError);
    const message = (error as Error).message;
    expect(message).toBe('presets.installed[0].patches[1] cannot override entry "preset-standrad"; every preset patch must match a declared entry');
    // The diagnostic names the patch position and target id only.
    for (const secret of [install, root, "path-marker", ".patch.yml"]) expect(message).not.toContain(secret);
  });

  it("rejects an insert patch in the declaration that targets no declared group", async () => {
    const root = await suiteRoot();
    await mkdir(join(root, "presets"), { recursive: true });
    await writeFile(join(root, "presets", "focused.patch.yml"), [
      "- id: ghost-group",
      "  insert:",
      "    - id: preset-fixture",
      '      name: "@deepseek-ai/dsh-agent-preset"',
      "      config:",
      "        id: focused",
      "        plugins:",
      `          - name: "${PRESET_TOOL_MODULE}"`,
      "            config: {}",
      "",
    ].join("\n"));
    expect(await errorOf(() => loadBenchmarkPresets({ local: [{ file: "./presets/focused.patch.yml" }] },
      { suiteDirectory: root, dialect: dialect! })))
      .toBe('presets.local[0] declaration row 1 cannot insert into group "ghost-group"; every preset patch must match a declared entry');
  });

  it("applies a by-id override item inside a declaration on top of the base list", async () => {
    // The same file declares the row directly and then refines it by id. The
    // override must be applied as a patch, never appended as a second base row
    // and never silently dropped.
    const root = await suiteRoot();
    await mkdir(join(root, "presets"), { recursive: true });
    await writeFile(join(root, "presets", "focused.patch.yml"), [
      "- id: preset-root",
      '  name: "@deepseek-ai/dsh-agent-preset"',
      "  config:",
      "    id: focused",
      "    plugins:",
      `      - name: "${PRESET_TOOL_MODULE}"`,
      "        config: {}",
      "- id: preset-root",
      "  config:",
      "    id: focused",
      "    name: Overridden by declaration",
      "    plugins:",
      '      - name: "@deepseek-ai/dsh-tool-todo"',
      "        config: { allowParallelInProgress: false }",
      "",
    ].join("\n"));
    const presets = await loadBenchmarkPresets({ local: [{ file: "./presets/focused.patch.yml" }] },
      { suiteDirectory: root, dialect: dialect! });
    expect(presets).toHaveLength(1);
    expect(presets[0]).toMatchObject({
      id: "focused", source: "suite", requiredModules: ["@deepseek-ai/dsh-tool-todo"],
    });
    expect(presets[0]!.definition.name).toBe("Overridden by declaration");
  });

  it("rejects declaration patch items that cannot apply to the base list", async () => {
    // A declaration list may carry by-id overrides. A patch item that matches
    // nothing (unknown id on an empty base, insert into a non-group) is a load
    // error under the same new semantics as an explicit patches[] file.
    const root = await suiteRoot();
    await mkdir(join(root, "presets"), { recursive: true });
    const file = join(root, "presets", "focused.patch.yml");
    const load = () => loadBenchmarkPresets({ local: [{ file: "./presets/focused.patch.yml" }] },
      { suiteDirectory: root, dialect: dialect! });
    const messageOf = async (): Promise<string> => {
      const error = await rejectionOf(load);
      expect(error).toBeInstanceOf(BenchmarkSpecError);
      return (error as Error).message;
    };

    // By-id override against an empty base composition.
    await writeFile(file, [
      "- id: preset-missing",
      "  config:",
      "    id: focused",
      "    plugins:",
      `      - name: "${PRESET_TOOL_MODULE}"`,
      "        config: {}",
      "",
    ].join("\n"));
    const overrideMessage = await messageOf();
    expect(overrideMessage)
      .toBe('presets.local[0] declaration row 1 cannot override entry "preset-missing"; every preset patch must match a declared entry');

    // Insert into an existing row that is not a group.
    await writeFile(file, [
      "- id: preset-root",
      '  name: "@deepseek-ai/dsh-agent-preset"',
      "  config:",
      "    id: focused",
      "    plugins:",
      `      - name: "${PRESET_TOOL_MODULE}"`,
      "        config: {}",
      "- id: preset-root",
      "  insert:",
      "    - id: preset-extra",
      '      name: "@deepseek-ai/dsh-agent-preset"',
      "      config:",
      "        id: extra",
      "        plugins:",
      `          - name: "${PRESET_TOOL_MODULE}"`,
      "            config: {}",
      "",
    ].join("\n"));
    const insertMessage = await messageOf();
    expect(insertMessage)
      .toBe('presets.local[0] declaration row 2 cannot insert into group "preset-root"; every preset patch must match a declared entry');

    for (const message of [overrideMessage, insertMessage]) {
      for (const secret of [root, ".patch.yml"]) expect(message).not.toContain(secret);
    }
  });

  it("rejects duplicate ids across every declared source", async () => {
    const root = await suiteRoot();
    await declarationFile(root, "one.patch.yml", presetDeclaration({ rowId: "preset-one" }));
    await declarationFile(root, "two.patch.yml", presetDeclaration({ rowId: "preset-two" }));
    expect(await errorOf(() => loadBenchmarkPresets({
      local: [{ file: "./presets/one.patch.yml" }, { file: "./presets/two.patch.yml" }],
    }, { suiteDirectory: root, dialect: dialect! })))
      .toBe('Agent preset "focused" is declared more than once; preset ids must be unique across all sources');
  });

  it("rejects unknown and declaration-less prompt markers before any run", async () => {
    const root = await suiteRoot();
    await declarationFile(root, "focused.patch.yml", presetDeclaration());
    expect(await errorOf(() => loadBenchmarkPresets({
      local: [{ file: "./presets/focused.patch.yml" }], expectPromptContains: { ghost: "marker" },
    }, { suiteDirectory: root, dialect: dialect! })))
      .toBe('presets.expectPromptContains references unknown agent preset "ghost"; available agent presets: focused');
    expect(await errorOf(() => loadBenchmarkPresets({
      expectPromptContains: { ghost: "marker" },
    }, { suiteDirectory: root, dialect: dialect! })))
      .toBe('presets.expectPromptContains references unknown agent preset "ghost"; available agent presets: none');
  });

  it("rejects relative, absolute and file: row modules while accepting loader builtins", async () => {
    const root = await suiteRoot();
    const save = async (module: string) => {
      await declarationFile(root, "focused.patch.yml", presetDeclaration({
        plugins: [{ name: module, config: {} }],
      }));
      return errorOf(() => loadBenchmarkPresets({ local: [{ file: "./presets/focused.patch.yml" }] },
        { suiteDirectory: root, dialect: dialect! }));
    };
    for (const module of ["./plugin.ts", "../plugin.mjs", "/absolute/plugin.ts", "file:///plugin.mjs", "C:\\plugin.mjs"]) {
      expect(await save(module), module).toContain("preset plugin rows must name packages resolvable from the configured dsh runtime");
    }
    await declarationFile(root, "focused.patch.yml", presetDeclaration({
      plugins: [{
        name: "cordis:group", group: true,
        config: [{ name: PRESET_TOOL_MODULE, config: {} }],
      }],
    }));
    const grouped = (await loadBenchmarkPresets({ local: [{ file: "./presets/focused.patch.yml" }] },
      { suiteDirectory: root, dialect: dialect! }))[0]!;
    expect(grouped.requiredModules).toEqual(["cordis:group", PRESET_TOOL_MODULE].sort());
  });

  it("excludes literal-disabled rows from required modules but keeps expression rows", async () => {
    const root = await suiteRoot();
    await mkdir(join(root, "presets"), { recursive: true });
    await writeFile(join(root, "presets", "focused.patch.yml"), [
      "- insert:",
      "    - id: preset-fixture",
      '      name: "@deepseek-ai/dsh-agent-preset"',
      "      config:",
      "        id: focused",
      "        plugins:",
      '          - name: "@deepseek-ai/dsh-tool-fs"',
      "            disabled: true",
      "            config: {}",
      '          - name: "@deepseek-ai/dsh-tool-todo"',
      "            disabled: false",
      "            config: { allowParallelInProgress: false }",
      "",
    ].join("\n"));
    const presets = await loadBenchmarkPresets({ local: [{ file: "./presets/focused.patch.yml" }] },
      { suiteDirectory: root, dialect: dialect! });
    expect(presets[0]!.requiredModules).toEqual(["@deepseek-ai/dsh-tool-todo"]);

    await writeFile(join(root, "presets", "focused.patch.yml"), [
      "- insert:",
      "    - id: preset-fixture",
      '      name: "@deepseek-ai/dsh-agent-preset"',
      "      config:",
      "        id: focused",
      "        plugins:",
      "          - name: \"@deepseek-ai/dsh-tool-fs\"",
      "            disabled: !!js process.env.BENCHMARK_PRESET_DISABLED",
      "            config: {}",
      "",
    ].join("\n"));
    const conditional = (await loadBenchmarkPresets({ local: [{ file: "./presets/focused.patch.yml" }] },
      { suiteDirectory: root, dialect: dialect! }))[0]!;
    // A conditional row is decided by the runtime diagnostic, not treated as
    // statically required; its source is still frozen verbatim.
    expect(conditional.requiredModules).toEqual([]);
    expect(conditional.definition.plugins).toEqual([
      { name: "@deepseek-ai/dsh-tool-fs", disabled: { __jsExpr: "process.env.BENCHMARK_PRESET_DISABLED" }, config: {} },
    ]);
  });

  it("rejects credential literals and credential-bearing URLs but keeps env and loader references", async () => {
    const root = await suiteRoot();
    await mkdir(join(root, "presets"), { recursive: true });
    const save = async (plugins: unknown[]) => {
      await writeFile(join(root, "presets", "focused.patch.yml"), presetDeclaration({ plugins }));
      return errorOf(() => loadBenchmarkPresets({ local: [{ file: "./presets/focused.patch.yml" }] },
        { suiteDirectory: root, dialect: dialect! }));
    };
    for (const plugins of [
      [{ name: PRESET_TOOL_MODULE, config: { apiKey: "literal-secret" } }],
      [{ name: PRESET_TOOL_MODULE, config: { nested: { password: "literal-secret" } } }],
      [{ name: PRESET_TOOL_MODULE, config: { endpoint: "https://example.com/?api_key=literal-secret" } }],
      [{ name: PRESET_TOOL_MODULE, config: { endpoint: "https://user:literal-secret@example.com/" } }],
    ]) {
      const message = await save(plugins);
      expect(message).not.toContain("literal-secret");
      expect(message).toMatch(/credential|URL/);
    }
    expect(await save([{ name: PRESET_TOOL_MODULE, config: { apiKey: { $env: "EXAMPLE_API_KEY" } } }])).toBe("the operation succeeded");
    expect(await save([{ name: PRESET_TOOL_MODULE, config: { endpoint: { __jsExpr: "process.env.EXAMPLE_BASE_URL" } } }])).toBe("the operation succeeded");
  });

  it("rejects reserved fields, non-finite numbers and cyclic aliases", async () => {
    const root = await suiteRoot();
    await mkdir(join(root, "presets"), { recursive: true });
    const save = async (config: string) => {
      await writeFile(join(root, "presets", "focused.patch.yml"), [
        "- insert:",
        "    - id: preset-fixture",
        '      name: "@deepseek-ai/dsh-agent-preset"',
        "      config:",
        "        id: focused",
        "        plugins:",
        `          - name: ${JSON.stringify(PRESET_TOOL_MODULE)}`,
        `            config: ${config}`,
        "",
      ].join("\n"));
      return errorOf(() => loadBenchmarkPresets({ local: [{ file: "./presets/focused.patch.yml" }] },
        { suiteDirectory: root, dialect: dialect! }));
    };
    expect(await save('{ constructor: "x" }')).toContain("reserved field");
    expect(await save("{ value: .inf }")).toContain("finite numbers");
    expect(await save("{ node: &x [*x] }")).toContain("cyclic aliases");
  });

  it("bounds declaration files and rejects symlinked, escaping and reserved-namespace local paths", async () => {
    const root = await suiteRoot();
    await mkdir(join(root, "presets"), { recursive: true });
    const load = (file: string) => loadBenchmarkPresets({ local: [{ file }] },
      { suiteDirectory: root, dialect: dialect! });

    await writeFile(join(root, "presets", "target.patch.yml"), presetDeclaration());
    await symlink(join(root, "presets", "target.patch.yml"), join(root, "presets", "link.patch.yml"));
    expect(await errorOf(() => load("./presets/link.patch.yml"))).toContain("must not use symlinks");

    const outside = join(root, "..", `outside-${process.pid}.patch.yml`);
    await writeFile(outside, presetDeclaration());
    try {
      expect(await errorOf(() => load(`../${outside.split("/").at(-1)}`))).toContain("must stay inside the suite directory");
    } finally { await rm(outside, { force: true }); }

    expect(await errorOf(() => load("./.rolebox/focused.patch.yml"))).toContain("must not use the reserved .rolebox namespace");
    expect(await errorOf(() => load("./presets/missing.patch.yml"))).toContain("must be an existing file inside the suite directory");

    const oversized = `${presetDeclaration()}\n# ${"x".repeat(262_144)}`;
    await writeFile(join(root, "presets", "big.patch.yml"), oversized);
    expect(await errorOf(() => load("./presets/big.patch.yml"))).toContain("no larger than 262144 bytes");
  });

  it("rejects declarations that hold no usable preset row or a malformed plugin list", async () => {
    const root = await suiteRoot();
    const load = async () => loadBenchmarkPresets({ local: [{ file: "./presets/focused.patch.yml" }] },
      { suiteDirectory: root, dialect: dialect! });
    await declarationFile(root, "focused.patch.yml", "[]\n");
    expect(await errorOf(load)).toBe("The presets.local[0] declaration source declares no agent preset");

    await writeFile(join(root, "presets", "focused.patch.yml"), [
      "- insert:",
      "    - id: preset-fixture",
      '      name: "@deepseek-ai/dsh-agent-preset"',
      "      config:",
      "        id: focused",
      "        plugins: not-a-list",
      "",
    ].join("\n"));
    expect(await errorOf(load)).toContain('agent preset "focused" must declare a plugins list');

    await writeFile(join(root, "presets", "focused.patch.yml"), [
      "- insert:",
      "    - id: preset-fixture",
      '      name: "@deepseek-ai/dsh-agent-preset"',
      "      config:",
      "        id: focused",
      "        plugins:",
      "          - not-a-plugin-row",
      "",
    ].join("\n"));
    expect(await errorOf(load)).toContain("has an invalid plugin row");
  });

  it("loads an explicitly configured installed declaration with ordered override patches", async () => {
    const root = await suiteRoot();
    const install = await mkdtemp(join(tmpdir(), "rolebox-dsh-profile-"));
    roots.push(install);
    const declaration = join(install, "standard.patch.yml");
    await writeFile(declaration, presetDeclaration({ rowId: "preset-standard" }));
    const patch = join(install, "override.patch.yml");
    await writeFile(patch, [
      "- id: preset-standard",
      "  config:",
      "    id: focused",
      "    name: Overridden",
      "    plugins:",
      "      - name: \"@deepseek-ai/dsh-tool-todo\"",
      "        config: { allowParallelInProgress: false }",
      "",
    ].join("\n"));
    const presets = await loadBenchmarkPresets({
      installed: [{ declaration, patches: [patch] }],
    }, { suiteDirectory: root, dialect: dialect! });
    expect(presets[0]).toMatchObject({
      id: "focused", source: "installed", requiredModules: ["@deepseek-ai/dsh-tool-todo"],
    });
    expect(presets[0]!.definition.name).toBe("Overridden");
    expect(presets[0]!.files).toEqual([
      { path: declaration, role: "declaration" },
      { path: patch, role: "patch" },
    ]);

    // An installed declaration may live behind a symlink: it is an authored
    // absolute/relative path, not a path resolved inside the untrusted suite.
    const linked = join(install, "linked.patch.yml");
    await symlink(declaration, linked);
    const throughLink = await loadBenchmarkPresets({ installed: [{ declaration: linked }] },
      { suiteDirectory: root, dialect: dialect! });
    expect(throughLink[0]!.id).toBe("focused");
  });

  it("never expands ~ or environment variables in installed declaration paths", async () => {
    const root = await suiteRoot();
    expect(await errorOf(() => loadBenchmarkPresets({
      installed: [{ declaration: "~/dsh/presets/standard.patch.yml" }],
    }, { suiteDirectory: root, dialect: dialect! }))).toContain("could not be read");
    expect(await errorOf(() => loadBenchmarkPresets({
      installed: [{ declaration: "$DSH_HOME/presets/standard.patch.yml" }],
    }, { suiteDirectory: root, dialect: dialect! }))).toContain("could not be read");
  });
});

whenDialect("agent preset selection", () => {
  async function loadedPresets(): Promise<BenchmarkPreset[]> {
    const root = await suiteRoot();
    await declarationFile(root, "focused.patch.yml", presetDeclaration({ id: "focused" }));
    await declarationFile(root, "reviewer.patch.yml", presetDeclaration({ id: "reviewer", rowId: "preset-reviewer" }));
    return loadBenchmarkPresets({ local: [
      { file: "./presets/focused.patch.yml" }, { file: "./presets/reviewer.patch.yml" },
    ] }, { suiteDirectory: root, dialect: dialect! });
  }

  it("resolves the target, the judge default and every assertion id into one sorted set", async () => {
    const presets = await loadedPresets();
    const selection = resolveBenchmarkPresetSelection(presets, {
      target: "focused",
      judge: { preset: "reviewer", presets: ["focused"] },
      assertionPresets: ["reviewer"],
      configured: true,
    });
    expect(selection).toEqual({ target: "focused", judge: { default: "reviewer", selected: ["focused", "reviewer"] } });
    expect(selectedBenchmarkPresets({ presets, presetSelection: selection }).map((preset) => preset.id))
      .toEqual(["focused", "reviewer"]);
  });

  it("rejects duplicate, unknown and unconfigured selections instead of falling back", async () => {
    const presets = await loadedPresets();
    expect(() => resolveBenchmarkPresetSelection(presets, {
      target: "focused", judge: { presets: ["focused", "focused"] }, assertionPresets: [], configured: true,
    })).toThrow("judge.presets must not contain duplicate agent preset ids");
    expect(() => resolveBenchmarkPresetSelection(presets, {
      target: "ghost", assertionPresets: [], configured: true,
    })).toThrow('target.preset references unknown agent preset "ghost"; available agent presets: focused, reviewer');
    expect(() => resolveBenchmarkPresetSelection(presets, {
      target: "focused", assertionPresets: [], configured: false,
    })).toThrow("selects an agent preset but declares no presets block");
    expect(() => resolveBenchmarkPresetSelection(presets, {
      assertionPresets: ["ghost"], configured: true,
    })).toThrow("A judge assertion references unknown agent preset");
  });

  it("fails when an already-resolved selection names an undeclared preset", async () => {
    const presets = await loadedPresets();
    expect(() => selectedBenchmarkPresets({
      presets, presetSelection: { target: "focused", judge: { selected: ["ghost"] } },
    })).toThrow("selects undeclared agent preset(s): ghost");
  });

  it("bounds the selected set at sixteen presets", async () => {
    const presets = Array.from({ length: 17 }, (_, index): BenchmarkPreset => ({
      id: `p${index}`, source: "suite", definition: { id: `p${index}`, plugins: [] },
      digest: "a".repeat(64), requiredModules: [], files: [],
    }));
    expect(() => resolveBenchmarkPresetSelection(presets, {
      assertionPresets: presets.map((preset) => preset.id), configured: true,
    })).toThrow("selects more than 16 agent presets");
  });

  it("reports a row resolved from another installation tree as other", async () => {
    const root = await suiteRoot();
    const anchor = join(root, "runtime", "node_modules", "@deepseek-ai", "dsh-anchor", "lib", "index.js");
    await mkdir(dirname(anchor), { recursive: true });
    await writeFile(anchor, "");
    const shared = join(root, "node_modules", "preset-fixture-row");
    await mkdir(shared, { recursive: true });
    await writeFile(join(shared, "package.json"), JSON.stringify({
      name: "preset-fixture-row", version: "1.0.0", main: "index.js",
    }));
    await writeFile(join(shared, "index.js"), "export default {};");
    expect(describeBenchmarkPresetModules(
      { requiredModules: ["preset-fixture-row"] }, { anchor },
    )).toEqual([{ module: "preset-fixture-row", resolved: true, installation: "other" }]);
  });

  it("describes the selection and row-module resolution without declaration paths", async () => {
    const presets = await loadedPresets();
    const selection = resolveBenchmarkPresetSelection(presets, {
      target: "focused", judge: { preset: "reviewer" }, assertionPresets: [], configured: true,
    });
    const summary = describeBenchmarkPresetSelection({ presets, presetSelection: selection });
    expect(summary).toMatchObject({ target: "focused", judgeDefault: "reviewer", judgeSelected: ["reviewer"] });
    expect(summary.declared.map((entry) => entry.id)).toEqual(["focused", "reviewer"]);
    expect(summary.selected.map((entry) => [entry.id, entry.modules])).toEqual([
      ["focused", [PRESET_TOOL_MODULE]], ["reviewer", [PRESET_TOOL_MODULE]],
    ]);
    expect(JSON.stringify(summary)).not.toContain(".patch.yml");

    const anchor = createRequire(import.meta.url).resolve(PRESET_TOOL_MODULE);
    const resolution = describeBenchmarkPresetModules(
      { requiredModules: [PRESET_TOOL_MODULE, "cordis:group", "preset-module-not-installed"] },
      { anchor },
    );
    expect(resolution).toEqual([
      { module: PRESET_TOOL_MODULE, resolved: true, installation: "runtime" },
      { module: "cordis:group", resolved: true, installation: "runtime" },
      { module: "preset-module-not-installed", resolved: false, installation: "other" },
    ]);
  });
});

whenDialect("agent preset run-start verification and materialization", () => {
  async function loaded(input: {
    declaration?: string;
    selected?: string[];
    marker?: string;
  } = {}): Promise<{ root: string; loaded: LoadedBenchmarkSuite }> {
    const root = await suiteRoot();
    await declarationFile(root, "focused.patch.yml", input.declaration ?? presetDeclaration());
    const presets = await loadBenchmarkPresets({
      local: [{ file: "./presets/focused.patch.yml" }],
      ...(input.marker !== undefined ? { expectPromptContains: { focused: input.marker } } : {}),
    }, { suiteDirectory: root, dialect: dialect! });
    const selection = resolveBenchmarkPresetSelection(presets, {
      target: presets[0]?.id, assertionPresets: [], configured: true,
    });
    return {
      root,
      loaded: {
        suite: { host: {} }, presets, presetSelection: selection,
      } as unknown as LoadedBenchmarkSuite,
    };
  }

  it("re-verifies the declaration before a run and rejects a content change", async () => {
    const { root, loaded: suite } = await loaded();
    await assertBenchmarkPresets(suite, { dialect: dialect! });
    await declarationFile(root, "focused.patch.yml", presetDeclaration({ plugins: [{ name: PRESET_TOOL_MODULE, config: { changed: true } }] }));
    expect(await errorOf(() => assertBenchmarkPresets(suite, { dialect: dialect! })))
      .toBe('Agent preset "focused" changed after the suite was loaded.');
  });

  it("rejects a declaration that disappeared after load", async () => {
    const { root, loaded: suite } = await loaded();
    await rm(join(root, "presets", "focused.patch.yml"));
    expect(await errorOf(() => assertBenchmarkPresets(suite, { dialect: dialect! }))).toContain("could not be read");
  });

  it("rejects a row module the configured runtime cannot resolve", async () => {
    const { loaded: suite } = await loaded({
      declaration: presetDeclaration({ plugins: [{ name: "preset-module-not-installed", config: {} }] }),
    });
    expect(await errorOf(() => assertBenchmarkPresets(suite, { dialect: dialect! })))
      .toContain('row module "preset-module-not-installed" cannot be resolved');
  });

  it("does no runtime work at all when no preset is selected", async () => {
    const loadedSuite = {
      suite: { host: {} }, presets: [], presetSelection: { judge: { selected: [] } },
    } as unknown as LoadedBenchmarkSuite;
    await expect(assertBenchmarkPresets(loadedSuite, {
      resolveRuntime: () => { throw new Error("runtime must not be inspected"); },
    })).resolves.toBeUndefined();
  });

  it("materializes canonical read-only definitions once per directory", async () => {
    const root = await suiteRoot();
    await declarationFile(root, "focused.patch.yml", presetDeclaration());
    const presets = await loadBenchmarkPresets({ local: [{ file: "./presets/focused.patch.yml" }] },
      { suiteDirectory: root, dialect: dialect! });
    const directory = join(root, "materialized");
    await materializeBenchmarkPresets(presets, directory);
    const file = join(directory, "focused.json");
    expect(await readFile(file, "utf8")).toBe(`${canonicalJson(presets[0]!.definition)}\n`);
    if (process.platform === "win32") expect((await stat(file)).mode & 0o222).toBe(0);
    else expect((await stat(file)).mode & 0o777).toBe(0o400);
    await expect(materializeBenchmarkPresets(presets, directory)).rejects.toMatchObject({ code: "EEXIST" });
    await rm(directory, { recursive: true, force: true });
    await materializeBenchmarkPresets([], directory);
    await expect(lstat(directory)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("derives required modules from nested groups with a nesting cap", () => {
    const nested = (depth: number): unknown[] => depth === 0
      ? [{ name: "cordis:group", group: true, config: [{ name: PRESET_TOOL_MODULE, config: {} }] }]
      : [{ name: "cordis:group", group: true, config: nested(depth - 1) }];
    expect(requiredPresetModuleNames({ plugins: nested(3) as never[] }))
      .toEqual(["cordis:group", PRESET_TOOL_MODULE].sort());
    expect(() => requiredPresetModuleNames({ plugins: nested(20) as never[] })).toThrow("nesting limit");
  });
});

describe("agent preset dialect resolution", () => {
  it("fails loudly when the installed loader packages are unavailable", async () => {
    const root = await suiteRoot();
    expect(await errorOf(() => loadPresetDialect(root)))
      .toContain("Agent preset declarations require the installed dsh loader packages");
  });
});

whenDialect("simulator preset selection", () => {
  async function loadedPresets(): Promise<BenchmarkPreset[]> {
    const root = await suiteRoot();
    await declarationFile(root, "focused.patch.yml", presetDeclaration({ id: "focused" }));
    await declarationFile(root, "reviewer.patch.yml", presetDeclaration({ id: "reviewer", rowId: "preset-reviewer" }));
    return loadBenchmarkPresets({ local: [
      { file: "./presets/focused.patch.yml" }, { file: "./presets/reviewer.patch.yml" },
    ] }, { suiteDirectory: root, dialect: dialect! });
  }

  it("adds the simulator dimension to the selection and the shared set", async () => {
    const presets = await loadedPresets();
    const selection = resolveBenchmarkPresetSelection(presets, {
      target: "focused",
      judge: { preset: "reviewer" },
      simulator: "reviewer",
      assertionPresets: [],
      configured: true,
    });
    expect(selection).toEqual({
      target: "focused",
      judge: { default: "reviewer", selected: ["reviewer"] },
      simulator: "reviewer",
    });
    expect(selectedBenchmarkPresets({ presets, presetSelection: selection }).map((preset) => preset.id))
      .toEqual(["focused", "reviewer"]);
    const simulatorOnly = resolveBenchmarkPresetSelection(presets, {
      simulator: "focused", assertionPresets: [], configured: true,
    });
    expect(simulatorOnly).toEqual({ judge: { selected: [] }, simulator: "focused" });
    expect(selectedBenchmarkPresets({ presets, presetSelection: simulatorOnly }).map((preset) => preset.id))
      .toEqual(["focused"]);
  });

  it("rejects an unknown simulator preset and an unconfigured selection", async () => {
    const presets = await loadedPresets();
    expect(() => resolveBenchmarkPresetSelection(presets, {
      simulator: "ghost", assertionPresets: [], configured: true,
    })).toThrow('interaction.simulator.preset references unknown agent preset "ghost"');
    expect(() => resolveBenchmarkPresetSelection(presets, {
      simulator: "focused", assertionPresets: [], configured: false,
    })).toThrow("selects an agent preset but declares no presets block");
    expect(() => selectedBenchmarkPresets({
      presets,
      presetSelection: { judge: { selected: [] }, simulator: "ghost" },
    })).toThrow("selects undeclared agent preset(s): ghost");
  });

  it("materializes the simulator preset in the run snapshot set", async () => {
    const presets = await loadedPresets();
    const selection = resolveBenchmarkPresetSelection(presets, {
      simulator: "focused", assertionPresets: [], configured: true,
    });
    const selected = selectedBenchmarkPresets({ presets, presetSelection: selection });
    const root = await suiteRoot();
    await materializeBenchmarkPresets(selected, join(root, "snapshot"));
    const materialized = JSON.parse(await readFile(join(root, "snapshot", "focused.json"), "utf8"));
    expect(materialized).toEqual(presets.find((preset) => preset.id === "focused")!.definition);
    const mode = (await stat(join(root, "snapshot", "focused.json"))).mode;
    if (process.platform === "win32") expect(mode & 0o222).toBe(0);
    else expect(mode & 0o777).toBe(0o400);
  });
});


whenDialect("candidate preset selection", () => {
  async function loadedPresets(): Promise<BenchmarkPreset[]> {
    const root = await suiteRoot();
    await declarationFile(root, "focused.patch.yml", presetDeclaration({ id: "focused" }));
    await declarationFile(root, "strict.patch.yml", presetDeclaration({ id: "strict", rowId: "preset-strict" }));
    await declarationFile(root, "reviewer.patch.yml", presetDeclaration({ id: "reviewer", rowId: "preset-reviewer" }));
    return loadBenchmarkPresets({ local: [
      { file: "./presets/focused.patch.yml" },
      { file: "./presets/strict.patch.yml" },
      { file: "./presets/reviewer.patch.yml" },
    ] }, { suiteDirectory: root, dialect: dialect! });
  }

  it("selects candidate presets in sorted candidate order and unions the shared set", async () => {
    const presets = await loadedPresets();
    const selection = resolveBenchmarkPresetSelection(presets, {
      candidates: [
        { id: "two", preset: "strict" },
        { id: "one", preset: "focused" },
        { id: "three" },
        { id: "four", preset: "focused" },
      ],
      assertionPresets: [],
      configured: true,
    });
    expect(selection).toEqual({
      candidates: { four: "focused", one: "focused", two: "strict" },
      judge: { selected: [] },
    });
    expect(selection.target).toBeUndefined();
    expect(selectedBenchmarkPresets({ presets, presetSelection: selection }).map((preset) => preset.id))
      .toEqual(["focused", "strict"]);
    const described = describeBenchmarkPresetSelection({
      presets, presetSelection: selection, candidates: [],
    });
    expect(described).toMatchObject({
      target: null,
      candidates: { four: "focused", one: "focused", two: "strict" },
      judgeDefault: null,
      judgeSelected: [],
    });
    expect(described.selected.map((preset) => preset.id)).toEqual(["focused", "strict"]);
    expect(Object.keys(described)).toContain("candidates");
    // The mapping key is present only for matrix-aware callers.
    expect(describeBenchmarkPresetSelection({ presets, presetSelection: selection })).not.toHaveProperty("candidates");
  });

  it("rejects unknown, unconfigured and undeclared candidate presets", async () => {
    const presets = await loadedPresets();
    expect(() => resolveBenchmarkPresetSelection(presets, {
      candidates: [{ id: "concise", preset: "ghost" }], assertionPresets: [], configured: true,
    })).toThrow('candidate "concise" preset references unknown agent preset "ghost"');
    expect(() => resolveBenchmarkPresetSelection(presets, {
      candidates: [{ id: "concise", preset: "focused" }], assertionPresets: [], configured: false,
    })).toThrow("selects an agent preset but declares no presets block");
    expect(() => selectedBenchmarkPresets({
      presets,
      presetSelection: { candidates: { concise: "ghost" }, judge: { selected: [] } },
    })).toThrow("selects undeclared agent preset(s): ghost");
    // Candidate presets share the 16-preset selected-set cap with every other dimension.
    const fake = Array.from({ length: 17 }, (_, index) => ({ id: `id-${index}` })) as unknown as BenchmarkPreset[];
    expect(() => resolveBenchmarkPresetSelection(fake, {
      target: "id-0",
      candidates: fake.slice(1).map((preset, index) => ({ id: `c-${index}`, preset: preset.id })),
      assertionPresets: [],
      configured: true,
    })).toThrow("more than 16 agent presets");
    expect(() => resolveBenchmarkPresetSelection(fake, {
      candidates: fake.slice(1, 16).map((preset, index) => ({ id: `c-${index}`, preset: preset.id })),
      target: "id-0",
      assertionPresets: [],
      configured: true,
    })).not.toThrow();
  });
});
