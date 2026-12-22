import { defineCommand } from "citty";
import { join, resolve } from "node:path";
import { withSubcommandDispatch } from "../command-dispatch.ts";
import { getDataDir } from "../paths.ts";
import { escapeForDisplay } from "../display-safety.ts";
import { bold, dim } from "../format.ts";
import { writeJson, writeStderrLine, writeStdoutLine } from "../support/output.ts";
import { confirmDestructiveAction } from "../support/prompt.ts";
import {
  listSavedBenchmarkRuns,
  removeSavedBenchmarkRun,
  type SavedBenchmarkRun,
} from "../../benchmark/runs.ts";

const outputArg = {
  type: "string" as const,
  description: "Parent directory for saved benchmark runs (default: <dataDir>/benchmarks)",
};

function outputRoot(value: string | undefined): string {
  return resolve(value ?? join(getDataDir(), "benchmarks"));
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const listCommand = defineCommand({
  meta: { name: "list", description: "List saved benchmark run directories" },
  args: {
    output: outputArg,
    json: { type: "boolean", description: "Output saved runs as JSON" },
  },
  async run({ args }) {
    const root = outputRoot(args.output);
    const runs = await listSavedBenchmarkRuns(root);
    if (args.json === true) {
      writeJson(runs, 2);
      return;
    }
    if (runs.length === 0) {
      writeStdoutLine("No saved benchmark runs found.");
      return;
    }
    writeStdoutLine(
      `  ${bold("ID".padEnd(36))} ${bold("Status".padEnd(12))} ${bold("Trials".padEnd(9))} ${bold("Started".padEnd(20))} ${bold("Directory")}`,
    );
    writeStdoutLine(dim("  " + "\u2500".repeat(100)));
    for (const run of runs) {
      const trials = run.readable ? `${run.recordedTrials}/${run.plannedTrials}` : "-";
      const started = run.readable ? run.startedAt.slice(0, 19).replace("T", " ") : "-";
      writeStdoutLine(
        `  ${escapeForDisplay(run.id).padEnd(36)} ${escapeForDisplay(run.status).padEnd(12)} ${trials.padEnd(9)} ${escapeForDisplay(started).padEnd(20)} ${escapeForDisplay(run.directory)}`,
      );
    }
  },
});

const cleanCommand = defineCommand({
  meta: { name: "clean", description: "Remove saved benchmark run directories under an output directory" },
  args: {
    output: outputArg,
    "dry-run": { type: "boolean", description: "Preview which saved benchmark runs would be removed" },
    yes: { type: "boolean", alias: ["y"], description: "Skip confirmation prompt" },
    json: { type: "boolean", description: "Output cleanup counts as JSON (requires --yes unless --dry-run)" },
  },
  async run({ args }) {
    const root = outputRoot(args.output);
    const dryRun = args["dry-run"] === true;
    const jsonOutput = args.json === true;
    const runs = await listSavedBenchmarkRuns(root);

    if (runs.length === 0) {
      if (jsonOutput) {
        writeJson({
          dryRun,
          directory: root,
          matched: 0,
          removed: 0,
          failed: [],
          candidates: [],
        }, 2);
      } else {
        writeStdoutLine("No saved benchmark runs to clean.");
      }
      return;
    }

    if (!dryRun) {
      const confirmed = await confirmDestructiveAction({
        yes: args.yes === true,
        message: `Remove ${runs.length} saved benchmark run${runs.length === 1 ? "" : "s"} from ${escapeForDisplay(root)}?`,
        nonInteractiveMessage: jsonOutput
          ? "`bench runs clean --json` is non-interactive; re-run with --yes to remove saved benchmark runs or --dry-run to preview."
          : "bench runs clean requires an interactive terminal for confirmation. Re-run with --yes to remove saved benchmark runs or --dry-run to preview.",
        ...(jsonOutput ? { isInteractive: () => false } : {}),
      });
      if (!confirmed) return;
    }

    const removed: SavedBenchmarkRun[] = [];
    const failed: Array<{ id: string; directory: string; error: string }> = [];
    if (!dryRun) {
      for (const run of runs) {
        try {
          await removeSavedBenchmarkRun(root, run.directory);
          removed.push(run);
        } catch (error) {
          failed.push({ id: run.id, directory: run.directory, error: errorMessage(error) });
        }
      }
    }

    if (jsonOutput) {
      writeJson({
        dryRun,
        directory: root,
        matched: runs.length,
        removed: removed.length,
        failed,
        candidates: runs.map((run) => ({ id: run.id, directory: run.directory })),
      }, 2);
    } else if (dryRun) {
      writeStdoutLine(`Dry run: would remove ${runs.length} saved benchmark run${runs.length === 1 ? "" : "s"}:`);
      for (const run of runs) {
        writeStdoutLine(`  ${escapeForDisplay(run.id)} ${escapeForDisplay(run.directory)}`);
      }
    } else {
      writeStdoutLine(`Removed ${removed.length} saved benchmark run${removed.length === 1 ? "" : "s"}.`);
      if (failed.length > 0) {
        writeStderrLine(`Failed to remove ${failed.length} saved benchmark run${failed.length === 1 ? "" : "s"}.`);
        for (const failure of failed) {
          writeStderrLine(`  ${escapeForDisplay(failure.id)}: ${escapeForDisplay(failure.error)}`);
        }
      }
    }
    if (failed.length > 0) process.exitCode = 1;
  },
});

export default withSubcommandDispatch(defineCommand({
  meta: { name: "runs", description: "List or clean saved benchmark run outputs" },
  subCommands: {
    list: listCommand,
    clean: cleanCommand,
  },
}));
