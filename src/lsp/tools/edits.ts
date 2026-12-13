/** Shared text-edit application, path confinement and atomic LSP writes. */

import { fileURLToPath } from "node:url";
import { normalizeDocumentUri } from "../uri.ts";
import { positionToOffset } from "../position.ts";
import type { LspClientManager } from "../client-manager.ts";
import type { LspDocumentManager } from "../document-manager.ts";
import type { TextEdit, WorkspaceEdit } from "../types.ts";
import { extractLanguageId } from "./utils.ts";
import { createSubLogger } from "../../logger.ts";
import { errorText } from "../../utils/error-text.ts";
import { resolveWithinRoot } from "../../utils/workspace-path.ts";
import { withPathLocks } from "../../hashline/path-lock.ts";
import { atomicWriteFile, atomicWriteBatch, verifyFileUnchanged } from "../../hashline/atomic-write.ts";
import { canonicalizeFileContent, computeFileVersion } from "../../hashline/hash.ts";

/** Shared refusal trailer: these guards run before any filesystem write. */
export const NO_FILES_WRITTEN = "No files were written.";

const log = createSubLogger("lsp:edits");

export class LspInvalidTextEditError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LspInvalidTextEditError";
  }
}

interface ResolvedTextEdit {
  readonly start: number;
  readonly end: number;
  readonly newText: string;
  readonly index: number;
}

/**
 * Apply non-overlapping LSP text edits against the original `content`.
 *
 * Every range is converted to UTF-16 code unit offsets once, validated for
 * reversed or overlapping ranges, then applied in-order while slicing the
 * untouched original content. Invalid edits throw before any content is
 * produced so callers cannot write a partial or corrupted result.
 */
export function applyTextEdits(content: string, edits: readonly TextEdit[]): string {
  const resolved: ResolvedTextEdit[] = edits.map((edit, index) => {
    const start = positionToOffset(content, edit.range.start);
    const end = positionToOffset(content, edit.range.end);
    if (start > end) {
      throw new LspInvalidTextEditError(
        `Invalid LSP text edit #${index}: range start (${edit.range.start.line}:${edit.range.start.character}) ` +
        `resolves after range end (${edit.range.end.line}:${edit.range.end.character}).`,
      );
    }
    return { start, end, newText: edit.newText, index };
  });

  resolved.sort((a, b) => a.start - b.start || a.end - b.end || a.index - b.index);

  let previous: ResolvedTextEdit | undefined;
  for (const edit of resolved) {
    if (previous && edit.start < previous.end) {
      throw new LspInvalidTextEditError(
        `Overlapping LSP text edits: edit #${previous.index} [${previous.start}, ${previous.end}) ` +
        `overlaps edit #${edit.index} [${edit.start}, ${edit.end}).`,
      );
    }
    previous = edit;
  }

  const parts: string[] = [];
  let cursor = 0;
  for (const edit of resolved) {
    parts.push(content.slice(cursor, edit.start), edit.newText);
    cursor = edit.end;
  }
  parts.push(content.slice(cursor));
  return parts.join("");
}

/** Resolve one edit target under the workspace root, refusing escapes. */
export function resolveWorkspaceEditPath(root: string, candidate: string): string {
  try {
    return resolveWithinRoot(root, candidate);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`Refusing to edit a path outside the workspace: ${detail}`);
  }
}

/** Convert a file:// WorkspaceEdit URI into a confined workspace path. */
export function pathFromFileUri(root: string, uri: string): string {
  let parsed: URL;
  try {
    parsed = new URL(uri);
  } catch {
    throw new Error(`Refusing workspace edit for malformed URI: ${uri}`);
  }
  if (parsed.protocol !== "file:") {
    throw new Error(`Refusing workspace edit for non-file URI scheme: ${parsed.protocol}`);
  }
  let path: string;
  try {
    path = fileURLToPath(parsed);
  } catch {
    throw new Error(`Refusing workspace edit for invalid file URI: ${uri}`);
  }
  return resolveWorkspaceEditPath(root, path);
}

export interface CollectedTextEditTarget {
  readonly uri: string;
  readonly filePath: string;
  readonly edits: TextEdit[];
  /** Document versions declared in `documentChanges` (absent for `changes`). */
  readonly versions: (number | null)[];
}

export interface CollectedWorkspaceEdit {
  readonly targets: CollectedTextEditTarget[];
  readonly resourceOperations: string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Parse a WorkspaceEdit into path-confined, per-file text-edit targets.
 *
 * Per LSP semantics, the mere presence of `documentChanges` makes it
 * authoritative and `changes` is not merged in; malformed shapes are refused.
 * File resource operations are reported separately so each tool can enforce its
 * own behavior instead of silently applying a partial edit.
 */
export function collectWorkspaceTextEdits(edit: WorkspaceEdit, root: string): CollectedWorkspaceEdit {
  const byPath = new Map<string, CollectedTextEditTarget>();
  const resourceOperations: string[] = [];
  const add = (uri: unknown, edits: unknown, version?: unknown): void => {
    if (typeof uri !== "string" || !Array.isArray(edits)) {
      throw new Error("Malformed WorkspaceEdit: text edit target must be a URI and an edits array");
    }
    if (version !== undefined && version !== null && typeof version !== "number") {
      throw new Error("Malformed WorkspaceEdit: textDocument.version must be a number or null");
    }
    const filePath = pathFromFileUri(root, uri);
    const existing = byPath.get(filePath);
    if (existing) {
      existing.edits.push(...(edits as TextEdit[]));
      if (version !== undefined) existing.versions.push(version as number | null);
    } else {
      byPath.set(filePath, {
        uri,
        filePath,
        edits: [...(edits as TextEdit[])],
        versions: version === undefined ? [] : [version as number | null],
      });
    }
  };

  if ("documentChanges" in edit) {
    if (!Array.isArray(edit.documentChanges)) {
      throw new Error("Malformed WorkspaceEdit: documentChanges must be an array");
    }
    for (const change of edit.documentChanges) {
      if (!isRecord(change)) throw new Error("Malformed WorkspaceEdit: documentChanges entry must be an object");
      if (change.kind === "create" || change.kind === "rename" || change.kind === "delete") {
        resourceOperations.push(change.kind);
        continue;
      }
      if (!isRecord(change.textDocument)) {
        throw new Error("Malformed WorkspaceEdit: documentChanges entry is not a textDocument edit or file operation");
      }
      add(change.textDocument.uri, change.edits, change.textDocument.version);
    }
  } else if (edit.changes) {
    for (const [uri, edits] of Object.entries(edit.changes)) add(uri, edits);
  }
  return { targets: [...byPath.values()], resourceOperations };
}

/** Refuse edits containing file resource operations that this client cannot apply. */
export function assertNoResourceOperations(collected: CollectedWorkspaceEdit): void {
  if (collected.resourceOperations.length === 0) return;
  throw new Error(
    "Refusing workspace edit with unsupported file resource operation(s) " +
    `(${collected.resourceOperations.join(", ")}). ${NO_FILES_WRITTEN}`,
  );
}

/**
 * Verify versioned documentChanges against the synchronized document versions.
 * A versioned edit computed for another version (or for a document that is not
 * open) would apply to content the server did not see, so it is refused.
 */
export function assertWorkspaceEditVersions(
  targets: readonly CollectedTextEditTarget[],
  docManager: LspDocumentManager,
): void {
  for (const target of targets) {
    for (const version of target.versions) {
      if (version === null) continue;
      const currentVersion = docManager.getVersion(normalizeDocumentUri(target.uri));
      if (currentVersion === undefined || currentVersion !== version) {
        const state = currentVersion === undefined ? "not open" : `at version ${currentVersion}`;
        throw new Error(
          `Refusing workspace edit for ${target.uri}: the language server computed edits for document ` +
          `version ${version}, but the synchronized document is ${state}. ` +
          `Re-sync the document and retry. ${NO_FILES_WRITTEN}`,
        );
      }
    }
  }
}

/** Synchronized snapshot content for a WorkspaceEdit target, when available. */
export function synchronizedEditBaseline(uri: string, docManager: LspDocumentManager): string | undefined {
  return docManager.getContent(normalizeDocumentUri(uri));
}

/** Parse and validate a WorkspaceEdit target list ready for application. */
export function collectApplicableWorkspaceTextEdits(
  edit: WorkspaceEdit,
  root: string,
  docManager: LspDocumentManager,
): CollectedWorkspaceEdit {
  const collected = collectWorkspaceTextEdits(edit, root);
  assertNoResourceOperations(collected);
  assertWorkspaceEditVersions(collected.targets, docManager);
  return collected;
}

/** Best-effort LSP resync of files changed by a workspace edit or format. */
export async function resyncDocumentsAfterEdit(
  filePaths: readonly string[],
  docManager: LspDocumentManager,
  clientManager: LspClientManager,
): Promise<void> {
  for (const filePath of filePaths) {
    try {
      await docManager.sync(filePath, clientManager, extractLanguageId(filePath));
    } catch (error) {
      // Best-effort sync after a write, but a failure leaves the server's view
      // stale, so surface it in the log instead of swallowing silently.
      log.warn("Failed to resync document after edit", {
        filePath,
        error: errorText(error),
      });
    }
  }
}

export class LspEditConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LspEditConflictError";
  }
}

export interface WorkspaceTextEdit {
  readonly filePath: string;
  readonly edits: TextEdit[];
  /** Exact content the server computed the edits against. */
  readonly baseline: string;
}

export interface AppliedTextEdit {
  readonly filePath: string;
  readonly editCount: number;
  readonly before: string;
  readonly after: string;
  readonly changed: boolean;
}

/**
 * Apply edits to one or more workspace files under path locks. Every target is
 * re-verified against its baseline before a single byte is written; writes use
 * the hashline atomic replace path (symlink/hardlink aware).
 */
export async function writeTextEdits(
  root: string,
  entries: readonly WorkspaceTextEdit[],
): Promise<AppliedTextEdit[]> {
  if (entries.length === 0) return [];
  const seen = new Set<string>();
  const normalized = entries.map(entry => {
    const filePath = resolveWorkspaceEditPath(root, entry.filePath);
    if (seen.has(filePath)) throw new Error(`Duplicate edit target in workspace edit: ${filePath}`);
    seen.add(filePath);
    return { ...entry, filePath };
  });

  return withPathLocks(normalized.map(entry => entry.filePath), async () => {
    const prepared: Array<{ filePath: string; before: string; after: string; version: string; editCount: number }> = [];
    for (const entry of normalized) {
      const before = entry.baseline;
      const after = applyTextEdits(before, entry.edits);
      prepared.push({
        filePath: entry.filePath,
        before,
        after,
        version: computeFileVersion(canonicalizeFileContent(before)),
        editCount: entry.edits.length,
      });
    }

    const conflicts: string[] = [];
    for (const entry of prepared) {
      const conflict = await verifyFileUnchanged(entry.filePath, entry.version, {
        raw: entry.before,
        version: entry.version,
      });
      if (conflict) conflicts.push(conflict);
    }
    if (conflicts.length > 0) {
      throw new LspEditConflictError(
        `Workspace changed while the language server computed edits. ${NO_FILES_WRITTEN} ${conflicts.join(" ")}`,
      );
    }

    const writes = prepared.filter(entry => entry.after !== entry.before)
      .map(entry => ({ filePath: entry.filePath, content: entry.after }));
    if (writes.length === 1) {
      await atomicWriteFile(writes[0]!.filePath, writes[0]!.content);
    } else if (writes.length > 1) {
      await atomicWriteBatch(writes);
    }
    return prepared.map(entry => ({
      filePath: entry.filePath,
      editCount: entry.editCount,
      before: entry.before,
      after: entry.after,
      changed: entry.after !== entry.before,
    }));
  });
}
