import { afterEach, describe, expect, it } from "vitest";
import { appendFile, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dump, load } from "js-yaml";
import { scaffoldBenchmark } from "../../src/benchmark/scaffold.ts";
import { snapshotBenchmarkRoles, snapshotBenchmarkTargetRoles } from "../../src/benchmark/snapshot.ts";
import { benchmarkSuiteTargets, loadBenchmarkSuite } from "../../src/benchmark/spec.ts";
import { BenchmarkBaselineStore } from "../../src/benchmark/baseline.ts";
import { watchBenchmark, type BenchmarkWatchOptions, type BenchmarkWatchResult } from "../../src/benchmark/watch.ts";
import type { BenchmarkComparison, BenchmarkMatrixComparison } from "../../src/benchmark/compare.ts";
import type { BenchmarkRunRecord, BenchmarkSuite, LoadedBenchmarkSuite } from "../../src/benchmark/types.ts";
import { presetDeclaration } from "./fixtures/presets.ts";

const roots: string[] = [];
const controllers: AbortController[] = [];
const watches: Promise<void>[] = [];
const releases: Array<() => void> = [];
afterEach(async () => {
  for (const controller of controllers.splice(0)) controller.abort();
  for (const release of releases.splice(0)) release();
  await Promise.allSettled(watches.splice(0));
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

const sleep = (milliseconds: number): Promise<void> => new Promise(resolve => setTimeout(resolve, milliseconds));
async function until(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 3_000;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error("Watch observation timed out");
    await sleep(5);
  }
}

async function fixture(template: "response" | "code-fix" | "full-chain" = "response") {
  const root = await mkdtemp(join(tmpdir(), "rolebox-benchmark-watch-"));
  roots.push(root);
  const directory = await scaffoldBenchmark(join(root, "suite"), template);
  const controller = new AbortController();
  controllers.push(controller);
  return {
    root, directory, role: join(directory, "role", "role.yaml"),
    judgeRole: join(directory, "roles", "judge", "role.yaml"),
    outputDirectory: join(root, "results"), controller,
  };
}

async function resultFor(loaded: LoadedBenchmarkSuite, index: number): Promise<{ record: BenchmarkRunRecord; directory: string }> {
  const snapshot = await snapshotBenchmarkRoles(loaded.roleDirectory, loaded.roleDirectories.slice(1));
  const roles = snapshot.roles.map(role => ({ id: role.roleId, digest: role.digest }));
  const targetPreset = loaded.presetSelection?.target === undefined
    ? undefined
    : loaded.presets?.find(preset => preset.id === loaded.presetSelection!.target);
  const judgePresets = loaded.judge?.presets ?? [];
  return {
    directory: `run-${index}`,
    record: {
      schemaVersion: 2, id: `run-${index}`, suiteId: loaded.suite.id, suiteDigest: loaded.digest,
      primaryRoleId: snapshot.primary, roles, roleDigest: snapshot.digest,
      startedAt: "2026-10-22T00:00:00.000Z", completedAt: "2026-10-22T00:00:01.000Z", status: "completed", isolation: "trusted-process",
      plannedTrials: loaded.cases.length, caseIds: loaded.cases.map(item => item.id), repetitions: 1,
      ...(targetPreset ? { targetPreset: { id: targetPreset.id, source: targetPreset.source, digest: targetPreset.digest } } : {}),
      ...(loaded.judge ? {
        judge: {
          provider: loaded.judge.provider, model: loaded.judge.model, timeoutMs: loaded.judge.timeoutMs,
          ...(loaded.judge.roles.length > 0
            ? { role: loaded.judge.role ?? null, roles: loaded.judge.roles.map(role => ({ id: role.id, digest: role.digest })) }
            : {}),
          ...(judgePresets.length > 0
            ? {
              preset: loaded.judge.preset ?? null,
              presets: judgePresets.map(preset => ({ id: preset.id, source: preset.source, digest: preset.digest })),
            }
            : {}),
        },
      } : {}),
      trials: loaded.cases.map((item, index) => ({
        id: String(index), caseId: item.id, repetition: 0,
        grade: { verdict: "pass", assertions: [{ kind: "equals", passed: true }] },
        result: { protocolVersion: 2, status: "completed", output: "READY",
          turns: [{ index: 0, output: "READY", chars: 5, truncated: false }], stopReason: "turns_complete",
          terminationConfirmed: true, durationMs: 1,
          runtime: { dshVersion: "1.0.0", roleboxVersion: "1.0.0" },
          usage: { inputTokens: null, outputTokens: null, costUsd: null, source: "unavailable" },
          activation: { roleId: snapshot.primary, provider: loaded.suite.target!.provider, model: loaded.suite.target!.model, promptDigest: "a".repeat(64) } },
      })),
    },
  };
}

function start(directory: string, options: BenchmarkWatchOptions): Promise<void> {
  const watching = watchBenchmark(directory, { pollIntervalMs: 10, debounceMs: 30, ...options });
  watches.push(watching);
  void watching.catch(() => undefined);
  return watching;
}

describe("benchmark watch", () => {
  it("reruns fixture and check revisions and refuses deltas against their previous conditions", async () => {
    const target = await fixture("code-fix");
    const baseline = (await resultFor(await loadBenchmarkSuite(target.directory), 0)).record;
    const completed: BenchmarkWatchResult[] = [];
    let calls = 0;
    start(target.directory, { outputDirectory: target.outputDirectory, signal: target.controller.signal,
      baseline, run: async loaded => resultFor(loaded, ++calls), onRun: result => completed.push(result) });
    await until(() => completed.length === 1);
    expect((completed[0]!.comparison as BenchmarkComparison | undefined)?.successRateDelta).toBe(0);
    await appendFile(join(target.directory, "fixtures", "sum", "src", "sum.mjs"), "\n// Revised fixture\n");
    await until(() => completed.length === 2);
    await appendFile(join(target.directory, "checks", "sum", "check.mjs"), "\n// Revised checks\n");
    await until(() => completed.length === 3);
    expect(new Set(completed.map(result => result.record.suiteDigest)).size).toBe(3);
    for (const result of completed.slice(1)) {
      expect(result.current).toBe(true);
      expect(result.comparison?.compatibility.status).toBe("incompatible");
      expect((result.comparison as BenchmarkComparison | undefined)?.successRateDelta).toBeNull();
    }
  });
  it("runs initially and does not rerun unchanged content or formatting-only suite saves", async () => {
    const target = await fixture();
    const completed: BenchmarkWatchResult[] = [];
    let calls = 0;
    start(target.directory, { outputDirectory: target.outputDirectory, signal: target.controller.signal,
      run: async loaded => resultFor(loaded, ++calls), onRun: value => completed.push(value) });
    await until(() => completed.length === 1);
    expect(completed[0]!.current).toBe(true);
    await writeFile(target.role, await readFile(target.role, "utf8"));
    await appendFile(join(target.directory, "suite.yaml"), "\n# Formatting-only save\n");
    await sleep(100);
    expect(calls).toBe(1);
  });

  it("debounces saves, cancels a superseded revision and waits for its cleanup", async () => {
    const target = await fixture();
    const baseline = (await resultFor(await loadBenchmarkSuite(target.directory), 0)).record;
    const completed: BenchmarkWatchResult[] = [];
    let calls = 0;
    let active = 0;
    let maximumActive = 0;
    let cancelled = false;
    let cleanupFinished = false;
    let captured = false;
    let release!: () => void;
    const cleanup = new Promise<void>(resolve => { release = resolve; });
    releases.push(() => release());
    start(target.directory, { outputDirectory: target.outputDirectory, signal: target.controller.signal, baseline,
      run: async (loaded, options) => {
        const index = ++calls;
        active++;
        maximumActive = Math.max(maximumActive, active);
        const result = await resultFor(loaded, index);
        if (index === 1) {
          captured = true;
          await new Promise<void>(resolve => {
            const abort = (): void => { cancelled = true; resolve(); };
            options.signal?.addEventListener("abort", abort, { once: true });
            if (options.signal?.aborted) abort();
          });
          await cleanup;
          cleanupFinished = true;
        } else expect(cleanupFinished).toBe(true);
        active--;
        return result;
      }, onRun: value => completed.push(value) });
    await until(() => captured);
    await appendFile(target.role, "\n# Revision two\n");
    await until(() => cancelled);
    await appendFile(target.role, "\n# Revision three\n");
    await sleep(80);
    expect(calls).toBe(1);
    release();
    await until(() => completed.length === 2);
    expect(calls).toBe(2);
    expect(maximumActive).toBe(1);
    expect(completed.map(value => value.current)).toEqual([false, true]);
    expect(completed[0]!.comparison).toBeUndefined();
    expect((completed[1]!.comparison as BenchmarkComparison | undefined)?.successRateDelta).toBe(0);
    expect(completed[0]!.record.roleDigest).not.toBe(completed[1]!.record.roleDigest);
  });

  it("pins the captured baseline across caller mutations and explicit name updates", async () => {
    const target = await fixture();
    const catalog = new BenchmarkBaselineStore(join(target.root, "baselines"));
    try {
      const original = (await resultFor(await loadBenchmarkSuite(target.directory), 0)).record;
      catalog.set("main", original);
      const pinned = catalog.get("main");
      const completed: BenchmarkWatchResult[] = [];
      let calls = 0;
      start(target.directory, { outputDirectory: target.outputDirectory, signal: target.controller.signal,
        baseline: pinned.record, run: async loaded => resultFor(loaded, ++calls), onRun: value => completed.push(value) });
      await until(() => completed.length === 1);
      pinned.record.id = "mutated-caller";
      const replacement = structuredClone(original);
      replacement.id = "new-baseline";
      catalog.set("main", replacement);
      await appendFile(target.role, "\n# New role version\n");
      await until(() => completed.length === 2);
      expect(catalog.get("main").record.id).toBe("new-baseline");
      expect(completed.map(result => result.comparison?.baseline.runId)).toEqual(["run-0", "run-0"]);
      expect(completed.map(result => result.comparison?.baseline.recordDigest)).toEqual([pinned.recordDigest, pinned.recordDigest]);
      expect((completed[1]!.comparison as BenchmarkComparison | undefined)?.successRateDelta).toBe(0);
    } finally { catalog.close(); }
  });

  it("pauses for invalid configuration and resumes after a valid save", async () => {
    const target = await fixture();
    const config = join(target.directory, "suite.yaml");
    const valid = await readFile(config, "utf8");
    await writeFile(config, "schemaVersion: [\n");
    const diagnostics: string[] = [];
    let calls = 0;
    const completed: BenchmarkWatchResult[] = [];
    start(target.directory, { outputDirectory: target.outputDirectory, signal: target.controller.signal,
      onDiagnostic: message => diagnostics.push(message), run: async loaded => resultFor(loaded, ++calls), onRun: value => completed.push(value) });
    await until(() => diagnostics.length === 1);
    await sleep(50);
    expect(calls).toBe(0);
    expect(diagnostics).toHaveLength(1);
    await writeFile(config, valid);
    await until(() => completed.length === 1);
    expect(completed[0]!.current).toBe(true);
  });

  it("cancels an active revision when a save is invalid and reruns the repaired revision", async () => {
    const target = await fixture();
    const config = join(target.directory, "suite.yaml");
    const valid = await readFile(config, "utf8");
    const completed: BenchmarkWatchResult[] = [];
    let calls = 0;
    let cancelled = false;
    let captured = false;
    start(target.directory, { outputDirectory: target.outputDirectory, signal: target.controller.signal,
      run: async (loaded, options) => {
        const index = ++calls;
        const result = await resultFor(loaded, index);
        if (index === 1) {
          captured = true;
          await new Promise<void>(resolve => {
            const abort = (): void => { cancelled = true; resolve(); };
            options.signal?.addEventListener("abort", abort, { once: true });
            if (options.signal?.aborted) abort();
          });
        }
        return result;
      }, onRun: value => completed.push(value) });
    await until(() => captured);
    await writeFile(config, "schemaVersion: [\n");
    await until(() => cancelled && completed.length === 1);
    expect(completed[0]!.current).toBe(false);
    await writeFile(config, valid);
    await until(() => completed.length === 2);
    expect(completed[1]!.current).toBe(true);
  });

  it("awaits cleanup on shutdown and never starts another revision", async () => {
    const target = await fixture();
    let started = false;
    let stopped = false;
    let settled = false;
    let release!: () => void;
    const cleanup = new Promise<void>(resolve => { release = resolve; });
    releases.push(() => release());
    const completed: BenchmarkWatchResult[] = [];
    const watching = start(target.directory, { outputDirectory: target.outputDirectory, signal: target.controller.signal,
      run: async (loaded, options) => {
        const result = await resultFor(loaded, 1);
        started = true;
        await new Promise<void>(resolve => { options.signal?.addEventListener("abort", () => { stopped = true; resolve(); }, { once: true }); });
        await cleanup;
        return result;
      }, onRun: value => completed.push(value) });
    void watching.then(() => { settled = true; });
    await until(() => started);
    target.controller.abort();
    await until(() => stopped);
    await sleep(40);
    expect(settled).toBe(false);
    release();
    await watching;
    expect(completed.map(value => value.current)).toEqual([false]);
  });

  it("allows a new revision after a returned infrastructure result, without retrying unchanged input", async () => {
    const target = await fixture();
    let calls = 0;
    const completed: BenchmarkWatchResult[] = [];
    start(target.directory, { outputDirectory: target.outputDirectory, signal: target.controller.signal,
      run: async loaded => {
        const result = await resultFor(loaded, ++calls);
        if (calls === 1) {
          result.record.status = "incomplete";
          for (const trial of result.record.trials) {
            trial.result = { ...trial.result, status: "infra_error", turns: [], output: "", stopReason: "not_started" };
            trial.grade = { verdict: "unscored", assertions: [] };
          }
        }
        return result;
      }, onRun: value => completed.push(value) });
    await until(() => completed.length === 1);
    await sleep(60);
    expect(calls).toBe(1);
    await appendFile(target.role, "\n# Revised role\n");
    await until(() => completed.length === 2);
    expect(completed[1]!.current).toBe(true);
  });

  it("waits for a burst of saves to stabilize before launching its next revision", async () => {
    const target = await fixture();
    let calls = 0;
    const completed: BenchmarkWatchResult[] = [];
    start(target.directory, { outputDirectory: target.outputDirectory, signal: target.controller.signal, debounceMs: 100,
      run: async loaded => resultFor(loaded, ++calls), onRun: value => completed.push(value) });
    await until(() => completed.length === 1);
    await appendFile(target.role, "\n# Save one\n");
    await sleep(30);
    await appendFile(target.role, "\n# Save two\n");
    await sleep(60);
    expect(calls).toBe(1);
    await until(() => completed.length === 2);
    await sleep(100);
    expect(calls).toBe(2);
    expect(completed[1]!.current).toBe(true);
  });

  it("marks a probe-to-run snapshot mismatch stale and evaluates the stable revision again", async () => {
    const target = await fixture();
    let calls = 0;
    const completed: BenchmarkWatchResult[] = [];
    start(target.directory, { outputDirectory: target.outputDirectory, signal: target.controller.signal,
      run: async loaded => {
        const result = await resultFor(loaded, ++calls);
        if (calls === 1) result.record.roleDigest = "0".repeat(64);
        return result;
      }, onRun: value => completed.push(value) });
    await until(() => completed.length === 2);
    expect(completed.map(value => value.current)).toEqual([false, true]);
    expect(calls).toBe(2);
  });

  it("stops after unconfirmed termination or a thrown run rather than overlapping unknown workers", async () => {
    for (const mode of ["unconfirmed", "grader", "throws"] as const) {
      const target = await fixture();
      let calls = 0;
      const watching = start(target.directory, { outputDirectory: target.outputDirectory, signal: target.controller.signal,
        run: async loaded => {
          calls++;
          if (mode === "throws") throw new Error("private diagnostic");
          const result = await resultFor(loaded, calls);
          if (mode === "grader") result.record.trials[0]!.grade = { verdict: "unscored", assertions: [], error: "Grader cleanup unknown", terminationConfirmed: false };
          else result.record.trials[0]!.result.terminationConfirmed = false;
          return result;
        } });
      await expect(watching).rejects.toThrow(mode === "throws" ? "cleanup could not be verified" : "termination could not be confirmed");
      expect(calls).toBe(1);
    }
  });

  it("rejects a result location inside the watched role even through a symlink", async () => {
    const target = await fixture();
    const link = join(target.root, "role-link");
    await symlink(join(target.directory, "role"), link);
    const diagnostics: string[] = [];
    let calls = 0;
    start(target.directory, { outputDirectory: join(link, "results"), signal: target.controller.signal,
      run: async loaded => resultFor(loaded, ++calls), onDiagnostic: message => diagnostics.push(message) });
    await until(() => diagnostics.length > 0);
    expect(diagnostics[0]).toContain("outside role directories");
    expect(calls).toBe(0);
  });

  it("does no work when already aborted and validates timing options", async () => {
    const target = await fixture();
    target.controller.abort();
    let called = false;
    await watchBenchmark(target.directory, { outputDirectory: target.outputDirectory, signal: target.controller.signal,
      run: async loaded => { called = true; return resultFor(loaded, 1); } });
    expect(called).toBe(false);
    await expect(watchBenchmark(target.directory, { outputDirectory: target.outputDirectory, pollIntervalMs: Number.NaN })).rejects.toThrow("intervals");
  });

  it("reruns when only a judge role revision changes", async () => {
    const target = await fixture("full-chain");
    const completed: BenchmarkWatchResult[] = [];
    let calls = 0;
    start(target.directory, { outputDirectory: target.outputDirectory, signal: target.controller.signal,
      run: async loaded => resultFor(loaded, ++calls), onRun: value => completed.push(value) });
    await until(() => completed.length === 1);
    expect(completed[0]!.current).toBe(true);
    const before = completed[0]!.record;
    await appendFile(target.judgeRole, "\n# Revised judge role\n");
    await until(() => completed.length === 2);
    expect(completed[1]!.current).toBe(true);
    // Judge role contents are per-role digests: the suite digest (which keys
    // only role ids) stays identical while the judge role digest changes.
    expect(completed[1]!.record.suiteDigest).toBe(before.suiteDigest);
    expect(completed[1]!.record.judge?.roles).not.toEqual(before.judge?.roles);
    expect(calls).toBe(2);
  });

  it("rejects a result location inside a judge role directory", async () => {
    const target = await fixture("full-chain");
    const diagnostics: string[] = [];
    start(target.directory, { outputDirectory: join(target.directory, "roles", "judge", "results"),
      signal: target.controller.signal, run: async loaded => resultFor(loaded, 1),
      onDiagnostic: message => diagnostics.push(message) });
    await until(() => diagnostics.length > 0);
    expect(diagnostics[0]).toContain("outside role directories");
  });
});

describe("benchmark watch agent presets", () => {
  async function withPreset(directory: string): Promise<string> {
    const suitePath = join(directory, "suite.yaml");
    const suite = load(await readFile(suitePath, "utf8")) as BenchmarkSuite;
    await mkdir(join(directory, "presets"), { recursive: true });
    const declaration = join(directory, "presets", "focused.patch.yml");
    await writeFile(declaration, presetDeclaration());
    suite.presets = { local: [{ file: "./presets/focused.patch.yml" }] };
    suite.target = { ...suite.target!, preset: "focused" };
    await writeFile(suitePath, dump(suite));
    return declaration;
  }

  it("reruns when only a selected suite-local preset revision changes", async () => {
    const target = await fixture();
    const declaration = await withPreset(target.directory);
    const completed: BenchmarkWatchResult[] = [];
    let calls = 0;
    start(target.directory, { outputDirectory: target.outputDirectory, signal: target.controller.signal,
      run: async loaded => resultFor(loaded, ++calls), onRun: value => completed.push(value) });
    await until(() => completed.length === 1);
    expect(completed[0]!.current).toBe(true);
    const before = completed[0]!.record;
    expect(before.targetPreset).toMatchObject({ id: "focused", source: "suite" });

    await writeFile(declaration, presetDeclaration({ plugins: [{ name: "@deepseek-ai/dsh-tool-fs", config: { changed: true } }] }));
    await until(() => completed.length === 2);
    expect(completed[1]!.current).toBe(true);
    // Preset content is part of the suite digest, so a revision is a new
    // condition rather than a comparable rerun.
    expect(completed[1]!.record.suiteDigest).not.toBe(before.suiteDigest);
    expect(completed[1]!.record.targetPreset!.digest).not.toBe(before.targetPreset!.digest);
    expect(calls).toBe(2);
  });

  it("reruns when only an explicitly configured installed preset declaration changes", async () => {
    const target = await fixture();
    const suitePath = join(target.directory, "suite.yaml");
    const suite = load(await readFile(suitePath, "utf8")) as BenchmarkSuite;
    await mkdir(join(target.directory, "install"), { recursive: true });
    const declaration = join(target.directory, "install", "standard.patch.yml");
    await writeFile(declaration, presetDeclaration({ rowId: "preset-standard" }));
    suite.presets = { installed: [{ declaration: "./install/standard.patch.yml" }] };
    suite.target = { ...suite.target!, preset: "focused" };
    await writeFile(suitePath, dump(suite));
    const completed: BenchmarkWatchResult[] = [];
    let calls = 0;
    start(target.directory, { outputDirectory: target.outputDirectory, signal: target.controller.signal,
      run: async loaded => resultFor(loaded, ++calls), onRun: value => completed.push(value) });
    await until(() => completed.length === 1);
    const before = completed[0]!.record;
    expect(before.targetPreset).toMatchObject({ id: "focused", source: "installed" });

    await writeFile(declaration, presetDeclaration({
      rowId: "preset-standard", plugins: [{ name: "@deepseek-ai/dsh-tool-fs", config: { changed: true } }],
    }));
    await until(() => completed.length === 2);
    expect(completed[1]!.current).toBe(true);
    expect(completed[1]!.record.suiteDigest).not.toBe(before.suiteDigest);
    expect(calls).toBe(2);
  });

  it("pauses on an invalid or missing preset declaration and resumes after repair", async () => {
    const target = await fixture();
    const declaration = await withPreset(target.directory);
    const valid = await readFile(declaration, "utf8");
    await writeFile(declaration, "schema: [\n");
    const diagnostics: string[] = [];
    let calls = 0;
    const completed: BenchmarkWatchResult[] = [];
    start(target.directory, { outputDirectory: target.outputDirectory, signal: target.controller.signal,
      onDiagnostic: message => diagnostics.push(message),
      run: async loaded => resultFor(loaded, ++calls), onRun: value => completed.push(value) });
    await until(() => diagnostics.length === 1);
    await sleep(50);
    expect(calls).toBe(0);
    expect(diagnostics[0]).toContain("not a valid dsh loader declaration");

    await writeFile(declaration, valid);
    await until(() => completed.length === 1);
    expect(calls).toBe(1);

    await rm(declaration);
    await until(() => diagnostics.length === 2);
    expect(diagnostics[1]).toContain("must be an existing file inside the suite directory");
    // Restoring the *same* content is the already-attempted revision; a
    // repaired revision with new content must run again.
    await writeFile(declaration, valid);
    await sleep(100);
    expect(calls).toBe(1);
    await writeFile(declaration, presetDeclaration({ plugins: [{ name: "@deepseek-ai/dsh-tool-fs", config: { repaired: true } }] }));
    await until(() => completed.length === 2);
    expect(completed[1]!.current).toBe(true);
    expect(completed[1]!.record.suiteDigest).not.toBe(completed[0]!.record.suiteDigest);
    expect(calls).toBe(2);
  }, 20_000);
});

describe("benchmark watch interaction responder", () => {
  async function withSimulatorRole(directory: string): Promise<string> {
    const suitePath = join(directory, "suite.yaml");
    const suite = load(await readFile(suitePath, "utf8")) as BenchmarkSuite;
    await mkdir(join(directory, "roles", "sim-user"), { recursive: true });
    await writeFile(join(directory, "roles", "sim-user", "role.yaml"), [
      "name: sim-user", "description: Independent simulated user",
      "prompt: You are an independent simulated end user.", "model: example-provider/model-name", "",
    ].join("\n"));
    suite.interaction = {
      responder: "simulator",
      simulator: {
        provider: "example-provider", model: "model-name", plugins: [{ module: "example-plugin", config: {} }],
        env: [], timeoutMs: 20_000, role: "./roles/sim-user",
      },
    };
    await writeFile(suitePath, dump(suite));
    return join(directory, "roles", "sim-user", "role.yaml");
  }

  function withSimulatorEvidence(result: Awaited<ReturnType<typeof resultFor>>): void {
    const record = result.record;
    const role = record.interaction?.simulator?.role;
    if (!role) return;
    const counts = { answered: 1, aborted: 0, timedOut: 0, cancelled: 0, unmatched: 0, invalid: 0, infraError: 0 };
    for (const trial of record.trials) {
      trial.result.interactions = {
        responder: "simulator",
        asks: [{
          sequence: 1, questionIds: ["confirm"],
          questions: [{ id: "confirm", header: null, question: "Overwrite?", multiSelect: false, options: ["yes"], truncated: false }],
          ruleIds: [], responder: "simulator", outcome: "answered",
          answers: [{ id: "confirm", selected: ["yes"] }], durationMs: 1,
          simulator: {
            roleId: role.id, presetId: null, roleVerified: true, presetVerified: false,
            inputTruncated: false, terminationConfirmed: true,
            activation: { roleId: role.id, provider: "example-provider", model: "model-name", promptDigest: "a".repeat(64) },
          },
        }],
        droppedAsks: 0,
        counts,
      };
    }
  }

  it("reruns when only the simulator role revision changes without changing the suite digest", async () => {
    const target = await fixture();
    const roleFile = await withSimulatorRole(target.directory);
    const loadedAtStart = await loadBenchmarkSuite(target.directory);
    const completed: BenchmarkWatchResult[] = [];
    let calls = 0;
    start(target.directory, { outputDirectory: target.outputDirectory, signal: target.controller.signal,
      run: async loaded => {
        const result = await resultFor(loaded, ++calls);
        const role = loaded.interaction?.simulator?.role;
        result.record.interaction = {
          responder: "simulator", scriptDigest: null,
          simulator: {
            provider: "example-provider", model: "model-name", timeoutMs: 20_000,
            role: { id: role!.id, digest: role!.digest }, preset: null,
          },
        };
        withSimulatorEvidence(result);
        return result;
      }, onRun: value => completed.push(value) });
    await until(() => completed.length === 1);
    expect(completed[0]!.current).toBe(true);
    const before = completed[0]!.record;
    expect(before.interaction?.simulator?.role?.digest).toBe(loadedAtStart.interaction?.simulator?.role?.digest);
    await appendFile(roleFile, "\n# Revised simulated user\n");
    await until(() => completed.length === 2);
    expect(completed[1]!.current).toBe(true);
    // The suite condition keys only the simulator role id; its revision is a
    // role digest, exactly like judge roles.
    expect(completed[1]!.record.suiteDigest).toBe(before.suiteDigest);
    expect(completed[1]!.record.interaction?.simulator?.role?.digest)
      .not.toBe(before.interaction?.simulator?.role?.digest);
    expect(calls).toBe(2);
  });
});


describe("benchmark watch matrix runs", () => {
  async function matrixSuite(options: {
    candidates?: Array<{ id: string; role: string; teammates?: string[] }>;
    schedule?: { mode: "interleaved" | "sequential" | "random"; seed?: number };
    preset?: boolean;
  } = {}) {
    const root = await mkdtemp(join(tmpdir(), "rolebox-benchmark-watch-matrix-"));
    roots.push(root);
    const directory = join(root, "suite");
    const controller = new AbortController();
    controllers.push(controller);
    await mkdir(join(directory, "roles"), { recursive: true });
    for (const name of ["alpha", "beta", "old-alpha", "old-beta"]) {
      const role = join(directory, "roles", name);
      await mkdir(role, { recursive: true });
      await writeFile(join(role, "role.yaml"), `name: ${name}\ndescription: Fixture ${name}.\nprompt: You are the ${name} role.\n`);
    }
    const candidates = options.candidates ?? [
      { id: "alpha", role: "./roles/alpha" },
      { id: "beta", role: "./roles/beta" },
    ];
    const suite: Record<string, unknown> = {
      schemaVersion: 2,
      id: "matrix-watch",
      candidates: candidates.map((candidate) => ({
        id: candidate.id,
        role: candidate.role,
        teammates: candidate.teammates ?? [],
        provider: "example-provider",
        model: "model-name",
        ...(options.preset ? { preset: "focused" } : {}),
      })),
      ...(options.preset ? {
        presets: { local: [{ file: "./presets/focused.patch.yml" }] },
      } : {}),
      ...(options.schedule !== undefined ? { schedule: options.schedule } : {}),
      host: { plugins: [], env: [] },
      dataset: "cases.jsonl",
      run: { repetitions: 1, concurrency: 1, timeoutMs: 120_000 },
    };
    if (options.preset) {
      await mkdir(join(directory, "presets"), { recursive: true });
      await writeFile(join(directory, "presets", "focused.patch.yml"), presetDeclaration());
    }
    await writeFile(join(directory, "suite.yaml"), dump(suite));
    await writeFile(join(directory, "cases.jsonl"), `${JSON.stringify({
      id: "case", prompt: "Say hello", assertions: [{ kind: "equals", value: "READY" }],
    })}\n`);
    return { root, directory, controller, outputDirectory: join(root, "results") };
  }

  async function matrixResultFor(loaded: LoadedBenchmarkSuite, index: number): Promise<{ record: BenchmarkRunRecord; directory: string }> {
    const targets = benchmarkSuiteTargets(loaded);
    const snapshot = await snapshotBenchmarkTargetRoles(targets.map((target) => ({
      primaryDirectory: target.roleDirectory,
      teammateDirectories: target.roleDirectories.slice(1),
    })));
    const candidates = loaded.candidates!.map((candidate, candidateIndex) => ({
      id: candidate.id,
      primaryRoleId: candidate.primaryRoleId,
      provider: candidate.provider,
      model: candidate.model,
      roles: snapshot.targets[candidateIndex]!.roles.map((role) => ({ id: role.roleId, digest: role.digest })),
      roleDigest: snapshot.targets[candidateIndex]!.digest,
    }));
    const effectiveSchedule = loaded.schedule ?? { mode: "interleaved" as const };
    const trials = candidates.flatMap((candidate, candidateIndex) => loaded.cases.map((item, caseIndex) => ({
      id: String(index * 1000 + candidateIndex * 10 + caseIndex).padStart(6, "0"),
      candidateId: candidate.id,
      caseId: item.id,
      repetition: 0,
      grade: { verdict: "pass" as const, assertions: [{ kind: "equals" as const, passed: true }] },
      result: {
        protocolVersion: 2 as const, status: "completed" as const, output: "READY",
        turns: [{ index: 0, output: "READY", chars: 5, truncated: false }],
        stopReason: "turns_complete" as const, terminationConfirmed: true, durationMs: 1,
        runtime: { dshVersion: "1.0.0", roleboxVersion: "1.0.0" },
        usage: { inputTokens: null, outputTokens: null, costUsd: null, source: "unavailable" as const },
        activation: { roleId: candidate.primaryRoleId, provider: candidate.provider, model: candidate.model, promptDigest: "a".repeat(64) },
      },
    })));
    return {
      directory: `run-${index}`,
      record: {
        schemaVersion: 2,
        id: `run-${index}`,
        suiteId: loaded.suite.id,
        suiteDigest: loaded.digest,
        roles: snapshot.union.roles.map((role) => ({ id: role.roleId, digest: role.digest })),
        roleDigest: snapshot.union.digest,
        startedAt: "2026-10-22T00:00:00.000Z",
        completedAt: "2026-10-22T00:00:01.000Z",
        status: "completed",
        isolation: "trusted-process",
        plannedTrials: trials.length,
        caseIds: loaded.cases.map((item) => item.id),
        repetitions: 1,
        candidates,
        schedule: {
          mode: effectiveSchedule.mode,
          ...(effectiveSchedule.seed !== undefined ? { seed: effectiveSchedule.seed } : {}),
          trialCount: trials.length,
        },
        trials,
      },
    };
  }

  it("reruns on candidate role, schedule and candidate preset changes and rejects mismatched current records", async () => {
    const target = await matrixSuite();
    const completed: BenchmarkWatchResult[] = [];
    let calls = 0;
    start(target.directory, {
      outputDirectory: target.outputDirectory,
      signal: target.controller.signal,
      run: async (loaded) => matrixResultFor(loaded, ++calls),
      onRun: (value) => completed.push(value),
    });
    await until(() => completed.length === 1);
    expect(completed[0]!.current).toBe(true);
    const first = completed[0]!.record;
    expect(first.candidates?.map((entry) => entry.id)).toEqual(["alpha", "beta"]);
    expect(first.schedule).toEqual({ mode: "interleaved", trialCount: 2 });
    expect(calls).toBe(1);

    // Editing one candidate's role changes the union and per-candidate role digests.
    await appendFile(join(target.directory, "roles", "alpha", "role.yaml"), "\n# Revised candidate role\n");
    await until(() => completed.length === 2);
    expect(completed[1]!.current).toBe(true);
    expect(completed[1]!.record.suiteDigest).toBe(first.suiteDigest);
    expect(completed[1]!.record.roleDigest).not.toBe(first.roleDigest);
    expect(completed[1]!.record.candidates![0]!.roleDigest).not.toBe(first.candidates![0]!.roleDigest);
    expect(completed[1]!.record.candidates![1]!.roleDigest).toBe(first.candidates![1]!.roleDigest);
    expect(calls).toBe(2);

    // Editing only the schedule changes the suite digest and forces a rerun.
    const suitePath = join(target.directory, "suite.yaml");
    const suite = load(await readFile(suitePath, "utf8")) as BenchmarkSuite;
    suite.schedule = { mode: "sequential" };
    await writeFile(suitePath, dump(suite));
    await until(() => completed.length === 3);
    expect(completed[2]!.current).toBe(true);
    expect(completed[2]!.record.suiteDigest).not.toBe(completed[1]!.record.suiteDigest);
    expect(completed[2]!.record.schedule).toEqual({ mode: "sequential", trialCount: 2 });
    expect(calls).toBe(3);

    // A record whose candidate identities or schedule do not match the loaded suite is not current.
    const mismatched = await matrixSuite();
    const results: BenchmarkWatchResult[] = [];
    let callsForMismatch = 0;
    start(mismatched.directory, {
      outputDirectory: mismatched.outputDirectory,
      signal: mismatched.controller.signal,
      run: async (loaded) => {
        const value = await matrixResultFor(loaded, ++callsForMismatch);
        value.record.candidates = [...value.record.candidates!].reverse();
        return value;
      },
      onRun: (value) => results.push(value),
    });
    await until(() => results.length === 1);
    expect(results[0]!.current).toBe(false);
    expect(results[0]!.comparison).toBeUndefined();
  });

  it("compares a matrix baseline only by exact candidate id and requires explicit cross-role opt-in", async () => {
    const current = await matrixSuite();
    const baselineFixture = await matrixSuite({
      candidates: [
        { id: "alpha", role: "./roles/old-alpha" },
        { id: "beta", role: "./roles/old-beta" },
      ],
    });
    // Same candidate definition IDs/routes mean the same suite digest, even
    // though the role directories (and primary role ids) differ.
    const baselineLoaded = await loadBenchmarkSuite(baselineFixture.directory);
    const loadedCurrent = await loadBenchmarkSuite(current.directory);
    expect(baselineLoaded.digest).toBe(loadedCurrent.digest);
    const baseline = (await matrixResultFor(baselineLoaded, 0)).record;

    const denied: BenchmarkWatchResult[] = [];
    start(current.directory, {
      outputDirectory: current.outputDirectory,
      signal: current.controller.signal,
      baseline,
      run: async (loaded) => matrixResultFor(loaded, 1),
      onRun: (value) => denied.push(value),
    });
    await until(() => denied.length === 1);
    expect(denied[0]!.current).toBe(true);
    const deniedComparison = denied[0]!.comparison as BenchmarkMatrixComparison;
    expect(deniedComparison.mode).toBe("historical-matrix");
    expect(deniedComparison.comparable).toBe(false);
    expect(deniedComparison.compatibility.reasons).toContain("Primary roles differ.");
    expect(deniedComparison.comparisons.every((item) =>
      !item.comparable && item.crossRole && !item.condition.allowCrossRole
      && item.compatibility.reasons.includes("Primary roles differ."))).toBe(true);

    const allowedFixture = await matrixSuite();
    const allowed: BenchmarkWatchResult[] = [];
    start(allowedFixture.directory, {
      outputDirectory: allowedFixture.outputDirectory,
      signal: allowedFixture.controller.signal,
      baseline,
      allowCrossRole: true,
      run: async (loaded) => matrixResultFor(loaded, 1),
      onRun: (value) => allowed.push(value),
    });
    await until(() => allowed.length === 1);
    const allowedComparison = allowed[0]!.comparison as BenchmarkMatrixComparison;
    expect(allowedComparison.comparable).toBe(true);
    expect(allowedComparison.complete).toBe(true);
    expect(allowedComparison.comparisons).toHaveLength(2);
    expect(allowedComparison.comparisons.every((item) => item.crossRole && item.condition.allowCrossRole)).toBe(true);
    // Without the flag the comparison of the same records remained incompatible.
    expect(deniedComparison.comparisons).toHaveLength(2);

    // A baseline with a different candidate set is never paired by position or role.
    const mismatchedFixture = await matrixSuite({
      candidates: [
        { id: "alpha", role: "./roles/alpha" },
        { id: "gamma", role: "./roles/beta" },
      ],
    });
    const mismatchedLoaded = await loadBenchmarkSuite(mismatchedFixture.directory);
    const mismatchedBaseline = (await matrixResultFor(mismatchedLoaded, 0)).record;
    const unalignedFixture = await matrixSuite();
    const unaligned: BenchmarkWatchResult[] = [];
    start(unalignedFixture.directory, {
      outputDirectory: unalignedFixture.outputDirectory,
      signal: unalignedFixture.controller.signal,
      baseline: mismatchedBaseline,
      allowCrossRole: true,
      run: async (loaded) => matrixResultFor(loaded, 1),
      onRun: (value) => unaligned.push(value),
    });
    await until(() => unaligned.length === 1);
    const unalignedComparison = unaligned[0]!.comparison as BenchmarkMatrixComparison;
    expect(unalignedComparison.comparable).toBe(false);
    expect(unalignedComparison.unaligned).toEqual({ baselineOnly: ["gamma"], candidateOnly: ["beta"] });
    expect(unalignedComparison.compatibility.reasons).toContain("Candidate sets differ.");
  });

  it("rejects an output directory inside any candidate role directory", async () => {
    const target = await matrixSuite();
    const diagnostics: string[] = [];
    start(target.directory, {
      outputDirectory: join(target.directory, "roles", "beta", "results"),
      signal: target.controller.signal,
      run: async (loaded) => matrixResultFor(loaded, 1),
      onDiagnostic: (message) => diagnostics.push(message),
    });
    await until(() => diagnostics.length > 0);
    expect(diagnostics[0]).toContain("outside role directories");
  });
});
