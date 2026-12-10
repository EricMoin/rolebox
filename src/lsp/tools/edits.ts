/** Shared text-edit application, path confinement and atomic LSP writes. */

import { fileURLToPath } from "node:url";
import { positionToOffset } from "../position.ts";
import type { TextEdit } from "../types.ts";
import { resolveWithinRoot } from "../../utils/workspace-path.ts";
import { withPathLocks } from "../../hashline/path-lock.ts";
import { atomicWriteFile, atomicWriteBatch, verifyFileUnchanged } from "../../hashline/atomic-write.ts";
import { canonicalizeFileContent, computeFileVersion } from "../../hashline/hash.ts";

/** Apply non-overlapping LSP text edits to content in reverse offset order. */
export function applyTextEdits(content: string, edits: TextEdit[]): string {
  const sorted = [...edits].sort((a, b) => {
    const aStart = positionToOffset(content, a.range.start);
    const bStart = positionToOffset(content, b.range.start);
    if (bStart !== aStart) return bStart - aStart;
    const aEnd = positionToOffset(content, a.range.end);
    const bEnd = positionToOffset(content, b.range.end);
    return bEnd - aEnd;
  });
  let result = content;
  for (const edit of sorted) {
    const start = positionToOffset(result, edit.range.start);
    const end = positionToOffset(result, edit.range.end);
    result = result.slice(0, start) + edit.newText + result.slice(end);
  }
  return result;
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
        `Workspace changed while the language server computed edits; no files were written. ${conflicts.join(" ")}`,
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
