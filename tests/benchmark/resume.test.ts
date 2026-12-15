import { afterEach, describe, expect, it } from "vitest";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { BenchmarkResumeError, classifyResumeTrial, readResumeState, resolveResumeDirectory } from "../../src/benchmark/resume.ts";
import type { BenchmarkTrial, BenchmarkWorkerResult } from "../../src/benchmark/types.ts";
import { completedResult } from "./fixtures/records.ts";

const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });

function resumeTrial(
  result: Partial<BenchmarkWorkerResult>,
  grade: Partial<BenchmarkTrial["grade"]> = {},
  overrides: Partial<BenchmarkTrial> = {},
): BenchmarkTrial {
  const base = completedResult();
  return {
    id: "000000", caseId: "one", repetition: 0,
    result: { ...base, ...result },
    grade: { verdict: "pass", assertions: [{ kind: "equals", passed: true }], ...grade },
    ...overrides,
  };
}

describe("benchmark resume directory resolution", () => {
  it("resolves an existing directory or any path-like argument to an absolute path", async () => {
    const root = await mkdtemp(join(tmpdir(), "rolebox-resume-resolve-"));
    roots.push(root);
    const runDirectory = join(root, "run-1");
    await mkdir(runDirectory);
    expect(resolveResumeDirectory(runDirectory, join(root, "output"))).toBe(resolve(runDirectory));
    const missingDirectory = join(root, "runs", "missing");
    expect(resolveResumeDirectory(missingDirectory, join(root, "output"))).toBe(resolve(missingDirectory));
    // A path containing a separator is never treated as an id under output.
    expect(resolveResumeDirectory("./runs/missing", root)).toBe(resolve("./runs/missing"));
    expect(resolveResumeDirectory(".", root)).toBe(resolve("."));
    expect(resolveResumeDirectory("..", root)).toBe(resolve(".."));
  });

  it("resolves a bare valid run id under the output directory", async () => {
    const root = await mkdtemp(join(tmpdir(), "rolebox-resume-id-"));
    roots.push(root);
    const output = join(root, "runs");
    expect(resolveResumeDirectory("run-1", output)).toBe(join(output, "run-1"));
    expect(resolveResumeDirectory("A.b_c-9", output)).toBe(join(output, "A.b_c-9"));
    expect(resolveResumeDirectory("a".repeat(100), output)).toBe(join(output, "a".repeat(100)));
  });

  it("rejects invalid run ids with the fixed not-found message", () => {
    for (const argument of ["", "a".repeat(101), "-leading", ".hidden", "has space", "bad!id", "a:b", "a\nb"]) {
      expect(() => resolveResumeDirectory(argument, "/runs"), JSON.stringify(argument)).toThrow(BenchmarkResumeError);
      expect(() => resolveResumeDirectory(argument, "/runs"), JSON.stringify(argument))
        .toThrow(`Benchmark run to resume was not found: ${argument}`);
    }
  });

  it("rejects unreadable or missing saved state with the resume-specific message", async () => {
    const root = await mkdtemp(join(tmpdir(), "rolebox-resume-missing-"));
    roots.push(root);
    expect(() => readResumeState(join(root, "does-not-exist"))).toThrow("Benchmark resume could not read the saved run.");
  });
});

describe("benchmark resume trial classification", () => {
  it("reuses confirmed scored completed and recorded task failures/timeouts", () => {
    expect(classifyResumeTrial(resumeTrial({ status: "completed" }, { verdict: "pass" }))).toBe("reuse");
    expect(classifyResumeTrial(resumeTrial({ status: "completed" }, { verdict: "fail" }))).toBe("reuse");
    expect(classifyResumeTrial(resumeTrial({ status: "task_failure", stopReason: "turn_failed" }, { verdict: "fail" }))).toBe("reuse");
    expect(classifyResumeTrial(resumeTrial({ status: "task_timeout", stopReason: "turn_failed" }, { verdict: "fail" }))).toBe("reuse");
  });

  it("reruns unscored completed, infra_error, invalid, cancelled and unknown states", () => {
    expect(classifyResumeTrial(resumeTrial({ status: "completed" }, { verdict: "unscored" }))).toBe("rerun");
    expect(classifyResumeTrial(resumeTrial({ status: "infra_error", turns: [], output: "", stopReason: "not_started" }, { verdict: "unscored" }))).toBe("rerun");
    expect(classifyResumeTrial(resumeTrial({ status: "invalid", turns: [], output: "", stopReason: "not_started" }, { verdict: "unscored" }))).toBe("rerun");
    expect(classifyResumeTrial(resumeTrial({ status: "cancelled", turns: [], output: "", stopReason: "not_started", interruptionReason: "budget_exceeded" }, { verdict: "unscored" }))).toBe("rerun");
    expect(classifyResumeTrial(resumeTrial({ status: "cancelled", turns: [], output: "", stopReason: "not_started", interruptionReason: "user_cancelled" }, { verdict: "unscored" }))).toBe("rerun");
    // A task failure with an inconsistent unscored verdict is not trusted as reusable.
    expect(classifyResumeTrial(resumeTrial({ status: "task_failure", stopReason: "turn_failed" }, { verdict: "unscored" }))).toBe("rerun");
    expect(classifyResumeTrial(resumeTrial({ status: "task_timeout", stopReason: "turn_failed" }, { verdict: "pass" }))).toBe("rerun");
  });

  it("rejects any trial whose termination was not confirmed before any reuse decision", () => {
    expect(classifyResumeTrial(resumeTrial({ status: "completed", terminationConfirmed: false }, { verdict: "pass" }))).toBe("reject");
    expect(classifyResumeTrial(resumeTrial({ status: "completed" }, { verdict: "pass", terminationConfirmed: false }))).toBe("reject");
    expect(classifyResumeTrial(resumeTrial({ status: "infra_error", terminationConfirmed: false }, { verdict: "unscored" }))).toBe("reject");
    expect(classifyResumeTrial(resumeTrial({ status: "cancelled", terminationConfirmed: false }, { verdict: "unscored" }))).toBe("reject");
    // Explicit true confirmations stay reusable.
    expect(classifyResumeTrial(resumeTrial({ status: "completed", terminationConfirmed: true }, { verdict: "pass", terminationConfirmed: true }))).toBe("reuse");
  });
});
