import { defineCommand } from "citty";
import { basename, join, resolve } from "node:path";
import { withSubcommandDispatch } from "../command-dispatch.ts";
import { getDataDir } from "../paths.ts";
import { escapeForDisplay, stringifyJsonForDisplay } from "../display-safety.ts";
import { writeJson, writeJsonText, writeNdjson, writeStderrLine, writeStdoutLine } from "../support/output.ts";
import { UsageError } from "../support/errors.ts";
import { benchmarkSuiteTargets, loadBenchmarkSuite } from "../../benchmark/spec.ts";
import { scaffoldBenchmark } from "../../benchmark/scaffold.ts";
import { readBenchmarkRoleConfig, snapshotBenchmarkTargetRoles } from "../../benchmark/snapshot.ts";
import { doctorDshRuntime, resolveDshRuntime } from "../../benchmark/hosts/dsh.ts";
import { doctorInteractionRuntime, doctorPresetRuntime } from "../../benchmark/hosts/dsh-runtime.ts";
import { describeBenchmarkInteraction } from "../../benchmark/interaction.ts";
import {
  describeBenchmarkPresetModules,
  describeBenchmarkPresetSelection,
  selectedBenchmarkPresets,
} from "../../benchmark/preset.ts";
import { runBenchmark } from "../../benchmark/runner.ts";
import { effectiveStallTimeoutMs, formatProgressLine } from "../../benchmark/progress.ts";
import type { BenchmarkProgressEvent } from "../../benchmark/types.ts";
import { coverageFor, testBenchmarkGraders } from "../../benchmark/grader-tests.ts";
import { watchBenchmark } from "../../benchmark/watch.ts";
import { readBenchmarkRun } from "../../benchmark/store.ts";
import { describeBenchmarkJudgeTrials, renderBenchmarkHtml, summarizeBenchmarkRun } from "../../benchmark/report.ts";
import { writeBenchmarkReport } from "../../benchmark/report-output.ts";
import {
  compareBenchmarkCandidates,
  compareBenchmarkMatrixRuns,
  compareBenchmarkRuns,
  renderBenchmarkComparisonHtml,
} from "../../benchmark/compare.ts";
import baselineCommand, { benchmarkBaselineDirectory, readNamedBenchmarkBaseline } from "./bench-baseline.ts";
import rolesCommand from "./bench-roles.ts";
import runsCommand from "./bench-runs.ts";
import { collectRoleDigests, describeRoleSources } from "./bench-roles-describe.ts";

const suiteArg = { type: "positional" as const, required: true, description: "Suite directory or suite.yaml" };
const baselineArg = { type: "string" as const, description: "Named baseline to pin for historical comparison" };
const allowCrossRoleArg = {
  type: "boolean" as const,
  default: false,
  description: "Explicitly allow historical comparison across different primary roles",
};
const jsonArg = {
  type: "boolean" as const,
  description: "Output as JSON",
};
const progressLine = (trial: { candidateId?: string; caseId: string; repetition: number; result: { status: string }; grade: { verdict: string } }): string =>
  `${trial.candidateId !== undefined ? `${trial.candidateId} ` : ""}${trial.caseId} #${trial.repetition + 1}: ${trial.result.status} / ${trial.grade.verdict}`;

/**
 * Per-trial live progress throttling: print the first snapshot, every phase
 * change, every stall transition, and at most once every 5 seconds otherwise.
 */
function progressPrinter(stallTimeoutMs: number): (event: BenchmarkProgressEvent) => void {
  const states = new Map<string, { lastAt: number; phase?: string; stalled: boolean }>();
  return (event) => {
    const now = Date.now();
    const previous = states.get(event.trialId);
    const phase = event.snapshot?.phase;
    const stalled = event.stalled || (previous?.stalled ?? false);
    const first = previous === undefined;
    const phaseChange = phase !== undefined && phase !== previous?.phase;
    const stalledTransition = event.stalled && !(previous?.stalled ?? false);
    const due = previous === undefined || now - previous.lastAt >= 5_000;
    states.set(event.trialId, { lastAt: previous?.lastAt ?? now, ...(phase !== undefined ? { phase } : previous?.phase !== undefined ? { phase: previous.phase } : {}), stalled });
    if (first || phaseChange || stalledTransition || due) {
      writeStdoutLine(formatProgressLine(event, stallTimeoutMs));
      states.set(event.trialId, { lastAt: now, ...(phase !== undefined ? { phase } : {}), stalled });
    }
  };
}

async function snapshotSuiteRoles(loaded: Awaited<ReturnType<typeof loadBenchmarkSuite>>) {
  const targets = benchmarkSuiteTargets(loaded);
  return snapshotBenchmarkTargetRoles(targets.map((target) => ({
    primaryDirectory: target.roleDirectory,
    teammateDirectories: target.roleDirectories.slice(1),
  })));
}

function candidatePresetInfo(
  loaded: Awaited<ReturnType<typeof loadBenchmarkSuite>>,
  candidateId: string,
): { id: string; source: "suite" | "installed"; digest: string } | undefined {
  const presetId = loaded.presetSelection?.candidates?.[candidateId];
  if (presetId === undefined) return undefined;
  const preset = selectedBenchmarkPresets(loaded).find((item) => item.id === presetId);
  return preset === undefined ? undefined : { id: preset.id, source: preset.source, digest: preset.digest };
}

export default withSubcommandDispatch(defineCommand({
  meta: { name: "bench", description: "Run trusted local role benchmarks on dsh" },
  subCommands: {
    baseline: baselineCommand,
    roles: rolesCommand,
    runs: runsCommand,
    init: defineCommand({
      meta: { name: "init", description: "Create a benchmark starter directory" },
      args: { directory: { ...suiteArg, description: "New benchmark directory" }, template: { type: "enum", options: ["response", "code-fix", "full-chain"], default: "response" }, json: jsonArg },
      async run({ args }) {
        const template = args.template ?? "response";
        const directory = await scaffoldBenchmark(args.directory!, template);
        if (args.json === true) {
          writeJson({ directory, template }, 2);
        } else {
          writeStdoutLine(`Created benchmark: ${directory}`);
        }
      },
    }),
    validate: defineCommand({
      meta: { name: "validate", description: "Check suite, cases, roles, judge and grader self-tests without executing plugins" },
      args: { suite: suiteArg, json: jsonArg },
      async run({ args }) {
        const loaded = await loadBenchmarkSuite(args.suite!);
        const snapshot = await snapshotSuiteRoles(loaded);
        const matrix = loaded.candidates !== undefined;
        let graders: { tests: number; digest: string; coverage: { complete: boolean } } | null = null;
        if (loaded.graders) {
          const coverage = coverageFor(loaded);
          if (!coverage.complete) {
            const missing = [
              ...coverage.missing.map((entry) => `${entry.kind} ${entry.polarity}`),
              ...(coverage.missingJudgeInfra ? ["llm_judge infra or timeout sample"] : []),
              ...(coverage.missingJudgePreset ? ["judge preset activation sample"] : []),
            ];
            throw new Error(`Grader self-tests are incomplete: ${missing.join(", ")}`);
          }
          graders = { tests: loaded.graders.tests.length, digest: loaded.graders.digest, coverage: { complete: coverage.complete } };
        }
        const candidates = loaded.candidates?.map((candidate, index) => {
          const set = snapshot.targets[index]!;
          const targetPreset = candidatePresetInfo(loaded, candidate.id);
          return {
            id: candidate.id,
            primaryRoleId: candidate.primaryRoleId,
            roles: set.roles.map((role) => ({ id: role.roleId, digest: role.digest })),
            roleDigest: set.digest,
            provider: candidate.provider,
            model: candidate.model,
            ...(targetPreset !== undefined ? { targetPreset } : {}),
          };
        });
        const single = snapshot.targets[0]!;
        const roleSourceDigests = collectRoleDigests({
          targetRoles: snapshot.targets.flatMap((set) => set.roles),
          judgeRoles: loaded.judge?.roles,
          ...(loaded.interaction?.simulator?.role !== undefined ? { simulatorRole: loaded.interaction.simulator.role } : {}),
        });
        const roleSources = describeRoleSources(loaded, roleSourceDigests);
        writeJson({
          valid: true,
          suite: loaded.suite.id,
          cases: loaded.cases.length,
          trials: loaded.cases.length * loaded.suite.run.repetitions * (loaded.candidates?.length ?? 1),
          ...(matrix
            ? { candidates, schedule: loaded.schedule }
            : {
              primaryRoleId: loaded.primaryRoleId,
              roles: single.roles.map((role) => ({ id: role.roleId, digest: role.digest })),
              roleDigest: single.digest,
            }),
          upgradedFromV1: loaded.upgradedFromV1,
          ...(loaded.suite.run.budget !== undefined ? { budget: loaded.suite.run.budget } : {}),
          ...(loaded.suite.run.stallTimeoutMs !== undefined ? { stallTimeoutMs: loaded.suite.run.stallTimeoutMs } : {}),
          judgeConfigured: loaded.judge !== undefined,
          judgeInheritsHostPlugins: loaded.suite.judge !== undefined && loaded.suite.judge.plugins.length === 0,
          judgeRole: loaded.judge?.role ?? null,
          judgeRoles: loaded.judge?.roles.map(({ id, source, digest }) => ({ id, source, digest })) ?? [],
          ...(roleSources !== undefined ? { roleSources } : {}),
          presets: describeBenchmarkPresetSelection(loaded),
          ...(loaded.presetsMountingAskToolWithoutResponder !== undefined
            ? {
              presetMountsAskToolWithoutResponder: true,
              presetsMountingAskToolWithoutResponder: loaded.presetsMountingAskToolWithoutResponder,
            }
            : {}),
          ...(loaded.interaction !== undefined ? { interaction: describeBenchmarkInteraction(loaded) } : {}),
          graders,
        }, 2);
      },
    }),
    doctor: defineCommand({
      meta: { name: "doctor", description: "Check installed dsh modules without starting a model request" },
      args: { suite: suiteArg, json: jsonArg },
      async run({ args }) {
        const loaded = await loadBenchmarkSuite(args.suite!);
        const doctorSnapshot = await snapshotSuiteRoles(loaded);
        const doctorRoleDigests = collectRoleDigests({
          targetRoles: doctorSnapshot.targets.flatMap((set) => set.roles),
          judgeRoles: loaded.judge?.roles,
          ...(loaded.interaction?.simulator?.role !== undefined ? { simulatorRole: loaded.interaction.simulator.role } : {}),
        });
        const doctorRoleSources = describeRoleSources(loaded, doctorRoleDigests);
        const result = doctorDshRuntime(loaded.suite.host.moduleRoot, loaded.cases.some(item => !!item.workspace));
        const teammateModels = async (directories: string[]): Promise<Array<{ id: string; model: string | null }>> => {
          const entries: Array<{ id: string; model: string | null }> = [];
          for (const [index, roleDirectory] of directories.entries()) {
            let model: string | null = null;
            try {
              const config = await readBenchmarkRoleConfig(roleDirectory);
              model = typeof config.model === "string" ? config.model : null;
            } catch { model = null; }
            entries.push({ id: basename(roleDirectory) || `teammate-${index + 1}`, model });
          }
          return entries;
        };
        const teammates = await teammateModels(loaded.roleDirectories.slice(1));
        const candidateEntries = loaded.candidates === undefined
          ? undefined
          : await Promise.all(loaded.candidates.map(async (candidate) => ({
            id: candidate.id,
            primaryRoleId: candidate.primaryRoleId,
            provider: candidate.provider,
            model: candidate.model,
            ...(candidate.preset !== undefined ? { preset: candidate.preset } : {}),
            teammates: await teammateModels(candidate.roleDirectories.slice(1)),
          })));
        const selectedPresets = selectedBenchmarkPresets(loaded);
        let presetRuntimeAnchor: { anchor: string } | undefined;
        if (selectedPresets.length > 0) {
          try {
            presetRuntimeAnchor = resolveDshRuntime(loaded.suite.host.moduleRoot);
          } catch { presetRuntimeAnchor = undefined; }
        }
        const presets = selectedPresets.map((preset) => {
          const modules = presetRuntimeAnchor
            ? describeBenchmarkPresetModules(preset, presetRuntimeAnchor)
            : preset.requiredModules.map((module) => ({ module, resolved: false, installation: "other" as const }));
          return {
            id: preset.id,
            source: preset.source,
            digest: preset.digest,
            promptVerified: preset.promptContains !== undefined,
            modules,
          };
        });
        const unresolvedPresetModule = presets.some((preset) => preset.modules.some((module) => !module.resolved));
        const presetRuntime = doctorPresetRuntime(loaded.suite.host.moduleRoot);
        const interactionConfigured = loaded.interaction !== undefined;
        const interactionRuntime = interactionConfigured
          ? doctorInteractionRuntime(loaded.suite.host.moduleRoot)
          : undefined;
        writeJson({
          ...result,
          presetRuntime,
          pluginsConfigured: loaded.suite.host.plugins.length > 0,
          judgeConfigured: loaded.judge !== undefined,
          judgeInheritsHostPlugins: loaded.suite.judge !== undefined && loaded.suite.judge.plugins.length === 0,
          judgeRole: loaded.judge?.role ?? null,
          judgeRoles: loaded.judge?.roles.map(({ id, source, digest }) => ({ id, source, digest })) ?? [],
          ...(doctorRoleSources !== undefined ? { roleSources: doctorRoleSources } : {}),
          presets,
          ...(loaded.presetsMountingAskToolWithoutResponder !== undefined
            ? {
              presetMountsAskToolWithoutResponder: true,
              presetsMountingAskToolWithoutResponder: loaded.presetsMountingAskToolWithoutResponder,
            }
            : {}),
          ...(candidateEntries !== undefined
            ? { candidates: candidateEntries, schedule: loaded.schedule }
            : { primaryRoleId: loaded.primaryRoleId, teammates }),
          gradersTests: loaded.graders?.tests.length ?? 0,
          ...(interactionRuntime !== undefined ? { interactionConfigured: true, interactionRuntime } : {}),
          liveExecutionVerified: false,
        }, 2);
        const presetRuntimeUnusable = selectedPresets.length > 0
          && (!presetRuntime.loaderResolvable || !presetRuntime.registryResolvable || !presetRuntime.declarationResolvable);
        if (!result.available || loaded.suite.host.plugins.length === 0
          || presetRuntimeUnusable || unresolvedPresetModule
          || (interactionRuntime !== undefined && !interactionRuntime.available)) process.exitCode = 2;
      },
    }),
    run: defineCommand({
      meta: { name: "run", description: "Execute the suite in fresh dsh worker processes" },
      args: {
        suite: suiteArg,
        output: { type: "string", description: "Parent directory for results" },
        resume: { type: "string", description: "Resume an existing saved run directory or run id" },
        baseline: baselineArg,
        "allow-cross-role": allowCrossRoleArg,
        json: { ...jsonArg, description: "Suppress progress lines and print only the final JSON summary" },
      },
      async run({ args }) {
        const baseline = args.baseline !== undefined ? readNamedBenchmarkBaseline(args.baseline) : undefined;
        const allowCrossRole = args["allow-cross-role"] === true;
        const jsonOutput = args.json === true;
        const loaded = await loadBenchmarkSuite(args.suite!);
        const host = doctorDshRuntime(loaded.suite.host.moduleRoot, loaded.cases.some(item => !!item.workspace));
        if (!host.available) throw new Error(host.diagnostic ?? "dsh runtime is unavailable");
        if (loaded.suite.host.plugins.length === 0) throw new Error("Configure host.plugins with an LLM provider before running");
        const controller = new AbortController();
        const cancel = (): void => controller.abort();
        process.on("SIGINT", cancel);
        process.on("SIGTERM", cancel);
        try {
          const result = await runBenchmark(loaded, {
            outputDirectory: args.output ?? join(getDataDir(), "benchmarks"), signal: controller.signal,
            ...(!jsonOutput ? {
              onTrial: (trial: Parameters<typeof progressLine>[0]) => writeStdoutLine(progressLine(trial)),
              onProgress: progressPrinter(effectiveStallTimeoutMs(loaded.suite.run)),
            } : {}),
            ...(args.resume !== undefined ? { resumeDirectory: args.resume } : {}),
          });
          const comparison = baseline === undefined
            ? undefined
            : baseline.record.candidates === undefined && result.record.candidates === undefined
              ? compareBenchmarkRuns(baseline.record, result.record, { allowCrossRole })
              : compareBenchmarkMatrixRuns(baseline.record, result.record, { allowCrossRole });
          writeJson({ directory: result.directory, ...summarizeBenchmarkRun(result.record),
            ...(result.resume !== undefined ? { resume: result.resume } : {}),
            ...(baseline ? { baseline: { name: baseline.name, revision: baseline.revision }, ...(comparison !== undefined ? { comparison } : {}) } : {}) }, 2);
          process.exitCode = controller.signal.aborted ? 130 : result.record.status !== "completed" ? 2 : result.record.trials.some(trial => trial.grade.verdict === "fail") ? 1 : 0;
        } finally {
          process.off("SIGINT", cancel);
          process.off("SIGTERM", cancel);
        }
      },
    }),
    watch: defineCommand({
      meta: { name: "watch", description: "Re-run the benchmark when role assets or suite inputs change" },
      args: {
        suite: suiteArg,
        output: { type: "string", description: "Parent directory for results" },
        baseline: baselineArg,
        "allow-cross-role": allowCrossRoleArg,
        json: { ...jsonArg, description: "Emit one JSON summary line per completed watch run and suppress progress lines" },
      },
      async run({ args }) {
        const baseline = args.baseline !== undefined ? readNamedBenchmarkBaseline(args.baseline) : undefined;
        const jsonOutput = args.json === true;
        const controller = new AbortController();
        const cancel = (): void => controller.abort();
        process.on("SIGINT", cancel);
        process.on("SIGTERM", cancel);
        if (!jsonOutput) writeStdoutLine("Watching benchmark inputs; press Ctrl+C to stop.");
        try {
          await watchBenchmark(args.suite!, {
            outputDirectory: args.output ?? join(getDataDir(), "benchmarks"), signal: controller.signal,
            baseline: baseline?.record,
            allowCrossRole: args["allow-cross-role"] === true,
            ...(!jsonOutput ? { onTrial: (trial: Parameters<typeof progressLine>[0]) => writeStdoutLine(progressLine(trial)) } : {}),
            onRun: result => {
              const output = { directory: result.directory, current: result.current, ...summarizeBenchmarkRun(result.record),
                ...(baseline ? { baseline: { name: baseline.name, revision: baseline.revision } } : {}),
                ...(result.comparison ? { comparison: result.comparison } : {}) };
              if (jsonOutput) writeNdjson(output);
              else writeJson(output, 2);
            },
            onDiagnostic: message => writeStderrLine(escapeForDisplay(message)),
          });
          if (controller.signal.aborted) process.exitCode = 130;
        } finally {
          process.off("SIGINT", cancel);
          process.off("SIGTERM", cancel);
        }
      },
    }),
    "test-graders": defineCommand({
      meta: { name: "test-graders", description: "Run offline grader self-tests; no model calls" },
      args: {
        suite: suiteArg,
        format: { type: "enum", options: ["json", "text"], default: "json" },
        json: jsonArg,
      },
      async run({ args }) {
        if (args.json === true && args.format === "text") {
          throw new UsageError("--json cannot be combined with --format text");
        }
        const format: string = args.json === true ? "json" : (args.format ?? "json");
        let loaded;
        try {
          loaded = await loadBenchmarkSuite(args.suite!);
        } catch (error) {
          writeStderrLine(escapeForDisplay(error instanceof Error ? error.message : String(error)));
          process.exitCode = 2;
          return;
        }
        if (!loaded.graders) {
          writeStderrLine("Configure graders in suite.yaml with a graders JSONL file before running self-tests.");
          process.exitCode = 2;
          return;
        }
        const report = await testBenchmarkGraders(loaded);
        if (format === "text") {
          for (const test of report.tests) {
            const expectedRole = test.expected.role ? ` (role ${test.expected.role})` : "";
            const observedRole = test.observed.role ? ` (role ${test.observed.role})` : "";
            const expectedPreset = test.expected.preset ? ` (preset ${test.expected.preset})` : "";
            const observedPreset = test.observed.preset ? ` (preset ${test.observed.preset})` : "";
            writeStdoutLine(`${test.id} [${test.kind}] expected ${test.expected.verdict}${expectedRole}${expectedPreset}, observed ${test.observed.verdict}${observedRole}${observedPreset}: ${test.matched ? "match" : "MISMATCH"}${test.error ? ` — ${test.error}` : ""}`);
          }
          if (report.coverage.missing.length) {
            writeStdoutLine(`Missing coverage: ${report.coverage.missing.map((entry) => `${entry.kind} ${entry.polarity}`).join(", ")}`);
          }
          if (report.coverage.missingJudgeInfra) writeStdoutLine("Missing coverage: llm_judge infra or timeout sample");
          if (report.coverage.missingJudgePreset) writeStdoutLine("Missing coverage: judge preset activation sample");
          writeStdoutLine(`Coverage: ${report.coverage.complete ? "complete" : "incomplete"}; ${report.tests.filter((test) => test.matched).length}/${report.tests.length} tests matched`);
        } else {
          writeJson({ suite: report.suite, tests: report.tests, coverage: report.coverage }, 2);
        }
        process.exitCode = !report.coverage.complete ? 2 : report.tests.some((test) => !test.matched) ? 1 : 0;
      },
    }),
    compare: defineCommand({
      meta: { name: "compare", description: "Compare a saved candidate with a historical baseline; no model calls" },
      args: {
        directory: { ...suiteArg, description: "Saved candidate run directory" }, baseline: baselineArg,
        against: { type: "string", description: "Saved baseline run directory (instead of --baseline)" },
        format: { type: "enum", options: ["html", "json"], default: "json" },
        output: { type: "string", description: "Report destination; omit to print the comparison" },
        "allow-cross-role": allowCrossRoleArg,
        "baseline-candidate": { type: "string", description: "Candidate id for a matrix baseline run" },
        candidate: { type: "string", description: "Candidate id for a matrix candidate run" },
        json: jsonArg,
      },
      async run({ args }) {
        if (args.json === true && args.format === "html") {
          throw new UsageError("--json cannot be combined with --format html");
        }
        const format: string = args.json === true ? "json" : (args.format ?? "json");
        if (Boolean(args.baseline) === Boolean(args.against)) throw new Error("Specify exactly one of --baseline or --against");
        const directory = resolve(args.directory!);
        const candidate = readBenchmarkRun(directory);
        const baselineDirectory = args.against ? resolve(args.against) : undefined;
        const baseline = baselineDirectory ? readBenchmarkRun(baselineDirectory) : readNamedBenchmarkBaseline(args.baseline!).record;
        const comparison = compareBenchmarkRuns(baseline, candidate, {
          allowCrossRole: args["allow-cross-role"] === true,
          ...(args["baseline-candidate"] !== undefined ? { baselineCandidate: args["baseline-candidate"] } : {}),
          ...(args.candidate !== undefined ? { candidateCandidate: args.candidate } : {}),
        });
        const body = format === "html" ? renderBenchmarkComparisonHtml(comparison) : stringifyJsonForDisplay(comparison, 2);
        if (args.output) {
          const directories = baselineDirectory ? [directory, baselineDirectory] : [directory];
          writeStdoutLine(`Comparison: ${await writeBenchmarkReport(directories, args.output, body, [benchmarkBaselineDirectory()])}`);
        } else if (format === "json") {
          writeJsonText(body);
        } else {
          writeStdoutLine(body);
        }
        process.exitCode = comparison.comparable && comparison.complete ? 0 : 2;
      },
    }),
    report: defineCommand({
      meta: { name: "report", description: "Read a saved run and render an offline report" },
      args: { directory: { ...suiteArg, description: "Saved run directory" }, format: { type: "enum", options: ["html", "json"], description: "Report format (html|json; default: html)" }, output: { type: "string", description: "Report destination" }, json: jsonArg },
      async run({ args }) {
        if (args.json === true && args.format !== undefined && args.format !== "json") {
          throw new UsageError("--json cannot be combined with --format html");
        }
        const format: string = args.json === true ? "json" : (args.format ?? "html");
        const directory = resolve(args.directory!);
        const record = readBenchmarkRun(directory);
        const summary = summarizeBenchmarkRun(record);
        const judgeScores = { trials: describeBenchmarkJudgeTrials(record) };
        let candidateComparisons: ReturnType<typeof compareBenchmarkCandidates>[] | undefined;
        if (record.candidates !== undefined) {
          const candidateIds = record.candidates.map((candidate) => candidate.id).sort();
          candidateComparisons = [];
          for (let left = 0; left < candidateIds.length; left++) {
            for (let right = left + 1; right < candidateIds.length; right++) {
              candidateComparisons.push(compareBenchmarkCandidates(record, candidateIds[left]!, candidateIds[right]!));
            }
          }
        }
        const body = format === "json"
          ? stringifyJsonForDisplay({
            run: record,
            summary,
            judgeScores,
            ...(candidateComparisons !== undefined ? { candidateComparisons } : {}),
          }, 2)
          : renderBenchmarkHtml(record);
        const output = args.output ? resolve(args.output) : join(directory, format === "json" ? "report.json" : "report.html");
        writeStdoutLine(`Report: ${await writeBenchmarkReport(directory, output, body, [benchmarkBaselineDirectory()])}`);
      },
    }),
  },
}));
