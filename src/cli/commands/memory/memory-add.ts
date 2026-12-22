/**
 * Memory add subcommand.
 *
 * @module
 */

import { defineCommand } from "citty";
import { MemoryStore } from "../../../memory/store.ts";
import { MEMORY_CATEGORIES, MEMORY_RELEVANCE_LEVELS } from "../../../memory/types.ts";
import { escapeForDisplay } from "../../display-safety.ts";
import { reportCommandFailure, UsageError } from "../../support/errors.ts";
import { writeJson, writeStdoutLine } from "../../support/output.ts";
import {
  MEMORY_JSON_ARG,
  parseListOption,
  parseMemoryCategory,
  parseMemoryRelevance,
  parseMemoryScope,
  resolveProjectRoot,
  validateMemoryContent,
  validateMemoryTitle,
} from "./memory-helpers.ts";

export const addCommand = defineCommand({
  meta: {
    name: "add",
    description: "Create a memory entry",
  },
  args: {
    title: {
      type: "positional",
      required: true,
      description: "Memory title",
    },
    content: {
      type: "string",
      required: true,
      description: "Memory content (Markdown)",
    },
    scope: {
      type: "string",
      description: "Scope (workspace|workspace_role|role; default: workspace)",
    },
    "role-id": {
      type: "string",
      description: "Role ID for workspace_role or role scope",
    },
    category: {
      type: "string",
      description: `Category (${MEMORY_CATEGORIES.join("|")}; default: note)`,
    },
    relevance: {
      type: "string",
      description: `Relevance (${MEMORY_RELEVANCE_LEVELS.join("|")}; default: medium)`,
    },
    tags: {
      type: "string",
      description: "Comma-separated tags",
    },
    "session-id": {
      type: "string",
      description: "Originating session ID",
    },
    "source-sessions": {
      type: "string",
      description: "Comma-separated supporting session IDs",
    },
    json: MEMORY_JSON_ARG,
  },
  async run({ args }) {
    let input: Parameters<MemoryStore["write"]>[0];
    try {
      const scope = parseMemoryScope(args.scope ?? "workspace");
      const title = validateMemoryTitle(args.title);
      const content = validateMemoryContent(args.content);
      const category = parseMemoryCategory(args.category ?? "note");
      const relevance = parseMemoryRelevance(args.relevance ?? "medium");
      const rawRoleId = args["role-id"];
      if (scope === "workspace") {
        if (rawRoleId !== undefined) {
          throw new UsageError("--role-id is only valid with --scope workspace_role or --scope role");
        }
      } else if (rawRoleId === undefined || rawRoleId.trim().length === 0) {
        throw new UsageError("--role-id is required when --scope is workspace_role or role");
      }
      const roleId = scope === "workspace" ? "shared" : rawRoleId!.trim();
      const rawSessionId = args["session-id"];
      const sessionId = rawSessionId === undefined || rawSessionId.trim().length === 0 ? null : rawSessionId;
      const tags = args.tags === undefined ? [] : parseListOption(args.tags);
      const sourceSessions = args["source-sessions"] === undefined
        ? []
        : parseListOption(args["source-sessions"]);
      input = {
        scope,
        role_id: roleId,
        category,
        title,
        content,
        relevance,
        tags,
        session_id: sessionId,
        source_sessions: sourceSessions,
      };
    } catch (error) {
      process.exitCode = reportCommandFailure(error);
      return;
    }

    const projectDir = resolveProjectRoot(process.cwd());
    const store = await MemoryStore.create(projectDir);
    try {
      const id = store.write(input);
      if (args.json === true) {
        const entry = store.read(id);
        if (entry === null) throw new Error("Created memory entry could not be read back");
        writeJson(entry, 2);
      } else {
        writeStdoutLine(`Created: ${escapeForDisplay(id)}`);
      }
    } finally {
      store.close();
    }
  },
});
