/**
 * Memory update subcommand.
 *
 * @module
 */

import { defineCommand } from "citty";
import type { MemoryEntry } from "../../../types.ts";
import { MemoryStore } from "../../../memory/store.ts";
import { MEMORY_CATEGORIES, MEMORY_RELEVANCE_LEVELS } from "../../../memory/types.ts";
import { escapeForDisplay } from "../../display-safety.ts";
import { reportCommandFailure, reportFailureLine, UsageError } from "../../support/errors.ts";
import { writeJson, writeStdoutLine } from "../../support/output.ts";
import {
  MEMORY_JSON_ARG,
  parseListOption,
  parseMemoryCategory,
  parseMemoryRelevance,
  resolveProjectRoot,
  validateMemoryContent,
  validateMemoryTitle,
} from "./memory-helpers.ts";

export const updateCommand = defineCommand({
  meta: {
    name: "update",
    description: "Update fields of an existing memory entry",
  },
  args: {
    id: {
      type: "positional",
      required: true,
      description: "Memory entry ID to update",
    },
    title: {
      type: "string",
      description: "New memory title",
    },
    content: {
      type: "string",
      description: "New memory content (Markdown)",
    },
    category: {
      type: "string",
      description: `Category (${MEMORY_CATEGORIES.join("|")})`,
    },
    relevance: {
      type: "string",
      description: `Relevance (${MEMORY_RELEVANCE_LEVELS.join("|")})`,
    },
    tags: {
      type: "string",
      description: "Replace tags with a comma-separated list (empty string clears)",
    },
    "session-id": {
      type: "string",
      description: "Set the originating session ID (empty string clears)",
    },
    "source-sessions": {
      type: "string",
      description: "Additional supporting session IDs to merge (comma-separated)",
    },
    json: MEMORY_JSON_ARG,
  },
  async run({ args }) {
    const fields: Partial<MemoryEntry> = {};
    try {
      let provided = false;
      if (args.title !== undefined) {
        provided = true;
        fields.title = validateMemoryTitle(args.title);
      }
      if (args.content !== undefined) {
        provided = true;
        fields.content = validateMemoryContent(args.content);
      }
      if (args.category !== undefined) {
        provided = true;
        fields.category = parseMemoryCategory(args.category);
      }
      if (args.relevance !== undefined) {
        provided = true;
        fields.relevance = parseMemoryRelevance(args.relevance);
      }
      if (args.tags !== undefined) {
        provided = true;
        fields.tags = parseListOption(args.tags);
      }
      if (args["session-id"] !== undefined) {
        provided = true;
        const sessionId = args["session-id"];
        fields.session_id = sessionId.trim().length === 0 ? null : sessionId;
      }
      if (args["source-sessions"] !== undefined) {
        const sourceSessions = parseListOption(args["source-sessions"]);
        if (sourceSessions.length === 0) {
          throw new UsageError("--source-sessions requires at least one session ID");
        }
        provided = true;
        fields.source_sessions = sourceSessions;
      }
      if (!provided) {
        throw new UsageError("Specify at least one field to update.");
      }
    } catch (error) {
      process.exitCode = reportCommandFailure(error);
      return;
    }

    const projectDir = resolveProjectRoot(process.cwd());
    const store = await MemoryStore.create(projectDir);
    try {
      const existing = store.read(args.id);
      if (existing === null) {
        reportFailureLine(`Memory not found: ${escapeForDisplay(args.id)}`, { prefix: false });
        return;
      }
      if (!store.update(args.id, fields)) {
        reportFailureLine(`Memory not found: ${escapeForDisplay(args.id)}`, { prefix: false });
        return;
      }
      if (args.json === true) {
        const updated = store.read(args.id);
        if (updated === null) throw new Error("Updated memory entry could not be read back");
        writeJson(updated, 2);
      } else {
        writeStdoutLine(`Updated: ${escapeForDisplay(args.id)}`);
      }
    } finally {
      store.close();
    }
  },
});
