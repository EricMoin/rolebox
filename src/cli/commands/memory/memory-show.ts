/**
 * Memory show subcommand.
 *
 * @module
 */

import { defineCommand } from "citty";
import { MemoryStore } from "../../../memory/store.ts";
import { bold, dim } from "../../format.ts";
import { escapeForDisplay, escapeMultilineForDisplay } from "../../display-safety.ts";
import { reportFailureLine } from "../../support/errors.ts";
import { writeJson, writeStdoutLine } from "../../support/output.ts";
import { MEMORY_JSON_ARG, resolveProjectRoot } from "./memory-helpers.ts";

export const showCommand = defineCommand({
  meta: {
    name: "show",
    description: "Show full details of a memory entry",
  },
  args: {
    id: {
      type: "positional",
      description: "Memory entry ID",
      required: true,
    },
    json: MEMORY_JSON_ARG,
  },
  async run({ args }) {
    const projectDir = resolveProjectRoot(process.cwd());
    const store = await MemoryStore.create(projectDir);
    try {
      const entry = store.read(args.id);
      if (!entry) {
        reportFailureLine(`Memory not found: ${escapeForDisplay(args.id)}`, { prefix: false });
        return;
      }

      if (args.json === true) {
        writeJson(entry, 2);
        return;
      }

      writeStdoutLine("");
      writeStdoutLine(`  ${bold(escapeForDisplay(entry.title))}`);
      writeStdoutLine(dim("  " + "\u2500".repeat(50)));
      writeStdoutLine(`  ${dim("ID:".padEnd(14))} ${escapeForDisplay(entry.id)}`);
      writeStdoutLine(`  ${dim("Scope:".padEnd(14))} ${escapeForDisplay(entry.scope)}`);
      if (entry.role_id) writeStdoutLine(`  ${dim("Role:".padEnd(14))} ${escapeForDisplay(entry.role_id)}`);
      if (entry.category) writeStdoutLine(`  ${dim("Category:".padEnd(14))} ${escapeForDisplay(entry.category)}`);
      writeStdoutLine(`  ${dim("Relevance:".padEnd(14))} ${escapeForDisplay(entry.relevance)}`);
      writeStdoutLine(`  ${dim("Created:".padEnd(14))} ${escapeForDisplay(entry.created_at)}`);
      writeStdoutLine(`  ${dim("Updated:".padEnd(14))} ${escapeForDisplay(entry.updated_at)}`);
      writeStdoutLine(`  ${dim("Accessed:".padEnd(14))} ${escapeForDisplay(entry.accessed_at ?? "never")}`);
      writeStdoutLine(`  ${dim("Access count:".padEnd(14))} ${entry.access_count}`);
      if (entry.tags && entry.tags.length > 0) {
        writeStdoutLine(`  ${dim("Tags:".padEnd(14))} ${entry.tags.map(escapeForDisplay).join(", ")}`);
      }
      if (entry.session_id) writeStdoutLine(`  ${dim("Session:".padEnd(14))} ${escapeForDisplay(entry.session_id)}`);
      if (entry.source_sessions && entry.source_sessions.length > 0) {
        writeStdoutLine(`  ${dim("Source sessions:".padEnd(14))} ${entry.source_sessions.map(escapeForDisplay).join(", ")}`);
      }
      writeStdoutLine("");
      writeStdoutLine(`  ${bold("Content")}`);
      writeStdoutLine(dim("  " + "\u2500".repeat(50)));
      writeStdoutLine(`  ${escapeMultilineForDisplay(entry.content)}`);
      writeStdoutLine("");
    } finally {
      store.close();
    }
  },
});
