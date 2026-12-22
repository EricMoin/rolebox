/**
 * Memory clean subcommand.
 *
 * @module
 */

import { defineCommand } from "citty";
import { MemoryStore } from "../../../memory/store.ts";
import { bold, dim } from "../../format.ts";
import { escapeForDisplay } from "../../display-safety.ts";
import {
  parseChoiceOption,
  parseIntegerOption,
  reportCommandFailure,
} from "../../support/errors.ts";
import { writeJson, writeStdoutLine } from "../../support/output.ts";
import { MEMORY_JSON_ARG, resolveProjectRoot, truncate } from "./memory-helpers.ts";

export const cleanCommand = defineCommand({
  meta: {
    name: "clean",
    description: "Remove stale workspace and workspace_role entries from the current project",
  },
  args: {
    "max-age-days": {
      type: "string",
      description: "Max age in days for entries with no access (default: 180)",
      default: "180",
    },
    "min-relevance": {
      type: "string",
      description: "Minimum relevance to keep (high|medium|low, default: low)",
      default: "low",
    },
    "dry-run": {
      type: "boolean",
      description: "Preview candidate deletions without deleting (default unless --yes)",
    },
    yes: {
      type: "boolean",
      alias: ["y"],
      description: "Perform deletion (without this flag it is a preview/dry-run)",
    },
    json: MEMORY_JSON_ARG,
  },
  async run({ args }) {
    let maxAgeDays: number;
    let minRelevance: "high" | "medium" | "low";
    try {
      maxAgeDays = parseIntegerOption(args["max-age-days"] ?? "180", {
        name: "max-age-days",
        min: 1,
        message: "--max-age-days must be a positive number",
      });
      minRelevance = parseChoiceOption(
        args["min-relevance"] ?? "low",
        ["high", "medium", "low"] as const,
        {
          name: "min-relevance",
          message: "--min-relevance must be one of: high, medium, low",
        },
      );
    } catch (error) {
      process.exitCode = reportCommandFailure(error);
      return;
    }
    const projectDir = resolveProjectRoot(process.cwd());
    const dryRun = args["dry-run"] === true || args.yes !== true;
    const cutoff = new Date();
    cutoff.setDate(cutoff.getDate() - maxAgeDays);

    const store = await MemoryStore.create(projectDir);
    try {
      const cutoffIso = cutoff.toISOString();
      const { candidates, deleted } = store.cleanupStaleMemories({
        cutoffIso,
        minRelevance,
        dryRun,
      });

      if (args.json === true) {
        writeJson({
          dryRun,
          deleted,
          candidates,
          cutoff: cutoffIso,
          minRelevance,
        }, 2);
        return;
      }

      if (candidates.length === 0) {
        writeStdoutLine("No stale memory entries to clean.");
        return;
      }

      if (!dryRun) {
        writeStdoutLine(`Deleted ${deleted} stale memory entr${deleted === 1 ? "y" : "ies"}.`);
      } else {
        writeStdoutLine(`Found ${candidates.length} candidate(s) for cleanup (dry-run):`);
        writeStdoutLine(dim("  (use --yes to perform deletion)"));
        writeStdoutLine("");
        writeStdoutLine(
          `  ${bold("ID".padEnd(12))} ${bold("Title".padEnd(30))} ${bold("Relevance".padEnd(10))} ${bold("Last accessed")}`,
        );
        writeStdoutLine(dim("  " + "\u2500".repeat(66)));
        for (const c of candidates) {
          const accessed = c.accessed_at ? c.accessed_at.slice(0, 10) : "never";
          writeStdoutLine(
            `  ${dim(escapeForDisplay(c.id).padEnd(12))} ${truncate(escapeForDisplay(c.title), 30).padEnd(30)} ${escapeForDisplay(c.relevance).padEnd(10)} ${escapeForDisplay(accessed)}`,
          );
        }
      }
    } finally {
      store.close();
    }
  },
});
