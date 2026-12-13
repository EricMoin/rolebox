import { errorText } from "../../utils/error-text.ts";
import { discardTemporary, errorCodeOf, isAlreadyPublished } from "../../utils/atomic-publish.ts";
import { createHash, randomBytes } from "node:crypto";
import type { AcceptedArtifact } from "../domain/accepted.ts";
import {
  closeSync,
  fsyncSync,
  fstatSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { getSystem } from "../../platform/system/index.ts";
import { GraphStoreWriteError } from "./errors.ts";

/** The directory holding retained artifacts, under the graph store root. */
export const ARTIFACT_STORE_DIR = "artifacts";

/**
 * One retained artifact, named by its content.
 *
 * AN ALIAS OF THE DOMAIN'S ONE DECLARATION ({@link AcceptedArtifact}). `ref` is
 * the reference the proposal declared — PROVENANCE, for an operator reading the
 * record, never a path a consumer resolves again. It is kept as the
 * deposit-side name that type guards can compare against the domain declaration
 * so the two cannot drift.
 */
export type RetainedArtifact = AcceptedArtifact;

/** The object one successful deposit published. */
export interface ArtifactDeposit {
  readonly artifactId: string;
  readonly digest: string;
  readonly size: number;
}

/**
 * What depositing bytes produced: the published object, or the problem that
 * prevented publication.
 *
 * This is a result union rather than an exception on purpose. A caller that
 * cannot retain the bytes must REFUSE the acceptance that would have named
 * them — committing a revision nobody can read back is the defect the store
 * exists to prevent — so the failure has to be a value every caller handles,
 * not an exception an inattentive one can drop.
 */
export type ArtifactDepositResult =
  | ({ readonly kind: "deposited" } & ArtifactDeposit)
  | { readonly kind: "problem"; readonly reason: string };

/** The prefix of a deposit's in-flight temporary file; never a content identity. */
const TEMPORARY_PREFIX = ".deposit-";

/** The verdict of reading one retained artifact. */
export type ArtifactObjectRead =
  | { readonly kind: "read"; readonly bytes: Buffer; readonly digest: string }
  | { readonly kind: "problem"; readonly reason: string };

/** The content identity of a digest: what a consumer stores and names. */
export function artifactIdOf(digest: string): string {
  return "sha256:" + digest;
}

/** Whether a string is one of this store's content identities (shape only). */
export function isArtifactId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.startsWith("sha256:") &&
    /^[0-9a-f]{64}$/.test(value.slice("sha256:".length))
  );
}

/** The SHA-256 hex of one byte range. */
export function digestOf(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** The absolute path of one retained object. */
export function artifactObjectPath(root: string, artifactId: string): string {
  if (!isArtifactId(artifactId)) {
    // FAIL CLOSED AT THE PATH BOUNDARY. Only a validated content identity names
    // one 64-hex object file under the artifacts directory; an ids such as
    // `sha256:../outside` must never be joined into a path.
    throw new GraphStoreWriteError(
      "invalid-record",
      "graph-store: artifact identity " +
      JSON.stringify(artifactId) +
      " is not a sha256 content identity — refusing to build an artifact path from it",
    );
  }
  return join(root, ARTIFACT_STORE_DIR, artifactId.slice("sha256:".length));
}

/** Sync the artifacts DIRECTORY after a new name is linked (where the platform supports it). */
function syncArtifactsDirectory(directory: string): string | undefined {
  if (!getSystem().canSyncDirectoryEntries) return undefined;
  let fd: number | undefined;
  try {
    fd = openSync(directory, "r");
    fsyncSync(fd);
    return undefined;
  } catch (error) {
    return errorText(error);
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // A close failure after fsync cannot undo the directory sync.
      }
    }
  }
}

/**
 * Deposit bytes and answer the object they were published as — or the problem
 * that prevented publication.
 *
 * PUBLISH-ONCE. The bytes go to a unique temporary file in the store directory
 * and are published with an exists-refusing link, so an object an earlier
 * acceptance already named cannot be truncated or replaced by a later deposit.
 * That holds under concurrency too: the link creates the object at most once,
 * and every other depositor either reuses the object or refuses it.
 *
 * REUSE IS VERIFIED, NEVER ASSUMED. When the identity is already published, the
 * existing object is re-read and must still hash to it. An object that does not
 * verify is a named problem and is NOT overwritten and NOT repaired: it may be
 * what an accepted result already means, and replacing it would change that
 * meaning without anyone deciding to.
 */
export function putArtifact(root: string, bytes: Buffer): ArtifactDepositResult {
  const digest = digestOf(bytes);
  const artifactId = artifactIdOf(digest);
  const directory = join(root, ARTIFACT_STORE_DIR);
  try {
    mkdirSync(directory, { recursive: true });
  } catch (error) {
    return {
      kind: "problem",
      reason:
        "the artifact store directory " +
        JSON.stringify(directory) +
        " could not be created (" +
        errorText(error) +
        "), so " +
        artifactId +
        " was not deposited",
    };
  }
  try {
    // A SYMLINKED STORE DIRECTORY COULD REDIRECT PUBLICATION OUTSIDE THE STORE
    // ROOT. Require the real directory; the object path is then built from a
    // validated content identity under it.
    const directoryInfo = lstatSync(directory);
    if (!directoryInfo.isDirectory() || directoryInfo.isSymbolicLink()) {
      return {
        kind: "problem",
        reason:
          "the artifact store directory " +
          JSON.stringify(directory) +
          " is not a real directory (a symlink or non-directory is refused), so " +
          artifactId +
          " was not deposited",
      };
    }
  } catch (error) {
    return {
      kind: "problem",
      reason:
        "the artifact store directory " +
        JSON.stringify(directory) +
        " could not be inspected (" +
        errorText(error) +
        "), so " +
        artifactId +
        " was not deposited",
    };
  }
  const temporaryPath = join(
    directory,
    TEMPORARY_PREFIX + randomBytes(16).toString("hex"),
  );
  // The temporary is owned from the moment `openSync(..., 'wx')` succeeds; the
  // outer finally discards it on EVERY exit, including a partial write or fsync
  // failure that leaves bytes on disk.
  let temporaryOpened = false;
  try {
    let fd: number;
    try {
      // `wx` refuses a collision instead of truncating whatever holds the name.
      fd = openSync(temporaryPath, "wx", 0o600);
      temporaryOpened = true;
    } catch (error) {
      return {
        kind: "problem",
        reason:
          "the bytes of " +
          artifactId +
          " could not be written to a temporary file in the store (" +
          errorText(error) +
          "), so nothing was published",
      };
    }
    try {
      writeFileSync(fd, bytes);
      // Durable bytes BEFORE the name is published: the ledger may fsync the
      // accepted result naming this artifact immediately after this returns.
      fsyncSync(fd);
    } catch (error) {
      return {
        kind: "problem",
        reason:
          "the bytes of " +
          artifactId +
          " could not be written to a temporary file in the store (" +
          errorText(error) +
          "), so nothing was published",
      };
    } finally {
      try {
        closeSync(fd);
      } catch {
        // The final discardTemporary handles the name; a close error does not
        // make a later link safe, and the outer failure path refuses it.
      }
    }
    let published = false;
    try {
      linkSync(temporaryPath, artifactObjectPath(root, artifactId));
      published = true;
    } catch (error) {
      if (!isAlreadyPublished(error)) {
        return {
          kind: "problem",
          reason:
            artifactId +
            " could not be published (" +
            errorText(error) +
            ") — the temporary file was discarded and any existing object was left untouched",
        };
      }
    }
    if (published) {
      // Persist the new directory entry after the object's bytes were synced.
      const directorySyncError = syncArtifactsDirectory(directory);
      if (directorySyncError !== undefined) {
        return {
          kind: "problem",
          reason:
            artifactId +
            " was linked into the store but its directory entry could not be made durable (" +
            directorySyncError +
            ") — the deposit is not reported as durable",
        };
      }
      return Object.freeze({ kind: "deposited", artifactId, digest, size: bytes.length });
    }
  } finally {
    if (temporaryOpened) discardTemporary(temporaryPath);
  }
  const existing = readArtifactById(root, artifactId);
  if (existing.kind !== "read") {
    return {
      kind: "problem",
      reason:
        artifactId +
        " is already published, but the existing object does not verify (" +
        existing.reason +
        ") — a deposit never overwrites an object an accepted result may already name, and never repairs it in place",
    };
  }
  return Object.freeze({
    kind: "deposited",
    artifactId,
    digest: existing.digest,
    size: existing.bytes.length,
  });
}

/**
 * Read one retained object, verifying that its bytes still hash to the identity
 * it is stored under.
 *
 * A missing object and a tampered object are DIFFERENT problems with the same
 * consequence for a consumer: neither may be replaced by reading the mutable
 * path the record's `ref` names. The caller refuses.
 */
export function readArtifactById(
  root: string,
  artifactId: unknown,
): ArtifactObjectRead {
  if (!isArtifactId(artifactId)) {
    return {
      kind: "problem",
      reason:
        "artifact identity " +
        JSON.stringify(artifactId) +
        " is not a sha256 content identity — a retained artifact is named by its content and by nothing else",
    };
  }
  const objectPath = artifactObjectPath(root, artifactId);
  let pathInfo: ReturnType<typeof lstatSync>;
  try {
    pathInfo = lstatSync(objectPath);
  } catch (error) {
    if (errorCodeOf(error) === "ENOENT") {
      return missingArtifact(artifactId);
    }
    return {
      kind: "problem",
      reason:
        "retained artifact " +
        artifactId +
        " could not be read from this store (" +
        errorText(error) +
        ") — the accepted revision cannot be produced",
    };
  }
  if (!pathInfo.isFile() || pathInfo.isSymbolicLink()) {
    return {
      kind: "problem",
      reason:
        "retained artifact " +
        artifactId +
        " is not a regular file in this store — a symlink or special file is refused instead of followed",
    };
  }
  let bytes: Buffer;
  let fd: number;
  try {
    fd = openSync(objectPath, "r");
  } catch (error) {
    if (errorCodeOf(error) === "ENOENT") {
      return missingArtifact(artifactId);
    }
    return {
      kind: "problem",
      reason:
        "retained artifact " +
        artifactId +
        " could not be opened (" +
        errorText(error) +
        ") — the accepted revision cannot be produced",
    };
  }
  try {
    // VERIFY THE OPENED INODE, NOT JUST THE PATH: the path may have been swapped
    // between lstat and open (TOCTOU). Reading through the fd and checking its
    // device/inode against the inspected file refuses a swap, and the returned
    // bytes are the ones this same fd yielded and hashed.
    const openedInfo = fstatSync(fd);
    if (
      !openedInfo.isFile() ||
      openedInfo.dev !== pathInfo.dev ||
      openedInfo.ino !== pathInfo.ino
    ) {
      return {
        kind: "problem",
        reason:
          "retained artifact " +
          artifactId +
          " changed between inspection and read — refusing the swapped file",
      };
    }
    bytes = readFileSync(fd);
  } catch (error) {
    return {
      kind: "problem",
      reason:
        "retained artifact " +
        artifactId +
        " could not be read (" +
        errorText(error) +
        ") — the accepted revision cannot be produced",
    };
  } finally {
    try {
      closeSync(fd);
    } catch {
      // The bytes were already read; a close error does not make them trusted.
    }
  }
  const digest = digestOf(bytes);
  if (artifactIdOf(digest) !== artifactId) {
    return {
      kind: "problem",
      reason:
        "retained artifact " +
        artifactId +
        " does not hash to its own identity (read " +
        artifactIdOf(digest) +
        ") — the object was altered after it was retained, so it is refused instead of returned",
    };
  }
  return { kind: "read", bytes, digest };
}

// ── Helpers ─────────────────────────────────────────────────────────────────

/** The problem for an artifact object whose file is absent. */
function missingArtifact(artifactId: string): ArtifactObjectRead {
  return {
    kind: "problem",
    reason:
      "retained artifact " +
      artifactId +
      " is not present in this store — the accepted revision cannot be produced, and the reference the record carries is NOT re-read as a substitute",
  };
}
