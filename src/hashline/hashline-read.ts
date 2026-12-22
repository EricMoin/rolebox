import { readFile, stat } from "node:fs/promises";
import { defineTool } from "../platform/ports/tool-factory.ts";
import { z } from "zod";
import { listWorkspaceDirectory } from "./directory.ts";
import { computeLineHash, hashWidthForLineCount } from "./hash.ts";
import { resolveHashlinePath } from "./path-resolve.ts";
import { reportHashlineFileObservation } from "./observe.ts";
import { createReadSnapshot, findReadLineStart, HashlineReadCache, type ReadSnapshot } from "./read-cache.ts";

export function createHashlineReadTool() {
  const cache = new HashlineReadCache();
  return defineTool({
    description:
      'List workspace files before guessing paths: filePath "." or a directory, depth 1–8 (default 2), optional glob "**/*.md", offset/limit for paging. ' +
      "For files, read before hashline edits. Copy version and LINE#HASH anchors exactly. " +
      "Returns version, hashWidth, totalLines and LINE#HASH|content. Use offset/limit for large files. Lines over 2000 characters may be truncated.",
    args: {
      filePath: z
        .string()
        .describe(
          "Path to the file to read. Relative paths resolve against the session working directory.",
        ),
      depth: z.number().int().min(1).max(8).optional(),
      glob: z.string().min(1).max(200).optional(),
      if_version: z.string().regex(/^[a-f0-9]{64}$/).optional().describe("Return only an unchanged marker if this file still has your prior version"),
      offset: z
        .number()
        .int()
        .min(1)
        .optional()
        .describe("1-based start line (optional — omit for full read)"),
      limit: z
        .number()
        .int()
        .min(1)
        .optional()
        .describe("Maximum number of lines to return (optional — omit for full read)"),
    },
    async execute(input, context) {
      const filePath = resolveHashlinePath(input.filePath, context);
      try {
        if ((await stat(filePath)).isDirectory()) {
          return await listWorkspaceDirectory(context.worktree || context.directory, filePath, input, context.abort);
        }
        const raw = cache.has(filePath)
          ? await readFile(filePath, "utf-8")
          : await readFile(filePath);
        const snapshot = cache.get(filePath, raw);
        const output = input.if_version === snapshot.version
          ? `Unchanged version: ${snapshot.version}`
          : formatSnapshot(snapshot, input.offset, input.limit);
        // A successful read really observed this target's content (a windowed
        // read still read the whole file); report only after the real fs read.
        await reportHashlineFileObservation(context, { path: filePath, kind: "present" });
        return output;
      } catch (err: unknown) {
        cache.delete(filePath);
        if (err instanceof Error && "code" in err && (err as NodeJS.ErrnoException).code === "ENOENT") {
          // The read proved the target absent; keep the cross-host string error
          // contract while still reporting the real absence observation.
          await reportHashlineFileObservation(context, { path: filePath, kind: "absent" });
          return `Error: File not found: ${filePath}. List the parent directory with this tool before retrying.`;
        }
        // Other read errors prove neither presence nor absence — report nothing.
        return `Error reading file: ${err instanceof Error ? err.message : String(err)}`;
      }
    },
  });
}

/**
 * Parse canonical content and produce the annotated read output string.
 * Exported for testing.
 */
export function formatReadOutput(
  rawContent: string,
  filePath: string,
  offset?: number,
  limit?: number,
): string {
  return formatSnapshot(createReadSnapshot(rawContent), offset, limit);
}

function formatSnapshot(snapshot: ReadSnapshot, offset?: number, limit?: number): string {
  const { content, version, totalLines } = snapshot;
  const hashWidth = hashWidthForLineCount(totalLines);

  const result: string[] = [];

  // Header
  result.push(`version: ${version}`);
  result.push(`hashWidth: ${hashWidth}`);
  result.push(`totalLines: ${totalLines}`);

  // Determine window. Clamp the start so offset > totalLines cannot produce
  // endLine < startLine with zero annotated lines (D9).
  const effectiveStart = totalLines > 0 ? Math.min(offset ?? 1, totalLines) : 1;
  const effectiveEnd = limit
    ? Math.min(effectiveStart + limit - 1, totalLines)
    : totalLines;

  if (totalLines === 0) {
    // Empty file — no annotated lines
    return result.join("\n");
  }

  if (offset !== undefined || limit !== undefined) {
    result.push(`startLine: ${effectiveStart}`);
    result.push(`endLine: ${effectiveEnd}`);
  }

  // Annotate lines within the window
  // Lines exceeding 2000 chars get display-only truncation to match the documented
  // contract. Hash is computed from the ORIGINAL full content so anchors are stable.
  let lineStart = findReadLineStart(snapshot, effectiveStart);
  for (let i = effectiveStart; i <= effectiveEnd; i++) {
    let lineEnd = content.indexOf("\n", lineStart);
    if (lineEnd === -1) lineEnd = content.length;
    const lineContent = content.slice(lineStart, lineEnd);
    const displayContent =
      lineContent.length > 2000
        ? lineContent.slice(0, 1997) + "..."
        : lineContent;
    const hash = computeLineHash(lineContent, hashWidth, i);
    result.push(`${i}#${hash}|${displayContent}`);
    lineStart = lineEnd + 1;
  }

  return result.join("\n");
}
