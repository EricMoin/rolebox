/**
 * Checkpoint clean subcommand.
 *
 * Removes expired checkpoints (older than DEFAULT_CHECKPOINT_TTL_MS) through
 * FileSystemCheckpointStore, which owns checkpoint parsing, expiry and file
 * removal. Accepts `--all` to remove ALL checkpoint files regardless of TTL,
 * `--dry-run` to preview without mutation, and `--yes` to skip the interactive
 * confirmation (required for non-TTY deletion in both expired-only and `--all`
 * modes).
 *
 * @module
 */

import { defineCommand } from "citty";
import { resolveProjectRoot } from "../../fs-utils.ts";
import { DEFAULT_CHECKPOINT_TTL_MS } from "../../../dispatch/config.ts";
import { FileSystemCheckpointStore } from "../../../dispatch/checkpoint/checkpoint-store.ts";
import { fullPrompts, requireInteractive, TtyRequiredError } from "../../support/prompt.ts";
import { writeJson } from "../../support/output.ts";

const clack = fullPrompts;

export const cleanCommand = defineCommand({
  meta: {
    name: "clean",
    description: "Remove expired or all checkpoints",
  },
  args: {
    all: {
      type: "boolean",
      alias: ["a"],
      description: "Remove ALL checkpoints regardless of TTL",
    },
    "dry-run": {
      type: "boolean",
      description: "Preview what would be removed without changing files",
    },
    yes: {
      type: "boolean",
      alias: ["y"],
      description: "Skip the interactive confirmation for expired-only or --all cleanup (required in non-TTY sessions)",
    },
    json: {
      type: "boolean",
      description: "Output cleanup counts as JSON (requires --yes unless --dry-run)",
    },
  },
  async run({ args }) {
    const projectDir = resolveProjectRoot(process.cwd());
    const store = new FileSystemCheckpointStore(projectDir);
    const all = args.all === true;
    const dryRun = args["dry-run"] === true;
    const yes = args.yes === true;
    const jsonOutput = args.json === true;

    if (jsonOutput) {
      if (!dryRun && !yes) {
        throw new TtyRequiredError(
          "`checkpoint clean --json` is non-interactive; re-run with --yes to remove checkpoints or --dry-run to preview.",
        );
      }
      const result = all
        ? await store.cleanupCheckpoints({ all: true, dryRun })
        : await store.cleanupCheckpoints({ ttlMs: DEFAULT_CHECKPOINT_TTL_MS, dryRun });
      writeJson({
        mode: all ? "all" : "expired",
        dryRun,
        directoryExists: result.directoryExists,
        filesScanned: result.filesScanned,
        matchedEntries: result.matchedEntries,
        removedEntries: result.removedEntries,
        removedFiles: result.removedFiles,
        rewrittenFiles: result.rewrittenFiles,
      });
      return;
    }

    if (!dryRun && !yes) {
      // ── Confirm before deleting checkpoints ────────────────────
      requireInteractive(
        all
          ? "--all requires an interactive terminal for confirmation. Re-run with --yes to skip the prompt or --dry-run to preview."
          : "checkpoint clean requires an interactive terminal for confirmation. Re-run with --yes to remove expired checkpoints or --dry-run to preview.",
      );

      clack.intro("checkpoint clean");

      const confirmed = await clack.confirm({
        message: all
          ? "Remove ALL checkpoints? This cannot be undone."
          : "Remove expired checkpoints? This cannot be undone.",
        active: all ? "Yes, remove all" : "Yes, remove expired",
        inactive: "No, cancel",
        initialValue: false,
      });

      if (clack.isCancel(confirmed) || !confirmed) {
        clack.cancel("Operation cancelled.");
        return;
      }
    } else {
      clack.intro("checkpoint clean");
    }

    if (all) {
      const result = await store.cleanupCheckpoints({ all: true, dryRun });
      if (!result.directoryExists) {
        clack.log.info("No checkpoint directory found. Nothing to clean.");
        clack.outro("Done.");
        return;
      }
      if (result.filesScanned === 0) {
        clack.log.info("No checkpoints found.");
        clack.outro("Done.");
        return;
      }
      if (dryRun) {
        clack.log.info(`Dry run: would remove ${result.removedFiles} checkpoint file(s).`);
      } else {
        clack.log.success(`Removed ${result.removedFiles} checkpoint file(s).`);
      }
      clack.outro("Done.");
      return;
    }

    // ── Clean expired checkpoints only ─────────────────────────
    const result = await store.cleanupCheckpoints({
      ttlMs: DEFAULT_CHECKPOINT_TTL_MS,
      dryRun,
    });

    if (!result.directoryExists) {
      clack.log.info("No checkpoint directory found. Nothing to clean.");
      clack.outro("Done.");
      return;
    }
    if (result.filesScanned === 0) {
      clack.log.info("No checkpoints found.");
      clack.outro("Done.");
      return;
    }
    if (result.matchedEntries === 0 && result.rewrittenFiles === 0 && result.removedFiles === 0) {
      clack.log.info("No expired checkpoints found.");
      clack.outro("Done.");
      return;
    }

    if (dryRun) {
      clack.log.info(
        result.removedEntries > 0
          ? `Dry run: would remove ${result.removedEntries} expired checkpoint(s).`
          : `Dry run: would remove ${result.removedFiles} empty checkpoint file(s).`,
      );
      clack.outro("Done.");
      return;
    }

    if (result.matchedEntries === 0) {
      clack.log.info(`Found ${result.removedFiles} empty checkpoint file(s).`);
      clack.log.success(`Removed ${result.removedFiles} empty checkpoint file(s).`);
    } else {
      clack.log.info(`Found ${result.matchedEntries} expired checkpoint(s).`);
      clack.log.success(`Removed ${result.removedEntries} expired checkpoint(s).`);
    }
    clack.outro("Done.");
  },
});
