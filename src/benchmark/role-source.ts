/**
 * Native git role sources for benchmark suites.
 *
 * A role reference object ({ source, roleId, ref?, commit? }) pins an immutable
 * role tree from a git repository without checking it out:
 *
 *   - movable refs (branch/tag/default branch) require a suite-level
 *     `roles.lock.json` entry written by `rolebox bench roles lock <suite>`;
 *     ordinary commands never resolve a movable ref over the network;
 *   - exact commits (the `commit` field or a full 40/64-hex `ref`) are
 *     self-pinning and need no lock entry;
 *   - role trees are read with `git ls-tree`/`git cat-file` from a temporary
 *     bare repository and validated entry by entry (mode/type/path/limits);
 *   - raw and model-rewritten trees live in an immutable, content-addressed
 *     cache under `<ROLEBOX_BENCH_GIT_CACHE or dataDir/cache/git-roles>`;
 *   - the model rewrite (`role-rewrite.ts`) happens only for git roles, before
 *     the existing snapshot/digest pipeline runs.
 *
 * Configuration/content problems throw BenchmarkSpecError (invalid); missing
 * git, unreachable sources, unavailable cache and offline cache misses throw
 * BenchmarkRoleSourceInfraError (infrastructure).
 */

import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { JSON_SCHEMA, load } from "js-yaml";
import { z } from "zod";
import { getDataDir } from "../cli/paths.ts";
import { BenchmarkRoleSourceInfraError, BenchmarkSpecError } from "./errors.ts";
import { isBenchmarkRoleId } from "./role-id.ts";
import {
  MODEL_REWRITE_VERSION,
  isUnrewritableModel,
  rewriteRoleModels,
  type RoleModelFile,
} from "./role-rewrite.ts";
import type { BenchmarkGitRoleRef, BenchmarkRoleOrigin } from "./types.ts";
import { safeBenchmarkRelativePath } from "./workspace.ts";

export const ROLE_TREE_MAX_FILES = 2_048;
export const ROLE_TREE_MAX_BYTES = 16 * 1024 * 1024;
export const ROLE_YAML_MAX_BYTES = 1_048_576;
export const ROLE_SOURCE_MAX_LENGTH = 4_096;
export const SUITE_LOCK_FILE = "roles.lock.json";
export const DEFAULT_GIT_TIMEOUT_MS = 120_000;
const MAX_GIT_STDOUT_BYTES = 32 * 1024 * 1024;
const FULL_COMMIT_PATTERN = /^([0-9a-f]{40}|[0-9a-f]{64})$/;
const GIT_REF_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/;
const SOURCE_SECRET_FIELD = /(?:apikey|token$|password|passwd|secret|privatekey|authorization|credential|accesskey|cookie$|^key$)/i;
const RESERVED_PARTS = new Set([".git", "node_modules", ".rolebox"]);
const LOCK_SUITE_PLACEHOLDER = "<suite>";

export interface NormalizedRoleSource {
  /** Declared source string (validated; credentials never accepted). */
  raw: string;
  /** Canonical form used in lock/origin/cache keys (no machine resolution). */
  canonical: string;
  kind: "https" | "ssh" | "scp" | "file" | "local";
  /** Value for GIT_ALLOW_PROTOCOL. */
  allowProtocol: string;
}

export interface RoleTreeFile {
  /** POSIX path relative to the role directory. */
  path: string;
  bytes: Buffer;
  executable: boolean;
}

export interface ResolvedGitRole {
  roleId: string;
  /** Normalized display reference recorded in plan/report references. */
  reference: string;
  /** Effective (model-rewritten) role directory. */
  directory: string;
  origin: BenchmarkRoleOrigin;
}

export interface SuiteRoleLockEntry {
  roleId: string;
  source: string;
  ref: string | null;
  commit: string;
  sourceDigest: string;
  files: number;
  bytes: number;
}

export interface SuiteRoleLock {
  schemaVersion: 1;
  roles: SuiteRoleLockEntry[];
}

// ---------------------------------------------------------------- references

export function isFullGitCommit(value: string): boolean {
  return FULL_COMMIT_PATTERN.test(value);
}

export function isGitRoleRefValue(value: string): boolean {
  if (typeof value !== "string" || value.length < 1 || value.length > 200) return false;
  if (FULL_COMMIT_PATTERN.test(value)) return true;
  if (!GIT_REF_NAME_PATTERN.test(value)) return false;
  if (value.includes("..") || value.includes("//") || value.includes("@{")
    || value.endsWith("/") || value.endsWith(".lock") || value.endsWith(".")) return false;
  if (/[\s~^:?*[\\\u0000-\u001f\u007f]/.test(value)) return false;
  return true;
}

function validUnicode(value: string): boolean {
  return !/[\p{Cs}]/u.test(value);
}

function hasControl(value: string): boolean {
  return /[\u0000-\u001f\u007f]/.test(value);
}

function secretQuery(url: URL): boolean {
  for (const key of url.searchParams.keys()) {
    if (SOURCE_SECRET_FIELD.test(key.replace(/[-_\s]/g, ""))) return true;
  }
  return false;
}

function sourceFailure(): never {
  throw new BenchmarkSpecError("Role reference source is not a supported git source");
}

function sourceTooLong(): never {
  throw new BenchmarkSpecError(
    `Role reference source exceeds ${ROLE_SOURCE_MAX_LENGTH} characters after normalization`,
  );
}

function normalizedSource(
  raw: string,
  canonical: string,
  kind: NormalizedRoleSource["kind"],
  allowProtocol: string,
): NormalizedRoleSource {
  if (canonical.length > ROLE_SOURCE_MAX_LENGTH) sourceTooLong();
  return { raw, canonical, kind, allowProtocol };
}

/**
 * Lock/content verification failure (`bench roles check` exit 1), distinct from
 * configuration/schema/usage failures (exit 2).
 */
function verificationFailure(message: string): never {
  throw new BenchmarkSpecError(message, { exitCode: 1 });
}

/**
 * Validate and canonicalize a git role source.
 *
 * Accepted: https URLs, ssh URLs/scp forms, file:// URLs and local paths
 * (relative to the suite directory or absolute). https/ssh/scp sources are
 * canonicalized (lowercase scheme/host, default port removed, trailing `/` and
 * `.git` stripped); `file://` URLs and local paths keep their filesystem
 * spelling (only trailing slashes are dropped from `file://`), so a `.git`
 * suffix in a file path is preserved. Rejected: embedded credentials, transport
 * helpers (ext::/git::/fd::), plain http, option-like leading dashes, control
 * characters, unknown schemes and sources whose canonical form exceeds 4,096
 * characters after URL normalization (percent-encoding can lengthen a raw
 * source that is itself within the limit). Error messages never echo the
 * submitted source.
 */
export function normalizeRoleSource(raw: string): NormalizedRoleSource {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > ROLE_SOURCE_MAX_LENGTH) sourceFailure();
  if (!validUnicode(raw) || hasControl(raw)) sourceFailure();
  if (raw.startsWith("-")) sourceFailure();
  if (/^[A-Za-z][A-Za-z0-9+.-]*::/.test(raw)) sourceFailure();
  if (/^http:\/\//i.test(raw)) sourceFailure();

  if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(raw)) {
    const scheme = raw.slice(0, raw.indexOf("://")).toLowerCase();
    if (scheme !== "https" && scheme !== "ssh" && scheme !== "file") sourceFailure();
    let url: URL;
    try { url = new URL(raw); } catch { sourceFailure(); }
    if (scheme === "file") {
      if (url.username || url.password || url.hash) sourceFailure();
      if (url.hostname && url.hostname.toLowerCase() !== "localhost") sourceFailure();
      if (secretQuery(url)) sourceFailure();
      const pathname = url.pathname.replace(/\/+$/, "");
      if (!pathname || pathname === "/") sourceFailure();
      return normalizedSource(raw, `file://${pathname}${url.search}`, "file", "file");
    }
    if (!url.hostname) sourceFailure();
    if (url.password) sourceFailure();
    if (scheme === "https" && url.username) sourceFailure();
    if (url.hash || secretQuery(url)) sourceFailure();
    let pathname = url.pathname.replace(/\/+$/, "");
    if (pathname.toLowerCase().endsWith(".git")) pathname = pathname.slice(0, -4);
    if (!pathname || pathname === "/") sourceFailure();
    const hostname = url.hostname.toLowerCase();
    const defaultPort = (scheme === "https" && url.port === "443") || (scheme === "ssh" && url.port === "22");
    const port = url.port && !defaultPort ? `:${url.port}` : "";
    const user = scheme === "ssh" && url.username ? `${url.username}@` : "";
    const canonical = `${scheme}://${user}${hostname}${port}${pathname}${url.search}`;
    return normalizedSource(raw, canonical, scheme, "https:ssh");
  }

  const scp = /^([A-Za-z0-9._-]+)@([A-Za-z0-9.-]+):(.+)$/.exec(raw);
  if (scp) {
    const [, user, hostRaw, pathRaw] = scp;
    if (!hostRaw || !pathRaw || /[\s\\]/.test(pathRaw)) sourceFailure();
    let pathname = pathRaw.replace(/\/+$/, "");
    if (!pathname) sourceFailure();
    if (pathname.toLowerCase().endsWith(".git")) pathname = pathname.slice(0, -4);
    return normalizedSource(raw, `${user}@${hostRaw.toLowerCase()}:${pathname}`, "scp", "https:ssh");
  }

  // Absolute local paths (POSIX and Windows drive forms) or relative paths.
  const windowsAbsolute = /^[A-Za-z]:[\\/]/.test(raw);
  if (windowsAbsolute || isAbsolute(raw)) {
    return normalizedSource(raw, raw, "local", "file");
  }
  if (raw.includes(":")) sourceFailure();
  if (raw.includes("\\")) sourceFailure();
  return normalizedSource(raw, raw, "local", "file");
}

/** Resolve a validated source into the argument passed to git (runtime only). */
export function roleSourceFetchTarget(
  source: NormalizedRoleSource,
  suiteDirectory: string,
): { fetch: string; filesystemPath: string | null } {
  if (source.kind === "local") {
    const absolute = /^[A-Za-z]:[\\/]/.test(source.raw) || isAbsolute(source.raw)
      ? source.raw
      : resolve(suiteDirectory, source.raw);
    return { fetch: absolute, filesystemPath: absolute };
  }
  if (source.kind === "file") {
    let filesystemPath: string | null = null;
    try {
      const url = new URL(source.canonical);
      filesystemPath = fileURLToPath(url);
    } catch {
      filesystemPath = null;
    }
    return { fetch: source.canonical, filesystemPath };
  }
  return { fetch: source.canonical, filesystemPath: null };
}

export function gitRoleReferenceDisplay(reference: BenchmarkGitRoleRef, canonicalSource: string): string {
  const suffix = reference.commit !== undefined
    ? `@${reference.commit}`
    : reference.ref !== undefined
      ? `@${reference.ref}`
      : "";
  return `git:${canonicalSource}#${reference.roleId}${suffix}`;
}

function validateGitRoleReference(reference: BenchmarkGitRoleRef): void {
  if (!isBenchmarkRoleId(reference.roleId)) {
    throw new BenchmarkSpecError("Role reference roleId is not a valid role identifier");
  }
  if (reference.ref !== undefined && reference.commit !== undefined) {
    throw new BenchmarkSpecError("Role reference must not declare both ref and commit");
  }
  if (reference.ref !== undefined && !isGitRoleRefValue(reference.ref)) {
    throw new BenchmarkSpecError("Role reference ref is not a valid git ref");
  }
  if (reference.commit !== undefined && !isFullGitCommit(reference.commit)) {
    throw new BenchmarkSpecError("Role reference commit must be a full lowercase commit id");
  }
}

// -------------------------------------------------------------------- digest

/** Shared file-tree digest (same construction as the role snapshot digest). */
export function fileTreeDigest(files: ReadonlyArray<RoleTreeFile>): string {
  const hash = createHash("sha256");
  for (const file of [...files].sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0))) {
    hash.update(JSON.stringify([file.path, file.bytes.length, file.executable]));
    hash.update(file.bytes);
  }
  return hash.digest("hex");
}

// ------------------------------------------------------------------- git run

interface GitRunOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  input?: Buffer | string;
  timeoutMs?: number;
  maxStdoutBytes?: number;
}

interface GitRunResult {
  exitCode: number | null;
  timedOut: boolean;
  stdout: Buffer;
}

function gitEnvironment(allowProtocol: string): NodeJS.ProcessEnv {
  return {
    ...process.env,
    GIT_TERMINAL_PROMPT: "0",
    LC_ALL: "C",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_ALLOW_PROTOCOL: allowProtocol,
  };
}

function gitConfigArgs(hooksDir: string): string[] {
  return [
    "-c", `core.hooksPath=${hooksDir}`,
    "-c", "core.fsmonitor=false",
    "-c", "protocol.version=2",
    "-c", "submodule.recurse=false",
  ];
}

function runGit(gitBinary: string, args: string[], options: GitRunOptions = {}): Promise<GitRunResult> {
  return new Promise((resolvePromise, rejectPromise) => {
    let child;
    try {
      child = spawn(gitBinary, args, {
        cwd: options.cwd,
        env: options.env,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (error) {
      rejectPromise(new BenchmarkRoleSourceInfraError("Git is required to resolve git role sources but could not be started", { cause: error }));
      return;
    }
    const maxStdout = options.maxStdoutBytes ?? MAX_GIT_STDOUT_BYTES;
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let timedOut = false;
    let overLimit = false;
    let settled = false;
    const finish = (action: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      action();
    };
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, options.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS);
    child.on("error", (error) => {
      finish(() => rejectPromise(new BenchmarkRoleSourceInfraError("Git is required to resolve git role sources but could not be started", { cause: error })));
    });
    child.stdout.on("data", (chunk: Buffer) => {
      if (stdoutBytes + chunk.length > maxStdout) {
        overLimit = true;
        child.kill("SIGKILL");
        return;
      }
      stdoutChunks.push(chunk);
      stdoutBytes += chunk.length;
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (stderrBytes < 65_536) {
        const slice = chunk.subarray(0, 65_536 - stderrBytes);
        stderrChunks.push(slice);
        stderrBytes += slice.length;
      }
    });
    child.on("close", (code) => {
      if (overLimit) {
        finish(() => rejectPromise(new BenchmarkRoleSourceInfraError("Git command output exceeded the supported limit")));
        return;
      }
      finish(() => resolvePromise({ exitCode: code, timedOut, stdout: Buffer.concat(stdoutChunks) }));
    });
    if (options.input !== undefined) child.stdin.end(options.input);
    else child.stdin.end();
  });
}

function gitFailureReason(result: GitRunResult): string {
  if (result.timedOut) return "timed out";
  return `git exited with code ${result.exitCode ?? "unknown"}`;
}

// -------------------------------------------------------------------- cache

function resolveCacheRoot(cacheRoot?: string): string {
  return cacheRoot ?? process.env.ROLEBOX_BENCH_GIT_CACHE ?? join(getDataDir(), "cache", "git-roles");
}

function resolveGitBinary(gitBinary?: string): string {
  return gitBinary ?? process.env.ROLEBOX_BENCH_GIT ?? "git";
}

function roleCacheKey(source: string, roleId: string, commit: string): string {
  return createHash("sha256").update(`${source}\0${roleId}\0${commit}`).digest("hex");
}

function effectiveCacheKey(treeDigest: string, roleId: string, route: string): string {
  return createHash("sha256").update(`${treeDigest}\0${roleId}\0${route}\0${MODEL_REWRITE_VERSION}`).digest("hex");
}

async function ensureCacheDirectory(path: string): Promise<void> {
  try {
    await mkdir(path, { recursive: true, mode: 0o700 });
  } catch (error) {
    throw new BenchmarkRoleSourceInfraError("Git role cache is unavailable", { cause: error });
  }
}

class CacheTreeMissing extends Error {}
class CacheTreeCorrupt extends Error {}

interface TreeReadResult {
  files: RoleTreeFile[];
  digest: string;
  bytes: number;
}

async function readTreeDirectory(directory: string): Promise<TreeReadResult> {
  let info;
  try {
    info = await lstat(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new CacheTreeMissing();
    throw new BenchmarkRoleSourceInfraError("Git role cache is unavailable", { cause: error });
  }
  if (info.isSymbolicLink() || !info.isDirectory()) throw new CacheTreeCorrupt();
  const files: RoleTreeFile[] = [];
  let bytes = 0;
  const walk = async (relativeDir: string): Promise<void> => {
    let entries;
    try {
      entries = await readdir(join(directory, relativeDir), { withFileTypes: true });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") throw new CacheTreeMissing();
      throw new BenchmarkRoleSourceInfraError("Git role cache is unavailable", { cause: error });
    }
    entries.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
    for (const entry of entries) {
      const relativePath = relativeDir ? `${relativeDir}/${entry.name}` : entry.name;
      const full = join(directory, relativePath);
      let entryInfo;
      try {
        entryInfo = await lstat(full);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ENOENT") throw new CacheTreeMissing();
        throw new BenchmarkRoleSourceInfraError("Git role cache is unavailable", { cause: error });
      }
      if (entryInfo.isSymbolicLink()) throw new CacheTreeCorrupt();
      if (entryInfo.isDirectory()) {
        await walk(relativePath);
        continue;
      }
      if (!entryInfo.isFile() || !safeBenchmarkRelativePath(relativePath)) throw new CacheTreeCorrupt();
      if (files.length >= ROLE_TREE_MAX_FILES) throw new CacheTreeCorrupt();
      let content: Buffer;
      try {
        content = await readFile(full);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ENOENT") throw new CacheTreeMissing();
        throw new BenchmarkRoleSourceInfraError("Git role cache is unavailable", { cause: error });
      }
      bytes += content.length;
      if (bytes > ROLE_TREE_MAX_BYTES) throw new CacheTreeCorrupt();
      files.push({ path: relativePath, bytes: content, executable: (entryInfo.mode & 0o111) !== 0 });
    }
  };
  await walk("");
  files.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
  return { files, digest: fileTreeDigest(files), bytes };
}

async function writeTreeFiles(root: string, files: ReadonlyArray<RoleTreeFile>): Promise<void> {
  for (const file of files) {
    const path = join(root, ...file.path.split("/"));
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    const mode = file.executable ? 0o700 : 0o600;
    await writeFile(path, file.bytes, { mode });
    await chmod(path, mode);
  }
}

async function publishDirectory(
  cacheRoot: string,
  targetDir: string,
  files: ReadonlyArray<RoleTreeFile>,
  replaceExisting: boolean,
): Promise<void> {
  const tmpRoot = join(cacheRoot, "tmp");
  await ensureCacheDirectory(tmpRoot);
  let tempDir: string;
  try {
    tempDir = await mkdtemp(join(tmpRoot, "tree-"));
  } catch (error) {
    throw new BenchmarkRoleSourceInfraError("Git role cache is unavailable", { cause: error });
  }
  try {
    await writeTreeFiles(tempDir, files);
    if (replaceExisting) {
      try {
        await rm(targetDir, { recursive: true, force: true });
      } catch (error) {
        throw new BenchmarkRoleSourceInfraError("Git role cache is unavailable", { cause: error });
      }
    }
    await mkdir(dirname(targetDir), { recursive: true, mode: 0o700 });
    try {
      await rename(tempDir, targetDir);
    } catch (error) {
      throw new BenchmarkRoleSourceInfraError("Git role cache is unavailable", { cause: error });
    }
  } catch (error) {
    await rm(tempDir, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}

const resolvedMetaSchema = z.object({
  schemaVersion: z.literal(1),
  source: z.string(),
  roleId: z.string(),
  commit: z.string(),
  treeDigest: z.string().regex(/^[0-9a-f]{64}$/),
  files: z.number().int().nonnegative(),
  bytes: z.number().int().nonnegative(),
}).strict();

type CachedResolution =
  | { state: "ok"; files: RoleTreeFile[]; treeDigest: string }
  | { state: "missing" }
  | { state: "corrupt" }
  | { state: "digest_mismatch" };

async function readCachedResolution(
  cacheRoot: string,
  key: string,
  source: string,
  roleId: string,
  commit: string,
  lockedSourceDigest: string | null,
): Promise<CachedResolution> {
  const metaPath = join(cacheRoot, "resolved", `${key}.json`);
  let raw: string;
  try {
    raw = await readFile(metaPath, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { state: "missing" };
    throw new BenchmarkRoleSourceInfraError("Git role cache is unavailable", { cause: error });
  }
  let parsed: z.infer<typeof resolvedMetaSchema>;
  try {
    parsed = resolvedMetaSchema.parse(JSON.parse(raw));
  } catch {
    return { state: "corrupt" };
  }
  if (parsed.source !== source || parsed.roleId !== roleId || parsed.commit !== commit) return { state: "corrupt" };
  let tree: TreeReadResult;
  try {
    tree = await readTreeDirectory(join(cacheRoot, "trees", parsed.treeDigest));
  } catch (error) {
    if (error instanceof CacheTreeMissing || error instanceof CacheTreeCorrupt) return { state: "corrupt" };
    throw error;
  }
  if (tree.digest !== parsed.treeDigest || tree.files.length !== parsed.files || tree.bytes !== parsed.bytes) {
    return { state: "corrupt" };
  }
  if (lockedSourceDigest !== null && parsed.treeDigest !== lockedSourceDigest) return { state: "digest_mismatch" };
  return { state: "ok", files: tree.files, treeDigest: parsed.treeDigest };
}

async function writeCachedResolution(
  cacheRoot: string,
  key: string,
  source: string,
  roleId: string,
  commit: string,
  files: RoleTreeFile[],
  treeDigest: string,
): Promise<void> {
  const treesRoot = join(cacheRoot, "trees");
  const resolvedRoot = join(cacheRoot, "resolved");
  await ensureCacheDirectory(cacheRoot);
  await ensureCacheDirectory(treesRoot);
  await ensureCacheDirectory(resolvedRoot);
  const targetTree = join(treesRoot, treeDigest);
  let replaceTree = false;
  try {
    const existing = await readTreeDirectory(targetTree);
    if (existing.digest !== treeDigest) replaceTree = true;
  } catch (error) {
    if (error instanceof CacheTreeMissing) replaceTree = false;
    else if (error instanceof CacheTreeCorrupt) replaceTree = true;
    else throw error;
  }
  const treeExists = await lstat(targetTree).then(() => true, (error) => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw new BenchmarkRoleSourceInfraError("Git role cache is unavailable", { cause: error });
  });
  if (!treeExists || replaceTree) {
    await publishDirectory(cacheRoot, targetTree, files, treeExists && replaceTree);
  }
  const meta = {
    schemaVersion: 1,
    source,
    roleId,
    commit,
    treeDigest,
    files: files.length,
    bytes: files.reduce((total, file) => total + file.bytes.length, 0),
  };
  const tempName = join(resolvedRoot, `.${key}.${randomBytes(6).toString("hex")}.tmp`);
  try {
    await writeFile(tempName, `${JSON.stringify(meta)}\n`, { mode: 0o600 });
    await chmod(tempName, 0o600);
    await rename(tempName, join(resolvedRoot, `${key}.json`));
  } catch (error) {
    await rm(tempName, { force: true }).catch(() => {});
    throw new BenchmarkRoleSourceInfraError("Git role cache is unavailable", { cause: error });
  }
}

// --------------------------------------------------------------- git fetching

async function assertLocalSourceAccessible(
  gitBinary: string,
  source: NormalizedRoleSource,
  filesystemPath: string,
): Promise<void> {
  let info;
  try {
    info = await stat(filesystemPath);
  } catch {
    throw new BenchmarkRoleSourceInfraError(`Git role source "${source.raw}" is not an accessible repository`);
  }
  if (!info.isDirectory()) {
    throw new BenchmarkRoleSourceInfraError(`Git role source "${source.raw}" is not an accessible repository`);
  }
  const hooksDir = join(tmpdir(), `rolebox-git-hooks-${process.pid}-${randomBytes(4).toString("hex")}`);
  try {
    await mkdir(hooksDir, { recursive: true, mode: 0o700 });
    const result = await runGit(gitBinary, [...gitConfigArgs(hooksDir), "-C", filesystemPath, "rev-parse", "--git-dir"], {
      env: gitEnvironment("file"),
    });
    if (result.exitCode !== 0) {
      throw new BenchmarkRoleSourceInfraError(`Git role source "${source.raw}" is not an accessible repository`);
    }
  } finally {
    await rm(hooksDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function localCommitExists(gitBinary: string, filesystemPath: string, commit: string): Promise<boolean> {
  const hooksDir = join(tmpdir(), `rolebox-git-hooks-${process.pid}-${randomBytes(4).toString("hex")}`);
  try {
    await mkdir(hooksDir, { recursive: true, mode: 0o700 });
    const result = await runGit(gitBinary, [...gitConfigArgs(hooksDir), "-C", filesystemPath, "cat-file", "-e", `${commit}^{commit}`], {
      env: gitEnvironment("file"),
    });
    return result.exitCode === 0;
  } finally {
    await rm(hooksDir, { recursive: true, force: true }).catch(() => {});
  }
}

interface FetchRoleTreeInput {
  cacheRoot: string;
  suiteDirectory: string;
  gitBinary: string;
  source: NormalizedRoleSource;
  roleId: string;
  want: { kind: "commit"; commit: string } | { kind: "ref"; ref: string | null };
  timeoutMs?: number;
}

interface FetchedRoleTree {
  commit: string;
  files: RoleTreeFile[];
  sourceDigest: string;
}

interface ParsedTreeEntry {
  mode: string;
  oid: string;
  size: number;
  relativePath: string;
}

function parseLsTreeOutput(stdout: Buffer, roleId: string, source: string, commit: string): ParsedTreeEntry[] {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(stdout);
  } catch {
    verificationFailure(`Role "${roleId}" contains an unsupported entry (path)`);
  }
  const prefix = `roles/${roleId}/`;
  const entries: ParsedTreeEntry[] = [];
  const seenFold = new Set<string>();
  let totalBytes = 0;
  for (const record of text.split("\0")) {
    if (record.length === 0) continue;
    const tab = record.indexOf("\t");
    if (tab === -1) verificationFailure(`Role "${roleId}" contains an unsupported entry (path)`);
    const meta = record.slice(0, tab).trim().split(/\s+/);
    const path = record.slice(tab + 1);
    if (meta.length < 4) verificationFailure(`Role "${roleId}" contains an unsupported entry (path)`);
    const [mode, type, oid, sizeText] = meta;
    if (mode === "120000") verificationFailure(`Role "${roleId}" contains an unsupported entry (symlink)`);
    if (mode === "160000" || type === "commit") {
      verificationFailure(`Role "${roleId}" contains an unsupported entry (submodule)`);
    }
    if (type !== "blob" || (mode !== "100644" && mode !== "100755")) {
      verificationFailure(`Role "${roleId}" contains an unsupported entry (path)`);
    }
    if (!/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(oid)) {
      verificationFailure(`Role "${roleId}" contains an unsupported entry (path)`);
    }
    if (!path.startsWith(prefix)) {
      verificationFailure(`Role "${roleId}" contains an unsupported entry (path)`);
    }
    const relativePath = path.slice(prefix.length);
    if (!relativePath || !safeBenchmarkRelativePath(relativePath)) {
      verificationFailure(`Role "${roleId}" contains an unsupported entry (path)`);
    }
    if (relativePath.split("/").some(part => RESERVED_PARTS.has(part.toLowerCase()))) {
      verificationFailure(`Role "${roleId}" contains an unsupported entry (path)`);
    }
    const folded = relativePath.toLowerCase();
    if (seenFold.has(folded)) verificationFailure(`Role "${roleId}" contains an unsupported entry (path)`);
    seenFold.add(folded);
    const size = Number(sizeText);
    if (!Number.isSafeInteger(size) || size < 0) {
      verificationFailure(`Role "${roleId}" contains an unsupported entry (path)`);
    }
    if (entries.length >= ROLE_TREE_MAX_FILES) {
      verificationFailure(`Role "${roleId}" contains an unsupported entry (file count)`);
    }
    totalBytes += size;
    if (totalBytes > ROLE_TREE_MAX_BYTES) {
      verificationFailure(`Role "${roleId}" contains an unsupported entry (size)`);
    }
    entries.push({ mode, oid, size, relativePath });
  }
  if (entries.length === 0) {
    verificationFailure(`Role "${roleId}" was not found in ${source} at ${commit}`);
  }
  if (!entries.some(entry => entry.relativePath === "role.yaml")) {
    verificationFailure(`Role "${roleId}" was not found in ${source} at ${commit}`);
  }
  entries.sort((left, right) => (left.relativePath < right.relativePath ? -1 : left.relativePath > right.relativePath ? 1 : 0));
  return entries;
}

async function readBlobs(
  gitBinary: string,
  hooksDir: string,
  repoDir: string,
  entries: ReadonlyArray<ParsedTreeEntry>,
  roleId: string,
  source: string,
): Promise<RoleTreeFile[]> {
  const input = `${entries.map(entry => entry.oid).join("\n")}\n`;
  const result = await runGit(gitBinary, [...gitConfigArgs(hooksDir), "-C", repoDir, "cat-file", "--batch"], {
    env: gitEnvironment("file"),
    input,
    maxStdoutBytes: ROLE_TREE_MAX_BYTES + 2 * 1024 * 1024,
  });
  if (result.exitCode !== 0 || result.timedOut) {
    throw new BenchmarkRoleSourceInfraError(
      `Git role source "${source}" could not be read (${result.timedOut ? "timed out" : `git exited with code ${result.exitCode ?? "unknown"}`})`,
    );
  }
  const stdout = result.stdout;
  const files: RoleTreeFile[] = [];
  let offset = 0;
  for (const entry of entries) {
    const newline = stdout.indexOf(0x0a, offset);
    if (newline === -1) {
      throw new BenchmarkRoleSourceInfraError(`Git role source "${source}" could not be read (incomplete object output)`);
    }
    const header = stdout.subarray(offset, newline).toString("utf8").split(" ");
    if (header.length < 3 || header[0] !== entry.oid || header[1] !== "blob" || Number(header[2]) !== entry.size) {
      throw new BenchmarkRoleSourceInfraError(`Git role source "${source}" could not be read (incomplete object output)`);
    }
    const start = newline + 1;
    const end = start + entry.size;
    if (end > stdout.length) {
      throw new BenchmarkRoleSourceInfraError(`Git role source "${source}" could not be read (incomplete object output)`);
    }
    files.push({
      path: entry.relativePath,
      bytes: Buffer.from(stdout.subarray(start, end)),
      executable: entry.mode === "100755",
    });
    offset = end + 1;
  }
  void roleId;
  return files;
}

async function fetchRoleTree(input: FetchRoleTreeInput): Promise<FetchedRoleTree> {
  const { cacheRoot, suiteDirectory, gitBinary, source, roleId } = input;
  const target = roleSourceFetchTarget(source, suiteDirectory);
  if (target.filesystemPath !== null) {
    await assertLocalSourceAccessible(gitBinary, source, target.filesystemPath);
    if (input.want.kind === "commit") {
      const exists = await localCommitExists(gitBinary, target.filesystemPath, input.want.commit);
      if (!exists) {
        verificationFailure(`Role "${roleId}" was not found in ${source.canonical} at ${input.want.commit}`);
      }
    }
  }
  await ensureCacheDirectory(cacheRoot);
  const tmpRoot = join(cacheRoot, "tmp");
  await ensureCacheDirectory(tmpRoot);
  let base: string;
  try {
    base = await mkdtemp(join(tmpRoot, "repo-"));
  } catch (error) {
    throw new BenchmarkRoleSourceInfraError("Git role cache is unavailable", { cause: error });
  }
  const hooksDir = join(base, "hooks");
  const repoDir = join(base, "repo.git");
  const cleanup = async (): Promise<void> => {
    await rm(base, { recursive: true, force: true }).catch(() => {});
  };
  try {
    await mkdir(hooksDir, { recursive: true, mode: 0o700 });
    const env = gitEnvironment(source.allowProtocol);
    const init = await runGit(gitBinary, [...gitConfigArgs(hooksDir), "init", "--bare", repoDir], { env });
    if (init.exitCode !== 0 || init.timedOut) {
      throw new BenchmarkRoleSourceInfraError(`Git role source "${source.raw}" could not be initialized (${gitFailureReason(init)})`);
    }
    const fetchTarget = input.want.kind === "commit" ? input.want.commit : input.want.ref ?? "HEAD";
    const fetched = await runGit(
      gitBinary,
      [...gitConfigArgs(hooksDir), "-C", repoDir, "fetch", "--depth=1", "--no-tags", target.fetch, fetchTarget],
      { env, timeoutMs: input.timeoutMs },
    );
    if (fetched.exitCode !== 0 || fetched.timedOut) {
      if (target.filesystemPath !== null) {
        throw new BenchmarkRoleSourceInfraError(`Git role source "${source.raw}" is not an accessible repository`);
      }
      throw new BenchmarkRoleSourceInfraError(
        `Git role source "${source.raw}" could not be fetched (${gitFailureReason(fetched)})`,
      );
    }
    const resolved = await runGit(
      gitBinary,
      [...gitConfigArgs(hooksDir), "-C", repoDir, "rev-parse", "--verify", "FETCH_HEAD^{commit}"],
      { env },
    );
    const commit = resolved.stdout.toString("utf8").trim();
    if (resolved.exitCode !== 0 || !isFullGitCommit(commit)) {
      throw new BenchmarkRoleSourceInfraError(`Git role source "${source.raw}" could not be fetched (unresolved commit)`);
    }
    if (input.want.kind === "commit" && commit !== input.want.commit) {
      throw new BenchmarkRoleSourceInfraError(`Git role source "${source.raw}" could not be fetched (unexpected commit)`);
    }
    const listed = await runGit(
      gitBinary,
      [...gitConfigArgs(hooksDir), "-C", repoDir, "ls-tree", "-r", "-l", "-z", "--full-tree", commit, "--", `roles/${roleId}`],
      { env },
    );
    if (listed.exitCode !== 0 || listed.timedOut) {
      throw new BenchmarkRoleSourceInfraError(
        `Git role source "${source.raw}" could not be read (${gitFailureReason(listed)})`,
      );
    }
    const entries = parseLsTreeOutput(listed.stdout, roleId, source.canonical, commit);
    const files = await readBlobs(gitBinary, hooksDir, repoDir, entries, roleId, source.raw);
    return { commit, files, sourceDigest: fileTreeDigest(files) };
  } finally {
    await cleanup();
  }
}

// ------------------------------------------------------------------ lock file

const suiteLockSchema = z.object({
  schemaVersion: z.literal(1),
  roles: z.array(z.object({
    roleId: z.string(),
    source: z.string(),
    ref: z.union([z.string(), z.null()]),
    commit: z.string(),
    sourceDigest: z.string(),
    files: z.number(),
    bytes: z.number(),
  }).strict()),
}).strict();

function invalidLock(reason: string): never {
  throw new BenchmarkSpecError(`roles.lock.json is invalid: ${reason}`);
}

export async function readSuiteLock(suiteDirectory: string): Promise<SuiteRoleLock | null> {
  const path = join(suiteDirectory, SUITE_LOCK_FILE);
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new BenchmarkRoleSourceInfraError("roles.lock.json could not be read", { cause: error });
  }
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    invalidLock("not valid JSON");
  }
  const parsed = suiteLockSchema.safeParse(json);
  if (!parsed.success) {
    const locations = [...new Set(parsed.error.issues.map(issue => issue.path.join(".") || "root"))];
    invalidLock(`invalid or unsupported fields: ${locations.join(", ")}`);
  }
  const seen = new Set<string>();
  const entries: SuiteRoleLockEntry[] = [];
  for (const entry of parsed.data.roles) {
    if (!isBenchmarkRoleId(entry.roleId)) invalidLock("invalid roleId");
    if (seen.has(entry.roleId)) invalidLock(`duplicate roleId "${entry.roleId}"`);
    seen.add(entry.roleId);
    if (!isFullGitCommit(entry.commit)) invalidLock("invalid commit");
    if (!/^[0-9a-f]{64}$/.test(entry.sourceDigest)) invalidLock("invalid sourceDigest");
    if (!Number.isSafeInteger(entry.files) || entry.files < 0) invalidLock("invalid files");
    if (!Number.isSafeInteger(entry.bytes) || entry.bytes < 0) invalidLock("invalid bytes");
    if (entry.ref !== null && !isGitRoleRefValue(entry.ref)) invalidLock("invalid ref");
    let normalized;
    try {
      normalized = normalizeRoleSource(entry.source);
    } catch {
      invalidLock("source is not a supported git source");
    }
    if (normalized.canonical !== entry.source) invalidLock("source is not canonical");
    entries.push({
      roleId: entry.roleId,
      source: entry.source,
      ref: entry.ref,
      commit: entry.commit,
      sourceDigest: entry.sourceDigest,
      files: entry.files,
      bytes: entry.bytes,
    });
  }
  return { schemaVersion: 1, roles: entries };
}

export function serializeSuiteLock(lock: SuiteRoleLock): string {
  const sorted = [...lock.roles].sort((left, right) => (left.roleId < right.roleId ? -1 : left.roleId > right.roleId ? 1 : 0));
  return `${JSON.stringify({
    schemaVersion: 1,
    roles: sorted.map(entry => ({
      roleId: entry.roleId,
      source: entry.source,
      ref: entry.ref,
      commit: entry.commit,
      sourceDigest: entry.sourceDigest,
      files: entry.files,
      bytes: entry.bytes,
    })),
  }, null, 2)}\n`;
}

export async function writeSuiteLock(suiteDirectory: string, lock: SuiteRoleLock): Promise<void> {
  const path = join(suiteDirectory, SUITE_LOCK_FILE);
  const tempPath = join(suiteDirectory, `.roles.lock.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
  try {
    await writeFile(tempPath, serializeSuiteLock(lock), { mode: 0o644 });
    await rename(tempPath, path);
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => {});
    throw new BenchmarkRoleSourceInfraError("roles.lock.json could not be written", { cause: error });
  }
}

export interface LockGitRoleInput {
  suiteDirectory: string;
  reference: BenchmarkGitRoleRef;
  offline?: boolean;
  cacheRoot?: string;
  gitBinary?: string;
  /** Previously locked entry used only as an offline hint for exact commits. */
  existingEntry?: SuiteRoleLockEntry | null;
}

/**
 * Resolve one git role reference to a lock entry. This is the only place that
 * resolves a movable ref over the network (`rolebox bench roles lock`).
 */
export async function lockGitRoleReference(input: LockGitRoleInput): Promise<SuiteRoleLockEntry> {
  const { reference, suiteDirectory } = input;
  validateGitRoleReference(reference);
  const source = normalizeRoleSource(reference.source);
  const offline = input.offline ?? process.env.ROLEBOX_OFFLINE === "1";
  const cacheRoot = resolveCacheRoot(input.cacheRoot);
  const gitBinary = resolveGitBinary(input.gitBinary);
  const declaredRef = reference.ref ?? null;
  const declaredCommit = reference.commit ?? null;
  const exactCommit = declaredCommit ?? (declaredRef !== null && isFullGitCommit(declaredRef) ? declaredRef : null);
  const entryRef = declaredCommit !== null ? null : declaredRef;

  const useCached = async (commit: string): Promise<RoleTreeFile[] | null> => {
    const key = roleCacheKey(source.canonical, reference.roleId, commit);
    try {
      const cached = await readCachedResolution(cacheRoot, key, source.canonical, reference.roleId, commit, null);
      if (cached.state === "ok") return cached.files;
      return null;
    } catch (error) {
      if (error instanceof BenchmarkRoleSourceInfraError) throw error;
      return null;
    }
  };
  const storeCache = async (commit: string, files: RoleTreeFile[], digest: string): Promise<void> => {
    if (offline) return;
    const key = roleCacheKey(source.canonical, reference.roleId, commit);
    await writeCachedResolution(cacheRoot, key, source.canonical, reference.roleId, commit, files, digest);
  };
  const finish = (commit: string, files: RoleTreeFile[], digest: string): SuiteRoleLockEntry => ({
    roleId: reference.roleId,
    source: source.canonical,
    ref: entryRef,
    commit,
    sourceDigest: digest,
    files: files.length,
    bytes: files.reduce((total, file) => total + file.bytes.length, 0),
  });

  if (exactCommit !== null) {
    if (offline) {
      const cached = await useCached(exactCommit);
      if (cached !== null) return finish(exactCommit, cached, fileTreeDigest(cached));
      const existing = input.existingEntry;
      if (existing && existing.source === source.canonical && existing.ref === entryRef && existing.commit === exactCommit) {
        return { ...existing };
      }
      throw new BenchmarkRoleSourceInfraError(`Offline: role "${reference.roleId}" is not cached at commit ${exactCommit}`);
    }
    const cached = await useCached(exactCommit);
    if (cached !== null) return finish(exactCommit, cached, fileTreeDigest(cached));
    const fetched = await fetchRoleTree({
      cacheRoot,
      suiteDirectory,
      gitBinary,
      source,
      roleId: reference.roleId,
      want: { kind: "commit", commit: exactCommit },
    });
    await storeCache(fetched.commit, fetched.files, fetched.sourceDigest);
    return finish(fetched.commit, fetched.files, fetched.sourceDigest);
  }

  if (offline) {
    throw new BenchmarkRoleSourceInfraError(`Offline: cannot resolve ref "${declaredRef ?? "HEAD"}" for role "${reference.roleId}"`);
  }
  const fetched = await fetchRoleTree({
    cacheRoot,
    suiteDirectory,
    gitBinary,
    source,
    roleId: reference.roleId,
    want: { kind: "ref", ref: declaredRef },
  });
  await storeCache(fetched.commit, fetched.files, fetched.sourceDigest);
  return finish(fetched.commit, fetched.files, fetched.sourceDigest);
}

// -------------------------------------------------------------------- resolver

export interface RoleSourceResolverOptions {
  suiteDirectory: string;
  offline?: boolean;
  cacheRoot?: string;
  gitBinary?: string;
  /** Never write the shared cache (used by `bench roles check`). */
  readOnlyCache?: boolean;
  /** Directory for temporary effective trees when readOnlyCache is set. */
  materializeRoot?: string;
}

interface ResolverIdentity {
  source: string;
  ref: string | null;
  commit: string | null;
  resolvedCommit: string;
  route: string;
  directory: string;
  origin: BenchmarkRoleOrigin;
}

const STALE_SUFFIX = `; run rolebox bench roles lock ${LOCK_SUITE_PLACEHOLDER}`;

export class RoleSourceResolver {
  readonly suiteDirectory: string;
  readonly offline: boolean;
  readonly cacheRoot: string;
  readonly gitBinary: string;
  readonly readOnlyCache: boolean;
  readonly materializeRoot: string;
  private lockLoaded = false;
  private lock: SuiteRoleLock | null = null;
  private lockMap = new Map<string, SuiteRoleLockEntry>();
  private readonly identities = new Map<string, ResolverIdentity>();
  private readonly memo = new Map<string, ResolvedGitRole>();
  private readonly resolvedIds = new Set<string>();
  private sessionDir: string | undefined;

  constructor(options: RoleSourceResolverOptions) {
    this.suiteDirectory = options.suiteDirectory;
    this.offline = options.offline ?? process.env.ROLEBOX_OFFLINE === "1";
    this.cacheRoot = resolveCacheRoot(options.cacheRoot);
    this.gitBinary = resolveGitBinary(options.gitBinary);
    this.readOnlyCache = options.readOnlyCache === true;
    this.materializeRoot = options.materializeRoot ?? tmpdir();
  }

  private async loadLock(): Promise<void> {
    if (this.lockLoaded) return;
    this.lockLoaded = true;
    this.lock = await readSuiteLock(this.suiteDirectory);
    if (this.lock) {
      for (const entry of this.lock.roles) this.lockMap.set(entry.roleId, entry);
    }
  }

  private stale(reason: string): never {
    verificationFailure(`roles.lock.json is stale (${reason})${STALE_SUFFIX}`);
  }

  private assertIdentity(
    roleId: string,
    identity: { source: string; ref: string | null; commit: string | null; resolvedCommit: string; route: string },
  ): void {
    const existing = this.identities.get(roleId);
    if (existing === undefined) return;
    if (existing.source !== identity.source
      || existing.ref !== identity.ref
      || existing.commit !== identity.commit
      || existing.resolvedCommit !== identity.resolvedCommit
      || existing.route !== identity.route) {
      throw new BenchmarkSpecError(`Role id "${roleId}" uses conflicting role sources or routes`);
    }
  }

  private async readEffectiveDirectory(
    roleDirectory: string,
    expected: {
      digest: string;
      files: ReadonlyArray<RoleModelFile>;
    },
  ): Promise<boolean> {
    let tree: TreeReadResult;
    try {
      tree = await readTreeDirectory(roleDirectory);
    } catch (error) {
      if (error instanceof CacheTreeMissing || error instanceof CacheTreeCorrupt) return false;
      throw error;
    }
    if (tree.digest !== expected.digest || tree.files.length !== expected.files.length) return false;
    for (const file of expected.files) {
      const found = tree.files.find(candidate => candidate.path === file.path);
      if (!found || found.executable !== file.executable || !found.bytes.equals(file.content)) return false;
    }
    return true;
  }

  private async materializeEffective(
    effKey: string,
    roleId: string,
    files: ReadonlyArray<RoleTreeFile>,
  ): Promise<string> {
    if (this.readOnlyCache) {
      if (this.sessionDir === undefined) {
        await ensureCacheDirectory(this.materializeRoot);
        try {
          this.sessionDir = await mkdtemp(join(this.materializeRoot, "rolebox-roles-"));
        } catch (error) {
          throw new BenchmarkRoleSourceInfraError("Git role cache is unavailable", { cause: error });
        }
      }
      const root = join(this.sessionDir, effKey);
      const directory = join(root, roleId);
      try {
        await mkdir(directory, { recursive: true, mode: 0o700 });
        await writeTreeFiles(directory, files);
      } catch (error) {
        throw new BenchmarkRoleSourceInfraError("Git role cache is unavailable", { cause: error });
      }
      return directory;
    }
    const root = join(this.cacheRoot, "effective", effKey);
    const directory = join(root, roleId);
    await publishDirectory(this.cacheRoot, root, files.map(file => ({ ...file, path: `${roleId}/${file.path}` })), true);
    return directory;
  }

  async resolve(
    reference: BenchmarkGitRoleRef,
    route: { provider: string; model: string },
  ): Promise<ResolvedGitRole> {
    validateGitRoleReference(reference);
    const source = normalizeRoleSource(reference.source);
    const roleId = reference.roleId;
    const declaredRef = reference.ref ?? null;
    const declaredCommit = reference.commit ?? null;
    const routeString = `${route.provider}/${route.model}`;
    if (!routeString || /[\r\n\0]/.test(routeString)) {
      throw new BenchmarkSpecError(`Role "${roleId}" has an invalid model route`);
    }
    const exactCommit = declaredCommit ?? (declaredRef !== null && isFullGitCommit(declaredRef) ? declaredRef : null);
    const memoKey = JSON.stringify([source.canonical, roleId, declaredRef, declaredCommit, routeString]);
    const memoized = this.memo.get(memoKey);
    if (memoized !== undefined) {
      this.assertIdentity(roleId, {
        source: source.canonical,
        ref: declaredRef,
        commit: declaredCommit,
        resolvedCommit: memoized.origin.commit,
        route: routeString,
      });
      return memoized;
    }

    await this.loadLock();
    const lockEntry = this.lockMap.get(roleId) ?? null;
    if (this.lock !== null && lockEntry !== null) {
      if (lockEntry.source !== source.canonical) this.stale(`role "${roleId}" source differs`);
      if (lockEntry.ref !== declaredRef) this.stale(`role "${roleId}" ref differs`);
      if (exactCommit !== null && lockEntry.commit !== exactCommit) this.stale(`role "${roleId}" commit differs`);
    }
    let commit: string;
    let lockedSourceDigest: string | null = null;
    if (exactCommit !== null) {
      commit = exactCommit;
      if (lockEntry !== null) {
        lockedSourceDigest = lockEntry.sourceDigest;
      } else if (this.lock !== null) {
        // A lock file exists but lacks this entry: the set check in finalize()
        // reports it as stale; continue resolving so the error is actionable.
        lockedSourceDigest = null;
      }
    } else {
      if (lockEntry === null) {
        verificationFailure(`Git role "${roleId}" is not locked; run rolebox bench roles lock ${LOCK_SUITE_PLACEHOLDER}`);
      }
      commit = lockEntry.commit;
      lockedSourceDigest = lockEntry.sourceDigest;
    }

    const identity = {
      source: source.canonical,
      ref: declaredRef,
      commit: declaredCommit,
      resolvedCommit: commit,
      route: routeString,
    };
    this.assertIdentity(roleId, identity);

    const metaKey = roleCacheKey(source.canonical, roleId, commit);
    const cached = await readCachedResolution(this.cacheRoot, metaKey, source.canonical, roleId, commit, lockedSourceDigest);
    if (cached.state === "digest_mismatch") {
      verificationFailure(
        `Role "${roleId}" content digest does not match roles.lock.json; run rolebox bench roles lock ${LOCK_SUITE_PLACEHOLDER}`,
      );
    }
    let rawFiles: RoleTreeFile[];
    let treeDigest: string;
    if (cached.state === "ok") {
      rawFiles = cached.files;
      treeDigest = cached.treeDigest;
    } else if (this.offline) {
      if (cached.state === "corrupt") {
        throw new BenchmarkRoleSourceInfraError(`Cached role tree for "${roleId}" is corrupt and cannot be repaired offline`);
      }
      throw new BenchmarkRoleSourceInfraError(`Role "${roleId}" is not cached and ROLEBOX_OFFLINE is set`);
    } else {
      const fetched = await fetchRoleTree({
        cacheRoot: this.cacheRoot,
        suiteDirectory: this.suiteDirectory,
        gitBinary: this.gitBinary,
        source,
        roleId,
        want: { kind: "commit", commit },
      });
      if (lockedSourceDigest !== null && fetched.sourceDigest !== lockedSourceDigest) {
        verificationFailure(
          `Role "${roleId}" content digest does not match roles.lock.json; run rolebox bench roles lock ${LOCK_SUITE_PLACEHOLDER}`,
        );
      }
      if (!this.readOnlyCache) {
        await writeCachedResolution(this.cacheRoot, metaKey, source.canonical, roleId, commit, fetched.files, fetched.sourceDigest);
      }
      rawFiles = fetched.files;
      treeDigest = fetched.sourceDigest;
    }

    let rewrite;
    try {
      rewrite = rewriteRoleModels(rawFiles.map(file => ({ path: file.path, content: file.bytes, executable: file.executable })), routeString);
    } catch (error) {
      const reason = error instanceof Error ? error.message : "invalid role content";
      verificationFailure(`Role "${roleId}" could not be rewritten: ${reason}`);
    }
    for (const file of rawFiles) {
      if (basename(file.path) !== "role.yaml") continue;
      const matched = rewrite.linesByPath.get(file.path) ?? 0;
      if (matched > 0) continue;
      let document: unknown;
      try {
        document = load(new TextDecoder("utf-8", { fatal: true }).decode(file.bytes), { schema: JSON_SCHEMA });
      } catch {
        continue;
      }
      if (isUnrewritableModel(document, matched)) {
        verificationFailure(`Role "${roleId}" declares a model that cannot be rewritten`);
      }
    }
    const rewrittenFiles: RoleTreeFile[] = rewrite.files.map(file => ({
      path: file.path,
      bytes: file.content,
      executable: file.executable,
    }));
    const effectiveDigest = fileTreeDigest(rewrittenFiles);
    const effKey = effectiveCacheKey(treeDigest, roleId, routeString);
    const effectiveCacheDirectory = join(this.cacheRoot, "effective", effKey, roleId);
    let directory: string;
    const expectedFiles: RoleModelFile[] = rewrite.files;
    if (await this.readEffectiveDirectory(effectiveCacheDirectory, { digest: effectiveDigest, files: expectedFiles })) {
      directory = effectiveCacheDirectory;
    } else if (this.readOnlyCache) {
      directory = await this.materializeEffective(effKey, roleId, rewrittenFiles);
    } else {
      directory = await this.materializeEffective(effKey, roleId, rewrittenFiles);
    }

    const origin: BenchmarkRoleOrigin = {
      kind: "git",
      source: source.canonical,
      roleId,
      ref: declaredCommit !== null ? null : declaredRef,
      commit,
      sourceDigest: treeDigest,
      modelRewrites: {
        route: routeString,
        files: rewrite.filesChanged,
        lines: rewrite.linesChanged,
      },
    };
    const resolved: ResolvedGitRole = {
      roleId,
      reference: gitRoleReferenceDisplay(reference, source.canonical),
      directory,
      origin,
    };
    this.identities.set(roleId, { ...identity, directory, origin });
    this.memo.set(memoKey, resolved);
    this.resolvedIds.add(roleId);
    return resolved;
  }

  async finalize(): Promise<void> {
    await this.loadLock();
    if (this.lock === null) return;
    const lockedIds = new Set(this.lockMap.keys());
    const missing = [...this.resolvedIds].filter(id => !lockedIds.has(id)).sort();
    const extra = [...lockedIds].filter(id => !this.resolvedIds.has(id)).sort();
    if (missing.length > 0 || extra.length > 0) {
      const parts: string[] = [];
      if (missing.length > 0) parts.push(`missing entries for ${missing.join(", ")}`);
      if (extra.length > 0) parts.push(`unexpected entries for ${extra.join(", ")}`);
      this.stale(parts.join("; "));
    }
  }

  async dispose(): Promise<void> {
    if (this.sessionDir !== undefined) {
      const session = this.sessionDir;
      this.sessionDir = undefined;
      await rm(session, { recursive: true, force: true }).catch(() => {});
    }
  }
}
