import { spawnProcess } from "../../scripts/node-process.ts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cp, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scaffoldBenchmark } from "../../src/benchmark/scaffold.ts";
import { loadBenchmarkSuite } from "../../src/benchmark/spec.ts";
import { coverageFor, testBenchmarkGraders } from "../../src/benchmark/grader-tests.ts";

let directory: string;

beforeEach(async () => { directory = await mkdtemp(join(tmpdir(), "rolebox-benchmark-scaffold-")); });
afterEach(async () => { await rm(directory, { recursive: true, force: true }); });

describe("benchmark scaffolding", () => {
  it("preserves the default response template and refuses to overwrite a suite", async () => {
    const suite = join(directory, "response-quality");
    expect(await scaffoldBenchmark(suite)).toBe(suite);
    const loaded = await loadBenchmarkSuite(suite);
    expect(loaded.cases.map(value => value.id)).toEqual(["literal", "arithmetic", "format"]);
    expect(loaded.cases.every(value => value.workspace === undefined)).toBe(true);
    expect(loaded.suite.target!.provider).toBe("example-provider");
    const original = await readFile(join(suite, "cases.jsonl"), "utf8");
    await expect(scaffoldBenchmark(suite, "code-fix")).rejects.toThrow();
    expect(await readFile(join(suite, "cases.jsonl"), "utf8")).toBe(original);
    expect((await readdir(suite)).sort()).toEqual(["README.md", "cases.jsonl", "role", "suite.yaml"]);
  });

  it("creates a self-contained full-chain suite with an offline-passing grader self-test set", async () => {
    const suite = await scaffoldBenchmark(join(directory, "full-chain"), "full-chain");
    const loaded = await loadBenchmarkSuite(suite);
    expect(loaded.cases).toHaveLength(14);
    expect(loaded.suite.target!.teammates).toEqual(["./roles/reviewer"]);
    expect(loaded.roleDirectories).toHaveLength(2);
    expect(loaded.primaryRoleId).toBe("coordinator");
    expect(loaded.judge).toMatchObject({ provider: "example-provider", model: "model-name", env: ["EXAMPLE_API_KEY", "EXAMPLE_BASE_URL"], role: "judge" });
    expect(loaded.judge?.plugins).toEqual(loaded.suite.host.plugins);
    expect(loaded.judge?.roles.map((role) => [role.id, role.source, role.reference])).toEqual([
      ["judge", "directory", "./roles/judge"],
      ["reviewer", "declared", "./roles/reviewer"],
    ]);
    expect(loaded.graders?.tests).toHaveLength(21);
    expect(loaded.graders?.digest).toMatch(/^[a-f0-9]{64}$/);
    const coverage = coverageFor(loaded);
    expect(coverage).toEqual({ complete: true, missing: [], missingJudgeInfra: false, missingJudgePreset: false });
    const report = await testBenchmarkGraders(loaded);
    expect(report.matched, JSON.stringify(report.tests.filter(test => !test.matched))).toBe(true);
    expect(report.tests.map(test => [test.id, test.kind, test.observed.verdict])).toEqual([
      ["equals-pass", "equals", "pass"],
      ["equals-fail", "equals", "fail"],
      ["contains-pass", "contains", "pass"],
      ["contains-fail", "contains", "fail"],
      ["regex-pass", "regex", "pass"],
      ["regex-fail", "regex", "fail"],
      ["json-schema-pass", "json_schema", "pass"],
      ["json-schema-fail", "json_schema", "fail"],
      ["file-contains-pass", "file_contains", "pass"],
      ["file-contains-fail", "file_contains", "fail"],
      ["command-pass", "command", "pass"],
      ["command-fail", "command", "fail"],
      ["observed-pass", "observed", "pass"],
      ["observed-fail", "observed", "fail"],
      ["judge-pass", "llm_judge", "pass"],
      ["judge-fail", "llm_judge", "fail"],
      ["judge-role-default", "llm_judge", "pass"],
      ["judge-role-override", "llm_judge", "pass"],
      ["judge-role-mismatch", "llm_judge", "unscored"],
      ["judge-infra", "llm_judge", "unscored"],
      ["judge-timeout", "llm_judge", "unscored"],
    ]);
    const reportById = new Map(report.tests.map((test) => [test.id, test]));
    expect(reportById.get("judge-role-default")!.expected.role).toBe("judge");
    expect(reportById.get("judge-role-default")!.observed.role).toBe("judge");
    expect(reportById.get("judge-role-override")!.expected.role).toBe("reviewer");
    expect(reportById.get("judge-role-override")!.observed.role).toBe("reviewer");
    expect(reportById.get("judge-role-mismatch")!.observed.role).toBeUndefined();
    expect(reportById.get("judge-role-mismatch")!.observed.error).toContain("did not activate the requested judge role");
    // Every generated module must at least parse; the command fixtures must
    // actually behave as their grader tests assert.
    for (const file of ["provider.example.mjs", "roles/coordinator/hooks/record-tool.mjs",
      "fixtures/sum/src/sum.mjs", "checks/sum/check.mjs", "grader-fixtures/command-ok/check.mjs",
      "grader-fixtures/command-fail/check.mjs"]) {
      const checked = spawnProcess([process.execPath, "--check", join(suite, file)], { stdout: "pipe", stderr: "pipe" });
      expect(await checked.exited, file).toBe(0);
    }
    const ok = spawnProcess([process.execPath, join(suite, "grader-fixtures/command-ok/check.mjs")], { stdout: "pipe", stderr: "pipe" });
    expect(await ok.exited, await new Response(ok.stderr).text()).toBe(0);
    const fail = spawnProcess([process.execPath, join(suite, "grader-fixtures/command-fail/check.mjs")], { stdout: "pipe", stderr: "pipe" });
    expect(await fail.exited).toBe(1);
    await expect(scaffoldBenchmark(suite, "full-chain")).rejects.toThrow();
  });

  it("ships the full-chain assets and the multi-turn integration episode", async () => {
    const suite = await scaffoldBenchmark(join(directory, "assets"), "full-chain");
    const loaded = await loadBenchmarkSuite(suite);
    expect(loaded.cases.map(value => value.id)).toEqual([
      "response-literal", "response-regex", "response-json", "workspace-sum",
      "skill-load", "reference-load", "function-checkpoint", "hook-record",
      "memory-write", "graph-two-nodes", "loop-two-rounds", "judge-explanation",
      "team-integration", "full-chain-integration",
    ]);
    const cases = new Map(loaded.cases.map(value => [value.id, value]));
    const skill = await readFile(join(suite, "roles/coordinator/skills/full-chain-skill/SKILL.md"), "utf8");
    const reference = await readFile(join(suite, "roles/coordinator/references/full-chain-reference.md"), "utf8");
    expect(skill).toContain("name: full-chain-skill");
    expect(skill).toContain("SKILL_MARKER");
    expect(reference).toContain("REFERENCE_MARKER");
    const role = await readFile(join(suite, "roles/coordinator/role.yaml"), "utf8");
    for (const declaration of ["skills:", "- full-chain-skill", "references:", "full-chain-reference: references/full-chain-reference.md",
      "auto_activate:", "- checkpoint", "interactive_terminal: false", "bash: false"]) {
      expect(role, declaration).toContain(declaration);
    }

    expect(cases.get("skill-load")!.assertions).toContainEqual({ kind: "observed", selector: "skills.loaded", contains: "full-chain-skill" });
    expect(cases.get("reference-load")!.assertions).toContainEqual({ kind: "observed", selector: "references.loaded", contains: "full-chain-reference" });

    // The team case is deterministic by construction: exactly one peer event,
    // a poll-only second turn and a zero-error assertion so a paused member fails.
    const team = cases.get("team-integration")!;
    expect(team.prompt).toContain("ONE team_send_event");
    expect(team.turns).toHaveLength(1);
    expect(team.turns![0]).toContain("do NOT call team_send_event");
    expect(team.stopWhen).toEqual({ regex: "TEAM_(DONE|NO_PEER)" });
    expect(team.assertions).toContainEqual({ kind: "observed", selector: "team.errors", lte: 0 });
    expect(team.assertions).toContainEqual({ kind: "observed", selector: "team.peerMessages", gte: 1 });

    // One episode drives the whole chain and stops on the final marker.
    const integration = cases.get("full-chain-integration")!;
    expect(integration.prompt).toContain("SKILL_MARKER");
    expect(integration.turns).toHaveLength(7);
    expect(integration.stopWhen).toEqual({ contains: "FULL_CHAIN_DONE" });
    expect(integration.assertions).toHaveLength(12);
    for (const assertion of [
      { kind: "observed", selector: "skills.loaded", contains: "full-chain-skill" },
      { kind: "observed", selector: "references.loaded", contains: "full-chain-reference" },
      { kind: "observed", selector: "memory.total", gte: 1 },
      { kind: "observed", selector: "functions.active", contains: "checkpoint" },
      { kind: "observed", selector: "hooks.record-tool.invocations", gte: 1 },
      { kind: "observed", selector: "graphs[0].phase", equals: "complete" },
      { kind: "observed", selector: "loops[0].phase", equals: "complete" },
      { kind: "observed", selector: "loops[0].rounds", equals: 2 },
      { kind: "observed", selector: "team.peerMessages", gte: 1 },
      { kind: "observed", selector: "team.turns", gte: 1 },
      { kind: "observed", selector: "team.errors", lte: 0 },
      { kind: "contains", value: "FULL_CHAIN_DONE" },
    ]) {
      expect(integration.assertions).toContainEqual(assertion);
    }
    const episode = [integration.prompt, ...(integration.turns ?? [])].join("\n");
    for (const marker of ["skill tool", "load_reference", "memory_write", "graph_declare", "loop_start", "team_create", "FULL_CHAIN_DONE"]) {
      expect(episode, marker).toContain(marker);
    }
    const readme = await readFile(join(suite, "README.md"), "utf8");
    expect(readme).toContain("`full-chain-integration`");
    expect(readme).toContain("FULL_CHAIN_DONE");
  });

  it("keeps the full-chain template privacy-neutral and free of credentials or real hosts", async () => {
    const suite = await scaffoldBenchmark(join(directory, "neutral"), "full-chain");
    const files = new Map<string, string>();
    async function collect(relative: string): Promise<void> {
      for (const entry of await readdir(join(suite, relative), { withFileTypes: true })) {
        const child = join(relative, entry.name).split("\\").join("/");
        if (entry.isDirectory()) await collect(child);
        else files.set(child, await readFile(join(suite, child), "utf8"));
      }
    }
    await collect(".");
    const joined = [...files.values()].join("\n");
    for (const forbidden of ["sk-", "api_key=", "Bearer ey", "@users.noreply", "C:\\Users", "/home/", "Bearer sk"]) {
      expect(joined).not.toContain(forbidden);
    }
    expect(joined).toContain("EXAMPLE_API_KEY");
    expect(joined).toContain("example-provider.invalid");
    for (const file of ["suite.yaml", "cases.jsonl", "graders.jsonl", "README.md", "provider.example.mjs",
      "roles/coordinator/role.yaml", "roles/coordinator/functions/checkpoint.md",
      "roles/coordinator/hooks/record-tool.mjs", "roles/reviewer/role.yaml", "roles/judge/role.yaml"]) {
      expect(files.has(file), file).toBe(true);
    }
    // The judge inherits host plugins/env; the identity is stated in the README.
    expect(files.get("README.md")).toContain("judge inherits");
    expect(files.get("README.md")).toContain("trusted-local process isolation");
    expect(files.get("README.md")).toContain("The judge runs a real rolebox role");
    expect(files.get("suite.yaml")).not.toContain("sk-");
    expect(files.get("suite.yaml")).toContain("role: ./roles/judge");
    expect(files.get("roles/judge/role.yaml")).toContain("JUDGE_ROLE_MARKER");
  });

  it("creates a validated code repair case with external checks that detect the real bug", async () => {
    const suite = await scaffoldBenchmark(join(directory, "code-quality"), "code-fix");
    const loaded = await loadBenchmarkSuite(suite);
    expect(loaded.cases).toHaveLength(1);
    expect(loaded.cases[0]!.workspace).toEqual({ fixture: "./fixtures/sum", checks: "./checks/sum" });
    expect(loaded.cases[0]!.assertions).toEqual([
      { kind: "file_exists", path: "src/sum.mjs" },
      { kind: "command", argv: ["node", "{checks}/check.mjs", "{workspace}"], timeoutMs: 10_000, expectedExitCode: 0 },
    ]);
    expect(await readdir(join(suite, "fixtures", "sum"))).toEqual(["src"]);
    expect(await readFile(join(suite, "role", "role.yaml"), "utf8")).toContain("Change the actual files");
    const fixture = join(suite, "fixtures", "sum");
    const check = join(suite, "checks", "sum", "check.mjs");
    const failing = spawnProcess([process.execPath, check, fixture], { stdout: "pipe", stderr: "pipe" });
    expect(await failing.exited).not.toBe(0);
    expect(await new Response(failing.stderr).text()).toContain("empty");

    const repaired = join(directory, "repaired");
    await cp(fixture, repaired, { recursive: true });
    await writeFile(join(repaired, "src", "sum.mjs"), "export function sum() { return 0; }\n");
    const wrong = spawnProcess([process.execPath, check, repaired], { stdout: "pipe", stderr: "pipe" });
    expect(await wrong.exited).not.toBe(0);
    expect(await new Response(wrong.stderr).text()).toContain("AssertionError");
    await writeFile(join(repaired, "src", "sum.mjs"), "export function sum(values) { return values.reduce((total, value) => total + value, 0); }\n");
    const passing = spawnProcess([process.execPath, check, repaired], { stdout: "pipe", stderr: "pipe" });
    expect(await passing.exited).toBe(0);
    expect(await new Response(passing.stdout).text()).toContain("All sum checks passed");
    expect(await readFile(join(fixture, "src", "sum.mjs"), "utf8")).not.toContain(", 0)");
  });
});
