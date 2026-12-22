/**
 * Memory export subcommand.
 *
 * @module
 */

import { defineCommand } from "citty";
import { writeFileSync } from "node:fs";
import { MemoryStore, type MemoryListSummary } from "../../../memory/store.ts";
import type { MemoryScope } from "../../../memory/types.ts";
import {
  escapeForDisplay,
  escapeMultilineForDisplay,
  stringifyJsonForDisplay,
} from "../../display-safety.ts";
import {
  parseChoiceOption,
  parseIntegerOption,
  reportCommandFailure,
  UsageError,
} from "../../support/errors.ts";
import { writeJson, writeStdoutLine } from "../../support/output.ts";
import { MEMORY_JSON_ARG, parseMemoryScopeFilter, resolveProjectRoot } from "./memory-helpers.ts";

const DEFAULT_LIMIT = 1000;
const PAGE_SIZE = 1000;

function sortProjectEntries(entries: MemoryListSummary[]): MemoryListSummary[] {
  return entries.sort(
    (a, b) => b.updated_at.localeCompare(a.updated_at) || a.id.localeCompare(b.id),
  );
}

function listAllForScope(store: MemoryStore, scope: string): MemoryListSummary[] {
  const entries: MemoryListSummary[] = [];
  for (;;) {
    const page = store.list({ scope, limit: PAGE_SIZE, offset: entries.length });
    entries.push(...page);
    if (page.length < PAGE_SIZE) return entries;
  }
}

export const exportCommand = defineCommand({
  meta: {
    name: "export",
    description: "Export memory entries to markdown or json",
  },
  args: {
    scope: {
      type: "string",
      description: "Scopes to export (workspace|workspace_role|role|both). Defaults to the two project scopes.",
    },
    format: {
      type: "string",
      description: "Output format (markdown|json; default: markdown)",
    },
    output: {
      type: "string",
      alias: ["o"],
      description: "Write to file instead of stdout",
    },
    limit: {
      type: "string",
      description: "Maximum entries to export (default: 1000)",
    },
    offset: {
      type: "string",
      description: "Skip this many entries before exporting (default: 0)",
    },
    all: {
      type: "boolean",
      description: "Export all matching entries instead of the default 1000-entry cap",
    },
    json: {
      ...MEMORY_JSON_ARG,
      description: "Output JSON (shorthand for --format json)",
    },
  },
  async run({ args }) {
    let format: "markdown" | "json";
    let scope: MemoryScope | "both" | undefined;
    let all: boolean;
    let limit: number;
    let offset: number;
    try {
      scope = args.scope === undefined ? undefined : parseMemoryScopeFilter(args.scope);
      if (args.json === true && args.format !== undefined && args.format !== "json") {
        parseChoiceOption(args.format, ["markdown", "json"] as const, {
          name: "format",
          message: `Unknown format "${escapeForDisplay(args.format)}". Use "markdown" or "json".`,
        });
        throw new UsageError("--json cannot be combined with --format markdown");
      }
      const rawFormat = args.json === true ? "json" : (args.format ?? "markdown");
      format = parseChoiceOption(rawFormat, ["markdown", "json"] as const, {
        name: "format",
        message: `Unknown format "${escapeForDisplay(rawFormat)}". Use "markdown" or "json".`,
      });
      all = args.all === true;
      if (all && (args.limit !== undefined || args.offset !== undefined)) {
        throw new UsageError("--all cannot be combined with --limit or --offset");
      }
      limit = all
        ? 0
        : parseIntegerOption(args.limit ?? String(DEFAULT_LIMIT), {
          name: "limit",
          min: 0,
          message: "--limit must be a non-negative number",
        });
      offset = all
        ? 0
        : parseIntegerOption(args.offset ?? "0", {
          name: "offset",
          min: 0,
          message: "--offset must be a non-negative number",
        });
    } catch (error) {
      process.exitCode = reportCommandFailure(error);
      return;
    }

    const projectDir = resolveProjectRoot(process.cwd());
    const store = await MemoryStore.create(projectDir);
    try {
      let summaries: MemoryListSummary[];
      if (scope === undefined) {
        // Merge the complete project ordering before slicing so every page is
        // a slice of the same total order as --all, including timestamp ties.
        const merged = sortProjectEntries([
          ...listAllForScope(store, "workspace"),
          ...listAllForScope(store, "workspace_role"),
        ]);
        summaries = all ? merged : merged.slice(offset, offset + limit);
      } else if (all) {
        summaries = listAllForScope(store, scope);
      } else {
        summaries = store.list({ scope, limit, offset });
      }

      const jsonFlag = args.json === true;

      if (format === "json") {
        const entries = summaries
          .map((summary) => store.read(summary.id))
          .filter((entry): entry is NonNullable<typeof entry> => entry !== null);
        // JSON export always emits a JSON array (or writes it to --output),
        // including on an empty store, so --format json and --json agree.
        const output = stringifyJsonForDisplay(entries, 2) + "\n";
        if (args.output) {
          writeFileSync(args.output, output, "utf-8");
          if (jsonFlag) {
            writeJson({ exported: entries.length, output: args.output }, 2);
          } else {
            writeStdoutLine(`Exported to ${escapeForDisplay(args.output)}`);
          }
        } else {
          writeJson(entries, 2);
        }
        return;
      }

      if (summaries.length === 0) {
        writeStdoutLine("No memory entries to export.");
        return;
      }

      const lines: string[] = [];
      lines.push("# Memory Export");
      lines.push("");
      lines.push(`Exported on ${new Date().toISOString()}`);
      lines.push("");

      for (const summary of summaries) {
        const entry = store.read(summary.id);
        if (!entry) continue;

        lines.push(`## ${escapeForDisplay(entry.title)}`);
        lines.push("");
        lines.push(`- **ID:** ${escapeForDisplay(entry.id)}`);
        lines.push(`- **Scope:** ${escapeForDisplay(entry.scope)}`);
        if (entry.role_id) lines.push(`- **Role:** ${escapeForDisplay(entry.role_id)}`);
        if (entry.category) lines.push(`- **Category:** ${escapeForDisplay(entry.category)}`);
        lines.push(`- **Relevance:** ${escapeForDisplay(entry.relevance)}`);
        lines.push(`- **Created:** ${escapeForDisplay(entry.created_at)}`);
        lines.push(`- **Updated:** ${escapeForDisplay(entry.updated_at)}`);
        lines.push(`- **Accessed:** ${escapeForDisplay(entry.accessed_at ?? "never")}`);
        lines.push(`- **Access count:** ${entry.access_count}`);
        if (entry.tags && entry.tags.length > 0) {
          lines.push(`- **Tags:** ${entry.tags.map(escapeForDisplay).join(", ")}`);
        }
        lines.push("");
        lines.push(escapeMultilineForDisplay(entry.content));
        lines.push("");
      }

      const output = lines.join("\n");
      if (args.output) {
        writeFileSync(args.output, output, "utf-8");
        writeStdoutLine(`Exported to ${escapeForDisplay(args.output)}`);
      } else {
        writeStdoutLine(output);
      }
    } finally {
      store.close();
    }
  },
});
