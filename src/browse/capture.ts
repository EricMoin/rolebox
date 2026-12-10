/**
 * Screenshot files and their `data:` attachments.
 *
 * A browse screenshot is written to `<worktree>/.rolebox/browse/
 * <timestamp>-<seq>.<ext>` (UTC stamp, process-wide sequence, owner-only
 * directory) and returned twice: as a canonical file attachment for the model,
 * and as plain text plus the path for a transcript. The PNG readers in
 * `src/computer/png.ts` are reused so the reported geometry is the file's own
 * IHDR values rather than something the driver claimed.
 *
 * The 32 MiB attachment limit mirrors the computer-use family; a screenshot over
 * it becomes a `too_large` error result instead of an unusable base64 payload.
 * Nothing here throws: an I/O failure becomes an error result.
 */

import { basename, join } from "node:path";
import { hasPngSignature, readPngSize } from "../computer/png.ts";
import type { ToolAttachment, ToolResult } from "../platform/types.ts";
import { browseErrorResult, browseMetadata, type BrowseResultContext } from "./results.ts";
import { browseError, isBrowseError, type ScreenshotResult } from "./types.ts";
import { checkedArtifactPath } from "./artifact-path.ts";
import {
  CAPTURE_ATTACHMENT_LIMIT_BYTES,
  CAPTURE_ATTACHMENT_LIMIT_MIB,
  InsecureCaptureFileError,
  buildFileAttachment,
  captureTimestamp as formatCaptureTimestamp,
  createCaptureSequence,
  ensurePrivateDirectory,
  writePrivateFile,
} from "../utils/capture-artifacts.ts";

/** The worktree-relative directory browse captures are written under. */
export const BROWSE_CAPTURE_DIRECTORY = join(".rolebox", "browse");

/** The worktree-relative directory downloads are saved under. */
export const BROWSE_DOWNLOAD_DIRECTORY = join(".rolebox", "browse", "downloads");

/** The largest attachment this family will build (32 MiB, as in computer-use). */
export const BROWSE_ATTACHMENT_LIMIT_BYTES = CAPTURE_ATTACHMENT_LIMIT_BYTES;

const nextSequence = createCaptureSequence();

/** The next capture number for this process, so two captures cannot collide. */
export function nextBrowseCaptureSequence(): number {
  return nextSequence();
}

/** The directory captures are written to, under a worktree. */
export function browseCaptureDirectory(worktree: string): string {
  return join(worktree, BROWSE_CAPTURE_DIRECTORY);
}

/** The directory downloads are saved to, under a worktree. */
export function browseDownloadsDirectory(worktree: string): string {
  return join(worktree, BROWSE_DOWNLOAD_DIRECTORY);
}

/** A filesystem-safe UTC stamp: `20261025T012805123Z`. */
export function browseCaptureTimestamp(date: Date): string {
  return formatCaptureTimestamp(date);
}

/** The file extension for a screenshot mime type. */
export function browseCaptureExtension(mime: string): string {
  return mime === "image/jpeg" ? "jpg" : "png";
}

/** The path one capture is written to. */
export function browseCaptureFilePath(
  worktree: string,
  mime: string,
  date: Date = new Date(),
  sequenceNumber: number = nextBrowseCaptureSequence(),
): string {
  const name = `${browseCaptureTimestamp(date)}-${String(sequenceNumber).padStart(3, "0")}.${browseCaptureExtension(mime)}`;
  return join(browseCaptureDirectory(worktree), name);
}

/** Create (or tighten) the capture directory before writing into it. */
export function ensureBrowseDirectory(directory: string, worktree: string): void {
  ensurePrivateDirectory(directory, {
    validate: () => { checkedArtifactPath(worktree, directory); },
  });
}

/** Build the canonical file attachment for one screenshot. */
export function buildBrowseAttachment(bytes: Uint8Array, mime: string, filename: string): ToolAttachment {
  return buildFileAttachment(bytes, mime, filename);
}

/**
 * Write a screenshot and build the tool result that carries it.
 *
 * The geometry in `metadata` comes from the PNG bytes, so a driver that returned
 * a differently sized image cannot make the result report a size it never
 * produced. `bytes` is never placed in the text output.
 */
export function browseScreenshotResult(input: {
  worktree: string;
  screenshot: ScreenshotResult;
  context: BrowseResultContext;
  /**
   * Absolute path the caller chose for this capture. The default timestamped
   * path under `.rolebox/browse` is used when it is omitted.
   */
  path?: string;
  /** Action fields merged into metadata in front of the capture fields. */
  metadata?: Record<string, unknown>;
}): ToolResult {
  const { screenshot, worktree, context } = input;
  const bytes = screenshot.bytes;
  if (bytes.byteLength > BROWSE_ATTACHMENT_LIMIT_BYTES) {
    return browseErrorResult(context, browseError(
      "too_large",
      `the screenshot is ${bytes.byteLength} bytes, over the ${CAPTURE_ATTACHMENT_LIMIT_MIB} MiB attachment limit`,
      "Capture a smaller region or use a lower-quality JPEG.",
    ));
  }
  if (screenshot.mime === "image/png" && !hasPngSignature(bytes)) {
    return browseErrorResult(context, browseError(
      "protocol_error",
      "the screenshot bytes are not a PNG",
      "Retry the screenshot; if it keeps returning non-PNG bytes, check the browser engine.",
    ));
  }

  let path: string;
  try {
    path = input.path ?? browseCaptureFilePath(worktree, screenshot.mime);
    checkedArtifactPath(worktree, path);
    ensureBrowseDirectory(browseCaptureDirectory(worktree), worktree);
    writePrivateFile(path, bytes, {
      createParent: true,
      validate: () => { checkedArtifactPath(worktree, path); },
    });
  } catch (error) {
    if (error instanceof InsecureCaptureFileError) {
      return browseErrorResult(context, browseError(
        "invalid_arguments",
        error.message,
        "Choose a new file path.",
      ));
    }
    if (isBrowseError(error)) return browseErrorResult(context, error);
    const message = error instanceof Error ? error.message : String(error);
    return browseErrorResult(context, browseError(
      "protocol_error",
      `the screenshot could not be written under ${browseCaptureDirectory(worktree)} (${message})`,
      "Check that the worktree is writable, then retry the screenshot.",
      error,
    ));
  }

  const filename = basename(path);
  const size = screenshot.mime === "image/png" ? readPngSize(bytes) : null;
  const output = [
    `[image: ${screenshot.mime}, ${bytes.byteLength} bytes]`,
    path,
  ];
  if (size !== null) output.push(`${size.width}x${size.height} pixels`);
  return {
    title: `Screenshot: ${path}`,
    output: output.join("\n"),
    metadata: browseMetadata(context, {
      ...input.metadata,
      path,
      mime: screenshot.mime,
      bytes: bytes.byteLength,
      ...(size === null ? {} : { width: size.width, height: size.height }),
    }),
    attachments: [buildBrowseAttachment(bytes, screenshot.mime, filename)],
  };
}
