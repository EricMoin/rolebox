import { afterEach, describe, expect, it, vi } from "vitest";
import { access, chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { runBenchmark } from "../../src/benchmark/runner.ts";
import { BenchmarkStore, readBenchmarkRun } from "../../src/benchmark/store.ts";
import { loadBenchmarkSuite } from "../../src/benchmark/spec.ts";
import { scaffoldBenchmark } from "../../src/benchmark/scaffold.ts";
import { removeBenchmarkTree } from "../../src/benchmark/cleanup.ts";
import type { BenchmarkTrial, BenchmarkWorkerRequest, BenchmarkWorkerResult } from "../../src/benchmark/types.ts";

// Trial-scoped role materialization lives under a `rolebox-bench-trial-`
// temporary root while the shared run snapshot is materialized under the run
// directory. The mock can fail either scope on demand, so a failure is provably
// local to one trial scope or provably run-level.
const state = vi.hoisted(() => ({ failTrialRoles: false, failRunRoles: false }));

vi.mock("../../src/benchmark/snapshot.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/benchmark/snapshot.ts")>();
  return {
    ...actual,
    materializeBenchmarkRoles: async (...args: Parameters<typeof actual.materializeBenchmarkRoles>) => {
      const destination = args[1];
      if (state.failTrialRoles && destination.includes("rolebox-bench-trial-")) {
        throw new Error("simulated trial role materialization failure");
      }
      if (state.failRunRoles && !destination.includes("rolebox-bench-trial-")) {
        throw new Error("simulated run snapshot materialization failure");
      }
      return actual.materializeBenchmarkRoles(...args);
    },
  };
});

const roots: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  state.failTrialRoles = false;
  state.failRunRoles = false;
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function fixture(prompts: string[] = ["Answer yes", "Answer yes"]) {
  const root = await mkdtemp(join(tmpdir(), "bench-run-trial-errors-"));
  roots.push(root);
  const directory = await scaffoldBenchmark(join(root, "example"));
  await writeFile(join(directory, "cases.jsonl"),
    ["one", "two"].map((id, index) => JSON.stringify({
      id, prompt: prompts[index]!, assertions: [{ kind: "equals", value: "yes" }],
    })).join("\n"));
  const loaded = await loadBenchmarkSuite(directory);
  loaded.suite.run.repetitions = 1;
  loaded.suite.run.concurrency = 2;
  return { loaded, output: join(root, "runs") };
}

function completed(request: BenchmarkWorkerRequest): BenchmarkWorkerResult {
  return {
    protocolVersion: 2, status: "completed", output: "yes",
    turns: [{ index: 0, output: "yes", chars: 3, truncated: false }], stopReason: "turns_complete",
    usage: { inputTokens: null, outputTokens: null, costUsd: null, source: "unavailable" },
    durationMs: 1, terminationConfirmed: true,
    activation: { roleId: request.roleId, provider: request.provider, model: request.model, promptDigest: "a".repeat(64) },
  };
}

/** A scored task outcome: the worker drove one turn and stopped on its failure. */
function taskOutcome(
  request: BenchmarkWorkerRequest,
  status: "task_failure" | "task_timeout",
): BenchmarkWorkerResult {
  return {
    protocolVersion: 2, status, output: "no",
    turns: [{ index: 0, output: "no", chars: 2, truncated: false }], stopReason: "turn_failed",
    usage: { inputTokens: null, outputTokens: null, costUsd: null, source: "unavailable" },
    durationMs: 1, terminationConfirmed: true,
    activation: { roleId: request.roleId, provider: request.provider, model: request.model, promptDigest: "a".repeat(64) },
  };
}

describe("benchmark run trial-local infrastructure failures", () => {
  it("confines a temporary-directory failure to the planned trials", async () => {
    const { loaded, output } = await fixture();
    const missing = join(roots[0]!, "missing-tmp");
    const saved = { TMPDIR: process.env.TMPDIR, TMP: process.env.TMP, TEMP: process.env.TEMP };
    let invoked = false;
    try {
      process.env.TMPDIR = missing;
      process.env.TMP = missing;
      process.env.TEMP = missing;
      const result = await runBenchmark(loaded, {
        outputDirectory: output,
        execute: async (request) => { invoked = true; return completed(request); },
      });
      expect(invoked).toBe(false);
      expect(result.record.trials).toHaveLength(2);
      expect(result.record.trials.every(trial =>
        trial.result.status === "infra_error"
        && trial.result.terminationConfirmed === true
        && trial.result.stopReason === "not_started"
        && trial.grade.verdict === "unscored")).toBe(true);
      expect(new Set(result.record.trials.map(trial => trial.result.diagnostic)))
        .toEqual(new Set(["Trial workspace could not be created."]));
      // A local failure is never a task failure, a zero score or a leaked path.
      expect(result.record.trials.some(trial => trial.grade.verdict === "fail")).toBe(false);
      expect(JSON.stringify(result.record)).not.toContain("missing-tmp");
      expect(result.record.status).toBe("incomplete");
      await access(join(result.directory, "run.json"));
      expect(readBenchmarkRun(result.directory).status).toBe("incomplete");
    } finally {
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });

  it("confines one temporary-root failure to its own trial instead of aborting the run", async () => {
    const { loaded, output } = await fixture();
    let createdRoots = 0;
    let executeCalls = 0;
    let realRoot: string | undefined;
    const result = await runBenchmark(loaded, {
      outputDirectory: output,
      // First claimed job cannot even create its temporary root; the second one
      // must still run a real worker in a real temporary root. An implementation
      // that aborted on the first failure would cancel the second trial (or never
      // call `execute` at all), so this case separates "local" from "abort".
      createTrialRoot: async () => {
        createdRoots += 1;
        if (createdRoots === 1) throw new Error("private temporary root failure");
        realRoot = await mkdtemp(join(tmpdir(), "rolebox-bench-trial-"));
        // Register the real root so the hook still removes it if this test fails
        // before the runner's own cleanup.
        roots.push(realRoot);
        return realRoot;
      },
      execute: async (request) => { executeCalls += 1; return completed(request); },
    });
    expect(createdRoots).toBe(2);
    // The failed trial never reached the worker; the healthy sibling ran once.
    expect(executeCalls).toBe(1);
    const byId = new Map(result.record.trials.map(trial => [trial.id, trial]));
    expect([...byId.keys()]).toEqual(["000000", "000001"]);
    const failed = byId.get("000000")!;
    expect(failed.result).toMatchObject({
      status: "infra_error",
      terminationConfirmed: true,
      stopReason: "not_started",
      diagnostic: "Trial workspace could not be created.",
    });
    expect(failed.grade.verdict).toBe("unscored");
    const sibling = byId.get("000001")!;
    expect(sibling.result).toMatchObject({ status: "completed", terminationConfirmed: true });
    expect(sibling.grade.verdict).toBe("pass");
    // A local failure never cancels a sibling and never rejects the run.
    expect(result.record.trials.filter(trial => trial.result.status === "cancelled")).toHaveLength(0);
    expect(result.record.status).toBe("incomplete");
    await access(join(result.directory, "run.json"));
    expect(readBenchmarkRun(result.directory).status).toBe("incomplete");
    const persisted = await readFile(join(result.directory, "run.json"), "utf8");
    expect(JSON.parse(persisted).status).toBe("incomplete");
    expect(JSON.stringify(result.record)).not.toContain("private temporary root failure");
    expect(persisted).not.toContain("private temporary root failure");
    // The healthy trial's root is released; the failed trial never created one.
    await expect(access(realRoot!)).rejects.toThrow();
  });

  it("records a cleanup failure as a completed unscored trial without aborting the run", async () => {
    const { loaded, output } = await fixture();
    let executeCalls = 0;
    let removals = 0;
    const result = await runBenchmark(loaded, {
      outputDirectory: output,
      execute: async (request) => { executeCalls += 1; return completed(request); },
      // Only the first cleanup fails. The leaked root is registered so the
      // afterEach hook can remove it.
      removeTrialRoot: async (root) => {
        removals += 1;
        if (removals === 1) {
          roots.push(root);
          throw new Error("private cleanup diagnostic");
        }
        await rm(root, { recursive: true, force: true });
      },
    });
    // The sibling keeps running after the cleanup failure: both episodes execute
    // and both cleanup attempts happen.
    expect(executeCalls).toBe(2);
    expect(removals).toBe(2);
    expect(result.record.trials).toHaveLength(2);
    expect(result.record.trials.every(trial =>
      trial.result.status === "completed" && trial.result.terminationConfirmed === true)).toBe(true);
    const leaked = result.record.trials.find(trial => trial.grade.verdict === "unscored")!;
    // A leaked trial directory invalidates its own score but is never rewritten
    // into an infrastructure error or a run-level abort.
    expect(leaked.grade).toMatchObject({
      verdict: "unscored",
      terminationConfirmed: true,
      error: "Trial workspace cleanup failed.",
    });
    expect(leaked.result.diagnostic).toContain("Trial workspace cleanup failed.");
    const scored = result.record.trials.find(trial => trial !== leaked)!;
    expect(scored.grade.verdict).toBe("pass");
    expect(result.record.status).toBe("incomplete");
    await access(join(result.directory, "run.json"));
    expect(readBenchmarkRun(result.directory).status).toBe("incomplete");
    expect(JSON.stringify(result.record)).not.toContain("private cleanup diagnostic");
    expect(await readFile(join(result.directory, "run.json"), "utf8"))
      .not.toContain("private cleanup diagnostic");
  });

  it("cleans a completed trial whose workspace contains read-only directories and files", async () => {
    const { loaded, output } = await fixture();
    const workspaces: string[] = [];
    try {
      const result = await runBenchmark(loaded, {
        outputDirectory: output,
        execute: async (request) => {
          workspaces.push(request.workspace);
          await mkdir(join(request.workspace, "locked", "deep"), { recursive: true });
          await writeFile(join(request.workspace, "locked", "deep", "note.txt"), "locked");
          if (process.platform !== "win32") {
            await chmod(join(request.workspace, "locked", "deep", "note.txt"), 0o400);
            await chmod(join(request.workspace, "locked", "deep"), 0o500);
            await chmod(join(request.workspace, "locked"), 0o500);
          }
          return completed(request);
        },
      });
      expect(result.record.status).toBe("completed");
      expect(result.record.trials).toHaveLength(2);
      expect(result.record.trials.every(trial =>
        trial.result.status === "completed"
        && trial.result.terminationConfirmed === true
        && trial.grade.verdict === "pass")).toBe(true);
      expect(JSON.stringify(result.record)).not.toContain("Trial workspace cleanup failed.");
      for (const workspace of workspaces) await expect(access(workspace)).rejects.toThrow();
    } finally {
      for (const workspace of workspaces) {
        await removeBenchmarkTree(dirname(workspace), { maxDepth: 256 }).catch(() => {});
      }
    }
  });

  it("keeps a final reply on a completed trial when only trial cleanup fails", async () => {
    const { loaded, output } = await fixture();
    let removals = 0;
    const result = await runBenchmark(loaded, {
      outputDirectory: output,
      execute: async (request) => ({
        ...completed(request),
        finalReply: { output: "yes", chars: 3, truncated: false, source: "rolebox", turn: 2 },
      }),
      removeTrialRoot: async (root) => {
        removals += 1;
        if (removals === 1) {
          roots.push(root);
          throw new Error("private cleanup diagnostic");
        }
        await rm(root, { recursive: true, force: true });
      },
    });
    const leaked = result.record.trials.find(trial => trial.grade.verdict === "unscored")!;
    expect(leaked.result.status).toBe("completed");
    expect(leaked.result.finalReply).toEqual({ output: "yes", chars: 3, truncated: false, source: "rolebox", turn: 2 });
    expect(leaked.result.diagnostic).toContain("Trial workspace cleanup failed.");
    expect(leaked.grade).toMatchObject({ verdict: "unscored", error: "Trial workspace cleanup failed." });
    const sibling = result.record.trials.find(trial => trial !== leaked)!;
    expect(sibling.grade.verdict).toBe("pass");
  });

  it("strips a final reply from a non-completed result before recording", async () => {
    const { loaded, output } = await fixture();
    const result = await runBenchmark(loaded, {
      outputDirectory: output,
      execute: async (request) => ({
        ...taskOutcome(request, "task_failure"),
        finalReply: { output: "partial", chars: 7, truncated: false, source: "rolebox", turn: 2 },
      }),
    });
    expect(result.record.status).toBe("completed");
    for (const trial of result.record.trials) {
      expect(trial.result.status).toBe("task_failure");
      expect(trial.result.stopReason).toBe("turn_failed");
      expect(trial.result.finalReply).toBeUndefined();
      expect("finalReply" in trial.result).toBe(false);
      expect(trial.grade.verdict).toBe("fail");
    }
  });

  it("records a trial materialization failure while the shared run snapshot stays writable", async () => {
    state.failTrialRoles = true;
    const { loaded, output } = await fixture();
    let invoked = false;
    const result = await runBenchmark(loaded, {
      outputDirectory: output,
      execute: async (request) => { invoked = true; return completed(request); },
    });
    expect(invoked).toBe(false);
    expect(result.record.trials).toHaveLength(2);
    expect(result.record.trials.every(trial =>
      trial.result.status === "infra_error"
      && trial.result.terminationConfirmed === true
      && trial.grade.verdict === "unscored")).toBe(true);
    expect(new Set(result.record.trials.map(trial => trial.result.diagnostic)))
      .toEqual(new Set(["Trial workspace could not be prepared."]));
    expect(JSON.stringify(result.record)).not.toContain("simulated trial role materialization failure");
    expect(result.record.status).toBe("incomplete");
    // The run-scoped snapshot is written once and is not collateral damage of
    // the trial-scoped failure.
    await access(join(result.directory, "snapshot", "roles", "role", "role.yaml"));
    await access(join(result.directory, "plan.json"));
    await access(join(result.directory, "run.json"));
    expect(readBenchmarkRun(result.directory).status).toBe("incomplete");
  });

  it("records the planned denominator as cancelled and rejects when run-level setup fails", async () => {
    state.failRunRoles = true;
    const { loaded, output } = await fixture();
    let invoked = false;
    let directory = "";
    const running = runBenchmark(loaded, {
      outputDirectory: output,
      createStore: (path) => { directory = path; return new BenchmarkStore(path); },
      execute: async (request) => { invoked = true; return completed(request); },
    });
    await expect(running).rejects.toThrow("simulated run snapshot materialization failure");
    // No worker starts: the run scope was never materialized.
    expect(invoked).toBe(false);
    expect(directory).not.toBe("");
    // Every planned trial is still recorded, and the final snapshot is persisted
    // before the rejection propagates.
    const saved = readBenchmarkRun(directory);
    expect(saved.status).toBe("incomplete");
    expect(saved.trials.map(trial => trial.id)).toEqual(["000000", "000001"]);
    expect(saved.trials.every(trial =>
      trial.result.status === "cancelled"
      && trial.result.terminationConfirmed === true
      && trial.grade.verdict === "unscored")).toBe(true);
    await access(join(directory, "run.json"));
    // Setup stopped before the shared snapshot and plan were written.
    await expect(access(join(directory, "snapshot", "roles"))).rejects.toThrow();
    await expect(access(join(directory, "plan.json"))).rejects.toThrow();
    // The setup failure is reported as the rejection, never copied into the
    // persisted record.
    const persisted = await readFile(join(directory, "run.json"), "utf8");
    const snapshot = JSON.parse(persisted) as {
      status: string;
      trials: Array<{ result: { status: string } }>;
    };
    expect(snapshot.status).toBe("incomplete");
    expect(snapshot.trials).toHaveLength(2);
    expect(snapshot.trials.every(trial => trial.result.status === "cancelled")).toBe(true);
    expect(persisted).not.toContain("simulated run snapshot materialization failure");
    expect(JSON.stringify(saved)).not.toContain("simulated run snapshot materialization failure");
  });

  it("isolates an onTrial callback exception from records and scores", async () => {
    const { loaded, output } = await fixture();
    let executeCalls = 0;
    let observed = 0;
    const result = await runBenchmark(loaded, {
      outputDirectory: output,
      execute: async (request) => { executeCalls += 1; return completed(request); },
      onTrial: () => {
        observed += 1;
        if (observed === 1) throw new Error("private callback failure");
      },
    });
    expect(executeCalls).toBe(2);
    // The callback is invoked exactly once per recorded trial, including after
    // it throws.
    expect(observed).toBe(2);
    expect(result.record.trials).toHaveLength(2);
    expect(result.record.status).toBe("completed");
    expect(result.record.trials.every(trial => trial.grade.verdict === "pass")).toBe(true);
    expect(JSON.stringify(result.record)).not.toContain("private callback failure");
    const saved = JSON.parse(await readFile(join(result.directory, "run.json"), "utf8"));
    expect(saved.status).toBe("completed");
    expect(saved.trials.map((trial: BenchmarkTrial) => trial.id)).toEqual(["000000", "000001"]);
    expect(readBenchmarkRun(result.directory)).toEqual(result.record);
  });

  it("retains a trial in memory when a store write fails once and still settles", async () => {
    const { loaded, output } = await fixture();
    const original = BenchmarkStore.prototype.recordTrial;
    let writes = 0;
    vi.spyOn(BenchmarkStore.prototype, "recordTrial").mockImplementation(
      function (this: BenchmarkStore, runId: string, trial: BenchmarkTrial) {
        writes += 1;
        if (writes === 1) throw new Error("private store failure");
        original.call(this, runId, trial);
      },
    );
    const result = await runBenchmark(loaded, {
      outputDirectory: output,
      execute: async (request) => completed(request),
    });
    expect(result.record.trials).toHaveLength(2);
    // A degraded store write keeps the run incomplete even after the retry
    // converges SQLite with run.json.
    expect(result.record.status).toBe("incomplete");
    expect(writes).toBe(3);
    const saved = JSON.parse(await readFile(join(result.directory, "run.json"), "utf8"));
    expect(saved.trials.map((trial: BenchmarkTrial) => trial.id)).toEqual(["000000", "000001"]);
    expect(JSON.stringify(saved)).not.toContain("private store failure");
    expect(readBenchmarkRun(result.directory)).toEqual(result.record);
  });

  it("keeps every planned trial in run.json when the store stays degraded", async () => {
    const { loaded, output } = await fixture();
    const original = BenchmarkStore.prototype.recordTrial;
    let writes = 0;
    vi.spyOn(BenchmarkStore.prototype, "recordTrial").mockImplementation(
      function (this: BenchmarkStore, runId: string, trial: BenchmarkTrial) {
        writes += 1;
        // Let exactly one per-trial write through; the initial failure and the
        // finalize retry both fail, so the SQLite view stays incomplete.
        if (writes !== 2) throw new Error("private store failure");
        original.call(this, runId, trial);
      },
    );
    const result = await runBenchmark(loaded, {
      outputDirectory: output,
      execute: async (request) => completed(request),
    });
    expect(result.record.trials).toHaveLength(2);
    expect(result.record.status).toBe("incomplete");
    const saved = JSON.parse(await readFile(join(result.directory, "run.json"), "utf8"));
    expect(saved.trials.map((trial: BenchmarkTrial) => trial.id)).toEqual(["000000", "000001"]);
    const stored = readBenchmarkRun(result.directory);
    expect(stored.status).toBe("incomplete");
    // The authoritative SQLite view is allowed to lag run.json: the memory
    // record is the final snapshot, while the store keeps only what it wrote.
    expect(stored.trials).toHaveLength(1);
    const recordedIds = new Set(saved.trials.map((trial: BenchmarkTrial) => trial.id));
    expect(recordedIds.has(stored.trials[0]!.id)).toBe(true);
    expect([...recordedIds].filter(id => id !== stored.trials[0]!.id)).toHaveLength(1);
    expect(stored.trials[0]!.grade.verdict).toBe("pass");
  });
});

// Shape 3: the episode already produced a real task verdict, so a leaked trial
// directory must not rewrite that verdict into unscored evidence.
describe("benchmark run cleanup failures after an already scored episode", () => {
  for (const status of ["task_failure", "task_timeout"] as const) {
    it(`keeps a scored ${status} episode after its trial cleanup fails`, async () => {
      const { loaded, output } = await fixture();
      let removals = 0;
      const result = await runBenchmark(loaded, {
        outputDirectory: output,
        execute: async (request) => taskOutcome(request, status),
        // Both trial roots leak; each is registered so the afterEach hook can
        // remove it once the assertions are done.
        removeTrialRoot: async (root) => {
          removals += 1;
          roots.push(root);
          throw new Error("private cleanup diagnostic");
        },
      });
      expect(removals).toBe(2);
      expect(result.record.trials).toHaveLength(2);
      for (const trial of result.record.trials) {
        // The real task outcome survives the cleanup failure untouched.
        expect(trial.result.status).toBe(status);
        expect(trial.result.terminationConfirmed).toBe(true);
        expect(trial.result.stopReason).toBe("turn_failed");
        expect(trial.grade.verdict).toBe("fail");
        // A fail grade may not be downgraded to unscored with a cleanup error.
        expect(trial.grade.error).toBeUndefined();
        expect(trial.result.diagnostic).toContain("Trial workspace cleanup failed.");
      }
      // Every planned trial is still scored and termination is confirmed, so the
      // run completes and exits 1 for real task failures.
      expect(result.record.status).toBe("completed");
      expect(result.record.trials.some(trial => trial.grade.verdict === "unscored")).toBe(false);
      expect(result.record.trials.some(trial =>
        trial.result.status === "infra_error" || trial.result.status === "cancelled")).toBe(false);
      const persisted = JSON.parse(await readFile(join(result.directory, "run.json"), "utf8")) as {
        status: string;
        trials: Array<{ grade: { verdict: string } }>;
      };
      expect(persisted.status).toBe("completed");
      expect(persisted.trials.map(trial => trial.grade.verdict)).toEqual(["fail", "fail"]);
      expect(readBenchmarkRun(result.directory).status).toBe("completed");
      expect(readBenchmarkRun(result.directory)).toEqual(result.record);
      expect(JSON.stringify(result.record)).not.toContain("private cleanup diagnostic");
    });
  }

  it("keeps a scored task failure while downgrading a completed episode in the same run", async () => {
    const { loaded, output } = await fixture(["Fail the task", "Answer yes"]);
    const result = await runBenchmark(loaded, {
      outputDirectory: output,
      execute: async (request) => request.turns[0] === "Fail the task"
        ? taskOutcome(request, "task_failure")
        : completed(request),
      removeTrialRoot: async (root) => {
        roots.push(root);
        throw new Error("private cleanup diagnostic");
      },
    });
    expect(result.record.trials).toHaveLength(2);
    const failed = result.record.trials.find(trial => trial.caseId === "one")!;
    expect(failed.result.status).toBe("task_failure");
    expect(failed.result.terminationConfirmed).toBe(true);
    expect(failed.grade).toMatchObject({ verdict: "fail" });
    expect(failed.grade.error).toBeUndefined();
    expect(failed.result.diagnostic).toContain("Trial workspace cleanup failed.");

    const downgraded = result.record.trials.find(trial => trial.caseId === "two")!;
    expect(downgraded.result.status).toBe("completed");
    expect(downgraded.grade).toMatchObject({
      verdict: "unscored",
      error: "Trial workspace cleanup failed.",
    });

    // The completed episode invalidates the run; the scored task failure does not
    // keep it alive as a completed run.
    expect(result.record.status).toBe("incomplete");
    expect(result.record.trials.map(trial => trial.grade.verdict).sort()).toEqual(["fail", "unscored"]);
    expect(readBenchmarkRun(result.directory).status).toBe("incomplete");
    expect(JSON.stringify(result.record)).not.toContain("private cleanup diagnostic");
  });
});
