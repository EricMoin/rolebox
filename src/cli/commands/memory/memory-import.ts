/**
 * Memory import subcommand.
 *
 * Reads the JSON array produced by `memory export` (JSON format) and restores
 * entries through MemoryStore. Exact duplicates are skipped; an entry with the
 * same ID but different content is reported as a conflict.
 *
 * @module
 */

import { defineCommand } from "citty";
import { readFileSync } from "node:fs";
import type { MemoryEntry } from "../../../types.ts";
import { MemoryStore } from "../../../memory/store.ts";
import {
  MEMORY_CATEGORIES,
  MEMORY_RELEVANCE_LEVELS,
  MEMORY_SCOPES,
} from "../../../memory/types.ts";
import { escapeForDisplay } from "../../display-safety.ts";
import { reportCommandFailure, UsageError } from "../../support/errors.ts";
import { writeJson, writeStderrLine, writeStdoutLine } from "../../support/output.ts";
import { MEMORY_JSON_ARG, resolveProjectRoot, validateMemoryContent, validateMemoryTitle } from "./memory-helpers.ts";

export interface MemoryImportError {
  index: number;
  id?: string;
  error: string;
}

export interface MemoryImportResult {
  imported: number;
  skipped: number;
  failed: number;
  errors: MemoryImportError[];
}

type EntryValidation =
  | { ok: true; entry: MemoryEntry }
  | { ok: false; error: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

const ISO_TIMESTAMP_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|[+-](\d{2}):(\d{2}))$/;

function daysInMonth(year: number, month: number): number {
  if (month === 2) {
    return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0 ? 29 : 28;
  }
  return [4, 6, 9, 11].includes(month) ? 30 : 31;
}

function isIsoTimestamp(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const match = ISO_TIMESTAMP_PATTERN.exec(value);
  if (match === null) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month)) return false;
  if (Number(match[4]) > 23 || Number(match[5]) > 59 || Number(match[6]) > 59) return false;
  if (match[7] !== undefined && (Number(match[7]) > 23 || Number(match[8]) > 59)) return false;
  return Number.isFinite(Date.parse(value));
}

function validateImportedEntry(value: unknown): EntryValidation {
  if (!isRecord(value)) return { ok: false, error: "entry must be an object" };
  try {
    if (typeof value.id !== "string" || value.id.length === 0) {
      throw new UsageError("id must be a non-empty string");
    }
    if (typeof value.scope !== "string" || !MEMORY_SCOPES.some((scope) => scope === value.scope)) {
      throw new UsageError(`scope must be one of: ${MEMORY_SCOPES.join(", ")}`);
    }
    if (typeof value.role_id !== "string") {
      throw new UsageError("role_id must be a string");
    }
    if (value.scope !== "workspace" && value.role_id.trim().length === 0) {
      throw new UsageError("role_id must be non-empty for this scope");
    }
    if (typeof value.category !== "string" || !MEMORY_CATEGORIES.some((category) => category === value.category)) {
      throw new UsageError(`category must be one of: ${MEMORY_CATEGORIES.join(", ")}`);
    }
    const title = validateMemoryTitle(value.title);
    const content = validateMemoryContent(value.content);
    if (!isStringArray(value.tags)) {
      throw new UsageError("tags must be an array of strings");
    }
    if (typeof value.relevance !== "string" || !MEMORY_RELEVANCE_LEVELS.some((level) => level === value.relevance)) {
      throw new UsageError(`relevance must be one of: ${MEMORY_RELEVANCE_LEVELS.join(", ")}`);
    }
    if (!isIsoTimestamp(value.created_at)) {
      throw new UsageError("created_at must be an ISO timestamp string");
    }
    if (!isIsoTimestamp(value.updated_at)) {
      throw new UsageError("updated_at must be an ISO timestamp string");
    }
    if (value.accessed_at !== null && !isIsoTimestamp(value.accessed_at)) {
      throw new UsageError("accessed_at must be an ISO timestamp string or null");
    }
    if (typeof value.access_count !== "number" || !Number.isInteger(value.access_count) || value.access_count < 0) {
      throw new UsageError("access_count must be a non-negative integer");
    }
    if (value.session_id !== null && typeof value.session_id !== "string") {
      throw new UsageError("session_id must be a string or null");
    }
    if (!isStringArray(value.source_sessions)) {
      throw new UsageError("source_sessions must be an array of strings");
    }
    return {
      ok: true,
      entry: {
        id: value.id,
        scope: value.scope,
        role_id: value.role_id,
        category: value.category,
        title,
        content,
        tags: [...value.tags],
        relevance: value.relevance,
        created_at: value.created_at,
        updated_at: value.updated_at,
        accessed_at: value.accessed_at as string | null,
        access_count: value.access_count,
        session_id: value.session_id as string | null,
        source_sessions: [...value.source_sessions],
      },
    };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

function sameStrings(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

/** Compare the content identity of two entries, ignoring access metadata. */
function sameEntryContent(left: MemoryEntry, right: MemoryEntry): boolean {
  return left.scope === right.scope
    && left.role_id === right.role_id
    && left.category === right.category
    && left.title === right.title
    && left.content === right.content
    && left.relevance === right.relevance
    && left.session_id === right.session_id
    && sameStrings(left.tags, right.tags)
    && sameStrings(left.source_sessions, right.source_sessions);
}

function entryIdOf(value: unknown): string | undefined {
  if (!isRecord(value)) return undefined;
  return typeof value.id === "string" && value.id.length > 0 ? value.id : undefined;
}

function emitResult(result: MemoryImportResult, json: boolean): void {
  if (json) {
    writeJson(result, 2);
    return;
  }
  writeStdoutLine(`Imported: ${result.imported}`);
  writeStdoutLine(`Skipped: ${result.skipped}`);
  writeStdoutLine(`Failed: ${result.failed}`);
  for (const failure of result.errors) {
    const id = failure.id === undefined ? "" : ` (${escapeForDisplay(failure.id)})`;
    writeStderrLine(`Entry ${failure.index}${id} failed: ${escapeForDisplay(failure.error)}`);
  }
}

export const importCommand = defineCommand({
  meta: {
    name: "import",
    description: "Import memory entries from JSON produced by memory export",
  },
  args: {
    file: {
      type: "positional",
      required: true,
      description: "JSON file to import, or - to read stdin",
    },
    json: {
      ...MEMORY_JSON_ARG,
      description: "Output import counts as JSON",
    },
  },
  async run({ args }) {
    let parsed: unknown;
    try {
      let raw: string;
      try {
        raw = args.file === "-" ? readFileSync(0, "utf-8") : readFileSync(args.file, "utf-8");
      } catch {
        throw new UsageError("Could not read the memory import file");
      }
      try {
        parsed = JSON.parse(raw) as unknown;
      } catch {
        throw new UsageError("Import input is not valid JSON");
      }
      if (!Array.isArray(parsed)) {
        throw new UsageError("Import input must be a JSON array of memory entries");
      }
    } catch (error) {
      process.exitCode = reportCommandFailure(error);
      return;
    }

    const result: MemoryImportResult = { imported: 0, skipped: 0, failed: 0, errors: [] };
    if (parsed.length === 0) {
      emitResult(result, args.json === true);
      return;
    }

    const projectDir = resolveProjectRoot(process.cwd());
    const store = await MemoryStore.create(projectDir);
    try {
      for (const [index, value] of parsed.entries()) {
        const validation = validateImportedEntry(value);
        if (!validation.ok) {
          result.failed++;
          const id = entryIdOf(value);
          result.errors.push({
            index,
            ...(id === undefined ? {} : { id }),
            error: validation.error,
          });
          continue;
        }
        const entry = validation.entry;
        const existing = store.read(entry.id);
        if (existing !== null) {
          if (sameEntryContent(existing, entry)) {
            result.skipped++;
          } else {
            result.failed++;
            result.errors.push({
              index,
              id: entry.id,
              error: "conflicting entry with the same id already exists",
            });
          }
          continue;
        }
        try {
          store.importEntry(entry);
          result.imported++;
        } catch (error) {
          result.failed++;
          result.errors.push({
            index,
            id: entry.id,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
    } finally {
      store.close();
    }

    emitResult(result, args.json === true);
    if (result.failed > 0) process.exitCode = 1;
  },
});
