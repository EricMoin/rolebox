import { defineCommand } from "citty";
import { basename, join, resolve } from "node:path";
import { getDataDir } from "../paths.ts";
import { loadBenchmarkSuite } from "../../benchmark/spec.ts";
import { scaffoldBenchmark } from "../../benchmark/scaffold.ts";
import { readBenchmarkRoleConfig, snapshotBenchmarkRoles } from "../../benchmark/snapshot.ts";
import { doctorDshRuntime, resolveDshRuntime } from "../../benchmark/hosts/dsh.ts";
import { doctorInteractionRuntime, doctorPresetRuntime } from "../../benchmark/hosts/dsh-runtime.ts";
import { describeBenchmarkInteraction } from "../../benchmark/interaction.ts";
import {
  describeBenchmarkPresetModules,
  describeBenchmarkPresetSelection,
  selectedBenchmarkPresets,
} from "../../benchmark/preset.ts";
import { runBenchmark } from "../../benchmark/runner.ts";
import { coverageFor, testBenchmarkGraders } from "../../benchmark/grader-tests.ts";
import { watchBenchmark } from "../../benchmark/watch.ts";
import { readBenchmarkRun } from "../../benchmark/store.ts";
import { renderBenchmarkHtml, summarizeBenchmarkRun } from "../../benchmark/report.ts";
import { writeBenchmarkReport } from "../../benchmark/report-output.ts";
import { compareBenchmarkRuns, renderBenchmarkComparisonHtml } from "../../benchmark/compare.ts";
import baselineCommand, { benchmarkBaselineDirectory, readNamedBenchmarkBaseline } from "./bench-baseline.ts";

const suiteArg = { type: "positional" as const, required: true, description: "Suite directory or suite.yaml" };
const baselineArg = { type: "string" as const, description: "Named baseline to pin for historical comparison" };

export default defineCommand({
  meta: { name: "bench", description: "Run trusted local role benchmarks on dsh" },
  subCommands: {
    baseline: baselineCommand,
    init: defineCommand({
      meta: { name: "init", description: "Create a benchmark starter directory" },
      args: { directory: { ...suiteArg, description: "New benchmark directory" }, template: { type: "enum", options: ["response", "code-fix", "full-chain"], default: "response" } },
      async run({ args }) { console.log(`Created benchmark: ${await scaffoldBenchmark(args.directory!, args.template)}`); },
    }),
    validate: defineCommand({
      meta: { name: "validate", description: "Check suite, cases, roles, judge and grader self-tests without executing plugins" },
      args: { suite: suiteArg },
      async run({ args }) {
        const loaded = await loadBenchmarkSuite(args.suite!);
        const snapshot = await snapshotBenchmarkRoles(loaded.roleDirectory, loaded.roleDirectories.slice(1));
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
        console.log(JSON.stringify({
          valid: true,
          suite: loaded.suite.id,
          cases: loaded.cases.length,
          trials: loaded.cases.length * loaded.suite.run.repetitions,
          primaryRoleId: loaded.primaryRoleId,
          roles: snapshot.roles.map((role) => ({ id: role.roleId, digest: role.digest })),
          roleDigest: snapshot.digest,
          upgradedFromV1: loaded.upgradedFromV1,
          judgeConfigured: loaded.judge !== undefined,
          judgeInheritsHostPlugins: loaded.suite.judge !== undefined && loaded.suite.judge.plugins.length === 0,
          judgeRole: loaded.judge?.role ?? null,
          judgeRoles: loaded.judge?.roles.map(({ id, source, digest }) => ({ id, source, digest })) ?? [],
          presets: describeBenchmarkPresetSelection(loaded),
          ...(loaded.presetsMountingAskToolWithoutResponder !== undefined
            ? {
              presetMountsAskToolWithoutResponder: true,
              presetsMountingAskToolWithoutResponder: loaded.presetsMountingAskToolWithoutResponder,
            }
            : {}),
          ...(loaded.interaction !== undefined ? { interaction: describeBenchmarkInteraction(loaded) } : {}),
          graders,
        }, null, 2));
      },
    }),
    doctor: defineCommand({
      meta: { name: "doctor", description: "Check installed dsh modules without starting a model request" },
      args: { suite: suiteArg },
      async run({ args }) {
        const loaded = await loadBenchmarkSuite(args.suite!);
        await snapshotBenchmarkRoles(loaded.roleDirectory, loaded.roleDirectories.slice(1));
        const result = doctorDshRuntime(loaded.suite.host.moduleRoot, loaded.cases.some(item => !!item.workspace));
        const teammates: Array<{ id: string; model: string | null }> = [];
        for (const [index, roleDirectory] of loaded.roleDirectories.slice(1).entries()) {
          let model: string | null = null;
          try {
            const config = await readBenchmarkRoleConfig(roleDirectory);
            model = typeof config.model === "string" ? config.model : null;
          } catch { model = null; }
          teammates.push({ id: basename(roleDirectory) || `teammate-${index + 1}`, model });
        }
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
        console.log(JSON.stringify({
          ...result,
          presetRuntime,
          pluginsConfigured: loaded.suite.host.plugins.length > 0,
          judgeConfigured: loaded.judge !== undefined,
          judgeInheritsHostPlugins: loaded.suite.judge !== undefined && loaded.suite.judge.plugins.length === 0,
          judgeRole: loaded.judge?.role ?? null,
          judgeRoles: loaded.judge?.roles.map(({ id, source, digest }) => ({ id, source, digest })) ?? [],
          presets,
          ...(loaded.presetsMountingAskToolWithoutResponder !== undefined
            ? {
              presetMountsAskToolWithoutResponder: true,
              presetsMountingAskToolWithoutResponder: loaded.presetsMountingAskToolWithoutResponder,
            }
            : {}),
          primaryRoleId: loaded.primaryRoleId,
          teammates,
          gradersTests: loaded.graders?.tests.length ?? 0,
          ...(interactionRuntime !== undefined ? { interactionConfigured: true, interactionRuntime } : {}),
          liveExecutionVerified: false,
        }, null, 2));
        const presetRuntimeUnusable = selectedPresets.length > 0
          && (!presetRuntime.loaderResolvable || !presetRuntime.registryResolvable || !presetRuntime.declarationResolvable);
        if (!result.available || loaded.suite.host.plugins.length === 0
          || presetRuntimeUnusable || unresolvedPresetModule
          || (interactionRuntime !== undefined && !interactionRuntime.available)) process.exitCode = 2;
      },
    }),
    run: defineCommand({
      meta: { name: "run", description: "Execute the suite in fresh dsh worker processes" },
      args: { suite: suiteArg, output: { type: "string", description: "Parent directory for results" }, baseline: baselineArg },
      async run({ args }) {
        const baseline = args.baseline !== undefined ? readNamedBenchmarkBaseline(args.baseline) : undefined;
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
            onTrial: trial => console.log(`${trial.caseId} #${trial.repetition + 1}: ${trial.result.status} / ${trial.grade.verdict}`),
          });
          console.log(JSON.stringify({ directory: result.directory, ...summarizeBenchmarkRun(result.record),
            ...(baseline ? { baseline: { name: baseline.name, revision: baseline.revision }, comparison: compareBenchmarkRuns(baseline.record, result.record) } : {}) }, null, 2));
          process.exitCode = controller.signal.aborted ? 130 : result.record.status !== "completed" ? 2 : result.record.trials.some(trial => trial.grade.verdict === "fail") ? 1 : 0;
        } finally {
          process.off("SIGINT", cancel);
          process.off("SIGTERM", cancel);
        }
      },
    }),
    watch: defineCommand({
      meta: { name: "watch", description: "Re-run the benchmark when role assets or suite inputs change" },
      args: { suite: suiteArg, output: { type: "string", description: "Parent directory for results" }, baseline: baselineArg },
      async run({ args }) {
        const baseline = args.baseline !== undefined ? readNamedBenchmarkBaseline(args.baseline) : undefined;
        const controller = new AbortController();
        const cancel = (): void => controller.abort();
        process.on("SIGINT", cancel);
        process.on("SIGTERM", cancel);
        console.log("Watching benchmark inputs; press Ctrl+C to stop.");
        try {
          await watchBenchmark(args.suite!, {
            outputDirectory: args.output ?? join(getDataDir(), "benchmarks"), signal: controller.signal,
            baseline: baseline?.record,
            onTrial: trial => console.log(`${trial.caseId} #${trial.repetition + 1}: ${trial.result.status} / ${trial.grade.verdict}`),
            onRun: result => console.log(JSON.stringify({ directory: result.directory, current: result.current, ...summarizeBenchmarkRun(result.record),
              ...(baseline ? { baseline: { name: baseline.name, revision: baseline.revision } } : {}),
              ...(result.comparison ? { comparison: result.comparison } : {}) }, null, 2)),
            onDiagnostic: message => console.error(message),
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
      },
      async run({ args }) {
        let loaded;
        try {
          loaded = await loadBenchmarkSuite(args.suite!);
        } catch (error) {
          console.error(error instanceof Error ? error.message : String(error));
          process.exitCode = 2;
          return;
        }
        if (!loaded.graders) {
          console.error("Configure graders in suite.yaml with a graders JSONL file before running self-tests.");
          process.exitCode = 2;
          return;
        }
        const report = await testBenchmarkGraders(loaded);
        if (args.format === "text") {
          for (const test of report.tests) {
            const expectedRole = test.expected.role ? ` (role ${test.expected.role})` : "";
            const observedRole = test.observed.role ? ` (role ${test.observed.role})` : "";
            const expectedPreset = test.expected.preset ? ` (preset ${test.expected.preset})` : "";
            const observedPreset = test.observed.preset ? ` (preset ${test.observed.preset})` : "";
            console.log(`${test.id} [${test.kind}] expected ${test.expected.verdict}${expectedRole}${expectedPreset}, observed ${test.observed.verdict}${observedRole}${observedPreset}: ${test.matched ? "match" : "MISMATCH"}${test.error ? ` — ${test.error}` : ""}`);
          }
          if (report.coverage.missing.length) {
            console.log(`Missing coverage: ${report.coverage.missing.map((entry) => `${entry.kind} ${entry.polarity}`).join(", ")}`);
          }
          if (report.coverage.missingJudgeInfra) console.log("Missing coverage: llm_judge infra or timeout sample");
          if (report.coverage.missingJudgePreset) console.log("Missing coverage: judge preset activation sample");
          console.log(`Coverage: ${report.coverage.complete ? "complete" : "incomplete"}; ${report.tests.filter((test) => test.matched).length}/${report.tests.length} tests matched`);
        } else {
          console.log(JSON.stringify({ suite: report.suite, tests: report.tests, coverage: report.coverage }, null, 2));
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
      },
      async run({ args }) {
        if (Boolean(args.baseline) === Boolean(args.against)) throw new Error("Specify exactly one of --baseline or --against");
        const directory = resolve(args.directory!);
        const candidate = readBenchmarkRun(directory);
        const baselineDirectory = args.against ? resolve(args.against) : undefined;
        const baseline = baselineDirectory ? readBenchmarkRun(baselineDirectory) : readNamedBenchmarkBaseline(args.baseline!).record;
        const comparison = compareBenchmarkRuns(baseline, candidate);
        const body = args.format === "html" ? renderBenchmarkComparisonHtml(comparison) : JSON.stringify(comparison, null, 2);
        if (args.output) {
          const directories = baselineDirectory ? [directory, baselineDirectory] : [directory];
          console.log(`Comparison: ${await writeBenchmarkReport(directories, args.output, body, [benchmarkBaselineDirectory()])}`);
        } else console.log(body);
        process.exitCode = comparison.comparable && comparison.complete ? 0 : 2;
      },
    }),
    report: defineCommand({
      meta: { name: "report", description: "Read a saved run and render an offline report" },
      args: { directory: { ...suiteArg, description: "Saved run directory" }, format: { type: "enum", options: ["html", "json"], default: "html" }, output: { type: "string", description: "Report destination" } },
      async run({ args }) {
        const directory = resolve(args.directory!);
        const record = readBenchmarkRun(directory);
        const body = args.format === "json" ? JSON.stringify({ run: record, summary: summarizeBenchmarkRun(record) }, null, 2) : renderBenchmarkHtml(record);
        const output = args.output ? resolve(args.output) : join(directory, args.format === "json" ? "report.json" : "report.html");
        console.log(`Report: ${await writeBenchmarkReport(directory, output, body, [benchmarkBaselineDirectory()])}`);
      },
    }),
  },
});
