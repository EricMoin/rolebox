/**
 * Memory delete subcommand.
 *
 * @module
 */

import { defineCommand } from "citty";
import { MemoryStore } from "../../../memory/store.ts";
import { escapeForDisplay } from "../../display-safety.ts";
import { reportFailureLine } from "../../support/errors.ts";
import { writeJson, writeStdoutLine } from "../../support/output.ts";
import {
  confirmDestructiveAction,
  readlinePrompt,
} from "../../support/prompt.ts";
import { MEMORY_JSON_ARG, resolveProjectRoot } from "./memory-helpers.ts";

export { readlinePrompt };

/** Injectable confirmation seam (defaults to node:readline/promises). */
export interface MemoryDeleteDeps {
  /** Read one line of input for the confirmation prompt. */
  prompt?: (question: string) => Promise<string>;
  /** Whether stdin is an interactive terminal. Defaults to process.stdin.isTTY. */
  isInteractive?: () => boolean;
  /** Project root override for tests. Defaults to resolveProjectRoot(cwd). */
  projectDir?: string;
}

export interface MemoryDeleteArgs {
  id: string;
  yes?: boolean;
  json?: boolean;
}

export async function runDeleteCommand(
  args: MemoryDeleteArgs,
  deps: MemoryDeleteDeps = {},
): Promise<void> {
  const projectDir = deps.projectDir ?? resolveProjectRoot(process.cwd());
  const jsonOutput = args.json === true;
  const store = await MemoryStore.create(projectDir);
  try {
    const confirmed = await confirmDestructiveAction({
      yes: args.yes === true,
      message: `Delete memory ${escapeForDisplay(args.id)}?`,
      nonInteractiveMessage: jsonOutput
        ? "`memory delete --json` is non-interactive; re-run with --yes to delete the memory entry."
        : "Confirmation requires an interactive terminal. Re-run with --yes to skip the prompt.",
      isInteractive: jsonOutput ? () => false : deps.isInteractive,
      prompt: deps.prompt,
    });
    if (!confirmed) return;

    const entry = store.read(args.id);
    if (!entry) {
      reportFailureLine(`Memory not found: ${escapeForDisplay(args.id)}`, { prefix: false });
      return;
    }

    store.delete(args.id);
    if (jsonOutput) {
      writeJson({ status: "deleted", id: args.id }, 2);
    } else {
      writeStdoutLine(`Deleted: ${escapeForDisplay(args.id)}`);
    }
  } finally {
    store.close();
  }
}

export const deleteCommand = defineCommand({
  meta: {
    name: "delete",
    description: "Delete a memory entry",
  },
  args: {
    id: {
      type: "positional",
      description: "Memory entry ID to delete",
      required: true,
    },
    yes: {
      type: "boolean",
      alias: ["y"],
      description: "Skip confirmation prompt",
    },
    json: {
      ...MEMORY_JSON_ARG,
      description: "Output the deleted entry result as JSON (requires --yes)",
    },
  },
  async run({ args }) {
    await runDeleteCommand({ id: args.id, yes: args.yes ?? false, json: args.json ?? false });
  },
});
