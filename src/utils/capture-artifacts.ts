/**
 * Shared capture-artifact primitives for screenshot families (browse and
 * computer-use): attachment limit constants, canonical `data:` attachments,
 * UTC stamps/sequences and owner-only file helpers.
 *
 * Callers enforce the attachment size limit before building an attachment; this
 * module exports the shared limit constants so both families use the same 32
 * MiB value, and owns the private-directory/private-file write helpers.
 */

import { chmodSync, closeSync, constants, fchmodSync, fstatSync, ftruncateSync, mkdirSync, openSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { ToolAttachment } from "./tool-types.ts";

export const CAPTURE_DIRECTORY_MODE = 0o700;
export const CAPTURE_FILE_MODE = 0o600;
export const CAPTURE_ATTACHMENT_LIMIT_BYTES = 32 * 1024 * 1024;
export const CAPTURE_ATTACHMENT_LIMIT_MIB = 32;

/** A path validation that refuses escapes/symlinked artifacts. */
export type ArtifactValidator = () => void;

export interface PrivateDirectoryOptions {
  /** Validate the path before and after creating it. */
  validate?: ArtifactValidator;
  /** chmod an already-existing directory to the private mode (default true). */
  tightenExisting?: boolean;
}

export interface PrivateFileOptions {
  validate?: ArtifactValidator;
  /** Create the parent directory tree with private-default modes. */
  createParent?: boolean;
}

/** A process-local capture sequence counter. */
export function createCaptureSequence(): () => number {
  let sequence = 0;
  return () => {
    sequence += 1;
    return sequence;
  };
}

/** A filesystem-safe UTC stamp: `20261025T012805123Z`. */
export function captureTimestamp(date: Date): string {
  return date.toISOString().replace(/[-:]/g, "").replace(".", "");
}

/** Create (or tighten) an owner-only directory. */
export function ensurePrivateDirectory(directory: string, options: PrivateDirectoryOptions = {}): void {
  options.validate?.();
  mkdirSync(directory, { recursive: true, mode: CAPTURE_DIRECTORY_MODE });
  options.validate?.();
  if (options.tightenExisting === false) return;
  try {
    chmodSync(directory, CAPTURE_DIRECTORY_MODE);
  } catch (error) {
    // Windows has no POSIX mode bits; the inherited ACL still applies. On
    // POSIX a chmod failure would leave the capture directory non-private, so
    // surface it instead of silently keeping wide permissions.
    if (process.platform === "win32") return;
    throw error;
  }
}

/** A destination that is not a private regular file (symlink/hardlink/fifo). */
export class InsecureCaptureFileError extends Error {
  constructor() {
    super("the screenshot destination is not a private regular file");
    this.name = "InsecureCaptureFileError";
  }
}

/** Write bytes to a new-or-truncated owner-only regular file, no symlinks. */
export function writePrivateFile(path: string, bytes: Uint8Array, options: PrivateFileOptions = {}): void {
  options.validate?.();
  if (options.createParent === true) {
    mkdirSync(dirname(path), { recursive: true, mode: CAPTURE_DIRECTORY_MODE });
  }
  options.validate?.();
  const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | (constants.O_NOFOLLOW ?? 0), CAPTURE_FILE_MODE);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1) throw new InsecureCaptureFileError();
    options.validate?.();
    if (process.platform !== "win32") fchmodSync(fd, CAPTURE_FILE_MODE);
    ftruncateSync(fd, 0);
    writeFileSync(fd, bytes);
  } finally {
    closeSync(fd);
  }
}

/** Build the canonical data-URL file attachment. */
export function buildFileAttachment(bytes: Uint8Array, mime: string, filename: string): ToolAttachment {
  return {
    type: "file",
    mime,
    url: `data:${mime};base64,${Buffer.from(bytes).toString("base64")}`,
    filename,
  };
}
