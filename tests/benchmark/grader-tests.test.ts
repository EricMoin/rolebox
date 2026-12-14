import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scaffoldBenchmark } from "../../src/benchmark/scaffold.ts";
import { loadBenchmarkSuite } from "../../src/benchmark/spec.ts";
import { coverageFor, testBenchmarkGraders } from "../../src/benchmark/grader-tests.ts";
import type { BenchmarkAssertionKind, LoadedBenchmarkSuite } from "../../src/benchmark/types.ts";

const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });

async function fullChain(): Promise<LoadedBenchmarkSuite> {
  const root = await mkdtemp(join(tmpdir(), "bench-grader-tests-"));
  roots.push(root);
  return loadBenchmarkSuite(await scaffoldBenchmark(join(root, "full-chain"), "full-chain"));
}

function kinds(loaded: LoadedBenchmarkSuite): Set<BenchmarkAssertionKind> {
  const used = new Set<BenchmarkAssertionKind>();
  for (const item of loaded.cases) for (const assertion of item.assertions) used.add(assertion.kind);
  return used;
}

describe("offline grader self-tests", () => {
  it("runs every full-chain grader test through the real grading pipeline without a model", async () => {
    const loaded = await fullChain();
    expect(loaded.cases.length).toBe(14);
    expect(loaded.graders?.tests.length).toBe(21);
    const report = await testBenchmarkGraders(loaded);
    expect(report.suite).toBe("full-chain");
    expect(report.matched, JSON.stringify(report.tests.filter(test => !test.matched))).toBe(true);
    expect(report.coverage).toEqual({ complete: true, missing: [], missingJudgeInfra: false });
    expect(report.tests.every(test => test.matched)).toBe(true);
    // Command samples really execute: both polarities are present and scored.
    const commands = report.tests.filter(test => test.kind === "command");
    expect(commands.map(test => [test.id, test.observed.verdict])).toEqual([
      ["command-pass", "pass"],
      ["command-fail", "fail"],
    ]);
    // Judge samples are canned: pass/fail score outcomes and infra/timeout are
    // unscored rather than zero.
    const judges = report.tests.filter(test => test.kind === "llm_judge");
    expect(judges.map(test => [test.id, test.observed.verdict])).toEqual([
      ["judge-pass", "pass"],
      ["judge-fail", "fail"],
      ["judge-role-default", "pass"],
      ["judge-role-override", "pass"],
      ["judge-role-mismatch", "unscored"],
      ["judge-infra", "unscored"],
      ["judge-timeout", "unscored"],
    ]);
    const byId = new Map(report.tests.map(test => [test.id, test]));
    // Default and per-assertion override both prove the requested role reached
    // the grading pipeline and was echoed as the observed activation.
    expect(byId.get("judge-role-default")).toMatchObject({ expected: { role: "judge" }, observed: { role: "judge" } });
    expect(byId.get("judge-role-override")).toMatchObject({ expected: { role: "reviewer" }, observed: { role: "reviewer" } });
    expect(byId.get("judge-pass")).toMatchObject({ expected: { role: "judge" }, observed: { role: "judge" } });
    // A canned activation that claims the wrong role is unscored, never a fail.
    expect(byId.get("judge-role-mismatch")!.expected).toEqual({ passed: false, verdict: "unscored", role: "reviewer" });
    expect(byId.get("judge-role-mismatch")!.observed.verdict).toBe("unscored");
    expect(byId.get("judge-role-mismatch")!.observed.role).toBeUndefined();
    expect(byId.get("judge-role-mismatch")!.observed.error).toContain("did not activate the requested judge role");
    expect(byId.get("judge-infra")!.observed.error).toContain("Canned judge infrastructure failure");
    expect(byId.get("judge-timeout")!.observed.error).toContain("timed out");
  }, 60_000);

  it("reports missing positive, negative and judge-infra coverage", async () => {
    const loaded = await fullChain();
    const original = loaded.graders;
    try {
      for (const kind of kinds(loaded)) {
        const tests = loaded.graders!.tests.filter(test => test.assertion.kind !== kind);
        loaded.graders = { ...loaded.graders!, tests };
        const coverage = coverageFor(loaded);
        expect(coverage.complete, kind).toBe(false);
        const polarities = coverage.missing.filter(entry => entry.kind === kind).map(entry => entry.polarity);
        expect(polarities.length, kind).toBeGreaterThan(0);
      }
    } finally {
      loaded.graders = original;
    }

    loaded.graders = {
      ...loaded.graders!,
      tests: loaded.graders!.tests.filter(test => !(test.assertion.kind === "llm_judge" && test.expect.judge && "kind" in test.expect.judge)),
    };
    expect(coverageFor(loaded).missingJudgeInfra).toBe(true);
    const report = await testBenchmarkGraders(loaded);
    expect(report.matched).toBe(false);
    expect(report.coverage.complete).toBe(false);
  });

  it("flags a grader behavior mismatch with a bounded error and no weakening", async () => {
    const loaded = await fullChain();
    const test = loaded.graders!.tests.find(entry => entry.id === "equals-fail")!;
    test.expect = { passed: true, verdict: "pass" };
    const report = await testBenchmarkGraders(loaded);
    expect(report.matched).toBe(false);
    const result = report.tests.find(entry => entry.id === "equals-fail")!;
    expect(result.matched).toBe(false);
    expect(result.expected).toEqual({ passed: true, verdict: "pass" });
    expect(result.observed.verdict).toBe("fail");
    expect(result.error).toBeDefined();
  });

  it("matches the documented errorContains substring and rejects a mismatch", async () => {
    const loaded = await fullChain();
    const infra = loaded.graders!.tests.find(entry => entry.id === "judge-infra")!;
    infra.expect = { ...infra.expect, errorContains: "Canned judge infrastructure failure." };
    expect((await testBenchmarkGraders(loaded)).tests.find(entry => entry.id === "judge-infra")!.matched).toBe(true);
    infra.expect = { ...infra.expect, errorContains: "a different diagnostic" };
    expect((await testBenchmarkGraders(loaded)).tests.find(entry => entry.id === "judge-infra")!.matched).toBe(false);
  });

  it("scores an off-contract canned verdict expectation as a mismatch, not a crash", async () => {
    const loaded = await fullChain();
    const judge = loaded.graders!.tests.find(entry => entry.id === "judge-pass")!;
    expect(judge.expect.judge).toBeDefined();
    judge.expect = { passed: false, verdict: "fail" };
    const report = await testBenchmarkGraders(loaded);
    expect(report.tests.find(entry => entry.id === "judge-pass")!.matched).toBe(false);
  });

  it("flags a wrong observed judge role and a missing activation instead of matching", async () => {
    const loaded = await fullChain();
    const override = loaded.graders!.tests.find(entry => entry.id === "judge-role-override")!;
    expect(override.expect.judge).toBeDefined();
    (override.expect.judge as { role?: string }).role = "judge";
    const mismatch = await testBenchmarkGraders(loaded);
    expect(mismatch.tests.find(entry => entry.id === "judge-role-override")!.matched).toBe(false);
    expect(mismatch.tests.find(entry => entry.id === "judge-role-override")!.observed.role).toBe("reviewer");

    const fresh = await fullChain();
    const defaultRole = fresh.graders!.tests.find(entry => entry.id === "judge-role-default")!;
    (defaultRole.expect.judge as { activatedRole?: string | null }).activatedRole = null;
    const missing = await testBenchmarkGraders(fresh);
    const result = missing.tests.find(entry => entry.id === "judge-role-default")!;
    expect(result.matched).toBe(false);
    expect(result.observed.verdict).toBe("unscored");
    expect(result.observed.error).toContain("did not activate the requested judge role");
  });

  it("handles a suite with no graders file as incomplete coverage", async () => {
    const root = await mkdtemp(join(tmpdir(), "bench-grader-empty-"));
    roots.push(root);
    const directory = await scaffoldBenchmark(join(root, "response"), "response");
    const loaded = await loadBenchmarkSuite(directory);
    expect(coverageFor(loaded)).toEqual({ complete: false, missing: [], missingJudgeInfra: false });
    const report = await testBenchmarkGraders(loaded);
    expect(report.tests).toEqual([]);
    expect(report.matched).toBe(false);
  });
});
