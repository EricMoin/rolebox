import { readFile } from "node:fs/promises";
import { defineTool } from "../platform/ports/tool-factory.ts";
import { z } from "zod";
import { canonicalizeFileContent, canonicalizeFileText, computeFileVersion, hashWidthForLineCount, restoreFileText, splitLines } from "./hash.ts";
import { normalizeEdits, applyEditsToLinesWithReport } from "./edit-primitives.ts";
import { validateVersion } from "./validation.ts";
import { generateDiffReport } from "./diff.ts";
import { detectUniformOffset, suggestCorrectAnchor, AmbiguousAnchorError } from "./fuzzy.ts";
import { atomicWriteFile, atomicWriteBatch, verifyFileUnchanged, BatchWriteError } from "./atomic-write.ts";
import { normalizeLockKey, withPathLocks } from "./path-lock.ts";
import { resolveHashlinePath } from "./path-resolve.ts";
import { reportHashlineFileObservation } from "./observe.ts";
import { collectLineRefs } from "./edit-ordering.ts";
import type { EditOp, HashMismatch, RawEditOp, FileEditRequest } from "./types.ts";

/** Per-file edit input, as accepted by createHashlineEditTool. */
export interface HashlineEditInputFile extends FileEditRequest {
  hashWidth?: number;
}

/**
 * Internal test-only hooks for createHashlineEditTool.
 *
 * `beforeWrite` is invoked while all path locks are held, after every file's
 * edit has been computed and before the pre-write version recheck. It defaults
 * to no behavior and is intentionally NOT part of the public tool schema or the
 * user-facing tool documentation — it exists to let tests inject deterministic
 * external modifications into the read → recheck window.
 */
export interface HashlineEditToolHooks {
  beforeWrite?: (ctx: {
    files: HashlineEditInputFile[];
    writes: Array<{ filePath: string; content: string }>;
  }) => void | Promise<void>;
}

/** Per-file result of the read → validate → compute pipeline. */
export interface ProcessedFileResult {
  filePath: string;
  version: string;
  /** True when the file existed at read phase (false for to-be-created files). */
  existed: boolean;
  diff: string;
  additions: number;
  deletions: number;
  reanchored: string;
  error?: string;
  content?: string;
  correctionsApplied?: Array<{old: string; new: string}>;
  noopEdits?: number;
  deduplicatedEdits?: number;
  verifiedSnapshot?: { raw: string; version: string };
}

function remapEditAnchors(edits: EditOp[], corrections: Map<string, string>): EditOp[] {
  return edits.map((edit) => {
    // D-g: fuzzy corrections apply to ALL ops with a pos anchor, not just
    // replace — append-with-pos and prepend-with-pos go stale the same way.
    const newPos = edit.pos && corrections.has(edit.pos) ? corrections.get(edit.pos)! : edit.pos;
    // `end` only exists on replace ops (range replace is exclusive to it).
    const oldEnd = "end" in edit ? edit.end : undefined;
    const newEnd = oldEnd && corrections.has(oldEnd) ? corrections.get(oldEnd)! : oldEnd;
    if (newPos === edit.pos && newEnd === oldEnd) return edit;
    return { ...edit, pos: newPos, end: newEnd } as EditOp;
  });
}

function buildHashMismatchErrorDetail(
  mismatches: HashMismatch[],
  fileLines: string[],
  hashWidth: number,
): string {
  const lines: string[] = [
    "Hashline verification failed. The following anchors could not be validated:",
    "",
  ];
  for (const mismatch of mismatches) {
    const suggestion = suggestCorrectAnchor(mismatch, fileLines, hashWidth);
    const lineInfo = `  Line ${mismatch.line}: expected hash "${mismatch.expected}", got "${mismatch.actual ?? "(line does not exist)"}"`;
    lines.push(lineInfo);
    if (suggestion) {
      lines.push(`  \u2192 ${suggestion}`);
    }
    lines.push("");
  }
  lines.push("Re-read the file with hashline_read to get fresh anchors and version, then retry.");
  return lines.join("\n");
}

function isHashMismatchError(err: unknown): err is { mismatches: HashMismatch[]; fileLines: string[] } {
  if (!(err instanceof Error)) return false;
  const e = err as unknown as Record<string, unknown>;
  return (
    e.name === "HashlineMismatchError" &&
    Array.isArray(e.mismatches) &&
    Array.isArray(e.fileLines)
  );
}

type RawEdit = {
  op?: "replace" | "append" | "prepend";
  pos?: string;
  end?: string;
  lines?: string | string[] | null;
};

interface AppliedEditResult {
  content: string;
  noopEdits: number;
  deduplicatedEdits: number;
  correctionsApplied?: Array<{ old: string; new: string }>;
}

type EditApplication =
  | { ok: true; result: AppliedEditResult }
  | { ok: false; error: string };

function fileFailure(
  filePath: string,
  existed: boolean,
  version: string,
  error: string,
): ProcessedFileResult {
  return {
    filePath, existed, version, diff: "", additions: 0, deletions: 0, reanchored: "",
    error,
  };
}

type SourceLoad =
  | { ok: true; raw: string; existed: boolean }
  | { ok: false; result: ProcessedFileResult };

async function loadEditSource(filePath: string, rawEdits: RawEdit[]): Promise<SourceLoad> {
  try {
    const raw = await readFile(filePath, "utf-8");
    return { ok: true, raw, existed: true };
  } catch (err: unknown) {
    if (err instanceof Error && "code" in err && (err as NodeJS.ErrnoException).code === "ENOENT") {
      const normalizedEdits = normalizeEdits(rawEdits);
      const refs = collectLineRefs(normalizedEdits);
      if (refs.length > 0) {
        return {
          ok: false,
          result: fileFailure(
            filePath, false, "",
            `File not found: ${filePath}. Cannot apply anchor-based edits to a non-existent file. Use anchorless append/prepend to create a new file.`,
          ),
        };
      }
      return { ok: true, raw: "", existed: false };
    }
    return {
      ok: false,
      result: fileFailure(
        filePath, true, "",
        `Error reading file ${filePath}: ${err instanceof Error ? err.message : String(err)}`,
      ),
    };
  }
}

function checkVersion(
  filePath: string,
  existed: boolean,
  expectedVersion: string,
  actualVersion: string,
): ProcessedFileResult | undefined {
  if (!existed) return undefined;
  try {
    validateVersion(expectedVersion, actualVersion);
    return undefined;
  } catch {
    return fileFailure(
      filePath, existed, actualVersion,
      `File version mismatch for ${filePath}: expected ${expectedVersion}, got ${actualVersion}. Re-read the file with hashline_read to get the current version.`,
    );
  }
}

function applyEditsWithRecovery(
  oldLines: string[],
  normalizedEdits: EditOp[],
  hashWidth: number,
): EditApplication {
  try {
    const editResult = applyEditsToLinesWithReport(oldLines, normalizedEdits, hashWidth);
    return {
      ok: true,
      result: {
        content: editResult.content,
        noopEdits: editResult.noopEdits,
        deduplicatedEdits: editResult.deduplicatedEdits,
      },
    };
  } catch (err: unknown) {
    if (!isHashMismatchError(err)) throw err;
    let corrections: Map<string, string> | null;
    try {
      corrections = detectUniformOffset(err.mismatches, err.fileLines, hashWidth);
    } catch (caught: unknown) {
      if (caught instanceof AmbiguousAnchorError) {
        // Ambiguity is a per-file failure, not a batch abort. Return it in
        // the same shape as the other per-file error results so it renders
        // under "Failed files:" with the standard "Error:" header. The
        // message already starts with the ambiguity detail and ends with the
        // hashline_read re-read guidance.
        return { ok: false, error: caught.message };
      }
      throw caught;
    }
    if (!corrections || corrections.size === 0) {
      return {
        ok: false,
        error: buildHashMismatchErrorDetail(err.mismatches, err.fileLines, hashWidth),
      };
    }
    const correctionsApplied = Array.from(corrections.entries()).map(([oldRef, newRef]) => ({ old: oldRef, new: newRef }));
    const correctedEdits = remapEditAnchors(normalizedEdits, corrections);
    try {
      const editResult = applyEditsToLinesWithReport(oldLines, correctedEdits, hashWidth);
      return {
        ok: true,
        result: {
          content: editResult.content,
          noopEdits: editResult.noopEdits,
          deduplicatedEdits: editResult.deduplicatedEdits,
          correctionsApplied,
        },
      };
    } catch (retryErr: unknown) {
      if (isHashMismatchError(retryErr)) {
        return {
          ok: false,
          error: buildHashMismatchErrorDetail(retryErr.mismatches, retryErr.fileLines, hashWidth),
        };
      }
      throw retryErr;
    }
  }
}

function finalizeProcessedFile(
  filePath: string,
  existed: boolean,
  actualVersion: string,
  raw: string,
  canonicalContent: string,
  oldLines: string[],
  envelope: ReturnType<typeof canonicalizeFileText>,
  applied: AppliedEditResult,
): ProcessedFileResult {
  const { content: resultContent, correctionsApplied, noopEdits, deduplicatedEdits } = applied;
  // D12: the result's trailing-newline state is BOOLEAN, not a count.
  // restoreFileText (hash.ts:188-202) re-applies each ORIGINAL line's per-line
  // terminator, so the only thing needed here is to terminate the LAST logical
  // line when the original file ended in "\n" (its last line was terminated).
  // Re-applying the original COUNT (e.g. 2 for "a\n\n") double-counts when the
  // result's last line is a NEW line — anchorless append, prepend past the old
  // EOF, or a replace of the final blank line — gaining phantom blank line(s)
  // at EOF ("a\n\n" + append "x" → "a\n\nx\n\n" instead of "a\n\nx\n").
  const hadTrailingNewline = canonicalContent.endsWith("\n");
  let finalContent = hadTrailingNewline ? resultContent + "\n" : resultContent;

  if (finalContent === canonicalContent) {
    return {
      ...fileFailure(
        filePath, existed, actualVersion,
        `No changes were made to ${filePath}. The resulting content is identical to the original. Re-read the file and provide different edit content.`,
      ),
      correctionsApplied, noopEdits, deduplicatedEdits,
    };
  }

  finalContent = restoreFileText(finalContent, envelope);
  // D1 fix: the returned version must equal what a fresh hashline_read computes
  // for the file just written. read derives the version from the canonical form
  // of the on-disk content (hashline-read.ts:65), which retains the original
  // trailing newlines and re-normalizes BOM/CRLF. Computing from resultContent
  // (the line-join WITHOUT trailing newlines) skewed the version for any file
  // ending in "\n". Canonicalizing the restored final content makes the edit
  // contract match the read contract exactly.
  const newVersion = computeFileVersion(canonicalizeFileContent(finalContent));
  const newLines = splitLines(resultContent);
  // D6c fix: reanchored anchors must be computed with the POST-EDIT width.
  // A fresh hashline_read of the written file derives its hashWidth from the
  // new line count (hashline-read.ts:73). When an edit crosses a width
  // threshold (e.g., 999 → 1002 lines escalates width 2 → 3), reanchoring with
  // the PRE-EDIT width yields anchors that can never match a fresh read. Same
  // width band → no-op; crossed band → reanchored anchors match width-upgraded
  // fresh reads exactly. splitLines is the shared line model (hashline-read
  // uses it too), so newLines.length is exactly the post-edit line count.
  const postHashWidth = hashWidthForLineCount(newLines.length);
  const { diff, additions, deletions, reanchored: reanchoredLines } =
    generateDiffReport(oldLines, newLines, filePath, postHashWidth);

  const reanchoredStr = reanchoredLines
    .map((r) => {
      const oldStr = r.oldAnchor;
      const newStr = r.newAnchor || "(deleted)";
      return `    line ${r.line}: ${oldStr} \u2192 ${newStr}`;
    })
    .join("\n");

  return {
    filePath, existed, version: newVersion, diff, additions, deletions, reanchored: reanchoredStr, content: finalContent,
    correctionsApplied, noopEdits, deduplicatedEdits,
    verifiedSnapshot: existed ? { raw, version: actualVersion } : undefined,
  };
}

async function processSingleFile(
  filePath: string,
  rawEdits: RawEdit[],
  expectedVersion: string,
  providedHashWidth?: number,
): Promise<ProcessedFileResult> {
  const source = await loadEditSource(filePath, rawEdits);
  if (!source.ok) return source.result;
  const { raw, existed } = source;

  const envelope = canonicalizeFileText(raw);
  const canonicalContent = envelope.content;
  const actualVersion = computeFileVersion(canonicalContent);

  const versionFailure = checkVersion(filePath, existed, expectedVersion, actualVersion);
  if (versionFailure) return versionFailure;

  // Line count must come from the SAME shared line model as hashline_read
  // (splitLines strips a single trailing "\n"). Otherwise a file with exactly
  // SMALL_FILE_THRESHOLD lines that ends in "\n" would report 1001 lines here
  // (split("\n").length) vs 1000 in read — escalating hashWidth and making the
  // read-returned anchors permanently unvalidatable.
  const oldLines = splitLines(canonicalContent);
  const hashWidth = hashWidthForLineCount(oldLines.length);

  // Validate per-file hashWidth if provided
  if (providedHashWidth !== undefined && providedHashWidth !== hashWidth) {
    return fileFailure(
      filePath, existed, actualVersion,
      `hashWidth mismatch for ${filePath}: expected ${providedHashWidth} from read output, computed ${hashWidth} from file`,
    );
  }

  const normalizedEdits = normalizeEdits(rawEdits);
  const applied = applyEditsWithRecovery(oldLines, normalizedEdits, hashWidth);
  if (!applied.ok) return fileFailure(filePath, existed, actualVersion, applied.error);
  return finalizeProcessedFile(filePath, existed, actualVersion, raw, canonicalContent, oldLines, envelope, applied.result);
}

function duplicatePathError(files: Array<{ filePath: string }>): string | undefined {
  // ── Duplicate-path rejection ──
  // Must happen BEFORE any read, write, or lock acquisition (zero side
  // effects). Two entries for the same path in one batch would validate
  // independently and then silently overwrite each other during the write
  // phase. Uses the same normalized key as the lock, so platform-appropriate
  // case aliases are rejected too.
  const seen = new Map<string, string>();
  const duplicates: string[] = [];
  for (const file of files) {
    const key = normalizeLockKey(file.filePath);
    const first = seen.get(key);
    if (first !== undefined) {
      duplicates.push(`"${file.filePath}" (duplicate of "${first}")`);
    } else {
      seen.set(key, file.filePath);
    }
  }
  if (duplicates.length === 0) return undefined;
  return "Error: Duplicate filePath in edit batch: " +
    duplicates.join(", ") +
    ". Merge the edits for each file into a single entry, then retry.";
}

function formatBatchFailure(results: ProcessedFileResult[]): string | undefined {
  const errors = results.filter((r) => r.error);
  if (errors.length === 0) return undefined;
  const output: string[] = ["Error: Edit failed for some files."];
  const successes = results.filter((r) => !r.error);
  if (successes.length > 0) {
    output.push("");
    output.push("Succeeded files:");
    for (const s of successes) {
      output.push(`  ${s.filePath}`);
    }
  }
  output.push("");
  output.push("Failed files:");
  for (const err of errors) {
    output.push(`  ${err.filePath}: ${err.error}`);
  }
  return output.join("\n");
}

async function verifyPrewrite(
  files: HashlineEditInputFile[],
  results: ProcessedFileResult[],
): Promise<string | undefined> {
  // ── Pre-write revalidation (best-effort CAS) ──
  // Re-read every file and confirm it still matches the version observed during
  // the read phase (for to-be-created files: still absent). Any conflict fails
  // the whole batch before a single byte is written, preserving the existing
  // zero-write-on-validation-failure semantics.
  const conflicts: string[] = [];
  for (let i = 0; i < files.length; i++) {
    const baseline = results[i].existed ? files[i].version : null;
    const conflict = await verifyFileUnchanged(files[i].filePath, baseline, results[i].verifiedSnapshot);
    if (conflict !== null) conflicts.push(conflict);
  }
  if (conflicts.length === 0) return undefined;
  return [
    "Error: Edit failed: files changed while the edit was being computed. No files were written.",
    "",
    ...conflicts,
    "",
    "Re-read each file with hashline_read to get fresh versions and anchors, then retry.",
  ].join("\n");
}

function formatWriteFailure(err: unknown, writes: Array<{ filePath: string; content: string }>): string {
  // D4/D1/D5 fix: always use the "Error:" prefix (every other failure path
  // does) while KEEPING the "Write failed" substring and the underlying errno
  // text. For a batch (BatchWriteError), append honest file accounting: which
  // file failed, whether any bytes landed, what was written before the failure,
  // and what was not written. In-place single-file writes are non-atomic, so a
  // plain error (atomicWriteFile path) makes NO zero-write claim.
  const causeText = err instanceof Error ? err.message : String(err);
  const lines = [`Error: Write failed: file system error (${causeText}).`];
  if (err instanceof BatchWriteError) {
    lines.push(`Failed file: ${err.failed}.`);
    if (err.written.length === 0) {
      lines.push("No files were written.");
    } else {
      lines.push(`Files written before the failure: ${err.written.join(", ")}.`);
    }
    const writtenSet = new Set(err.written);
    const notWritten = writes
      .map((w) => w.filePath)
      .filter((fp) => fp !== err.failed && !writtenSet.has(fp));
    lines.push(`Files not written: ${notWritten.join(", ")}`);
  } else {
    lines.push(`Failed file: ${writes[0].filePath}.`);
  }
  return lines.join("\n");
}

interface WriteProcessedFilesResult {
  readonly error?: string;
  /**
   * The files whose content is KNOWN to have landed, in batch order. A failed
   * single-file write is never listed (an in-place write cannot prove no bytes
   * landed); a `BatchWriteError` lists exactly the files it reports written.
   */
  readonly written: readonly string[];
}

async function writeProcessedFiles(
  writes: Array<{ filePath: string; content: string }>,
): Promise<WriteProcessedFilesResult> {
  try {
    if (writes.length === 1) {
      await atomicWriteFile(writes[0].filePath, writes[0].content);
      return { written: [writes[0].filePath] };
    }
    await atomicWriteBatch(writes);
    return { written: writes.map((write) => write.filePath) };
  } catch (err) {
    return {
      error: formatWriteFailure(err, writes),
      written: err instanceof BatchWriteError ? [...err.written] : [],
    };
  }
}

function formatSuccessOutput(results: ProcessedFileResult[]): string {
  const output: string[] = [];
  output.push(`version: ${results[0].version}`);
  output.push("files:");

  for (const result of results) {
    output.push(`  filePath: ${result.filePath}`);
    output.push(`  version: ${result.version}`);
    output.push(`  diff: |`);
    const diffLines = result.diff.split("\n");
    for (const line of diffLines) {
      output.push(`    ${line}`);
    }
    output.push(`  additions: ${result.additions}`);
    output.push(`  deletions: ${result.deletions}`);
    if (result.reanchored) {
      output.push(`  reanchored:`);
      output.push(result.reanchored);
    }
    if (result.correctionsApplied && result.correctionsApplied.length > 0) {
      output.push(`  corrections_applied:`);
      for (const c of result.correctionsApplied) {
        output.push(`    ${c.old} -> ${c.new}`);
      }
    }
    if (result.noopEdits && result.noopEdits > 0) {
      output.push(`  noop_edits: ${result.noopEdits}`);
    }
    if (result.deduplicatedEdits && result.deduplicatedEdits > 0) {
      output.push(`  deduplicated_edits: ${result.deduplicatedEdits}`);
    }
    output.push("");
  }

  return output.join("\n");
}

export function createHashlineEditTool(hooks: HashlineEditToolHooks = {}) {
  return defineTool({
    description:
      "Edit a file using LINE#HASH anchors obtained from hashline_read. " +
      "Use this after reading a file with hashline_read — copy the version and anchors, then submit edits. " +
      "All edits reference the ORIGINAL file state and are applied bottom-up. " +
      "Supports replace (single or range), append (after anchor or EOF), and prepend (before anchor or BOF). " +
      "Returns version, per-file diff with additions/deletions, and a reanchored map of old -> new hashes. " +
      "Concurrency: edits to the same file are serialized within this process, and each file is re-checked " +
      "against its version immediately before writing — a stale version is rejected without writing anything. " +
      "Duplicate file paths in one batch are rejected. Existing file permission bits (including 0600 privacy and executable bits) are preserved on write. " +
      "Limits: serialization is in-process only (no cross-process locking); " +
      "batches are not cross-file transactions; writes are not fsync-durable.",
    args: {
      files: z
        .array(
          z.object({
            filePath: z
              .string()
              .describe(
                "Path to the file to edit. Relative paths resolve against the session working directory.",
              ),
            version: z.string().describe("SHA-256 version from your last hashline_read of each file. Used to detect external modifications."),
            hashWidth: z.number().int().min(2).max(8).optional().describe("Optional hashWidth from read output. If provided, validated against the file's actual line count."),
            edits: z
              .array(
                z.object({
                  op: z
                    .enum(["replace", "append", "prepend"])
                    .default("replace")
                    .describe("Operation type: replace (default), append, or prepend"),
                  pos: z
                    .string()
                    .optional()
                    .describe(
                      'LINE#HASH anchor, e.g. "10#aB". The line to target, from hashline_read output.',
                    ),
                  end: z
                    .string()
                    .optional()
                    .describe(
                      'End anchor for range replace, e.g. "15#cD". Inclusive. Omit for single-line replace.',
                    ),
                  lines: z
                    .union([z.string(), z.array(z.string())])
                    .optional()
                    .describe(
                      "New content for the replace/insert. Must NOT include anchors, diff markers, or anchor echoes.",
                    ),
                }),
              )
              .min(1)
              .describe("Edit operations to apply to this file"),
          }),
        )
        .min(1)
        .describe("Files to edit"),
    },
    async execute(input, context) {
      // Resolve every input path against the session workspace up front, so the
      // duplicate check, path locks, file read, pre-write recheck, and write all
      // operate on the same physical path. A relative path left unresolved would
      // be interpreted against the host process cwd by readFile and by
      // normalizeLockKey's path.resolve, diverging from the session workspace.
      const files = input.files.map((file) => ({
        ...file,
        filePath: resolveHashlinePath(file.filePath, context),
      }));

      const duplicateError = duplicatePathError(files);
      if (duplicateError) return duplicateError;

      // ── Locked critical section ──
      // One lock per distinct path, acquired in globally sorted key order
      // (deadlock-free for overlapping concurrent batches), held across the
      // entire read → version validate → edit compute → pre-write recheck →
      // write cycle, and released in reverse order on every path (success,
      // per-file error, or exception).
      try {
        return await withPathLocks(
          files.map((f) => f.filePath),
          async (): Promise<string> => {
            const results: ProcessedFileResult[] = [];
            for (const file of files) {
              results.push(await processSingleFile(file.filePath, file.edits, file.version, file.hashWidth));
            }

            const batchFailure = formatBatchFailure(results);
            if (batchFailure) return batchFailure;

            const writes = files.map((file, index) => ({ filePath: file.filePath, content: results[index].content! }));

            // Internal test-only seam: after edit computation, before the
            // pre-write recheck. Default: no behavior.
            await hooks.beforeWrite?.({ files, writes });

            const revalidationFailure = await verifyPrewrite(files, results);
            if (revalidationFailure) return revalidationFailure;

            const writeResult = await writeProcessedFiles(writes);
            // Report ONLY files known to have landed, after the real write and
            // while the path locks are still held (event order = write order).
            // A failed validation, a noop or a failed single-file write
            // reported nothing.
            for (const filePath of writeResult.written) {
              await reportHashlineFileObservation(context, { path: filePath, kind: "present" });
            }
            if (writeResult.error !== undefined) return writeResult.error;

            return formatSuccessOutput(results);
          },
        );
      } catch (err) {
        // Unexpected internal failure (e.g. a revalidation read error). Keep the
        // tool's string-return contract — never throw.
        return `Error: Edit failed: ${err instanceof Error ? err.message : String(err)}.`;
      }
    },
  });
}
