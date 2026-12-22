/**
 * Memory search subcommand.
 *
 * @module
 */

import { defineCommand } from "citty";
import { MemoryStore } from "../../../memory/store.ts";
import type { MemoryScope } from "../../../memory/types.ts";
import { bold, dim } from "../../format.ts";
import { escapeForDisplay } from "../../display-safety.ts";
import { parseIntegerOption, reportCommandFailure } from "../../support/errors.ts";
import { writeJson, writeStdoutLine } from "../../support/output.ts";
import {
  MEMORY_JSON_ARG,
  parseMemoryScopeFilter,
  resolveProjectRoot,
  truncate,
} from "./memory-helpers.ts";

export const searchCommand = defineCommand({
  meta: {
    name: "search",
    description: "Full-text search memory entries",
  },
  args: {
    query: {
      type: "positional",
      description: "Search query",
      required: true,
    },
    scope: {
      type: "string",
      description: "Filter by scope (workspace|workspace_role|role|both)",
      default: "both",
    },
    limit: {
      type: "string",
      description: "Max results (default: 10)",
      default: "10",
    },
    json: MEMORY_JSON_ARG,
  },
  async run({ args }) {
    let scope: MemoryScope | "both";
    let limit: number;
    try {
      scope = parseMemoryScopeFilter(args.scope ?? "both");
      limit = parseIntegerOption(args.limit ?? "10", {
        name: "limit",
        min: 0,
        message: "--limit must be a non-negative number",
      });
    } catch (error) {
      process.exitCode = reportCommandFailure(error);
      return;
    }
    const projectDir = resolveProjectRoot(process.cwd());
    const store = await MemoryStore.create(projectDir);
    try {
      const results = store.search({
        query: args.query,
        scope,
        limit,
      });

      if (args.json === true) {
        writeJson(results, 2);
        return;
      }

      if (results.length === 0) {
        writeStdoutLine(`No results for "${escapeForDisplay(args.query)}".`);
        return;
      }

      writeStdoutLine(
        `  ${bold("ID".padEnd(12))} ${bold("Title".padEnd(30))} ${bold("Category".padEnd(16))} ${bold("Relevance".padEnd(10))} ${bold("Content")}`,
      );
      writeStdoutLine(dim("  " + "\u2500".repeat(88)));
      for (const entry of results) {
        const snippet = truncate(escapeForDisplay(entry.content.replace(/\n/g, " ")), 200);
        writeStdoutLine(
          `  ${dim(escapeForDisplay(entry.id).padEnd(12))} ${truncate(escapeForDisplay(entry.title), 30).padEnd(30)} ${escapeForDisplay(entry.category || "-").padEnd(16)} ${escapeForDisplay(entry.relevance).padEnd(10)} ${snippet}`,
        );
      }
    } finally {
      store.close();
    }
  },
});
