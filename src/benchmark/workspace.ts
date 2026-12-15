import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, opendir, readdir, rename, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { environmentValueForms } from "./process-control.ts";
import { removeBenchmarkTree } from "./cleanup.ts";
import type {
  BenchmarkFileSnapshot,
  BenchmarkWorkspaceCapture,
  BenchmarkWorkspaceEvidence,
} from "./types.ts";

const MAX_FILES = 1_000;
const MAX_FILE_BYTES = 1_048_576;
const MAX_TOTAL_BYTES = 16_777_216;
const MAX_ENTRIES = 4_096;
const MAX_DEPTH = 64;
const MAX_PREVIEW_BYTES = 65_536;
const MAX_FILE_PREVIEW_BYTES = 16_384;
const decoder = new TextDecoder("utf-8", { fatal: true });

export function safeBenchmarkRelativePath(path: string): boolean {
  return typeof path === "string" && path.length > 0 && Buffer.byteLength(path) <= 4_096
    && !/[\\:\p{Cc}\p{Cf}\p{Cs}]/u.test(path)
    && path.split("/").every(part => part.length > 0 && part !== "." && part !== ".." && Buffer.byteLength(part) <= 255);
}

function hashBytes(content: Uint8Array): string {
  return createHash("sha256").update(content).digest("hex");
}

function snapshotDigest(files: BenchmarkFileSnapshot["files"]): string {
  const hash = createHash("sha256");
  for (const file of files) {
    const content = Buffer.from(file.content, "base64");
    hash.update(JSON.stringify([file.path, content.length, file.executable])).update(content);
  }
  return hash.digest("hex");
}

function sorted(files: BenchmarkFileSnapshot["files"]): BenchmarkFileSnapshot["files"] {
  return [...files].sort((left, right) => left.path < right.path ? -1 : left.path > right.path ? 1 : 0);
}

function validateSnapshot(snapshot: BenchmarkFileSnapshot): BenchmarkFileSnapshot["files"] {
  if (!snapshot || !Array.isArray(snapshot.files) || snapshot.files.length > MAX_FILES) {
    throw new Error("Benchmark workspace snapshot exceeds its file limit");
  }
  let bytes = 0;
  const names = new Set<string>();
  for (const file of snapshot.files) {
    if (!file || !safeBenchmarkRelativePath(file.path) || file.path.split("/").length > MAX_DEPTH
      || typeof file.executable !== "boolean" || typeof file.content !== "string"
      || file.content.length > Math.ceil(MAX_FILE_BYTES / 3) * 4) {
      throw new Error("Benchmark workspace snapshot contains an invalid file");
    }
    const content = Buffer.from(file.content, "base64");
    if (content.toString("base64") !== file.content) throw new Error("Benchmark workspace snapshot contains invalid content encoding");
    bytes += content.length;
    if (content.length > MAX_FILE_BYTES || bytes > MAX_TOTAL_BYTES) throw new Error("Benchmark workspace snapshot exceeds its byte limit");
    if (names.has(file.path)) throw new Error("Benchmark workspace snapshot contains duplicate files");
    names.add(file.path);
  }
  for (const name of names) {
    const parts = name.split("/");
    for (let index = 1; index < parts.length; index++) {
      if (names.has(parts.slice(0, index).join("/"))) throw new Error("Benchmark workspace snapshot contains overlapping file paths");
    }
  }
  const files = sorted(snapshot.files);
  if (snapshotDigest(files) !== snapshot.digest) throw new Error("Benchmark workspace snapshot digest does not match its files");
  return files;
}

export async function snapshotBenchmarkFiles(directory: string, options: { omitRoleboxState?: boolean } = {}): Promise<BenchmarkFileSnapshot> {
  const root = resolve(directory);
  async function capture(): Promise<BenchmarkFileSnapshot> {
    const files: BenchmarkFileSnapshot["files"] = [];
    let entries = 0;
    let bytes = 0;
    async function collect(path: string, name: string, depth: number): Promise<void> {
      if (depth > MAX_DEPTH || ++entries > MAX_ENTRIES) throw new Error("Benchmark workspace exceeds its directory traversal limit");
      const info = await lstat(path);
      if (info.isSymbolicLink()) throw new Error("Benchmark workspace files must not contain symlinks");
      if (info.isDirectory()) {
        const children: string[] = [];
        const handle = await opendir(path);
        for await (const entry of handle) {
          if (!name && options.omitRoleboxState && entry.name.toLowerCase() === ".rolebox") continue;
          if (children.length + entries >= MAX_ENTRIES) throw new Error("Benchmark workspace exceeds its directory traversal limit");
          const child = name ? `${name}/${entry.name}` : entry.name;
          if (!safeBenchmarkRelativePath(child)) throw new Error("Benchmark workspace contains an unsafe relative path");
          children.push(entry.name);
        }
        for (const child of children.sort()) await collect(join(path, child), name ? `${name}/${child}` : child, depth + 1);
        return;
      }
      if (!name || !info.isFile()) throw new Error("Benchmark workspace only supports directories and regular files");
      if (files.length >= MAX_FILES || info.size > MAX_FILE_BYTES || bytes + info.size > MAX_TOTAL_BYTES) {
        throw new Error("Benchmark workspace exceeds its file or byte limit");
      }
      const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        const current = await handle.stat();
        if (!current.isFile() || current.size > MAX_FILE_BYTES || bytes + current.size > MAX_TOTAL_BYTES) {
          throw new Error("Benchmark workspace exceeds its file or byte limit");
        }
        const content = Buffer.alloc(current.size + 1);
        let offset = 0;
        while (offset < content.length) {
          const read = await handle.read(content, offset, content.length - offset, offset);
          if (read.bytesRead === 0) break;
          offset += read.bytesRead;
        }
        if (offset !== current.size || (await handle.stat()).size !== current.size) {
          throw new Error("Benchmark workspace files changed while taking the snapshot");
        }
        bytes += offset;
        files.push({ path: name, content: content.subarray(0, offset).toString("base64"), executable: Boolean(current.mode & 0o111) });
      } finally {
        await handle.close();
      }
    }
    await collect(root, "", 0);
    const ordered = sorted(files);
    return { digest: snapshotDigest(ordered), files: ordered };
  }
  try {
    const first = await capture();
    const second = await capture();
    if (first.digest !== second.digest) throw new Error("Benchmark workspace files changed while taking the snapshot");
    return first;
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("Benchmark workspace")) throw error;
    throw new Error("Benchmark workspace could not be read");
  }
}

export async function materializeBenchmarkFiles(snapshot: BenchmarkFileSnapshot, directory: string): Promise<void> {
  const files = validateSnapshot(snapshot);
  const root = resolve(directory);
  try {
    await mkdir(root, { recursive: true, mode: 0o700 });
    const info = await lstat(root);
    if (!info.isDirectory() || info.isSymbolicLink() || (await readdir(root)).length > 0) {
      throw new Error("Benchmark workspace destination must be an empty directory");
    }
    for (const file of files) {
      const path = join(root, file.path);
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      await writeFile(path, Buffer.from(file.content, "base64"), { flag: "wx", mode: file.executable ? 0o700 : 0o600 });
    }
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("Benchmark workspace")) throw error;
    throw new Error("Benchmark workspace could not be materialized");
  }
}

function describeChanges(
  before: BenchmarkFileSnapshot,
  after: BenchmarkFileSnapshot,
  options: { allowDeleted: boolean },
): BenchmarkWorkspaceEvidence["changes"] {
  const initial = new Map(validateSnapshot(before).map(file => [file.path, file]));
  const result = new Map(validateSnapshot(after).map(file => [file.path, file]));
  let previewBytes = 0;
  const changes: BenchmarkWorkspaceEvidence["changes"] = [];
  for (const path of [...new Set([...initial.keys(), ...result.keys()])].sort()) {
    const previous = initial.get(path);
    const current = result.get(path);
    if (previous && current && previous.content === current.content && previous.executable === current.executable) continue;
    if (!current && previous && !options.allowDeleted) continue;
    let omitted = false;
    function describe(file: typeof previous): { digest: string | null; text: string | null } {
      if (!file) return { digest: null, text: null };
      const bytes = Buffer.from(file.content, "base64");
      const digest = hashBytes(bytes);
      let text: string;
      try { text = decoder.decode(bytes); } catch { omitted = true; return { digest, text: null }; }
      if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(text)
        || bytes.length > MAX_FILE_PREVIEW_BYTES || previewBytes + bytes.length > MAX_PREVIEW_BYTES) {
        omitted = true;
        return { digest, text: null };
      }
      previewBytes += bytes.length;
      return { digest, text };
    }
    const oldContent = describe(previous);
    const newContent = describe(current);
    changes.push({
      path, kind: !previous ? "added" : !current ? "deleted" : "modified",
      beforeDigest: oldContent.digest, afterDigest: newContent.digest,
      beforeText: oldContent.text, afterText: newContent.text,
      beforeExecutable: previous?.executable ?? null, afterExecutable: current?.executable ?? null,
      contentOmitted: omitted,
    });
  }
  return changes;
}

export function describeBenchmarkWorkspace(before: BenchmarkFileSnapshot, after: BenchmarkFileSnapshot, artifactDirectory: string): BenchmarkWorkspaceEvidence {
  return {
    fixtureDigest: before.digest,
    resultDigest: after.digest,
    artifactDirectory,
    changes: describeChanges(before, after, { allowDeleted: true }),
  };
}

/**
 * Describe a bounded partial capture. Deletions are only reported when the
 * scan saw every workspace entry (`completeness === "complete"` or
 * `omittedFiles === 0`); otherwise absence from the subset is indistinguishable
 * from an omitted entry and the evidence never claims a deletion it could not
 * observe.
 */
export function describePartialBenchmarkWorkspace(
  before: BenchmarkFileSnapshot,
  capturedSubset: BenchmarkFileSnapshot,
  artifactDirectory: string,
  capture: BenchmarkWorkspaceCapture,
): BenchmarkWorkspaceEvidence {
  const allowDeleted = capture.completeness === "complete" || capture.omittedFiles === 0;
  return {
    fixtureDigest: before.digest,
    resultDigest: capturedSubset.digest,
    artifactDirectory,
    changes: describeChanges(before, capturedSubset, { allowDeleted }),
    capture,
  };
}

export type PartialCaptureReason = NonNullable<BenchmarkWorkspaceCapture["reason"]>;

/** Reason precedence: secret_redacted > trial_incomplete > unsafe_entry > symlink > unreadable > bounds. */
const REASON_PRECEDENCE: readonly PartialCaptureReason[] = [
  "secret_redacted", "trial_incomplete", "unsafe_entry", "symlink", "unreadable", "bounds",
];

export function strongerPartialReason(
  left: PartialCaptureReason | undefined,
  right: PartialCaptureReason | undefined,
): PartialCaptureReason | undefined {
  if (left === undefined) return right;
  if (right === undefined) return left;
  return REASON_PRECEDENCE.indexOf(left) <= REASON_PRECEDENCE.indexOf(right) ? left : right;
}

function matchesSecretValue(text: string, secretValues: readonly string[] | undefined): boolean {
  if (!secretValues?.length) return false;
  return secretValues.some((value) => environmentValueForms(value).some((form) => text.includes(form)));
}

function bytesMatchSecretValue(content: Uint8Array, secretValues: readonly string[] | undefined): boolean {
  if (!secretValues?.length) return false;
  const buffer = Buffer.from(content);
  return secretValues.some((value) => environmentValueForms(value)
    .some((form) => buffer.includes(Buffer.from(form, "utf8"))));
}

/**
 * Shared secret check for full snapshots (saved fixture inputs and completed
 * trial captures): any raw or JSON-escaped allowed environment value form in a
 * workspace path or file content marks the snapshot as leaking. The partial
 * scanner below applies the exact same forms.
 */
export function snapshotContainsSecretValue(
  snapshot: BenchmarkFileSnapshot,
  secretValues: readonly string[],
): boolean {
  if (!secretValues.length) return false;
  return snapshot.files.some((file) =>
    matchesSecretValue(file.path, secretValues)
    || bytesMatchSecretValue(Buffer.from(file.content, "base64"), secretValues));
}

export interface PartialWorkspaceCapture {
  completeness: "complete" | "partial";
  files: number;
  bytes: number;
  omittedFiles: number | null;
  omittedBytes: number | null;
  reason?: PartialCaptureReason;
  omittedPaths?: string[];
}

/**
 * Bounded single-pass partial snapshot.
 *
 * Never follows symbolic links, never throws on an unreadable/unsafe/oversized
 * entry, drops files whose path or content matches an allowed environment
 * value (before anything is written to staging), and stops enumeration instead
 * of fabricating counts when a traversal limit is hit.
 */
export async function snapshotBenchmarkFilesPartial(
  directory: string,
  options: { omitRoleboxState?: boolean; secretValues?: readonly string[] } = {},
): Promise<{ snapshot: BenchmarkFileSnapshot; capture: PartialWorkspaceCapture }> {
  const root = resolve(directory);
  const files: BenchmarkFileSnapshot["files"] = [];
  let entries = 0;
  let bytes = 0;
  let omittedFiles: number | null = 0;
  let omittedBytes: number | null = 0;
  let stopped = false;
  const reasons = new Set<PartialCaptureReason>();
  const skippedPaths = new Set<string>();
  const secretValues = options.secretValues;

  const stopEnumeration = (reason: PartialCaptureReason): void => {
    stopped = true;
    omittedFiles = null;
    omittedBytes = null;
    reasons.add(reason);
  };
  const recordSkip = (path: string, reason: PartialCaptureReason, size?: number, includePath = true): void => {
    reasons.add(reason);
    if (omittedFiles !== null) omittedFiles += 1;
    if (omittedBytes !== null && size !== undefined) omittedBytes += size;
    if (includePath && path && safeBenchmarkRelativePath(path) && !matchesSecretValue(path, secretValues)) {
      skippedPaths.add(path);
    }
  };

  async function collect(path: string, name: string, depth: number): Promise<void> {
    if (stopped) return;
    if (depth > MAX_DEPTH) {
      stopEnumeration("bounds");
      return;
    }
    if (++entries > MAX_ENTRIES) {
      stopEnumeration("bounds");
      return;
    }
    let info;
    try {
      info = await lstat(path);
    } catch {
      if (name) recordSkip(name, "unreadable");
      else stopEnumeration("bounds");
      return;
    }
    if (info.isSymbolicLink()) {
      if (name) recordSkip(name, "symlink");
      else stopEnumeration("unsafe_entry");
      return;
    }
    if (info.isDirectory()) {
      let children: string[];
      try {
        children = await readdir(path);
      } catch {
        if (name) recordSkip(name, "unreadable");
        else stopEnumeration("bounds");
        return;
      }
      children.sort();
      for (const child of children) {
        if (stopped) return;
        if (!name && options.omitRoleboxState && child.toLowerCase() === ".rolebox") continue;
        const childName = name ? `${name}/${child}` : child;
        if (!safeBenchmarkRelativePath(childName)) {
          recordSkip(childName, "unsafe_entry", undefined, false);
          continue;
        }
        await collect(join(path, child), childName, depth + 1);
      }
      return;
    }
    if (!name || !info.isFile()) {
      if (name) recordSkip(name, "unsafe_entry");
      else stopEnumeration("unsafe_entry");
      return;
    }
    if (!safeBenchmarkRelativePath(name)) {
      recordSkip(name, "unsafe_entry", undefined, false);
      return;
    }
    if (matchesSecretValue(name, secretValues)) {
      recordSkip(name, "secret_redacted", info.size, false);
      return;
    }
    if (info.size > MAX_FILE_BYTES) {
      recordSkip(name, "bounds", info.size);
      return;
    }
    if (files.length >= MAX_FILES || bytes + info.size > MAX_TOTAL_BYTES) {
      stopEnumeration("bounds");
      return;
    }
    let handle;
    try {
      handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    } catch {
      recordSkip(name, "unreadable", info.size);
      return;
    }
    try {
      const current = await handle.stat();
      if (!current.isFile()) {
        recordSkip(name, "unsafe_entry");
        return;
      }
      if (current.size > MAX_FILE_BYTES) {
        recordSkip(name, "bounds", current.size);
        return;
      }
      if (files.length >= MAX_FILES || bytes + current.size > MAX_TOTAL_BYTES) {
        stopEnumeration("bounds");
        return;
      }
      const content = Buffer.alloc(current.size + 1);
      let offset = 0;
      while (offset < content.length) {
        const read = await handle.read(content, offset, content.length - offset, offset);
        if (read.bytesRead === 0) break;
        offset += read.bytesRead;
      }
      if (offset !== current.size || (await handle.stat()).size !== current.size) {
        recordSkip(name, "unreadable", current.size);
        return;
      }
      const payload = content.subarray(0, offset);
      if (bytesMatchSecretValue(payload, secretValues)) {
        recordSkip(name, "secret_redacted", offset, false);
        return;
      }
      bytes += offset;
      files.push({ path: name, content: payload.toString("base64"), executable: Boolean(current.mode & 0o111) });
    } catch {
      recordSkip(name, "unreadable", info.size);
    } finally {
      await handle.close().catch(() => {});
    }
  }

  await collect(root, "", 0);
  const ordered = sorted(files);
  const snapshot: BenchmarkFileSnapshot = { digest: snapshotDigest(ordered), files: ordered };
  let reason: PartialCaptureReason | undefined;
  for (const candidate of REASON_PRECEDENCE) {
    if (reasons.has(candidate)) { reason = candidate; break; }
  }
  const completeness: "complete" | "partial" = stopped || omittedFiles === null || omittedFiles > 0
    || omittedBytes === null || omittedBytes > 0 || reason !== undefined
    ? "partial"
    : "complete";
  const boundedPaths = [...skippedPaths].sort().slice(0, 64);
  return {
    snapshot,
    capture: {
      completeness,
      files: ordered.length,
      bytes,
      omittedFiles: stopped ? null : omittedFiles,
      omittedBytes: stopped ? null : omittedBytes,
      ...(completeness === "partial" && reason !== undefined ? { reason } : {}),
      ...(completeness === "partial" && boundedPaths.length > 0 ? { omittedPaths: boundedPaths } : {}),
    },
  };
}

/**
 * Write one workspace snapshot atomically under `artifacts/<trialId>/workspace`
 * through a staging directory in the run directory. Any existing trial
 * artifact directory is replaced; failed materialization leaves no staging or
 * old evidence behind.
 */
export async function writeBenchmarkWorkspaceArtifacts(
  runDirectory: string,
  trialId: string,
  snapshot: BenchmarkFileSnapshot,
): Promise<void> {
  const artifactsRoot = join(runDirectory, "artifacts");
  await mkdir(artifactsRoot, { recursive: true, mode: 0o700 });
  const staging = join(artifactsRoot, `.staging-${trialId}-${randomUUID()}`);
  const finalParent = join(artifactsRoot, trialId);
  try {
    await materializeBenchmarkFiles(snapshot, staging);
    await removeBenchmarkTree(finalParent);
    await mkdir(finalParent, { recursive: true, mode: 0o700 });
    await rename(staging, join(finalParent, "workspace"));
  } catch (error) {
    try { await removeBenchmarkTree(staging); } catch { /* best effort */ }
    try { await removeBenchmarkTree(finalParent); } catch { /* best effort */ }
    if (error instanceof Error && error.message.startsWith("Benchmark workspace")) throw error;
    throw new Error("Benchmark workspace artifacts could not be saved");
  }
}
