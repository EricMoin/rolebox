import { describe, expect, it } from "vitest";
import {
  effectiveBenchmarkSchedule,
  planBenchmarkJobs,
  scheduleOrder,
} from "../../src/benchmark/schedule.ts";
import type {
  BenchmarkScheduleConfig,
  LoadedBenchmarkCandidate,
  LoadedBenchmarkSuite,
} from "../../src/benchmark/types.ts";

function loaded(options: {
  cases: string[];
  repetitions?: number;
  candidates?: string[];
  schedule?: BenchmarkScheduleConfig;
}): LoadedBenchmarkSuite {
  const candidates: LoadedBenchmarkCandidate[] | undefined = options.candidates?.map((id) => ({
    id,
    role: `./roles/${id}`,
    roleDirectory: `/suite/roles/${id}`,
    roleDirectories: [`/suite/roles/${id}`],
    primaryRoleId: `role-${id}`,
    provider: "example-provider",
    model: "model-name",
  }));
  return {
    suite: {
      schemaVersion: 2,
      id: "schedule-fixture",
      ...(candidates === undefined
        ? { target: { host: "dsh", role: "role", teammates: [], provider: "example-provider", model: "model-name" } }
        : { candidates: candidates.map((candidate) => ({
          id: candidate.id,
          role: candidate.role,
          teammates: [],
          provider: candidate.provider,
          model: candidate.model,
        })) }),
      ...(options.schedule !== undefined ? { schedule: options.schedule } : {}),
      host: { plugins: [], env: [] },
      dataset: "cases.jsonl",
      run: { repetitions: options.repetitions ?? 1, concurrency: 1, timeoutMs: 120_000 },
    },
    directory: "/suite",
    ...(candidates !== undefined ? { candidates } : {}),
    ...(candidates !== undefined && options.schedule !== undefined ? { schedule: options.schedule } : {}),
    roleDirectory: "/suite/roles/role",
    roleDirectories: ["/suite/roles/role"],
    primaryRoleId: "role",
    cases: options.cases.map((id) => ({ id, prompt: "Say hello", assertions: [{ kind: "equals" as const, value: "hello" }] })),
    digest: "a".repeat(64),
    upgradedFromV1: false,
  };
}

describe("benchmark trial scheduling", () => {
  it("keeps the single-target dataset-order case × repetition jobs and trial ids unchanged", () => {
    const value = loaded({ cases: ["two", "one"], repetitions: 2 });
    const jobs = planBenchmarkJobs(value);
    expect(jobs.map((job) => [job.index, job.trialId, job.caseId, job.repetition])).toEqual([
      [0, "000000", "two", 0],
      [1, "000001", "two", 1],
      [2, "000002", "one", 0],
      [3, "000003", "one", 1],
    ]);
    expect(jobs.every((job) => !Object.hasOwn(job, "candidateId"))).toBe(true);
    expect(effectiveBenchmarkSchedule(value)).toBeUndefined();
    expect(scheduleOrder(jobs)).toEqual(jobs.map(({ index: _index, ...rest }) => rest));
    expect(scheduleOrder(jobs).every((entry) => !Object.hasOwn(entry, "candidateId"))).toBe(true);
  });

  it("interleaves candidates across every case/repetition slot with rotating first position", () => {
    const value = loaded({
      cases: ["c1", "c2"],
      repetitions: 2,
      candidates: ["beta", "alpha", "gamma"],
    });
    const jobs = planBenchmarkJobs(value);
    expect(jobs).toHaveLength(12);
    // Every block of C consecutive scheduled jobs covers all candidates once.
    for (let start = 0; start < jobs.length; start += 3) {
      expect(jobs.slice(start, start + 3).map((job) => job.candidateId).sort())
        .toEqual(["alpha", "beta", "gamma"]);
    }
    // Slots are case-major with repetitions inner, and the first candidate rotates.
    expect(jobs.map((job) => [job.caseId, job.repetition, job.candidateId])).toEqual([
      ["c1", 0, "alpha"], ["c1", 0, "beta"], ["c1", 0, "gamma"],
      ["c1", 1, "beta"], ["c1", 1, "gamma"], ["c1", 1, "alpha"],
      ["c2", 0, "gamma"], ["c2", 0, "alpha"], ["c2", 0, "beta"],
      ["c2", 1, "alpha"], ["c2", 1, "beta"], ["c2", 1, "gamma"],
    ]);
    // The identity triple is a complete Cartesian product and trial ids pad by index.
    expect(jobs.map((job) => job.trialId)).toEqual(Array.from({ length: 12 }, (_, index) => String(index).padStart(6, "0")));
    expect(new Set(jobs.map((job) => `${job.candidateId}|${job.caseId}|${job.repetition}`)).size).toBe(12);
    const counts = new Map<string, number>();
    for (const job of jobs) counts.set(job.candidateId!, (counts.get(job.candidateId!) ?? 0) + 1);
    expect([...counts.entries()]).toEqual([["alpha", 4], ["beta", 4], ["gamma", 4]]);
    expect(scheduleOrder(jobs)).toEqual(jobs.map(({ index: _index, ...rest }) => rest));
  });

  it("uses candidate-major sequential order sorted by candidate id", () => {
    const value = loaded({
      cases: ["c2", "c1"],
      repetitions: 2,
      candidates: ["beta", "alpha"],
      schedule: { mode: "sequential" },
    });
    expect(planBenchmarkJobs(value).map((job) => [job.candidateId, job.caseId, job.repetition])).toEqual([
      ["alpha", "c2", 0], ["alpha", "c2", 1],
      ["alpha", "c1", 0], ["alpha", "c1", 1],
      ["beta", "c2", 0], ["beta", "c2", 1],
      ["beta", "c1", 0], ["beta", "c1", 1],
    ]);
    expect(effectiveBenchmarkSchedule(value)).toEqual({ mode: "sequential" });
  });

  it("reproduces a seeded random Fisher–Yates order and changes it with the seed", () => {
    const value = loaded({
      cases: ["c1", "c2"],
      repetitions: 1,
      candidates: ["b", "a"],
      schedule: { mode: "random", seed: 12345 },
    });
    const jobs = planBenchmarkJobs(value);
    expect(jobs.map((job) => `${job.candidateId}:${job.caseId}:${job.repetition}`)).toEqual([
      "a:c2:0", "b:c1:0", "a:c1:0", "b:c2:0",
    ]);
    expect(jobs.map((job) => job.trialId)).toEqual(["000000", "000001", "000002", "000003"]);
    // Same suite + seed is fully reproducible; a seed of 0 is a valid explicit seed.
    expect(planBenchmarkJobs(value)).toEqual(jobs);
    const zero = loaded({
      cases: ["c1", "c2"], repetitions: 2, candidates: ["a", "b"],
      schedule: { mode: "random", seed: 0 },
    });
    const zeroOrder = planBenchmarkJobs(zero);
    expect(zeroOrder.map((job) => `${job.candidateId}:${job.caseId}:${job.repetition}`)).toEqual([
      "b:c1:0", "b:c2:1", "a:c2:1", "b:c1:1",
      "b:c2:0", "a:c1:1", "a:c1:0", "a:c2:0",
    ]);
    expect(planBenchmarkJobs(zero)).toEqual(zeroOrder);
    expect(new Set(zeroOrder.map((job) => `${job.candidateId}|${job.caseId}|${job.repetition}`)).size).toBe(8);
    // A different seed yields a different permutation for this plan.
    const other = loaded({
      cases: ["c1", "c2"], repetitions: 2, candidates: ["a", "b"],
      schedule: { mode: "random", seed: 1 },
    });
    expect(planBenchmarkJobs(other).map((job) => job.trialId)).toEqual(zeroOrder.map((job) => job.trialId));
    expect(planBenchmarkJobs(other).map((job) => `${job.candidateId}:${job.caseId}:${job.repetition}`))
      .not.toEqual(zeroOrder.map((job) => `${job.candidateId}:${job.caseId}:${job.repetition}`));
    expect(effectiveBenchmarkSchedule(value)).toEqual({ mode: "random", seed: 12345 });
  });

  it("rejects a random schedule without a seed and defaults matrix schedules to interleaved", () => {
    const missingSeed = loaded({
      cases: ["c1"], repetitions: 1, candidates: ["a", "b"], schedule: { mode: "random" },
    });
    expect(() => planBenchmarkJobs(missingSeed)).toThrow("random schedule requires a seed");
    const defaulted = loaded({ cases: ["c1"], repetitions: 1, candidates: ["a", "b"] });
    expect(effectiveBenchmarkSchedule(defaulted)).toEqual({ mode: "interleaved" });
    expect(planBenchmarkJobs(defaulted).map((job) => job.candidateId)).toEqual(["a", "b"]);
    // A one-candidate matrix still carries candidate identity rather than collapsing to single-target.
    const single = loaded({ cases: ["c1"], repetitions: 1, candidates: ["only"] });
    const jobs = planBenchmarkJobs(single);
    expect(jobs).toEqual([{ index: 0, trialId: "000000", candidateId: "only", caseId: "c1", repetition: 0 }]);
    expect(scheduleOrder(jobs)).toEqual([{ trialId: "000000", candidateId: "only", caseId: "c1", repetition: 0 }]);
  });

  it("handles larger plans without dropping or duplicating the identity triple", () => {
    const cases = Array.from({ length: 7 }, (_, index) => `case-${index}`);
    const candidates = ["d", "b", "a", "c"];
    for (const mode of ["interleaved", "sequential"] as const) {
      const jobs = planBenchmarkJobs(loaded({ cases, repetitions: 3, candidates, schedule: { mode } }));
      expect(jobs).toHaveLength(cases.length * 3 * candidates.length);
      const keys = new Set(jobs.map((job) => `${job.candidateId}|${job.caseId}|${job.repetition}`));
      expect(keys.size).toBe(jobs.length);
      expect(new Set(jobs.map((job) => job.trialId)).size).toBe(jobs.length);
      for (const candidateId of candidates) {
        const own = jobs.filter((job) => job.candidateId === candidateId);
        expect(own).toHaveLength(cases.length * 3);
        expect(new Set(own.map((job) => `${job.caseId}|${job.repetition}`)).size).toBe(own.length);
      }
    }
  });
});
