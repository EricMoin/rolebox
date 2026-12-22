import { defineCommand } from "citty";
import { join, resolve } from "node:path";
import { withSubcommandDispatch } from "../command-dispatch.ts";
import { BenchmarkBaselineStore, type BenchmarkBaseline } from "../../benchmark/baseline.ts";
import { summarizeBenchmarkRun } from "../../benchmark/report.ts";
import { readBenchmarkRun } from "../../benchmark/store.ts";
import { getDataDir } from "../paths.ts";
import { escapeForDisplay } from "../display-safety.ts";
import { confirmDestructiveAction } from "../support/prompt.ts";
import { writeJson } from "../support/output.ts";

const nameArg = { type: "positional" as const, required: true, description: "Baseline name (letters, digits, underscores or hyphens)" };
const jsonArg = { type: "boolean" as const, description: "Output as JSON (default)" };

export function benchmarkBaselineDirectory(): string {
  return join(getDataDir(), "benchmarks", "baselines");
}

function withStore<T>(action: (store: BenchmarkBaselineStore) => T): T {
  const store = new BenchmarkBaselineStore(benchmarkBaselineDirectory());
  try { return action(store); }
  finally { store.close(); }
}

export function readNamedBenchmarkBaseline(name: string): BenchmarkBaseline {
  return withStore(store => store.get(name));
}

function describe(baseline: BenchmarkBaseline): object {
  const { record, ...info } = baseline;
  return { ...info, summary: summarizeBenchmarkRun(record) };
}

export default withSubcommandDispatch(defineCommand({
  meta: { name: "baseline", description: "Save, inspect, rename or delete immutable benchmark results under explicit baseline names" },
  subCommands: {
    set: defineCommand({
      meta: { name: "set", description: "Capture a complete run; preserve previous revisions when moving a name" },
      args: { name: nameArg, directory: { type: "positional", required: true, description: "Saved run directory" }, json: jsonArg },
      run({ args }) {
        const record = readBenchmarkRun(resolve(args.directory!));
        writeJson(describe(withStore(store => store.set(args.name!, record))), 2);
      },
    }),
    show: defineCommand({
      meta: { name: "show", description: "Show the captured baseline and its result summary" },
      args: { name: nameArg, json: jsonArg },
      run({ args }) { writeJson(describe(readNamedBenchmarkBaseline(args.name!)), 2); },
    }),
    list: defineCommand({
      meta: { name: "list", description: "List the latest revision of each baseline" },
      args: { json: jsonArg },
      run() { writeJson(withStore(store => store.list()), 2); },
    }),
    history: defineCommand({
      meta: { name: "history", description: "List saved revisions of a baseline" },
      args: { name: nameArg, json: jsonArg },
      run({ args }) { writeJson(withStore(store => store.history(args.name!)), 2); },
    }),
    delete: defineCommand({
      meta: { name: "delete", description: "Delete a baseline and all of its saved revisions" },
      args: {
        name: nameArg,
        yes: { type: "boolean", alias: ["y"], description: "Skip confirmation prompt" },
        json: { ...jsonArg, description: "Output as JSON (non-interactive; requires --yes)" },
      },
      async run({ args }) {
        const jsonOutput = args.json === true;
        const confirmed = await confirmDestructiveAction({
          yes: args.yes === true,
          message: `Delete benchmark baseline ${escapeForDisplay(args.name)}?`,
          nonInteractiveMessage: jsonOutput
            ? "`bench baseline delete --json` is non-interactive; re-run with --yes to delete the baseline."
            : "bench baseline delete requires an interactive terminal for confirmation. Re-run with --yes to delete the baseline.",
          ...(jsonOutput ? { isInteractive: () => false } : {}),
        });
        if (!confirmed) return;
        const result = withStore(store => store.delete(args.name!));
        writeJson({ status: "deleted", ...result }, 2);
      },
    }),
    rename: defineCommand({
      meta: { name: "rename", description: "Rename a baseline while preserving all of its saved revisions" },
      args: {
        from: { ...nameArg, description: "Current baseline name" },
        to: { ...nameArg, description: "New baseline name" },
        json: jsonArg,
      },
      run({ args }) {
        const baseline = withStore(store => store.rename(args.from!, args.to!));
        writeJson({
          status: "renamed",
          from: args.from,
          to: args.to,
          revisions: baseline.revision,
          baseline: describe(baseline),
        }, 2);
      },
    }),
  },
}));
