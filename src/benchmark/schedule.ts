import type { BenchmarkScheduleConfig, BenchmarkScheduleMode, LoadedBenchmarkSuite } from "./types.ts";

/** One planned trial in scheduled execution order. */
export interface BenchmarkTrialJob {
  /** Position in the scheduled job order. */
  index: number;
  /** Zero-padded global trial id (`000000`...). */
  trialId: string;
  /** Undefined for a single-target run. */
  candidateId?: string;
  caseId: string;
  repetition: number;
}

export interface BenchmarkScheduleOrderEntry {
  trialId: string;
  candidateId?: string;
  caseId: string;
  repetition: number;
}

interface PendingTrial {
  candidateId?: string;
  caseId: string;
  repetition: number;
}

/** Effective schedule of a matrix suite; absent for a single-target suite. */
export function effectiveBenchmarkSchedule(
  loaded: Pick<LoadedBenchmarkSuite, "candidates" | "schedule">,
): BenchmarkScheduleConfig | undefined {
  if (loaded.candidates === undefined) return undefined;
  const mode = loaded.schedule?.mode ?? "interleaved";
  return { mode, ...(loaded.schedule?.seed !== undefined ? { seed: loaded.schedule.seed } : {}) };
}

function compareIds(left: { id: string }, right: { id: string }): number {
  return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
}

/** mulberry32 seeded uint32 generator (exact reference step sequence). */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return (t ^ (t >>> 14)) >>> 0;
  };
}

function scheduleMatrix(
  cases: LoadedBenchmarkSuite["cases"],
  repetitions: number,
  candidateIds: string[],
  mode: BenchmarkScheduleMode,
  seed: number | undefined,
): PendingTrial[] {
  const sequential: PendingTrial[] = [];
  for (const candidateId of candidateIds) {
    for (const item of cases) {
      for (let repetition = 0; repetition < repetitions; repetition++) {
        sequential.push({ candidateId, caseId: item.id, repetition });
      }
    }
  }
  if (mode === "sequential") return sequential;
  if (mode === "random") {
    if (seed === undefined) throw new Error("Benchmark random schedule requires a seed");
    const nextUint32 = mulberry32(seed);
    const base = [...sequential];
    for (let i = base.length - 1; i >= 1; i--) {
      const j = Math.floor(nextUint32() / 4294967296 * (i + 1));
      const swap = base[i]!;
      base[i] = base[j]!;
      base[j] = swap;
    }
    return base;
  }
  // interleaved: every block of C consecutive jobs covers all candidates and
  // rotates the first scheduled candidate across case/repetition slots.
  const slots = cases.length * repetitions;
  const interleaved: PendingTrial[] = [];
  for (let slot = 0; slot < slots; slot++) {
    const caseIndex = Math.floor(slot / repetitions);
    const repetition = slot % repetitions;
    for (let offset = 0; offset < candidateIds.length; offset++) {
      interleaved.push({
        candidateId: candidateIds[(slot + offset) % candidateIds.length]!,
        caseId: cases[caseIndex]!.id,
        repetition,
      });
    }
  }
  return interleaved;
}

/**
 * Plan every trial in deterministic execution order.
 *
 * Single-target jobs keep the existing dataset-order `case × repetition` order
 * without a `candidateId`. Matrix jobs sort candidates by id and apply the
 * suite's effective schedule (`interleaved` by default).
 */
export function planBenchmarkJobs(loaded: LoadedBenchmarkSuite): BenchmarkTrialJob[] {
  const repetitions = loaded.suite.run.repetitions;
  const cases = loaded.cases;
  let pending: PendingTrial[];
  if (loaded.candidates === undefined) {
    pending = [];
    for (const item of cases) {
      for (let repetition = 0; repetition < repetitions; repetition++) {
        pending.push({ caseId: item.id, repetition });
      }
    }
  } else {
    const candidates = [...loaded.candidates].sort(compareIds);
    const schedule = effectiveBenchmarkSchedule(loaded)!;
    pending = scheduleMatrix(
      cases,
      repetitions,
      candidates.map((candidate) => candidate.id),
      schedule.mode,
      schedule.seed,
    );
  }
  return pending.map((trial, index) => ({
    index,
    trialId: String(index).padStart(6, "0"),
    ...(trial.candidateId !== undefined ? { candidateId: trial.candidateId } : {}),
    caseId: trial.caseId,
    repetition: trial.repetition,
  }));
}

/** The full ordered plan as recorded in `plan.json.schedule.order`. */
export function scheduleOrder(jobs: readonly BenchmarkTrialJob[]): BenchmarkScheduleOrderEntry[] {
  return jobs.map((job) => ({
    trialId: job.trialId,
    ...(job.candidateId !== undefined ? { candidateId: job.candidateId } : {}),
    caseId: job.caseId,
    repetition: job.repetition,
  }));
}
