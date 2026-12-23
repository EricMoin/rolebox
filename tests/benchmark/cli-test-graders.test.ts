import { spawnProcess } from "../../scripts/node-process.ts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { dump, load } from "js-yaml";
import { loadPresetDialect } from "../../src/benchmark/preset.ts";
import { presetDeclaration, PRESET_TOOL_MODULE } from "./fixtures/presets.ts";

const repository = fileURLToPath(new URL("../../", import.meta.url));
const entry = process.env.ROLEBOX_BENCH_TEST_ENTRY ? resolve(process.env.ROLEBOX_BENCH_TEST_ENTRY) : join(repository, "src", "cli", "main.ts");
const packageVersion = (JSON.parse(await readFile(join(repository, "package.json"), "utf8")) as { version: string }).version;
const presetCliAvailable = await loadPresetDialect().then(() => true, () => false);
let root: string;
let env: Record<string, string>;
let cacheContents: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "rolebox-bench-graders-cli-"));
  env = {
    PATH: process.env.PATH ?? "", HOME: join(root, "home"), DSH_HOME: join(root, "dsh"),
    XDG_CONFIG_HOME: join(root, "xdg-config"), XDG_DATA_HOME: join(root, "xdg-data"),
    XDG_CACHE_HOME: join(root, "xdg-cache"), ROLEBOX_CONFIG_DIR: join(root, "config"),
    ROLEBOX_DATA_DIR: join(root, "data"), TMPDIR: join(root, "tmp"),
    ROLEBOX_ENGINE_RECOVERY: "off", ROLEBOX_HOT_RELOAD: "false", NO_COLOR: "1",
  };
  for (const name of ["HOME", "DSH_HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "ROLEBOX_CONFIG_DIR", "ROLEBOX_DATA_DIR", "TMPDIR"]) {
    await mkdir(env[name]!, { recursive: true, mode: 0o700 });
  }
  await mkdir(join(env.ROLEBOX_DATA_DIR!, "cache"), { recursive: true, mode: 0o700 });
  cacheContents = JSON.stringify({ latestVersion: packageVersion, checkedAt: new Date().toISOString() });
  await writeFile(join(env.ROLEBOX_DATA_DIR!, "cache", "version-check.json"), cacheContents, { mode: 0o600 });
});

afterEach(async () => { await rm(root, { recursive: true, force: true }); });

async function cli(...args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const child = spawnProcess([process.execPath, entry, "bench", ...args], {
    cwd: root, env, stdin: "ignore", stdout: "pipe", stderr: "pipe",
  });
  const deadline = setTimeout(() => child.kill("SIGKILL"), 30_000);
  try {
    const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    return { code, stdout, stderr };
  } finally { clearTimeout(deadline); }
}

function jsonOutput<T = Record<string, unknown>>(output: string): T {
  return JSON.parse(output.slice(output.indexOf("{")));
}

async function fullChainMatrix(): Promise<string> {
  const suite = await fullChain();
  const suitePath = join(suite, "suite.yaml");
  const config = load(await readFile(suitePath, "utf8")) as { target: Record<string, unknown>; candidates?: unknown[]; schedule?: unknown };
  const target = config.target as { role: string; teammates: string[]; provider: string; model: string; preset?: string };
  const candidate = (id: string) => ({
    id,
    role: target.role,
    teammates: target.teammates,
    provider: target.provider,
    model: target.model,
    ...(target.preset !== undefined ? { preset: target.preset } : {}),
  });
  config.candidates = [candidate("second"), candidate("first")];
  delete (config as { target?: unknown }).target;
  config.schedule = { mode: "sequential" };
  await writeFile(suitePath, dump(config));
  return suite;
}

async function fullChain(): Promise<string> {
  const suite = join(root, "full-chain");
  const initialized = await cli("init", suite, "--template", "full-chain");
  expect(initialized.code, initialized.stderr).toBe(0);
  return suite;
}

describe("bench test-graders CLI (offline)", () => {
  it.skipIf(process.platform === "win32")("validates a full-chain suite and runs every grader self-test without a provider", async () => {
    const suite = await fullChain();
    const validation = await cli("validate", suite);
    expect(validation.code, validation.stderr).toBe(0);
    expect(jsonOutput(validation.stdout)).toMatchObject({
      valid: true,
      suite: "full-chain",
      cases: 14,
      trials: 14,
      primaryRoleId: "coordinator",
      roles: [{ id: "coordinator" }, { id: "reviewer" }],
      judgeConfigured: true,
      judgeInheritsHostPlugins: true,
      judgeRole: "judge",
      judgeRoles: [
        { id: "judge", source: "directory" },
        { id: "reviewer", source: "declared" },
      ],
      graders: { tests: 21, coverage: { complete: true } },
    });

    const json = await cli("test-graders", suite);
    expect(json.code, json.stderr).toBe(0);
    const report = jsonOutput<{ suite: string; tests: Array<{ id: string; kind: string; matched: boolean; observed: { verdict: string } }>; coverage: { complete: boolean } }>(json.stdout);
    expect(report.suite).toBe("full-chain");
    expect(report.tests).toHaveLength(21);
    expect(report.tests.every(test => test.matched)).toBe(true);
    expect(report.coverage.complete).toBe(true);
    const roles = new Map(report.tests.map(test => [test.id, test as unknown as { expected: { role?: string }; observed: { role?: string } }]));
    expect(roles.get("judge-role-default")!.expected.role).toBe("judge");
    expect(roles.get("judge-role-default")!.observed.role).toBe("judge");
    expect(roles.get("judge-role-override")!.expected.role).toBe("reviewer");
    expect(roles.get("judge-role-override")!.observed.role).toBe("reviewer");

    const text = await cli("test-graders", suite, "--format", "text");
    expect(text.code, text.stderr).toBe(0);
    const lines = text.stdout.trim().split("\n");
    expect(lines).toHaveLength(22); // 21 tests + coverage summary
    expect(lines[0]).toContain("equals-pass [equals] expected pass, observed pass: match");
    expect(text.stdout).toContain("judge-role-override [llm_judge] expected pass (role reviewer), observed pass (role reviewer): match");
    expect(lines.at(-1)).toBe("Coverage: complete; 21/21 tests matched");
    // No judged run evidence exists in a self-test.
    expect(text.stdout).not.toContain("judgeUsage");
    expect(text.stdout).not.toContain("EXAMPLE_API_KEY=");
  }, 60_000);

  it("exits 1 when a grader behavior mismatches while coverage stays complete", async () => {
    const suite = await fullChain();
    const gradersPath = join(suite, "graders.jsonl");
    const lines = (await readFile(gradersPath, "utf8")).trim().split("\n").map(line => JSON.parse(line));
    const equalsFail = lines.find(line => line.id === "equals-fail");
    // Keep the negative expectation so coverage stays complete; only the
    // observed behavior changes.
    equalsFail.input.output = "READY";
    await writeFile(gradersPath, `${lines.map(line => JSON.stringify(line)).join("\n")}\n`);

    const result = await cli("test-graders", suite);
    expect(result.code, result.stderr).toBe(1);
    const report = jsonOutput<{ tests: Array<{ id: string; matched: boolean; expected: { verdict: string }; observed: { verdict: string }; error?: string }>; coverage: { complete: boolean } }>(result.stdout);
    expect(report.coverage.complete).toBe(true);
    const mismatch = report.tests.find(test => test.id === "equals-fail")!;
    expect(mismatch.matched).toBe(false);
    expect(mismatch.expected.verdict).toBe("fail");
    expect(mismatch.observed.verdict).toBe("pass");
    expect(mismatch.error).toBeDefined();
    expect(result.stdout).not.toContain("NOT-READY");
  }, 60_000);

  it("exits 2 for an invalid suite, a missing graders file or incomplete coverage", async () => {
    const missing = await cli("test-graders", join(root, "does-not-exist"));
    expect(missing.code).toBe(2);
    expect(missing.stderr).toContain("Benchmark suite does not exist");

    const response = join(root, "response");
    expect((await cli("init", response)).code).toBe(0);
    const noGraders = await cli("test-graders", response);
    expect(noGraders.code).toBe(2);
    expect(noGraders.stderr).toContain("Configure graders");

    const suite = await fullChain();
    const gradersPath = join(suite, "graders.jsonl");
    const lines = (await readFile(gradersPath, "utf8")).trim().split("\n")
      .filter(line => !line.includes('"id":"judge-timeout"') && !line.includes('"id":"judge-infra"'));
    await writeFile(gradersPath, `${lines.join("\n")}\n`);
    const incomplete = await cli("test-graders", suite, "--format", "text");
    expect(incomplete.code).toBe(2);
    expect(incomplete.stdout).toContain("Missing coverage: llm_judge infra or timeout sample");
    expect(incomplete.stdout).toContain("Coverage: incomplete");

    const invalidated = await cli("validate", suite);
    expect(invalidated.code).not.toBe(0);
    expect(invalidated.stderr + invalidated.stdout).toContain("Grader self-tests are incomplete");
  }, 60_000);

  it("rejects a v1 suite for test-graders unless it upgrades cleanly", async () => {
    const suite = await fullChain();
    // Upgrading a v2 suite to v1 is not a real v1 file; the loader must reject
    // unsupported versions instead of silently running graders.
    const suitePath = join(suite, "suite.yaml");
    const source = await readFile(suitePath, "utf8");
    await writeFile(suitePath, source.replace("schemaVersion: 2", "schemaVersion: 9"));
    const result = await cli("test-graders", suite);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("invalid or unsupported fields");

    // A genuine v1 suite has no graders key, so self-tests are not configured.
    const minimal = join(root, "v1");
    await mkdir(join(minimal, "role"), { recursive: true });
    await writeFile(join(minimal, "role", "role.yaml"), "name: Role\ndescription: Role\nprompt: Do work.\n");
    await writeFile(join(minimal, "cases.jsonl"), `${JSON.stringify({ id: "one", prompt: "Say hi", assertions: [{ kind: "equals", value: "hi" }] })}\n`);
    await writeFile(join(minimal, "suite.yaml"), [
      "schemaVersion: 1", "id: v1", "target:", "  host: dsh", "  role: ./role",
      "  provider: example-provider", "  model: model-name", "dataset: cases.jsonl", "",
    ].join("\n"));
    const upgraded = await cli("validate", minimal);
    expect(upgraded.code, upgraded.stderr).toBe(0);
    expect(jsonOutput(upgraded.stdout)).toMatchObject({ valid: true, upgradedFromV1: true, graders: null });
    const v1Graders = await cli("test-graders", minimal);
    expect(v1Graders.code).toBe(2);
    expect(v1Graders.stderr).toContain("Configure graders");
  }, 60_000);

  it("exits 2 with a clear diagnostic for invalid, missing and conflicting judge roles", async () => {
    const suite = await fullChain();
    const files = {
      suite: join(suite, "suite.yaml"),
      cases: join(suite, "cases.jsonl"),
      graders: join(suite, "graders.jsonl"),
      judgeRole: join(suite, "roles", "judge", "role.yaml"),
    };
    const originals = new Map<string, string>();
    for (const path of Object.values(files)) originals.set(path, await readFile(path, "utf8"));
    async function restore(): Promise<void> {
      for (const [path, content] of originals) await writeFile(path, content);
    }
    async function expectFailure(message: string | RegExp): Promise<void> {
      const result = await cli("test-graders", suite);
      expect(result.code, `${String(message)}: ${result.stderr}${result.stdout}`).toBe(2);
      expect(result.stderr).toMatch(message);
    }
    try {
      // Unknown role on a case assertion.
      const cases = (await readFile(files.cases, "utf8")).trim().split("\n").map(line => JSON.parse(line));
      const judgeCase = cases.find(entry => entry.id === "judge-explanation");
      judgeCase.assertions.find((assertion: { kind: string; role?: string }) => assertion.kind === "llm_judge").role = "ghost";
      await writeFile(files.cases, `${cases.map(entry => JSON.stringify(entry)).join("\n")}\n`);
      await expectFailure(/Case line \d+ references unknown judge role "ghost"; valid judge roles: coordinator, judge, reviewer/);
      await restore();

      // Judge role model conflict.
      await writeFile(files.judgeRole, (await readFile(files.judgeRole, "utf8"))
        .replace("model: example-provider/model-name", "model: other-provider/other-model"));
      await expectFailure(/Judge role "judge" declares model "other-provider\/other-model" but the judge route is "example-provider\/model-name"/);
      await restore();

      // Reserved runtime namespace.
      await writeFile(files.suite, (await readFile(files.suite, "utf8"))
        .replace("role: ./roles/judge", "role: ./.rolebox/judge"));
      await expectFailure(/judge.role must not use the reserved .rolebox namespace/);
      await restore();

      // Symlinked judge role directory.
      await symlink(join(suite, "roles", "judge"), join(suite, "linked-judge"));
      await writeFile(files.suite, (await readFile(files.suite, "utf8"))
        .replace("role: ./roles/judge", "role: ./linked-judge"));
      await expectFailure(/judge.role must be a directory inside the suite without symlinks/);
      await restore();
      await rm(join(suite, "linked-judge"));

      // Missing judge role directory.
      await writeFile(files.suite, (await readFile(files.suite, "utf8"))
        .replace("    - reviewer", "    - reviewer\n    - ./roles/missing"));
      await expectFailure(/judge.roles\[1\] must be an existing directory inside the suite/);
      await restore();

      // Path/id ambiguity: a second directory claims the default judge id.
      await cp(join(suite, "roles", "judge"), join(suite, "nested", "judge"), { recursive: true });
      await writeFile(files.suite, (await readFile(files.suite, "utf8"))
        .replace("    - reviewer", "    - reviewer\n    - ./nested/judge"));
      await expectFailure(/Judge role "judge" is declared by two different directories/);
      await restore();
      await rm(join(suite, "nested"), { recursive: true });

      // Grader sample with an unknown expected/activated role.
      const graders = (await readFile(files.graders, "utf8")).trim().split("\n").map(line => JSON.parse(line));
      const override = graders.find(entry => entry.id === "judge-role-override");
      override.assertion.role = "ghost";
      await writeFile(files.graders, `${graders.map(entry => JSON.stringify(entry)).join("\n")}\n`);
      await expectFailure(/Grader line \d+ references unknown judge role "ghost"/);
    } finally {
      await restore();
    }
  }, 120_000);
});

describe.skipIf(!presetCliAvailable)("bench test-graders with agent presets (offline)", () => {
  const presetSample = {
    id: "judge-preset-default",
    assertion: {
      kind: "llm_judge", rubric: "The answer is a clear two-sentence explanation.",
      minScore: 0.5, includeWorkspace: false, preset: "focused",
    },
    input: { output: "Focused changes are easier to review." },
    expect: {
      passed: true, verdict: "pass",
      judge: {
        verdict: "pass", score: 0.9, reason: "The answer explains the point clearly.",
        evidence: ["focused changes"], preset: "focused", activatedPreset: "focused",
      },
    },
  };

  async function presetSuite(): Promise<{ suite: string; declaration: string }> {
    const suite = await fullChain();
    await mkdir(join(suite, "presets"), { recursive: true });
    const declaration = join(suite, "presets", "focused.patch.yml");
    await writeFile(declaration, presetDeclaration());
    const suitePath = join(suite, "suite.yaml");
    const source = load(await readFile(suitePath, "utf8")) as Record<string, unknown>;
    source.presets = { local: [{ file: "./presets/focused.patch.yml" }] };
    source.target = { ...(source.target as Record<string, unknown>), preset: "focused" };
    source.judge = { ...(source.judge as Record<string, unknown>), preset: "focused" };
    await writeFile(suitePath, dump(source));
    const gradersPath = join(suite, "graders.jsonl");
    const lines = (await readFile(gradersPath, "utf8")).trim().split("\n");
    await writeFile(gradersPath, `${[...lines, JSON.stringify(presetSample)].join("\n")}\n`);
    return { suite, declaration };
  }

  it("reports preset information in validate and doctor without leaking declaration paths", async () => {
    const { suite, declaration } = await presetSuite();
    const validation = await cli("validate", suite);
    expect(validation.code, validation.stderr).toBe(0);
    expect(validation.stdout).not.toContain(declaration);
    expect(validation.stdout).not.toContain("focused.patch.yml");
    expect(jsonOutput(validation.stdout)).toMatchObject({
      valid: true,
      judgeRole: "judge",
      presets: {
        target: "focused",
        judgeDefault: "focused",
        judgeSelected: ["focused"],
        declared: [{ id: "focused", source: "suite" }],
        selected: [{
          id: "focused", source: "suite", digest: expect.stringMatching(/^[a-f0-9]{64}$/),
          modules: [PRESET_TOOL_MODULE], promptVerified: false,
        }],
      },
    });

    const doctor = await cli("doctor", suite);
    expect(doctor.code, doctor.stderr).toBe(0);
    expect(doctor.stdout).not.toContain(declaration);
    const report = jsonOutput(doctor.stdout) as {
      presetRuntime: Record<string, boolean>;
      presets: Array<{ id: string; modules: Array<{ module: string; resolved: boolean; installation: string }> }>;
    };
    expect(report.presetRuntime).toMatchObject({
      loaderResolvable: true, registryResolvable: true, declarationResolvable: true,
    });
    expect(report.presets).toEqual([{
      id: "focused", source: "suite", digest: expect.stringMatching(/^[a-f0-9]{64}$/),
      promptVerified: false,
      modules: [{ module: PRESET_TOOL_MODULE, resolved: true, installation: "runtime" }],
    }]);
  }, 60_000);

  it.skipIf(process.platform === "win32")("runs a judge preset sample through test-graders and reports its activation", async () => {
    const { suite } = await presetSuite();
    const json = await cli("test-graders", suite);
    expect(json.code, json.stderr).toBe(0);
    const report = jsonOutput<{
      tests: Array<{ id: string; matched: boolean; expected: { preset?: string }; observed: { preset?: string; verdict: string } }>;
      coverage: { complete: boolean; missingJudgePreset: boolean };
    }>(json.stdout);
    const presetTest = report.tests.find(test => test.id === "judge-preset-default")!;
    expect(presetTest).toMatchObject({
      matched: true,
      expected: { preset: "focused" },
      observed: { preset: "focused", verdict: "pass" },
    });
    expect(report.coverage).toMatchObject({ complete: true, missingJudgePreset: false });

    const text = await cli("test-graders", suite, "--format", "text");
    expect(text.code, text.stderr).toBe(0);
    expect(text.stdout).toContain("judge-preset-default [llm_judge] expected pass (preset focused), observed pass");
    expect(text.stdout).toContain("(preset focused): match");
    expect(text.stdout).toContain("Coverage: complete; 22/22 tests matched");
  }, 60_000);

  it("exits 2 for an unknown, duplicate or undeclared preset configuration", async () => {
    const { suite } = await presetSuite();
    const suitePath = join(suite, "suite.yaml");
    const original = await readFile(suitePath, "utf8");
    const gradersPath = join(suite, "graders.jsonl");
    const graders = await readFile(gradersPath, "utf8");
    const mutated = (change: (value: Record<string, any>) => void): string => {
      const value = load(original) as Record<string, any>;
      change(value);
      return dump(value);
    };
    try {
      await writeFile(suitePath, mutated((value) => { value.judge.preset = "ghost"; }));
      const unknown = await cli("test-graders", suite);
      expect(unknown.code).toBe(2);
      expect(unknown.stderr).toContain('judge.preset references unknown agent preset "ghost"');

      await writeFile(suitePath, original);
      await writeFile(gradersPath, graders.replace('"preset":"focused","activatedPreset":"focused"', '"preset":"ghost"'));
      const missing = await cli("test-graders", suite);
      expect(missing.code).toBe(2);
      expect(missing.stderr).toContain('Grader line 22 references unknown agent preset "ghost"');

      await writeFile(gradersPath, graders);
      await writeFile(suitePath, mutated((value) => {
        value.presets.local.push({ file: "./presets/focused.patch.yml" });
      }));
      const duplicate = await cli("test-graders", suite);
      expect(duplicate.code).toBe(2);
      expect(duplicate.stderr).toContain('Agent preset "focused" is declared more than once');
    } finally {
      await writeFile(suitePath, original);
    }
  }, 90_000);
});


describe("bench test-graders CLI (matrix suites)", () => {
  it.skipIf(process.platform === "win32")("validates a matrix suite and runs the shared grader self-tests offline", async () => {
    const suite = await fullChainMatrix();
    const validation = await cli("validate", suite);
    expect(validation.code, validation.stderr).toBe(0);
    const validated = jsonOutput<{
      valid: boolean; suite: string; cases: number; trials: number;
      candidates?: Array<{ id: string; primaryRoleId: string; roles: Array<{ id: string; digest: string }>; roleDigest: string; provider: string; model: string }>;
      schedule?: { mode: string };
      primaryRoleId?: string; roles?: unknown; roleDigest?: string;
      presets?: { target: string | null; candidates?: Record<string, string> };
      judgeRole?: string;
    }>(validation.stdout);
    expect(validated).toMatchObject({
      valid: true, suite: "full-chain", cases: 14, trials: 28,
      schedule: { mode: "sequential" },
      presets: { target: null },
      judgeRole: "judge",
    });
    expect(validated.candidates?.map((entry) => entry.id)).toEqual(["first", "second"]);
    for (const candidate of validated.candidates!) {
      expect(candidate).toMatchObject({
        primaryRoleId: "coordinator", provider: "example-provider", model: "model-name",
      });
      expect(candidate.roles.map((role) => role.id)).toContain("coordinator");
      expect(candidate.roles.map((role) => role.id)).toContain("reviewer");
      expect(candidate.roleDigest).toMatch(/^[a-f0-9]{64}$/);
      expect(candidate).not.toHaveProperty("targetPreset");
    }
    // Matrix validate output replaces the single-primary view instead of reporting one misleading role.
    expect(validated).not.toHaveProperty("primaryRoleId");
    expect(validated).not.toHaveProperty("roles");
    expect(validated).not.toHaveProperty("roleDigest");
    expect(validated.presets?.candidates).toEqual({});

    const json = await cli("test-graders", suite);
    expect(json.code, json.stderr).toBe(0);
    const report = jsonOutput<{ suite: string; tests: Array<{ id: string; matched: boolean }>; coverage: { complete: boolean } }>(json.stdout);
    expect(report.suite).toBe("full-chain");
    expect(report.tests).toHaveLength(21);
    expect(report.tests.every((test) => test.matched)).toBe(true);
    expect(report.coverage.complete).toBe(true);
    const text = await cli("test-graders", suite, "--format", "text");
    expect(text.code, text.stderr).toBe(0);
    expect(text.stdout).toContain("Coverage: complete; 21/21 tests matched");
  }, 60_000);
});
