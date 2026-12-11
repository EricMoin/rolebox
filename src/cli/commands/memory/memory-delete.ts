/**
 * Memory delete subcommand.
 *
 * @module
 */

import { defineCommand } from "citty";
import { createInterface } from "node:readline/promises";
import type { Readable, Writable } from "node:stream";
import { MemoryStore } from "../../../memory/store.ts";
import { resolveProjectRoot } from "./memory-helpers.ts";

/** Injectable confirmation seam (defaults to node:readline/promises). */
export interface MemoryDeleteDeps {
  /** Read one line of input for the confirmation prompt. */
  prompt?: (question: string) => Promise<string>;
  /** Whether stdin is an interactive terminal. Defaults to process.stdin.isTTY. */
  isInteractive?: () => boolean;
  /** Project root override for tests. Defaults to resolveProjectRoot(cwd). */
  projectDir?: string;
}

/**
 * Prompt for one line using node:readline/promises.
 *
 * Node has no browser-global `prompt()`; this is the production
 * implementation, exposed with stream injection so tests exercise it too.
 */
export async function readlinePrompt(
  question: string,
  streams: { input?: Readable; output?: Writable } = {},
): Promise<string> {
  const rl = createInterface({
    input: streams.input ?? process.stdin,
    output: streams.output ?? process.stdout,
  });
  try {
    return await rl.question(question);
  } finally {
    rl.close();
  }
}

export interface MemoryDeleteArgs {
  id: string;
  yes?: boolean;
}

export async function runDeleteCommand(
  args: MemoryDeleteArgs,
  deps: MemoryDeleteDeps = {},
): Promise<void> {
  const projectDir = deps.projectDir ?? resolveProjectRoot(process.cwd());
  const store = await MemoryStore.create(projectDir);
  try {
    // Confirm unless --yes
    if (!args.yes) {
      // Refuse to block on a non-interactive stdin read; require --yes instead.
      const interactive = deps.isInteractive
        ? deps.isInteractive()
        : Boolean(process.stdin.isTTY);
      if (!interactive) {
        console.error(
          "Error: Confirmation requires an interactive terminal. Re-run with --yes to skip the prompt.",
        );
        process.exitCode = 1;
        return;
      }
      console.log(`Delete memory ${args.id}? (y/N)`);
      const ask = deps.prompt ?? ((question: string) => readlinePrompt(question));
      const answer = ((await ask("")) ?? "").trim().toLowerCase();
      if (answer !== "y" && answer !== "yes") {
        console.log("Cancelled.");
        return;
      }
    }

    const entry = store.read(args.id);
    if (!entry) {
      console.log(`Not found: ${args.id}`);
      return;
    }

    store.delete(args.id);
    console.log(`Deleted: ${args.id}`);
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
  },
  async run({ args }) {
    await runDeleteCommand({ id: args.id, yes: args.yes ?? false });
  },
});
