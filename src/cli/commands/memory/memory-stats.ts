/**
 * Memory stats subcommand.
 *
 * @module
 */

import { defineCommand } from "citty";
import { MemoryStore } from "../../../memory/store.ts";
import { bold, dim, cyan } from "../../format.ts";
import { escapeForDisplay } from "../../display-safety.ts";
import { writeJson, writeStdoutLine } from "../../support/output.ts";
import { MEMORY_JSON_ARG, resolveProjectRoot } from "./memory-helpers.ts";

export const statsCommand = defineCommand({
  meta: {
    name: "stats",
    description: "Show memory store statistics",
  },
  args: {
    json: MEMORY_JSON_ARG,
  },
  async run({ args }) {
    const projectDir = resolveProjectRoot(process.cwd());
    const store = await MemoryStore.create(projectDir);
    try {
      const s = store.stats();

      if (args.json === true) {
        writeJson(s, 2);
        return;
      }

      writeStdoutLine("");
      writeStdoutLine(`  ${bold("Memory Store Statistics")}`);
      writeStdoutLine(dim("  " + "\u2500".repeat(36)));
      writeStdoutLine(`  ${dim("Total entries:".padEnd(18))} ${cyan(String(s.total))}`);

      writeStdoutLine(`  ${dim("By scope:".padEnd(18))}`);
      const scopeKeys = Object.keys(s.byScope);
      if (scopeKeys.length === 0) {
        writeStdoutLine(`    ${dim("(none)")}`);
      } else {
        for (const key of scopeKeys) {
          writeStdoutLine(`    ${escapeForDisplay(key).padEnd(12)} ${cyan(String(s.byScope[key]))}`);
        }
      }

      writeStdoutLine(`  ${dim("By category:".padEnd(18))}`);
      const catKeys = Object.keys(s.byCategory);
      if (catKeys.length === 0) {
        writeStdoutLine(`    ${dim("(none)")}`);
      } else {
        for (const key of catKeys) {
          const label = escapeForDisplay(key || "(uncategorized)");
          writeStdoutLine(`    ${label.padEnd(16)} ${cyan(String(s.byCategory[key]))}`);
        }
      }

      writeStdoutLine(`  ${dim("By relevance:".padEnd(18))}`);
      const relKeys = Object.keys(s.byRelevance);
      if (relKeys.length === 0) {
        writeStdoutLine(`    ${dim("(none)")}`);
      } else {
        for (const key of relKeys) {
          writeStdoutLine(`    ${escapeForDisplay(key).padEnd(10)} ${cyan(String(s.byRelevance[key]))}`);
        }
      }

      writeStdoutLine("");
    } finally {
      store.close();
    }
  },
});
