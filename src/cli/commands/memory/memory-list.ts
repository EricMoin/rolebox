/**
 * Memory list subcommand.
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

export const listCommand = defineCommand({
  meta: {
    name: "list",
    description: "List memory entries",
  },
  args: {
    scope: {
      type: "string",
      description: "Filter by scope (workspace|workspace_role|role|both)",
      default: "both",
    },
    category: {
      type: "string",
      description: "Filter by category",
    },
    limit: {
      type: "string",
      description: "Max entries (default: 20)",
      default: "20",
    },
    sort: {
      type: "string",
      description: "Sort order (recent|relevance|accessed)",
      default: "recent",
    },
    json: MEMORY_JSON_ARG,
  },
  async run({ args }) {
    let scope: MemoryScope | "both";
    let limit: number;
    try {
      scope = parseMemoryScopeFilter(args.scope ?? "both");
      limit = parseIntegerOption(args.limit ?? "20", {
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
      const entries = store.list({
        scope,
        category: args.category,
        limit,
        sort: (args.sort ?? "recent") as "recent" | "relevance" | "accessed",
      });

      if (args.json === true) {
        writeJson(entries, 2);
        return;
      }

      if (entries.length === 0) {
        writeStdoutLine("No memory entries found.");
        return;
      }

      writeStdoutLine(
        `  ${bold("ID".padEnd(12))} ${bold("Title".padEnd(30))} ${bold("Category".padEnd(16))} ${bold("Relevance".padEnd(10))} ${bold("Updated")}`,
      );
      writeStdoutLine(dim("  " + "\u2500".repeat(88)));
      for (const entry of entries) {
        writeStdoutLine(
          `  ${dim(escapeForDisplay(entry.id).padEnd(12))} ${truncate(escapeForDisplay(entry.title), 30).padEnd(30)} ${escapeForDisplay(entry.category || "-").padEnd(16)} ${escapeForDisplay(entry.relevance).padEnd(10)} ${escapeForDisplay(entry.updated_at.slice(0, 10))}`,
        );
      }
    } finally {
      store.close();
    }
  },
});
