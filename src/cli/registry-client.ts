import { mkdirSync, readFileSync, writeFileSync, existsSync, readdirSync, statSync, renameSync, realpathSync, lstatSync, readlinkSync, rmSync } from "node:fs";
import { dirname, join, sep } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync } from "node:fs";
import { createHash } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { getDataDir } from "./paths.ts";
import { parseRegistryManifestFromYaml } from "./schemas.ts";
import type { RegistryEntry, RegistryManifest } from "./types.ts";
import { DEFAULT_GIT_BRANCH, REGISTRY_CACHE_TTL_MS } from "../constants.ts";
import type { DownloadProgress, Phase } from "./download-progress.ts";
import { archiveUrlCandidates, manifestUrlFor, parseRegistryUrl } from "./source-url.ts";
import type { ParsedRegistryUrl } from "./source-url.ts";
import type { SourceKind } from "./source-url.ts";
import {
  escapeForDisplay,
  escapeErrorForDisplay,
  formatUrlForDisplay,
  sanitizeErrorForDisplay,
} from "./display-safety.ts";

import { removeTreeBestEffort } from "./fs-utils.ts";
import { readBodyCapped } from "../utils/http-body.ts";
import { writeWarningLine } from "./support/output.ts";

export { escapeForDisplay, redactUrlForDisplay } from "./display-safety.ts";
export { resolveVersion } from "./support/version.ts";

// Defaults for the hardened download path. Both are overridable per-call via
// {@link DownloadRoleOptions} so tests can exercise timeout / retry cheaply.
const DEFAULT_DOWNLOAD_TIMEOUT_MS = 30_000;
const DEFAULT_DOWNLOAD_MAX_RETRIES = 2;

// Hard limits for everything a source can send. A registry manifest is a small
// document and a role archive is a small tarball, so these caps refuse a
// hostile source long before it can exhaust memory or fill the disk. The
// per-call overrides exist for tests, not for production tuning.
const DEFAULT_MANIFEST_TIMEOUT_MS = 30_000;
const DEFAULT_MANIFEST_MAX_BYTES = 8 * 1024 * 1024;
const DEFAULT_ARCHIVE_MAX_BYTES = 64 * 1024 * 1024;
const DEFAULT_MAX_EXTRACTED_BYTES = 256 * 1024 * 1024;
const EXTRACT_SIZE_POLL_MS = 100;
const TAR_STDERR_MAX_BYTES = 8 * 1024;

function delay(ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    setTimeout(() => resolve(), ms);
  });
}

/** Exponential backoff between retry attempts: attempt 1 → 300ms, 2 → 600ms. */
function backoffMs(attempt: number): number {
  return 300 * Math.pow(2, attempt - 1);
}

/**
 * Parse a source URL without echoing credentials or control characters when it
 * is invalid.
 */
function parseRegistryUrlSafe(url: string): ParsedRegistryUrl {
  try {
    return parseRegistryUrl(url);
  } catch (error) {
    const message = escapeErrorForDisplay(error);
    const safe = url === "" ? message : message.split(url).join(formatUrlForDisplay(url));
    throw new Error(escapeForDisplay(safe), { cause: sanitizeErrorForDisplay(error) });
  }
}

// ── Source Headers ────────────────────────────────────────────────

/**
 * Request headers for a source kind. GitHub keeps its `token` header exactly as
 * before, GitLab adds `PRIVATE-TOKEN` (needed for private projects), and a plain
 * HTTP file server gets no credentials at all — only the `Accept` header that
 * says what a server without an API is being asked for.
 */
function sourceRequestHeaders(kind: SourceKind): Record<string, string> {
  if (kind === "github") {
    return process.env.GITHUB_TOKEN ? { Authorization: `token ${sanitizeEnvValue(process.env.GITHUB_TOKEN)}` } : {};
  }
  if (kind === "gitlab") {
    return process.env.GITLAB_TOKEN ? { "PRIVATE-TOKEN": sanitizeEnvValue(process.env.GITLAB_TOKEN) } : {};
  }
  return { Accept: HTTP_SOURCE_ACCEPT };
}

/**
 * A credential read from the environment, safe to put in a request header.
 *
 * A value with a trailing newline or CR would otherwise throw inside `fetch`
 * with the value echoed in the error (and print on the way out), so control
 * characters are stripped here — at the boundary — rather than at each message.
 */
function sanitizeEnvValue(value: string): string {
  return value.replace(/[\u0000-\u001f\u007f]+/g, "").trim();
}

/** The `Accept` header an `http` source sends: it has no API, only a file server. */
const HTTP_SOURCE_ACCEPT = "application/yaml, text/yaml, text/plain, */*";

/** Redirect hops a source fetch follows before it gives up. */
const MAX_SOURCE_REDIRECTS = 10;

/** Headers that authenticate a request: they never leave the origin they were built for. */
const CREDENTIAL_HEADERS = new Set(["authorization", "private-token"]);

function isRedirectStatus(status: number): boolean {
  return status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
}

/** The same headers without anything that authenticates the request. */
function withoutCredentials(headers: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (!CREDENTIAL_HEADERS.has(name.toLowerCase())) out[name] = value;
  }
  return out;
}

/**
 * Fetch a source URL, following redirects by hand.
 *
 * `redirect: "follow"` deletes `Authorization` on a cross-origin hop by spec,
 * but forwards a custom header — GitLab's `PRIVATE-TOKEN` — to whatever host a
 * redirect names. Following the hops here keeps every credential bound to the
 * origin the source resolved to: the first hop to a different origin drops the
 * credential headers, and they stay dropped for the rest of the chain.
 */
async function fetchSourceUrl(
  url: string,
  headers: Record<string, string>,
  signal?: AbortSignal,
): Promise<Response> {
  const origin = new URL(url).origin;
  let currentUrl = url;
  let currentHeaders = headers;

  for (let hop = 0; hop <= MAX_SOURCE_REDIRECTS; hop++) {
    const response = await fetch(currentUrl, { headers: currentHeaders, redirect: "manual", signal });
    const location = isRedirectStatus(response.status) ? response.headers.get("location") : null;
    if (location === null) return response;

    let target: URL;
    try {
      target = new URL(location, currentUrl);
    } catch {
      throw new Error(
        `source URL ${formatUrlForDisplay(currentUrl)} redirected to an invalid location "${escapeForDisplay(location)}"`,
      );
    }
    if (target.protocol !== "http:" && target.protocol !== "https:") {
      throw new Error(
        `source URL ${formatUrlForDisplay(currentUrl)} redirected to unsupported scheme "${target.protocol.replace(/:$/, "")}"`,
      );
    }
    if (target.origin !== origin) currentHeaders = withoutCredentials(currentHeaders);
    currentUrl = target.toString();
  }

  throw new Error(
    `too many redirects (more than ${MAX_SOURCE_REDIRECTS}) fetching ${formatUrlForDisplay(url)}`,
  );
}

// ── Registry Manifest Fetching ────────────────────────────────────

/**
 * Filesystem-safe form of a source name. Names come from user config (or the
 * repo basename), so they are sanitized before being used as a path component.
 */
function safeCacheName(name: string): string {
  return name.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 40) || "registry";
}

/**
 * Cache directory for one source+branch pair. The digest covers the URL and the
 * resolved branch, so two sources that share a name — or one repo pinned to two
 * branches — never read each other's cached manifest.
 */
function registryCacheDir(registry: RegistryEntry, branch: string): string {
  // The source URL is validated before it becomes a cache key: a non-http(s)
  // value must fail here rather than be hashed into a path.
  let scheme: string;
  try {
    scheme = new URL(registry.url).protocol;
  } catch (error) {
    throw new Error(
      `invalid registry URL "${formatUrlForDisplay(registry.url)}": ${escapeErrorForDisplay(error)}`,
      { cause: sanitizeErrorForDisplay(error) },
    );
  }
  if (scheme !== "http:" && scheme !== "https:") {
    throw new Error(
      `invalid registry URL "${formatUrlForDisplay(registry.url)}": unsupported scheme "${scheme.replace(/:$/, "")}" (expected http or https)`,
    );
  }
  const digest = createHash("sha256").update(`${registry.url}\n${branch}`).digest("hex").slice(0, 8);
  return join(getDataDir(), "cache", `${safeCacheName(registry.name)}-${digest}`);
}

/**
 * Fetch a registry manifest for a source, with caching.
 *
 * The URL is derived from the source kind: a GitHub raw content URL, a GitLab
 * `/-/raw/<ref>/` URL, or the direct `http` manifest URL. The branch is `ref`,
 * else the entry's own `ref`, else DEFAULT_GIT_BRANCH; an explicitly passed ref
 * always wins (and is ignored by `http` sources, which have no ref).
 *
 * The request is bounded: it carries a timeout and the body is read through a
 * hard byte cap, so a stalled or oversized source cannot wedge or exhaust the
 * caller. `timeoutMs` / `maxBytes` override those limits for tests only.
 */
export async function fetchRegistryManifest(
  registry: RegistryEntry,
  ref?: string,
  options?: { noCache?: boolean; timeoutMs?: number; maxBytes?: number }
): Promise<RegistryManifest> {
  const branch = ref ?? registry.ref ?? DEFAULT_GIT_BRANCH;
  const cacheDir = registryCacheDir(registry, branch);
  const cacheFile = join(cacheDir, "registry.yaml");
  const timestampFile = join(cacheDir, ".timestamp");

  // Check cache if enabled
  if (!options?.noCache) {
    try {
      if (existsSync(timestampFile) && existsSync(cacheFile)) {
        const ts = readFileSync(timestampFile, "utf-8");
        const cachedAt = new Date(ts).getTime();
        if (!isNaN(cachedAt) && Date.now() - cachedAt < REGISTRY_CACHE_TTL_MS) {
          const cached = readFileSync(cacheFile, "utf-8");
          return parseRegistryManifestFromYaml(cached);
        }
      }
    } catch {
      // Cache read failed — skip cache, continue without
    }
  }

  // Build the URL and headers for this source's kind (github | gitlab | http).
  // Parsing here validates the URL before it is ever used to build a request.
  const parsed = parseRegistryUrlSafe(registry.url);
  const url = manifestUrlFor(registry, branch);
  const headers = sourceRequestHeaders(parsed.kind);

  // Fetch. The signal covers the whole exchange — connect, headers and body — so
  // a server that answers with one chunk and then stalls fails with an
  // actionable timeout instead of hanging install/update/search/status.
  const timeoutMs = options?.timeoutMs ?? DEFAULT_MANIFEST_TIMEOUT_MS;
  const maxBytes = options?.maxBytes ?? DEFAULT_MANIFEST_MAX_BYTES;
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const registryLabel = escapeForDisplay(registry.name);
  const urlLabel = formatUrlForDisplay(url);
  const timedOut = () =>
    new Error(
      `timed out fetching registry "${registryLabel}" from ${urlLabel} after ${Math.round(timeoutMs / 1000)}s`,
    );

  let response: Response;
  try {
    response = await fetchSourceUrl(url, headers, timeoutSignal);
  } catch (err) {
    if (timeoutSignal.aborted) throw timedOut();
    const msg = escapeErrorForDisplay(err);
    if (msg.toLowerCase().includes("network") || msg.toLowerCase().includes("connection") || msg.toLowerCase().includes("fetch")) {
      throw new Error(`network error fetching registry "${registryLabel}": ${msg}`);
    }
    throw new Error(`failed to fetch registry "${registryLabel}": ${msg}`);
  }

  // HTTP status handling. GitHub keeps its historical messages; GitLab and
  // plain HTTP sources name the credential that actually helps (a GitLab
  // project is private, not "rate limited", and an HTTP server has no token).
  if (response.status === 404) {
    throw new Error(`registry "${registryLabel}" not found at ${urlLabel}`);
  }

  if (response.status === 403 && parsed.kind === "github") {
    throw new Error(`rate limited fetching registry "${registryLabel}". Set GITHUB_TOKEN for higher rate limits.`);
  }

  if ((response.status === 401 || response.status === 403) && parsed.kind === "gitlab") {
    throw new Error(
      `failed to fetch registry "${registryLabel}": HTTP ${response.status}. Set GITLAB_TOKEN if the project is private.`,
    );
  }

  if (!response.ok) {
    throw new Error(`failed to fetch registry "${registryLabel}": HTTP ${response.status}`);
  }

  const what = `registry "${registryLabel}" manifest`;
  const declaredLength = Number(response.headers.get("content-length")) || 0;
  if (declaredLength > maxBytes) {
    throw new Error(
      `${what} is larger than the ${maxBytes}-byte limit (Content-Length: ${declaredLength}); refusing to read it`,
    );
  }
  let result: { bytes: Uint8Array; truncated: boolean; received: number };
  try {
    result = await readBodyCapped(response, { maxBytes });
  } catch (err) {
    if (timeoutSignal.aborted) throw timedOut();
    throw new Error(escapeErrorForDisplay(err), { cause: sanitizeErrorForDisplay(err) });
  }
  if (result.truncated) {
    throw new Error(
      `${what} is larger than the ${maxBytes}-byte limit (received ${result.received} bytes); refusing to read it`,
    );
  }
  const yaml = Buffer.from(result.bytes).toString("utf-8");

  // Parse
  let manifest: RegistryManifest;
  try {
    manifest = parseRegistryManifestFromYaml(yaml);
  } catch (err) {
    throw new Error(
      `invalid registry.yaml from "${registryLabel}": ${escapeErrorForDisplay(err)}`,
    );
  }

  // Cache
  try {
    mkdirSync(cacheDir, { recursive: true });
    const fetchedAt = new Date().toISOString();
    writeFileSync(cacheFile, yaml, "utf-8");
    writeFileSync(timestampFile, fetchedAt, "utf-8");
    try {
      writeFileSync(
        join(cacheDir, ".meta.json"),
        JSON.stringify({ registry: registry.name, url: registry.url, branch, fetchedAt }),
        "utf-8",
      );
    } catch {
      // Metadata is optional; the cached manifest and timestamp remain usable.
    }
  } catch {
    // Non-fatal: cache write failure
  }

  return manifest;
}

// ── Registry Cache Inspection and Cleanup ─────────────────────────

/** One cached registry manifest directory under `<dataDir>/cache`. */
export interface RegistryCacheEntry {
  /** Cache directory path. */
  path: string;
  /** Cached `registry.yaml` path. */
  manifestPath: string;
  /** Directory name (cache key). */
  dirName: string;
  /** Source name from metadata or a matching configured source. */
  registry?: string;
  /** Branch/tag the cached manifest was fetched for. */
  branch: string;
  /** ISO timestamp of the cached fetch, when known. */
  cachedAt?: string;
  /** Age of the cache entry in milliseconds, when the timestamp parses. */
  ageMs?: number;
  /** Number of roles in the cached manifest, when it parses. */
  roles?: number;
  /** Total file bytes in the cache directory. */
  bytes: number;
  /** Whether the cached manifest file is present. */
  manifestPresent: boolean;
  /** Whether the entry matches a currently configured source and branch. */
  configured: boolean;
}

function directoryBytes(dir: string): number {
  let total = 0;
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    try {
      if (entry.isDirectory()) total += directoryBytes(full);
      else if (entry.isFile()) total += statSync(full).size;
    } catch {
      // Ignore files that disappear while measuring.
    }
  }
  return total;
}

function parseCacheMetadata(cacheDir: string): {
  registry?: string;
  branch?: string;
  fetchedAt?: string;
} {
  const metaPath = join(cacheDir, ".meta.json");
  if (!existsSync(metaPath)) return {};
  try {
    const parsed: unknown = JSON.parse(readFileSync(metaPath, "utf-8"));
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const record = parsed as Record<string, unknown>;
    return {
      ...(typeof record.registry === "string" ? { registry: record.registry } : {}),
      ...(typeof record.branch === "string" ? { branch: record.branch } : {}),
      ...(typeof record.fetchedAt === "string" ? { fetchedAt: record.fetchedAt } : {}),
    };
  } catch {
    return {};
  }
}

/** List the registry manifest cache entries under `<dataDir>/cache`. */
export function listRegistryCaches(
  registries: readonly RegistryEntry[],
): RegistryCacheEntry[] {
  const cacheRoot = join(getDataDir(), "cache");
  if (!existsSync(cacheRoot)) return [];

  const configuredByPath = new Map<string, { name: string; branch: string }>();
  for (const registry of registries) {
    const branch = registry.ref ?? DEFAULT_GIT_BRANCH;
    try {
      configuredByPath.set(registryCacheDir(registry, branch), { name: registry.name, branch });
    } catch {
      // An invalid configured URL cannot have a valid cache entry.
    }
  }

  let entries;
  try {
    entries = readdirSync(cacheRoot, { withFileTypes: true });
  } catch {
    return [];
  }

  const results: RegistryCacheEntry[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const cacheDir = join(cacheRoot, entry.name);
    const meta = parseCacheMetadata(cacheDir);
    const configured = configuredByPath.get(cacheDir);
    let registryName = meta.registry ?? configured?.name;
    if (registryName === undefined) {
      const prefixMatches = registries.filter((registry) =>
        entry.name.startsWith(`${safeCacheName(registry.name)}-`),
      );
      const names = [...new Set(prefixMatches.map((registry) => registry.name))];
      if (names.length === 1) registryName = names[0];
    }
    const branch = meta.branch ?? configured?.branch ?? "unknown";
    const timestampFile = join(cacheDir, ".timestamp");
    let cachedAt = meta.fetchedAt;
    if (cachedAt === undefined && existsSync(timestampFile)) {
      try {
        cachedAt = readFileSync(timestampFile, "utf-8").trim() || undefined;
      } catch {
        cachedAt = undefined;
      }
    }
    const parsedTime = cachedAt === undefined ? NaN : Date.parse(cachedAt);
    const manifestPath = join(cacheDir, "registry.yaml");
    const manifestPresent = existsSync(manifestPath);
    let roles: number | undefined;
    if (manifestPresent) {
      try {
        const manifest = parseRegistryManifestFromYaml(readFileSync(manifestPath, "utf-8"));
        roles = Object.keys(manifest.roles).length;
      } catch {
        roles = undefined;
      }
    }
    results.push({
      path: cacheDir,
      manifestPath,
      dirName: entry.name,
      ...(registryName !== undefined ? { registry: registryName } : {}),
      branch,
      ...(cachedAt !== undefined ? { cachedAt } : {}),
      ...(Number.isFinite(parsedTime) ? { ageMs: Math.max(0, Date.now() - parsedTime) } : {}),
      ...(roles !== undefined ? { roles } : {}),
      bytes: directoryBytes(cacheDir),
      manifestPresent,
      configured: configured !== undefined,
    });
  }

  results.sort((a, b) => {
    const left = a.registry ?? a.dirName;
    const right = b.registry ?? b.dirName;
    return left.localeCompare(right) || a.branch.localeCompare(b.branch) || a.path.localeCompare(b.path);
  });
  return results;
}

/** Remove listed cache entries (or report what a dry run would remove). */
export function clearRegistryCacheEntries(
  entries: readonly RegistryCacheEntry[],
  options: { dryRun?: boolean } = {},
): {
  removed: Array<{ path: string; registry?: string; branch: string; bytes: number }>;
  freedBytes: number;
} {
  const cacheRoot = join(getDataDir(), "cache");
  const removed: Array<{ path: string; registry?: string; branch: string; bytes: number }> = [];
  let freedBytes = 0;
  for (const entry of entries) {
    // Only ever remove a direct child of the cache root.
    if (dirname(entry.path) !== cacheRoot) {
      throw new Error(`Refusing to clear cache path outside ${cacheRoot}: ${entry.path}`);
    }
    if (!options.dryRun) {
      try {
        rmSync(entry.path, { recursive: true, force: true });
      } catch (error) {
        throw new Error(
          `Failed to clear registry cache ${escapeForDisplay(entry.path)}: ${escapeErrorForDisplay(error)}`,
          { cause: sanitizeErrorForDisplay(error) },
        );
      }
    }
    removed.push({
      path: entry.path,
      ...(entry.registry !== undefined ? { registry: entry.registry } : {}),
      branch: entry.branch,
      bytes: entry.bytes,
    });
    freedBytes += entry.bytes;
  }
  return { removed, freedBytes };
}

// ── Role Download ─────────────────────────────────────────────────

/**
 * Optional dependency injection for downloadRole's process invocation.
 *
 * Tests inject recording/spying spawn functions here; production callers
 * omit it and get the real spawn/spawnSync from node:child_process. This
 * seam exists because mocking the node:child_process builtin (or a re-export)
 * is covered through real subprocess fixtures rather than module mocks.
 */
export interface DownloadRoleProcess {
  spawn: typeof spawn;
  spawnSync: typeof spawnSync;
}

/**
 * Optional progress reporter for {@link downloadRole}.
 *
 * Added as an optional trailing parameter (via {@link DownloadRoleOptions}) so
 * the exported signature stays backward-compatible: existing callers that omit
 * it get silent, buffer-based streaming and no phase/byte reporting.
 */
export interface DownloadRoleOptions {
  /** Progress reporter; when supplied, the response body is streamed and
   *  byte counts are reported via `update`, with phase lifecycle reporting for
   *  downloading / verifying / extracting. */
  progress?: DownloadProgress;
  /** Per-attempt download timeout in ms. Defaults to {@link DEFAULT_DOWNLOAD_TIMEOUT_MS}. */
  timeoutMs?: number;
  /** Number of retries on transient network error (total attempts = retries + 1).
   *  Defaults to {@link DEFAULT_DOWNLOAD_MAX_RETRIES}. */
  maxRetries?: number;
  /** Hard cap on the archive body in bytes. Defaults to
   *  {@link DEFAULT_ARCHIVE_MAX_BYTES}. */
  maxBytes?: number;
  /** Hard cap on the bytes the archive may extract to. Defaults to
   *  {@link DEFAULT_MAX_EXTRACTED_BYTES}. */
  maxExtractedBytes?: number;
  /** Manifest-declared archive location for this role (`roles.<id>.archive`).
   *  Absolute http(s) URLs are used as-is only when they stay on the manifest's
   *  own origin; a relative path resolves against the manifest URL. Honored by
   *  `http` sources; git sources keep their hosting API paths. */
  archivePath?: string;
}

/**
 * Total size of the entries under `dir`, without following symlinks, stopping
 * as soon as the running total passes `limit`. Used to bound decompression.
 */
function treeSizeBytes(dir: string, limit: number): number {
  let total = 0;
  const walk = (current: string): void => {
    if (total > limit) return;
    let entries: string[];
    try {
      entries = readdirSync(current);
    } catch {
      return;
    }
    for (const entry of entries) {
      if (total > limit) return;
      const full = join(current, entry);
      try {
        const stat = lstatSync(full);
        if (stat.isDirectory()) {
          walk(full);
        } else {
          total += stat.size;
        }
      } catch {
        // The entry vanished mid-walk; the next poll sees the settled tree.
      }
    }
  };
  walk(dir);
  return total;
}

/**
 * Download a role archive from a source and extract it.
 *
 * The archive URL comes from the source kind: the GitHub tarball API, the
 * GitLab `/-/archive/<ref>/<repo>-<ref>.tar.gz` path, or the `http` layout
 * (`<base>/roles/<roleId>@<version>.tar.gz`, with the versionless
 * `<base>/roles/<roleId>.tar.gz` tried only when the versioned URL answers 404,
 * or the manifest's own `archive` when it declares one). The branch is `ref`,
 * else the entry's own `ref`, else DEFAULT_GIT_BRANCH; an explicitly passed ref
 * always wins.
 */
export async function downloadRole(
  registry: RegistryEntry,
  roleId: string,
  _version: string,
  ref?: string,
  deps?: DownloadRoleProcess,
  options?: DownloadRoleOptions
): Promise<string> {
  const runSpawn = deps?.spawn ?? spawn;
  const runSpawnSync = deps?.spawnSync ?? spawnSync;
  const progress = options?.progress;
  const roleLabel = escapeForDisplay(roleId);
  const registryLabel = escapeForDisplay(registry.name);
  // Progress fields are display text; keep them safe before they reach the
  // terminal sink (role ids/versions can come from remote manifests).
  const asset = `${roleLabel}@${escapeForDisplay(_version)}`;
  const timeoutMs = options?.timeoutMs ?? DEFAULT_DOWNLOAD_TIMEOUT_MS;
  const maxRetries = options?.maxRetries ?? DEFAULT_DOWNLOAD_MAX_RETRIES;
  const maxBytes = options?.maxBytes ?? DEFAULT_ARCHIVE_MAX_BYTES;
  const maxExtractedBytes = options?.maxExtractedBytes ?? DEFAULT_MAX_EXTRACTED_BYTES;
  const maxAttempts = maxRetries + 1;
  const fail = (phase: Phase, reason: string, attempt = 1, attempts = 1) => {
    progress?.phaseFail(phase, {
      asset,
      reason: escapeForDisplay(reason),
      attempt,
      maxAttempts: attempts,
    });
  };

  const parsed = parseRegistryUrlSafe(registry.url);
  const branch = ref ?? registry.ref ?? DEFAULT_GIT_BRANCH;
  let candidates: string[];
  try {
    candidates = archiveUrlCandidates(
      registry,
      roleId,
      _version,
      options?.archivePath,
      branch,
    );
  } catch (error) {
    throw new Error(escapeErrorForDisplay(error), { cause: sanitizeErrorForDisplay(error) });
  }
  const headers = sourceRequestHeaders(parsed.kind);

  // Create temporary directories.
  //
  // BOTH tmpDir and outputDir are cleaned up on every exit path. The existing
  // finally covered only tmpDir; outputDir (the `rolebox-out-*` dir) leaked on
  // any failure before the final rename. We track `committed` so the success
  // path's returned outputDir is NOT removed, while every failure path removes
  // both.
  const tmpDir = mkdtempSync(join(tmpdir(), "rolebox-"));
  const archiveFile = join(tmpDir, "archive.tar.gz");
  const extractDir = join(tmpDir, "extracted");
  const outputDir = mkdtempSync(join(tmpdir(), "rolebox-out-"));
  let committed = false;

  try {
    // ── Download tarball with timeout + bounded retry ────────────────
    // Each attempt gets its own AbortController; the timeout is kept alive
    // through body streaming so a stalled body also aborts. Network errors
    // (fetch rejection) and timeouts are retried up to `maxRetries` times with
    // exponential backoff, reported via the progress module as attempt N/M.
    // Non-retryable HTTP statuses (404, other non-2xx) fail immediately.
    progress?.phaseStart("downloading", asset);
    let response: Response | undefined;
    let downloadError: Error | undefined;
    let downloadController: AbortController | undefined;
    let downloadTimer: ReturnType<typeof setTimeout> | undefined;
    let url = candidates[0];

    // Candidate URLs are walked in order. git sources have exactly one; an
    // `http` source has a versionless fallback, and ONLY a 404 on the previous
    // candidate moves the walk on — any other status, timeout or network error
    // fails exactly as it does for a single-URL source.
    candidatesLoop:
    for (let candidate = 0; candidate < candidates.length; candidate++) {
      url = candidates[candidate];
      const hasFallback = candidate < candidates.length - 1;

      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        try {
          response = await fetchSourceUrl(url, headers, controller.signal);
        } catch (err) {
          clearTimeout(timer);
          const aborted = controller.signal.aborted;
          const msg = escapeErrorForDisplay(err);
          downloadError = aborted
            ? new Error(`timed out downloading role "${roleLabel}" from ${formatUrlForDisplay(url)} after ${Math.round(timeoutMs / 1000)}s`)
            : new Error(`network error downloading role "${roleLabel}": ${msg}`);
        }

        if (response !== undefined) {
          // Fetch succeeded. Keep the controller/timer alive for body streaming.
          downloadController = controller;
          downloadTimer = timer;

          if (response.status === 404) {
            clearTimeout(timer);
            if (hasFallback) {
              response = undefined;
              downloadController = undefined;
              downloadTimer = undefined;
              continue candidatesLoop;
            }
            fail("downloading", `role "${roleLabel}" not found in registry "${registryLabel}"`, attempt, maxAttempts);
            throw new Error(`role "${roleLabel}" not found in registry "${registryLabel}"`);
          }
          if (!response.ok) {
            clearTimeout(timer);
            fail("downloading", `HTTP ${response.status}`, attempt, maxAttempts);
            throw new Error(`failed to download role "${roleLabel}": HTTP ${response.status}`);
          }
          break candidatesLoop;
        }

        // Fetch failed (network or timeout). Retry with backoff, or throw on the
        // final attempt.
        const err = downloadError!;
        if (attempt < maxAttempts) {
          progress?.phaseFail("downloading", {
            asset,
            reason: escapeErrorForDisplay(err),
            attempt,
            maxAttempts,
          });
          await delay(backoffMs(attempt));
        } else {
          fail("downloading", err.message, attempt, maxAttempts);
          throw err;
        }
      }
    }

    if (response === undefined || downloadController === undefined || downloadTimer === undefined) {
      throw downloadError ?? new Error(`failed to download role "${roleLabel}"`);
    }

    // Stream the body to disk through the shared capped reader, reporting bytes
    // as they arrive. Content-Length is surfaced via progress and a body shorter
    // than the declaration is an explicit truncated-download error. The timeout
    // timer is cleared on every exit path (success, cap, error).
    const controller = downloadController;
    const timer = downloadTimer;
    try {
      const total = Number(response.headers.get("content-length")) || 0;
      if (total > maxBytes) {
        const msg = `role "${roleLabel}" archive is larger than the ${maxBytes}-byte limit (Content-Length: ${total}); refusing to download it`;
        fail("downloading", msg);
        throw new Error(msg);
      }

      let result: { bytes: Uint8Array; truncated: boolean; received: number; declaredLength: number };
      try {
        result = await readBodyCapped(response, {
          maxBytes,
          onChunk: (received, declaredLength) => {
            progress?.update({ received, total: declaredLength > 0 ? declaredLength : total });
          },
        });
      } catch (err) {
        if (controller.signal.aborted) {
          const msg = `timed out downloading role "${roleLabel}" from ${formatUrlForDisplay(url)} after ${Math.round(timeoutMs / 1000)}s`;
          fail("downloading", msg);
          throw new Error(msg);
        }
        const msg = escapeErrorForDisplay(err);
        fail("downloading", msg);
        throw new Error(`network error downloading role "${roleLabel}": ${msg}`);
      }

      if (result.truncated) {
        const msg = `role "${roleLabel}" archive is larger than the ${maxBytes}-byte limit (received ${result.received} bytes); refusing to download it`;
        fail("downloading", msg);
        throw new Error(msg);
      }
      if (total > 0 && result.received < total) {
        const msg = `truncated download for role "${roleLabel}": expected ${total} bytes (Content-Length) but received ${result.received}; refusing to use the incomplete archive`;
        fail("downloading", msg);
        throw new Error(msg);
      }
      writeFileSync(archiveFile, Buffer.from(result.bytes));
    } finally {
      clearTimeout(timer);
      downloadTimer = undefined;
      downloadController = undefined;
    }
    progress?.phaseComplete("downloading");

    // Extract, verify, and move to stable location
    mkdirSync(extractDir, { recursive: true });

    // Verify tar is available on PATH before attempting extraction
    progress?.phaseStart("verifying", asset);
    const tarCheck = runSpawnSync("tar", ["--version"], { stdio: "ignore" });
    if (tarCheck.status !== 0 && tarCheck.error) {
      fail("verifying", "tar binary not found — please install tar");
      throw new Error("tar binary not found — please install tar");
    }
    progress?.phaseComplete("verifying");

    progress?.phaseStart("extracting", asset);
    let exitCode: number | null;
    let tarStderr = "";
    try {
      const extraction = await new Promise<{ code: number | null; stderr: string }>((resolve, reject) => {
        const proc = runSpawn("tar", ["xzf", archiveFile, "--strip-components=1", "-C", extractDir], {
          stdio: ["ignore", "ignore", "pipe"],
        });
        // Capture a bounded diagnostic instead of streaming tar output into the
        // CLI progress area.
        const stderrChunks: Buffer[] = [];
        let stderrBytes = 0;
        let stderrTruncated = false;
        const stderrStream = proc.stderr as NodeJS.ReadableStream | null | undefined;
        stderrStream?.on?.("data", (chunk: unknown) => {
          const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
          if (stderrBytes >= TAR_STDERR_MAX_BYTES) {
            stderrTruncated = true;
            return;
          }
          const slice = buffer.subarray(0, TAR_STDERR_MAX_BYTES - stderrBytes);
          if (slice.byteLength < buffer.byteLength) stderrTruncated = true;
          stderrChunks.push(slice);
          stderrBytes += slice.byteLength;
        });
        // A hostile archive can expand far beyond the bytes it weighs. The tree
        // tar is writing is measured while it runs and tar is killed once the
        // cap is crossed, so a decompression bomb cannot fill the disk first.
        let oversizeKill = false;
        const sizeTimer = setInterval(() => {
          if (oversizeKill) return;
          if (treeSizeBytes(extractDir, maxExtractedBytes) > maxExtractedBytes) {
            oversizeKill = true;
            proc.kill("SIGKILL");
          }
        }, EXTRACT_SIZE_POLL_MS);
        proc.on("error", (err) => {
          clearInterval(sizeTimer);
          reject(err);
        });
        proc.on("close", (code) => {
          clearInterval(sizeTimer);
          if (oversizeKill) {
            reject(
              new Error(
                `archive expands beyond the ${maxExtractedBytes}-byte extraction limit; refusing to extract it`,
              ),
            );
          } else {
            const stderr = Buffer.concat(stderrChunks).toString("utf-8") + (stderrTruncated ? "..." : "");
            resolve({ code, stderr });
          }
        });
      });
      exitCode = extraction.code;
      tarStderr = extraction.stderr;
    } catch (err) {
      const msg = `extraction failed for role "${roleLabel}": ${escapeErrorForDisplay(err)}`;
      fail("extracting", msg);
      throw new Error(msg);
    }

    if ((exitCode ?? 1) !== 0) {
      // On Windows, bsdtar can fail creating symlinks without Developer Mode or
      // elevated privilege even though the archive's regular files were
      // extracted. Degrade to a copy (the files are present; symlinks are
      // missing/broken) with a clear warning instead of hard-failing — but only
      // if the role dir actually landed. Otherwise this is a real failure.
      const degradedRoleDir = resolveExtractedRoleDir(extractDir, roleId, parsed.kind);
      if (process.platform === "win32" && degradedRoleDir !== undefined) {
        writeWarningLine(
          `Warning: tar reported failure (exit ${exitCode}) extracting role "${roleLabel}" on Windows; this is usually caused by symlink creation requiring elevated privileges (Developer Mode). Degrading to a copy of the extracted files; symlinks may be missing or materialized as regular files.`,
        );
      } else {
        const stderrDetail = tarStderr.trim();
        const detail = stderrDetail === "" ? "" : `: ${escapeForDisplay(stderrDetail)}`;
        const msg = `extraction failed for role "${roleLabel}": tar exited with code ${exitCode ?? 1}${detail}`;
        fail("extracting", msg);
        throw new Error(msg);
      }
    }

    // An archive that finished between two size polls is caught here, before
    // anything is verified or delivered.
    const extractedBytes = treeSizeBytes(extractDir, maxExtractedBytes);
    if (extractedBytes > maxExtractedBytes) {
      const msg = `extraction failed for role "${roleLabel}": archive expands beyond the ${maxExtractedBytes}-byte extraction limit (${extractedBytes} bytes extracted); refusing to use it`;
      fail("extracting", msg);
      throw new Error(msg);
    }

    // Zip-slip / path-traversal safety: verify that no extracted entry resolves
    // outside extractDir (covers `..` traversal, absolute paths, and symlinks
    // escaping the tree). Fails with an actionable error instead of trusting tar.
    assertExtractionWithinDir(extractDir, roleId);

    const roleDir = resolveExtractedRoleDir(extractDir, roleId, parsed.kind);
    if (roleDir === undefined) {
      const msg = `extraction failed for role "${roleLabel}": role directory not found at ${escapeForDisplay(join(extractDir, "roles", roleId))}`;
      fail("extracting", msg);
      throw new Error(msg);
    }

    // Move role directory to stable output location before tmpDir cleanup
    removeTreeBestEffort(outputDir);
    renameSync(roleDir, outputDir);
    // Containment was verified on <tmp>/extracted; the move re-anchors every
    // relative symlink in the tree, so the tree that is actually delivered is
    // checked again where it now lives. A link that left the role's own
    // directory (and so points at a sibling after the move) is refused here.
    assertExtractionWithinDir(outputDir, roleId);
    committed = true;
    progress?.phaseComplete("extracting");

    return outputDir;
  } finally {
    // Always clean up the temporary extraction workspace. Additionally remove
    // the `rolebox-out-*` outputDir on every FAILURE path — only the committed
    // (successfully renamed) outputDir survives. Both removals are best-effort:
    // a hostile archive must not be able to leak a tree here, and a cleanup
    // error must not replace the failure that is already propagating.
    removeTreeBestEffort(tmpDir);
    if (!committed) {
      removeTreeBestEffort(outputDir);
    }
  }
}

/**
 * Whether `candidate` is a real directory (not a symlink) whose realpath stays
 * inside `root`. `existsSync` alone accepts a symlinked role directory, which
 * the move below would then relocate out of the checked tree.
 */
function isRealDirInside(root: string, candidate: string): boolean {
  let stat;
  try {
    stat = lstatSync(candidate);
  } catch {
    return false;
  }
  if (!stat.isDirectory()) return false;

  let real: string;
  let realRoot: string;
  try {
    real = realpathSync(candidate);
    realRoot = realpathSync(root);
  } catch {
    return false;
  }
  return real === realRoot || real.startsWith(realRoot.endsWith(sep) ? realRoot : realRoot + sep);
}

/**
 * Which directory inside the extraction tree holds the role. The result is a
 * real directory inside extractDir: a symlinked role directory (or one whose
 * realpath leaves the tree) is refused instead of being renamed out of the
 * checked tree, where the move would re-anchor its target.
 *
 * github/gitlab archives have exactly one layout after `--strip-components=1`:
 * `roles/<roleId>/`. A plain `http` tarball may instead carry the role files
 * themselves, so it also accepts `<extractDir>/<roleId>` and — when
 * `<extractDir>/role.yaml` exists — the extract directory itself.
 */
function resolveExtractedRoleDir(
  extractDir: string,
  roleId: string,
  kind: SourceKind,
): string | undefined {
  const candidates = [join(extractDir, "roles", roleId)];
  if (kind === "http") {
    candidates.push(join(extractDir, roleId));
    if (existsSync(join(extractDir, "role.yaml"))) candidates.push(extractDir);
  }

  for (const candidate of candidates) {
    if (lstatSync(candidate, { throwIfNoEntry: false }) === undefined) continue;
    if (isRealDirInside(extractDir, candidate)) return candidate;
    throw new Error(
      `extraction failed for role "${escapeForDisplay(roleId)}": ${escapeForDisplay(candidate)} is not a real directory inside the extract directory; refusing unsafe archive (zip-slip / path traversal)`,
    );
  }
  return undefined;
}

/**
 * Walk `dir` and return every entry as a path relative to `dir`.
 */
function collectEntries(dir: string): string[] {
  const out: string[] = [];
  function walk(d: string, rel: string) {
    let entries: string[];
    try {
      entries = readdirSync(d);
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = join(d, entry);
      const r = rel ? join(rel, entry) : entry;
      out.push(r);
      let st;
      try {
        st = lstatSync(full);
      } catch {
        continue;
      }
      if (st.isDirectory()) walk(full, r);
    }
  }
  walk(dir, "");
  return out;
}

/**
 * Reject trees whose entries escape the directory being checked (zip-slip /
 * path traversal). Uses `realpathSync` so symlinks pointing outside the tree are
 * caught, not just `..` / absolute path names. It runs on the extraction
 * directory after tar and again on the delivered role directory after the move,
 * so containment holds of the tree that is actually installed.
 *
 * On Windows, broken symlinks (a byproduct of tar failing to create symlinks
 * without privileges) degrade to a warning + skip rather than a hard failure;
 * on other platforms a broken symlink is treated as a corrupt archive.
 */
function assertExtractionWithinDir(root: string, roleId: string): void {
  let realRoot: string;
  try {
    realRoot = realpathSync(root);
  } catch {
    return; // directory missing/unreadable; the caller's role-dir check reports it
  }
  const rootPrefix = realRoot.endsWith(sep) ? realRoot : realRoot + sep;

  for (const rel of collectEntries(root)) {
    const full = join(root, rel);
    let real: string;
    try {
      real = realpathSync(full);
    } catch {
      // Broken symlink or unreadable entry.
      if (process.platform === "win32") {
        writeWarningLine(
          `Warning: entry "${escapeForDisplay(rel)}" in role "${escapeForDisplay(roleId)}" is a broken symlink; on Windows symlink creation may require elevated privileges. Skipping entry (degraded extraction).`,
        );
        continue;
      }
      throw new Error(
        `extraction failed for role "${escapeForDisplay(roleId)}": entry "${escapeForDisplay(rel)}" is a broken symlink; refusing to use a corrupt archive`,
      );
    }
    if (real !== realRoot && !real.startsWith(rootPrefix)) {
      throw new Error(
        `extraction failed for role "${escapeForDisplay(roleId)}": entry "${escapeForDisplay(rel)}" resolves outside ${escapeForDisplay(root)} (${escapeForDisplay(real)}); refusing unsafe archive (zip-slip / path traversal)`,
      );
    }
  }
}

// ── Integrity ─────────────────────────────────────────────────────

/** One tree entry as it enters the digest: its shape, not just its bytes. */
interface IntegrityEntry {
  relativePath: string;
  /** `f` regular file, `l` symlink, `d` directory (empty contents still recorded). */
  kind: "f" | "l" | "d";
  /** File contents, or the link target for a symlink, or `""` for a directory. */
  data: Buffer;
}

/**
 * Walk `dir` for the integrity digest.
 *
 * Every entry counts, including its kind and a symlink's target: the digest is
 * an identity for WHAT was installed, and symlinks are hashed as links rather
 * than followed (a link out of the tree must not read as the tree it points
 * at). An entry that cannot be read or stat'd is an error, not a silent
 * omission — a digest that covers "whatever was readable" pins nothing.
 *
 * Field framing is length-prefixed so two different trees cannot produce the
 * same byte stream by concatenation (for example a file named `a` with content
 * `Xb\0Y` versus files `a`/`b` with contents `X`/`Y`).
 */
function walkFiles(dir: string, prefix: string = ""): IntegrityEntry[] {
  const results: IntegrityEntry[] = [];
  if (!existsSync(dir)) return results;

  for (const entry of readdirSync(dir)) {
    const fullPath = join(dir, entry);
    const relPath = prefix ? join(prefix, entry) : entry;
    const stat = lstatSync(fullPath);
    if (stat.isDirectory()) {
      results.push({ relativePath: relPath, kind: "d", data: Buffer.alloc(0) });
      results.push(...walkFiles(fullPath, relPath));
    } else if (stat.isSymbolicLink()) {
      results.push({ relativePath: relPath, kind: "l", data: Buffer.from(readlinkSync(fullPath)) });
    } else if (stat.isFile()) {
      results.push({ relativePath: relPath, kind: "f", data: readFileSync(fullPath) });
    } else {
      throw new Error(
        `cannot compute integrity of ${escapeForDisplay(relPath)}: unsupported entry type (not a file, directory or symlink)`,
      );
    }
  }
  return results;
}

/** Hash one length-prefixed field, so field boundaries cannot be forged. */
function hashField(hash: ReturnType<typeof createHash>, value: Buffer | string): void {
  const buffer = Buffer.isBuffer(value) ? value : Buffer.from(value, "utf-8");
  const length = Buffer.alloc(8);
  length.writeBigUInt64BE(BigInt(buffer.byteLength));
  hash.update(length);
  hash.update(buffer);
}

/**
 * Compute SHA256 hash of all entries in a directory for lock file integrity.
 *
 * Throws when the tree cannot be read in full: a partial digest would pin a
 * different tree than the one on disk.
 */
export async function computeIntegrity(dirPath: string): Promise<string> {
  let files: IntegrityEntry[];
  try {
    files = walkFiles(dirPath);
  } catch (error) {
    throw new Error(escapeErrorForDisplay(error), { cause: sanitizeErrorForDisplay(error) });
  }
  files.sort((a, b) => a.relativePath.localeCompare(b.relativePath));

  const hash = createHash("sha256");
  for (const file of files) {
    hashField(hash, file.relativePath);
    hashField(hash, file.kind);
    hashField(hash, file.data);
  }

  return `sha256-${hash.digest("hex")}`;
}
