/**
 * Pi `settings.json` inspection and extension registration.
 *
 * Pi's user-level settings live at `<configDir>/settings.json` (`piPlatformPaths`,
 * i.e. `$PI_CODING_AGENT_DIR/settings.json` or `~/.pi/agent/settings.json`).
 * Rolebox can be registered there either as a Pi package (`packages`:
 * `npm:rolebox`, a git repo, or a local package/repo path whose `package.json`
 * names `rolebox`) or through the `extensions` array pointing at rolebox's Pi
 * entry. Relative resource paths resolve from the settings file's directory
 * (the pi config directory), and `~` expands to the user's home directory.
 *
 * Detection is read-only and never throws: a missing, unreadable or malformed
 * settings file reports unregistered, and package object filters (`extensions`,
 * `autoload`), package manifest entries/overrides (including Pi's convention
 * `extensions/` fallback for filtered packages), top-level `extensions`
 * include/exclude patterns and directory extension discovery are evaluated with
 * Pi's resource rules so only an extension Pi would actually load counts as
 * registered. Registration (`rolebox sync pi`) uses strict JSON (matching Pi's
 * own parser; a zero-byte file is valid empty settings while whitespace-only
 * content is malformed), refuses malformed files without touching them, refuses
 * to append an entry that top-level `extensions` filter entries would still
 * disable (reporting the concrete conflicting patterns), preserves every other
 * key/array entry, and replaces the file atomically while preserving its
 * permissions.
 *
 * @module
 */

import {
  closeSync,
  existsSync,
  fchmodSync,
  fsyncSync,
  globSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, posix, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { PLUGIN_ID } from "../../../../constants.ts";

/** How rolebox was found in Pi settings. */
export type PiRegistrationVia = "package" | "extension";

/** Result of scanning a parsed Pi settings object for rolebox. */
export interface PiRegistrationMatch {
  registered: boolean;
  via?: PiRegistrationVia;
  /** The matching `packages` source or `extensions` entry, when found. */
  source?: string;
}

/** Result of reading `<configDir>/settings.json`. */
export type PiSettingsReadResult =
  | { status: "missing"; settingsPath: string }
  | { status: "invalid"; settingsPath: string; reason: string }
  | { status: "ok"; settingsPath: string; settings: Record<string, unknown>; mode: number };

/** Result of {@link detectPiIntegration}. */
export interface PiIntegrationDetection {
  registered: boolean;
  settingsPath: string;
  /** True when the settings file exists but could not be read or parsed. */
  invalid: boolean;
  via?: PiRegistrationVia;
}

/** Result of {@link registerPiExtension}. */
export interface RegisterPiExtensionResult {
  /** True when settings.json was rewritten to add the extension entry. */
  changed: boolean;
  /** True when rolebox was already registered (as a package or extension). */
  alreadyRegistered: boolean;
  via?: PiRegistrationVia;
  settingsPath: string;
  entryPath: string;
}

const PI_RESOURCE_FIELDS = ["extensions", "skills", "prompts", "themes"] as const;

interface PiPackageManifest {
  name?: string;
  /** `pi.extensions` when it is a valid string array (including `[]`). */
  piExtensions: string[];
  /** True when `pi.extensions` is present as a valid string array. */
  piExtensionsDeclared: boolean;
  /** True when the `pi` object declares any Pi resource field. */
  declaresPiResources: boolean;
  root: string;
}

/** `<configDir>/settings.json`. */
export function piSettingsPath(configDir: string): string {
  return join(configDir, "settings.json");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === "string");
}

function isNotFound(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}

function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Read `<configDir>/settings.json` using Pi's own strict JSON semantics.
 * A zero-byte file is valid empty settings (`{}`), matching Pi's
 * `SettingsManager`; whitespace-only content is invalid JSON. Never throws;
 * unreadable/malformed files are reported as `invalid`.
 */
export function readPiSettings(configDir: string): PiSettingsReadResult {
  const settingsPath = piSettingsPath(configDir);
  let raw: string;
  let mode = 0o600;
  try {
    raw = readFileSync(settingsPath, "utf-8");
    try {
      mode = statSync(settingsPath).mode & 0o777;
    } catch {
      // Keep the owner-only default if the mode cannot be read.
    }
  } catch (error) {
    if (isNotFound(error)) return { status: "missing", settingsPath };
    return { status: "invalid", settingsPath, reason: errorMessage(error) };
  }
  if (raw.length === 0) {
    return { status: "ok", settingsPath, settings: {}, mode };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripBom(raw));
  } catch (error) {
    return { status: "invalid", settingsPath, reason: errorMessage(error) };
  }
  if (!isRecord(parsed)) {
    return { status: "invalid", settingsPath, reason: "settings root must be a JSON object" };
  }
  return { status: "ok", settingsPath, settings: parsed, mode };
}

// ── Path helpers ────────────────────────────────────────────────────────────

function expandHome(value: string): string {
  if (value === "~") return homedir();
  if (value.startsWith("~/") || value.startsWith("~\\")) {
    return join(homedir(), value.slice(2));
  }
  return value;
}

/** Resolve one `extensions`/`packages` local path against the settings directory. */
function resolveResourcePath(raw: string, configDir: string): string | undefined {
  let value = raw.trim();
  if (!value) return undefined;
  if (/^file:\/\//i.test(value)) {
    try {
      value = fileURLToPath(value);
    } catch {
      return undefined;
    }
  }
  value = expandHome(value);
  if (!value) return undefined;
  return isAbsolute(value) ? resolve(value) : resolve(configDir, value);
}

function canonicalPath(filePath: string): string {
  try {
    return realpathSync(filePath);
  } catch {
    return resolve(filePath);
  }
}

function pathKey(filePath: string): string {
  const normalized = canonicalPath(filePath);
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function samePath(left: string, right: string): boolean {
  return pathKey(left) === pathKey(right);
}

// ── Package manifests ───────────────────────────────────────────────────────

function readPackageManifest(dir: string): PiPackageManifest | undefined {
  const manifestPath = join(dir, "package.json");
  if (!existsSync(manifestPath)) return undefined;
  try {
    const parsed = JSON.parse(stripBom(readFileSync(manifestPath, "utf-8"))) as unknown;
    if (!isRecord(parsed)) return undefined;
    const pi = isRecord(parsed.pi) ? parsed.pi : undefined;
    const piExtensions = pi !== undefined && isStringArray(pi.extensions)
      ? pi.extensions
      : undefined;
    const declaresPiResources =
      pi !== undefined &&
      PI_RESOURCE_FIELDS.some((field) => isStringArray(pi[field]));
    return {
      root: dir,
      piExtensions: piExtensions ?? [],
      piExtensionsDeclared: piExtensions !== undefined,
      declaresPiResources,
      ...(typeof parsed.name === "string" ? { name: parsed.name } : {}),
    };
  } catch {
    return undefined;
  }
}

function findRoleboxPackageRoot(): string | undefined {
  let dir = dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 10; i++) {
    const manifest = readPackageManifest(dir);
    if (manifest?.name === PLUGIN_ID) return manifest.root;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return undefined;
}

const ROLEBOX_ENTRY_RELATIVE_CANDIDATES = [
  join("dist", "entries", "pi.js"),
  join("src", "entries", "pi.ts"),
];

function roleboxEntryPaths(manifest: PiPackageManifest): string[] {
  const paths = new Set<string>();
  for (const entry of manifest.piExtensions) {
    if (isOverridePattern(entry)) continue;
    paths.add(resolve(manifest.root, entry));
  }
  for (const relative of ROLEBOX_ENTRY_RELATIVE_CANDIDATES) {
    paths.add(resolve(manifest.root, relative));
  }
  return [...paths];
}

/**
 * Whether `filePath` names one of rolebox's Pi extension entry files. The check
 * is lexical when the build artifact does not exist yet (a source checkout
 * before `npm run build`) so a configured entry still counts as registered.
 */
function isRoleboxExtensionFile(filePath: string): boolean {
  let dir = dirname(resolve(filePath));
  for (let i = 0; i < 10; i++) {
    const manifest = readPackageManifest(dir);
    if (manifest?.name === PLUGIN_ID) {
      return roleboxEntryPaths(manifest).some((candidate) => samePath(candidate, filePath));
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  const currentRoot = findRoleboxPackageRoot();
  if (currentRoot === undefined) return false;
  const currentManifest = readPackageManifest(currentRoot);
  if (currentManifest === undefined) return false;
  return roleboxEntryPaths(currentManifest).some((candidate) => samePath(candidate, filePath));
}

// ── Extension path and pattern helpers (Pi 1.9 resource semantics) ──────────

function toPosixPath(filePath: string): string {
  return sep === "/" ? filePath : filePath.split(sep).join("/");
}

function normalizePiPattern(pattern: string): string {
  let value = pattern.trim();
  if (/^file:\/\//i.test(value)) {
    try {
      value = fileURLToPath(value);
    } catch {
      // Keep the raw pattern if the file URL is malformed.
    }
  }
  value = expandHome(value);
  return toPosixPath(value);
}

function matchesGlobPattern(value: string, pattern: string): boolean {
  if (!pattern) return false;
  try {
    return posix.matchesGlob(value, pattern);
  } catch {
    return false;
  }
}

/**
 * Pi matches resource patterns against the path relative to the settings or
 * package root, the basename, and the absolute path.
 */
function matchesAnyPattern(
  filePath: string,
  patterns: readonly string[],
  baseDir: string,
): boolean {
  if (patterns.length === 0) return false;
  const rel = toPosixPath(relative(baseDir, filePath));
  const name = basename(filePath);
  const abs = toPosixPath(filePath);
  return patterns.some((pattern) => {
    const normalized = normalizePiPattern(pattern);
    return (
      matchesGlobPattern(rel, normalized) ||
      matchesGlobPattern(name, normalized) ||
      matchesGlobPattern(abs, normalized)
    );
  });
}

function matchesAnyExactPattern(
  filePath: string,
  patterns: readonly string[],
  baseDir: string,
): boolean {
  if (patterns.length === 0) return false;
  const rel = toPosixPath(relative(baseDir, filePath));
  const abs = toPosixPath(filePath);
  return patterns.some((pattern) => {
    let value = pattern.trim();
    if (value.startsWith("./") || value.startsWith(".\\")) value = value.slice(2);
    const normalized = normalizePiPattern(value);
    return normalized === rel || normalized === abs;
  });
}

function isPatternEntry(entry: string): boolean {
  return /[*?]/.test(entry);
}

function isOverridePattern(entry: string): boolean {
  return /^[!+-]/.test(entry);
}

function isExtensionPatternEntry(entry: string): boolean {
  return /^[!+-]/.test(entry) || isPatternEntry(entry);
}

interface ExtensionPatternEntry {
  raw: string;
  target: string;
}

interface ExtensionPatternGroups {
  includes: ExtensionPatternEntry[];
  excludes: ExtensionPatternEntry[];
  forceIncludes: ExtensionPatternEntry[];
  forceExcludes: ExtensionPatternEntry[];
}

function partitionExtensionPatterns(patterns: readonly string[]): ExtensionPatternGroups {
  const groups: ExtensionPatternGroups = {
    includes: [],
    excludes: [],
    forceIncludes: [],
    forceExcludes: [],
  };
  for (const raw of patterns) {
    const pattern = raw.trim();
    if (!pattern) continue;
    if (pattern.startsWith("+")) {
      const target = pattern.slice(1).trim();
      if (target) groups.forceIncludes.push({ raw: pattern, target });
    } else if (pattern.startsWith("-")) {
      const target = pattern.slice(1).trim();
      if (target) groups.forceExcludes.push({ raw: pattern, target });
    } else if (pattern.startsWith("!")) {
      const target = pattern.slice(1).trim();
      if (target) groups.excludes.push({ raw: pattern, target });
    } else {
      groups.includes.push({ raw: pattern, target: pattern });
    }
  }
  return groups;
}

function patternTargets(entries: readonly ExtensionPatternEntry[]): string[] {
  return entries.map((entry) => entry.target);
}

function isEnabledByExtensionPatterns(
  filePath: string,
  patterns: readonly string[],
  baseDir: string,
): boolean {
  const groups = partitionExtensionPatterns(patterns);
  let enabled =
    groups.includes.length === 0 ||
    matchesAnyPattern(filePath, patternTargets(groups.includes), baseDir);
  if (
    enabled &&
    groups.excludes.length > 0 &&
    matchesAnyPattern(filePath, patternTargets(groups.excludes), baseDir)
  ) {
    enabled = false;
  }
  if (
    groups.forceIncludes.length > 0 &&
    matchesAnyExactPattern(filePath, patternTargets(groups.forceIncludes), baseDir)
  ) {
    enabled = true;
  }
  if (
    groups.forceExcludes.length > 0 &&
    matchesAnyExactPattern(filePath, patternTargets(groups.forceExcludes), baseDir)
  ) {
    enabled = false;
  }
  return enabled;
}

/**
 * Concrete top-level `extensions` filter entries that keep `filePath` disabled
 * under Pi's applyPatterns override rules: restrictive include globs, matching
 * `!` exclusions and matching `-` force-excludes.
 */
function blockingTopLevelExtensionPatterns(
  filePath: string,
  patterns: readonly string[],
  baseDir: string,
): { includeGlobs: string[]; excludes: string[]; forceExcludes: string[] } {
  const groups = partitionExtensionPatterns(patterns);
  const includesMatch =
    groups.includes.length === 0 ||
    matchesAnyPattern(filePath, patternTargets(groups.includes), baseDir);
  const forceIncluded =
    groups.forceIncludes.length > 0 &&
    matchesAnyExactPattern(filePath, patternTargets(groups.forceIncludes), baseDir);
  const includeGlobs =
    !forceIncluded && groups.includes.length > 0 && !includesMatch
      ? groups.includes.map((entry) => entry.raw)
      : [];
  const excludes =
    !forceIncluded && groups.excludes.length > 0
      ? groups.excludes
          .filter((entry) => matchesAnyPattern(filePath, [entry.target], baseDir))
          .map((entry) => entry.raw)
      : [];
  const forceExcludes = groups.forceExcludes
    .filter((entry) => matchesAnyExactPattern(filePath, [entry.target], baseDir))
    .map((entry) => entry.raw);
  return { includeGlobs, excludes, forceExcludes };
}

/**
 * Pi's `autoload: false` package filter starts empty and applies each extension
 * pattern in order as a delta: plain/`+` patterns enable matches, `!`/`-`
 * patterns disable them.
 */
function isEnabledByAutoloadDeltaPatterns(
  filePath: string,
  patterns: readonly string[],
  baseDir: string,
): boolean {
  let matched = false;
  let enabled = false;
  for (const raw of patterns) {
    const pattern = raw.trim();
    if (!pattern) continue;
    const negative = pattern.startsWith("-") || pattern.startsWith("!");
    const exact = pattern.startsWith("+") || pattern.startsWith("-");
    const target = pattern.startsWith("+") || pattern.startsWith("-") || pattern.startsWith("!")
      ? pattern.slice(1).trim()
      : pattern;
    if (!target) continue;
    const matches = exact
      ? matchesAnyExactPattern(filePath, [target], baseDir)
      : matchesAnyPattern(filePath, [target], baseDir);
    if (matches) {
      matched = true;
      enabled = !negative;
    }
  }
  return matched && enabled;
}

function uniquePaths(paths: readonly string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const filePath of paths) {
    const key = process.platform === "win32"
      ? resolve(filePath).toLowerCase()
      : resolve(filePath);
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(filePath);
  }
  return result;
}

// ── Pi extension discovery ──────────────────────────────────────────────────

function isExtensionFileName(fileName: string): boolean {
  return fileName.endsWith(".ts") || fileName.endsWith(".js");
}

/** Mirrors Pi's `resolveExtensionEntries` for one directory. */
function resolveDirectoryExtensionEntries(dir: string): string[] | undefined {
  const manifest = readPackageManifest(dir);
  if (manifest !== undefined && manifest.piExtensions.length > 0) {
    const entries: string[] = [];
    for (const extensionPath of manifest.piExtensions) {
      const resolvedPath = resolve(dir, extensionPath);
      if (existsSync(resolvedPath)) entries.push(resolvedPath);
    }
    if (entries.length > 0) return entries;
  }
  const indexTs = join(dir, "index.ts");
  if (existsSync(indexTs)) return [indexTs];
  const indexJs = join(dir, "index.js");
  if (existsSync(indexJs)) return [indexJs];
  return undefined;
}

/** Mirrors Pi's `collectAutoExtensionEntries` directory discovery. */
function collectAutoExtensionFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const rootEntries = resolveDirectoryExtensionEntries(dir);
  if (rootEntries !== undefined) return rootEntries;
  let dirEntries;
  try {
    dirEntries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const entries: string[] = [];
  for (const entry of dirEntries) {
    if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
    const fullPath = join(dir, entry.name);
    let isDir = entry.isDirectory();
    let isFile = entry.isFile();
    if (entry.isSymbolicLink()) {
      try {
        const stats = statSync(fullPath);
        isDir = stats.isDirectory();
        isFile = stats.isFile();
      } catch {
        continue;
      }
    }
    if (isFile && isExtensionFileName(entry.name)) {
      entries.push(fullPath);
    } else if (isDir) {
      const nested = resolveDirectoryExtensionEntries(fullPath);
      if (nested !== undefined) entries.push(...nested);
    }
  }
  return entries;
}

function collectFilesFromResolvedPath(targetPath: string): string[] {
  if (!existsSync(targetPath)) return [];
  try {
    const stats = statSync(targetPath);
    if (stats.isFile()) return [targetPath];
    if (stats.isDirectory()) return collectAutoExtensionFiles(targetPath);
    return [];
  } catch {
    return [];
  }
}

/** Physical manifest entries for Pi's package `extensions` resource. */
function collectPhysicalManifestExtensionFiles(
  root: string,
  manifest: PiPackageManifest,
): string[] {
  if (manifest.piExtensions.length === 0) return [];
  const allFiles: string[] = [];
  for (const entry of manifest.piExtensions) {
    if (isOverridePattern(entry)) continue;
    if (isPatternEntry(entry)) {
      let matches: string[] = [];
      try {
        matches = globSync(entry, { cwd: root });
      } catch {
        matches = [];
      }
      for (const match of matches) {
        const resolvedPath = resolve(root, match);
        const rel = relative(root, resolvedPath);
        if (rel.split(sep).some((segment) => segment.startsWith("."))) continue;
        allFiles.push(...collectFilesFromResolvedPath(resolvedPath));
      }
    } else {
      allFiles.push(...collectFilesFromResolvedPath(resolve(root, entry)));
    }
  }
  const files = uniquePaths(allFiles);
  const patterns = manifest.piExtensions.filter(isOverridePattern);
  if (patterns.length === 0) return files;
  return files.filter((filePath) =>
    isEnabledByExtensionPatterns(filePath, patterns, root),
  );
}

function collectConventionExtensionFiles(root: string): string[] {
  const conventionDir = join(root, "extensions");
  if (!existsSync(conventionDir)) return [];
  return collectAutoExtensionFiles(conventionDir);
}

function collectManifestEntryPackageExtensionFiles(
  root: string,
  manifest: PiPackageManifest,
): string[] {
  return uniquePaths([
    ...collectPhysicalManifestExtensionFiles(root, manifest),
    ...lexicalRoleboxPackageFiles(root, manifest),
  ]);
}

/** Unfiltered package resolution (Pi's manifest resources or convention dir). */
function collectUnfilteredPackageExtensionFiles(
  root: string,
  manifest: PiPackageManifest,
): string[] {
  if (manifest.declaresPiResources) {
    if (manifest.piExtensions.length === 0) return [];
    return collectManifestEntryPackageExtensionFiles(root, manifest);
  }
  const convention = collectConventionExtensionFiles(root);
  if (convention.length > 0) return uniquePaths(convention);
  return uniquePaths(lexicalRoleboxPackageFiles(root, manifest));
}

/**
 * Mirrors Pi's `collectManifestFiles` for the package `extensions` resource:
 * non-empty manifest entries win, otherwise `pi.extensions: []`, a skills-only
 * manifest and a manifest without provider fields fall back to `<root>/extensions`.
 */
function collectManifestModePackageExtensionFiles(
  root: string,
  manifest: PiPackageManifest,
): string[] {
  if (manifest.piExtensions.length > 0) {
    return collectManifestEntryPackageExtensionFiles(root, manifest);
  }
  const convention = collectConventionExtensionFiles(root);
  if (convention.length > 0) return uniquePaths(convention);
  return [];
}

/**
 * Mirrors Pi's `collectDefaultResources` for a filtered package without an
 * explicit `extensions` filter: a truthy manifest `extensions` array (even
 * `[]`) wins and disables convention discovery; only an absent or invalid
 * manifest field falls back to `<root>/extensions`.
 */
function collectDefaultResourcePackageExtensionFiles(
  root: string,
  manifest: PiPackageManifest,
): string[] {
  if (manifest.piExtensionsDeclared) {
    if (manifest.piExtensions.length === 0) return [];
    return collectManifestEntryPackageExtensionFiles(root, manifest);
  }
  const convention = collectConventionExtensionFiles(root);
  if (convention.length > 0) return uniquePaths(convention);
  return [];
}

/**
 * Mirrors Pi 1.9 package extension discovery, including object-filter branches
 * (`applyPackageFilter`, `applyPackageDeltaFilter`, `collectDefaultResources`).
 */
function collectPackageExtensionFiles(
  root: string,
  manifest: PiPackageManifest,
  filter?: Record<string, unknown>,
): string[] {
  if (filter === undefined) {
    return collectUnfilteredPackageExtensionFiles(root, manifest);
  }
  const extensionFilter = filter.extensions;
  if (filter.autoload === false) {
    const patterns = Array.isArray(extensionFilter)
      ? extensionFilter.filter((pattern): pattern is string => typeof pattern === "string")
      : [];
    if (patterns.length === 0) return [];
    return collectManifestModePackageExtensionFiles(root, manifest).filter((filePath) =>
      isEnabledByAutoloadDeltaPatterns(filePath, patterns, root),
    );
  }
  if (extensionFilter !== undefined) {
    if (!Array.isArray(extensionFilter)) {
      return collectUnfilteredPackageExtensionFiles(root, manifest);
    }
    const patterns = extensionFilter.filter(
      (pattern): pattern is string => typeof pattern === "string",
    );
    if (patterns.length === 0) return [];
    return collectManifestModePackageExtensionFiles(root, manifest).filter((filePath) =>
      isEnabledByExtensionPatterns(filePath, patterns, root),
    );
  }
  return collectDefaultResourcePackageExtensionFiles(root, manifest);
}

/** Rolebox extension files discovered inside a directory extension entry. */
function roleboxDirectoryCandidates(dir: string): string[] {
  const discovered = collectAutoExtensionFiles(dir).filter((filePath) =>
    isRoleboxExtensionFile(filePath),
  );
  if (discovered.length > 0) return uniquePaths(discovered);
  // Preserve lexical detection for a rolebox package whose entry is not built yet,
  // but honor explicit manifest declarations (including empty arrays).
  const manifest = readPackageManifest(dir);
  if (manifest?.name !== PLUGIN_ID) return [];
  if (manifest.declaresPiResources) {
    if (!manifest.piExtensionsDeclared || manifest.piExtensions.length === 0) return [];
    return uniquePaths(lexicalRoleboxPackageFiles(dir, manifest));
  }
  return uniquePaths(roleboxEntryPaths(manifest));
}

function lexicalRoleboxPackageFiles(
  root: string,
  manifest: PiPackageManifest,
): string[] {
  if (manifest.piExtensionsDeclared) {
    if (manifest.piExtensions.length === 0) return [];
    const candidates: string[] = [];
    for (const entry of manifest.piExtensions) {
      if (isOverridePattern(entry)) continue;
      if (isPatternEntry(entry)) {
        let matches: string[] = [];
        try {
          matches = globSync(entry, { cwd: root });
        } catch {
          matches = [];
        }
        if (matches.length > 0) {
          for (const match of matches) {
            const resolvedPath = resolve(root, match);
            const rel = relative(root, resolvedPath);
            if (rel.split(sep).some((segment) => segment.startsWith("."))) continue;
            candidates.push(resolvedPath);
          }
        } else {
          for (const candidate of ROLEBOX_ENTRY_RELATIVE_CANDIDATES) {
            const resolvedPath = resolve(root, candidate);
            if (matchesAnyPattern(resolvedPath, [entry], root)) {
              candidates.push(resolvedPath);
            }
          }
        }
      } else {
        candidates.push(resolve(root, entry));
      }
    }
    const unique = uniquePaths(candidates);
    const patterns = manifest.piExtensions.filter(isOverridePattern);
    if (patterns.length === 0) return unique;
    return unique.filter((filePath) =>
      isEnabledByExtensionPatterns(filePath, patterns, root),
    );
  }
  if (manifest.declaresPiResources) return [];
  return uniquePaths(
    ROLEBOX_ENTRY_RELATIVE_CANDIDATES.map((candidate) => resolve(root, candidate)),
  );
}

/** Enabled rolebox extension files for a rolebox package root. */
function roleboxPackageFilesFromRoot(
  root: string,
  manifest: PiPackageManifest,
  filter?: Record<string, unknown>,
): string[] {
  return uniquePaths(collectPackageExtensionFiles(root, manifest, filter));
}

// ── Package source parsing ─────────────────────────────────────────────────

function parseNpmPackageName(spec: string): string | undefined {
  const value = spec.trim();
  if (!value) return undefined;
  if (value.startsWith("@")) {
    const slash = value.indexOf("/");
    if (slash <= 1 || slash === value.length - 1) return undefined;
    const at = value.indexOf("@", slash);
    return at === -1 ? value : value.slice(0, at);
  }
  const at = value.indexOf("@");
  return at === -1 ? value : value.slice(0, at);
}

/** Last path segment of a git/URL package source, without ref or `.git` suffix. */
function gitRepoName(source: string): string | undefined {
  let value = source.trim();
  if (!/^(git:|github:|https?:\/\/|ssh:\/\/|git@)/i.test(value)) return undefined;
  if (value.startsWith("git:")) value = value.slice(4);
  else if (value.startsWith("github:")) value = value.slice(7);
  else if (value.startsWith("git@")) value = value.replace(/^git@[^:]+:/, "");
  value = value.split(/[?#]/)[0] ?? "";
  const slash = Math.max(value.lastIndexOf("/"), value.lastIndexOf(":"));
  const at = value.lastIndexOf("@");
  if (at > slash) value = value.slice(0, at);
  value = value.replace(/\/+$/, "").replace(/\.git$/i, "");
  const separator = Math.max(value.lastIndexOf("/"), value.lastIndexOf(":"));
  const segment = value.slice(separator + 1);
  return segment.length > 0 ? segment : undefined;
}

interface RoleboxPackageFiles {
  root: string;
  files: string[];
  directFile: boolean;
}

/** Package-relative candidate files for an npm/git rolebox package. */
function remoteRoleboxPackageFiles(
  configDir: string,
  filter?: Record<string, unknown>,
): RoleboxPackageFiles | undefined {
  const currentRoot = findRoleboxPackageRoot();
  if (currentRoot === undefined) return undefined;
  const manifest = readPackageManifest(currentRoot);
  if (manifest === undefined) return undefined;
  const relativeFiles: string[] = [];
  for (const filePath of roleboxPackageFilesFromRoot(currentRoot, manifest, filter)) {
    const rel = relative(currentRoot, filePath);
    if (!rel || rel.split(sep).includes("..")) continue;
    relativeFiles.push(toPosixPath(rel));
  }
  // Relative/basename filters are evaluated against the package layout without
  // assuming the package is installed at this checkout's path.
  const root = join(configDir, ".rolebox-package");
  return {
    root,
    files: uniquePaths(relativeFiles.map((candidate) => resolve(root, candidate))),
    directFile: false,
  };
}

/** Resolve a package source to the rolebox extension files Pi would load. */
function roleboxPackageFiles(
  source: string,
  configDir: string,
  filter?: Record<string, unknown>,
): RoleboxPackageFiles | undefined {
  const trimmed = source.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith("npm:")) {
    if (parseNpmPackageName(trimmed.slice(4)) !== PLUGIN_ID) return undefined;
    const installedRoot = join(configDir, "npm", "node_modules", PLUGIN_ID);
    const manifest = readPackageManifest(installedRoot);
    if (manifest?.name === PLUGIN_ID) {
      return {
        root: installedRoot,
        files: roleboxPackageFilesFromRoot(installedRoot, manifest, filter),
        directFile: false,
      };
    }
    return remoteRoleboxPackageFiles(configDir, filter);
  }
  if (/^(git:|github:|https?:\/\/|ssh:\/\/|git@)/i.test(trimmed)) {
    if (gitRepoName(trimmed) !== PLUGIN_ID) return undefined;
    return remoteRoleboxPackageFiles(configDir, filter);
  }
  const target = resolveResourcePath(trimmed, configDir);
  if (target === undefined) return undefined;
  if (existsSync(target)) {
    try {
      const stats = statSync(target);
      if (stats.isFile()) {
        if (!isRoleboxExtensionFile(target)) return undefined;
        return { root: dirname(target), files: [target], directFile: true };
      }
      if (stats.isDirectory()) {
        const manifest = readPackageManifest(target);
        if (manifest?.name !== PLUGIN_ID) return undefined;
        return {
          root: target,
          files: roleboxPackageFilesFromRoot(target, manifest, filter),
          directFile: false,
        };
      }
      return undefined;
    } catch {
      return undefined;
    }
  }
  // A configured path to rolebox's (not yet built) extension entry still counts.
  if (isRoleboxExtensionFile(target)) {
    return { root: dirname(target), files: [target], directFile: true };
  }
  return undefined;
}

function packageEntryRegistersRolebox(
  entry: string | Record<string, unknown>,
  source: string,
  configDir: string,
): boolean {
  const filter = typeof entry === "string" ? undefined : entry;
  const packageFiles = roleboxPackageFiles(source, configDir, filter);
  if (packageFiles === undefined) return false;
  if (packageFiles.directFile) return true;
  return packageFiles.files.length > 0;
}

// ── Detection ──────────────────────────────────────────────────────────────

function collectRoleboxExtensionCandidates(
  entries: readonly string[],
  configDir: string,
): Array<{ filePath: string; source: string }> {
  const candidates: Array<{ filePath: string; source: string }> = [];
  const seen = new Set<string>();
  const add = (filePath: string, source: string): void => {
    const key = process.platform === "win32"
      ? resolve(filePath).toLowerCase()
      : resolve(filePath);
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push({ filePath, source });
  };
  for (const raw of entries) {
    const entry = raw.trim();
    if (!entry) continue;
    // Pi collects top-level extension files only from plain (non-pattern)
    // entries; `!`, `+`, `-` and glob entries only modify that candidate set.
    if (isExtensionPatternEntry(entry) || entry.startsWith("builtin:")) continue;
    const target = resolveResourcePath(entry, configDir);
    if (target === undefined) continue;
    if (existsSync(target)) {
      let stats;
      try {
        stats = statSync(target);
      } catch {
        continue;
      }
      if (stats.isFile()) {
        if (isRoleboxExtensionFile(target)) add(target, raw.trim());
      } else if (stats.isDirectory()) {
        for (const filePath of roleboxDirectoryCandidates(target)) {
          add(filePath, raw.trim());
        }
      }
    } else if (isRoleboxExtensionFile(target)) {
      add(target, raw.trim());
    }
  }
  return candidates;
}

/**
 * Scan a parsed settings object for a rolebox registration that Pi would
 * actually load. Package object filters (`extensions`, `autoload`) and
 * top-level `extensions` patterns (`!` glob/relative/basename/absolute
 * exclusions, `+` force-includes, `-` force-excludes) are evaluated with Pi's
 * rules; directory entries are inspected for rolebox's extension file.
 */
export function findRoleboxPiRegistration(
  settings: Record<string, unknown>,
  configDir: string,
): PiRegistrationMatch {
  const packages = Array.isArray(settings.packages) ? settings.packages : [];
  for (const entry of packages) {
    if (typeof entry === "string") {
      if (packageEntryRegistersRolebox(entry, entry, configDir)) {
        return { registered: true, via: "package", source: entry };
      }
    } else if (isRecord(entry) && typeof entry.source === "string") {
      if (packageEntryRegistersRolebox(entry, entry.source, configDir)) {
        return { registered: true, via: "package", source: entry.source };
      }
    }
  }

  const rawExtensions = Array.isArray(settings.extensions) ? settings.extensions : [];
  const extensionEntries = rawExtensions
    .filter((entry): entry is string => typeof entry === "string")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  const patternEntries = extensionEntries.filter((entry) =>
    isExtensionPatternEntry(entry),
  );
  for (const candidate of collectRoleboxExtensionCandidates(extensionEntries, configDir)) {
    if (isEnabledByExtensionPatterns(candidate.filePath, patternEntries, configDir)) {
      return { registered: true, via: "extension", source: candidate.source };
    }
  }
  return { registered: false };
}

/** Read settings and report whether rolebox is registered. Never throws. */
export function detectPiIntegration(configDir: string): PiIntegrationDetection {
  const state = readPiSettings(configDir);
  if (state.status === "ok") {
    const match = findRoleboxPiRegistration(state.settings, configDir);
    return {
      registered: match.registered,
      settingsPath: state.settingsPath,
      invalid: false,
      ...(match.via === undefined ? {} : { via: match.via }),
    };
  }
  return {
    registered: false,
    settingsPath: state.settingsPath,
    invalid: state.status === "invalid",
  };
}

// ── Registration ───────────────────────────────────────────────────────────

function writePiSettingsAtomically(
  settingsPath: string,
  settings: Record<string, unknown>,
  mode: number,
): void {
  mkdirSync(dirname(settingsPath), { recursive: true });
  const temporary = `${settingsPath}.${randomUUID()}.tmp`;
  let fd: number | undefined;
  try {
    fd = openSync(temporary, "wx", mode);
    if (process.platform !== "win32") fchmodSync(fd, mode);
    writeFileSync(fd, `${JSON.stringify(settings, null, 2)}\n`, "utf-8");
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(temporary, settingsPath);
  } catch (error) {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Preserve the original failure.
      }
    }
    try {
      unlinkSync(temporary);
    } catch {
      // Preserve the original failure.
    }
    throw error;
  }
}

function formatPatternList(patterns: readonly string[]): string {
  return patterns.map((pattern) => JSON.stringify(pattern)).join(", ");
}

/**
 * Register rolebox's Pi extension entry in `<configDir>/settings.json`.
 *
 * - missing settings: create `{ "extensions": [entryPath] }` (mode 0600)
 * - empty (zero-byte) settings: treated as `{}` and rewritten with the entry
 *   while preserving the file mode
 * - malformed JSON / non-object root / non-array `extensions`: throw without
 *   touching the file
 * - already registered via `packages` or an equivalent `extensions` entry:
 *   no-op and `changed: false`
 * - otherwise append the entry, preserving every other key and array item;
 *   refuse without touching the file when top-level `extensions` include globs,
 *   `!` exclusions or `-` force-excludes would still disable the appended entry,
 *   naming the concrete conflicting patterns
 */
export function registerPiExtension(
  configDir: string,
  entryPath: string,
): RegisterPiExtensionResult {
  const state = readPiSettings(configDir);
  if (state.status === "invalid") {
    throw new Error(
      `Cannot register rolebox in ${state.settingsPath}: ${state.reason}.`,
    );
  }
  if (state.status === "missing") {
    const settingsPath = piSettingsPath(configDir);
    writePiSettingsAtomically(settingsPath, { extensions: [entryPath] }, 0o600);
    return { changed: true, alreadyRegistered: false, settingsPath, entryPath };
  }

  const match = findRoleboxPiRegistration(state.settings, configDir);
  if (match.registered) {
    return {
      changed: false,
      alreadyRegistered: true,
      ...(match.via === undefined ? {} : { via: match.via }),
      settingsPath: state.settingsPath,
      entryPath,
    };
  }
  if (state.settings.extensions !== undefined && !Array.isArray(state.settings.extensions)) {
    throw new Error(
      `Cannot register rolebox in ${state.settingsPath}: "extensions" is not an array.`,
    );
  }
  const extensions = Array.isArray(state.settings.extensions)
    ? [...state.settings.extensions, entryPath]
    : [entryPath];
  const nextSettings = { ...state.settings, extensions };
  if (!findRoleboxPiRegistration(nextSettings, configDir).registered) {
    const patternEntries = extensions
      .filter((entry): entry is string => typeof entry === "string")
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0 && isExtensionPatternEntry(entry));
    const blockers = blockingTopLevelExtensionPatterns(
      entryPath,
      patternEntries,
      configDir,
    );
    const reasons: string[] = [];
    if (blockers.includeGlobs.length > 0) {
      reasons.push(
        `top-level "extensions" include pattern(s) ${formatPatternList(blockers.includeGlobs)} ` +
          `do not match ${entryPath}`,
      );
    }
    if (blockers.excludes.length > 0) {
      reasons.push(
        `top-level "extensions" exclusion pattern(s) ${formatPatternList(blockers.excludes)} ` +
          `exclude ${entryPath}`,
      );
    }
    if (blockers.forceExcludes.length > 0) {
      reasons.push(
        `top-level "extensions" force-exclude pattern(s) ` +
          `${formatPatternList(blockers.forceExcludes)} exclude ${entryPath}`,
      );
    }
    const detail = reasons.length > 0
      ? "adding the entry would still leave rolebox disabled because " + reasons.join("; ")
      : `adding ${entryPath} to "extensions" would not make Pi load rolebox`;
    throw new Error(
      `Cannot register rolebox in ${state.settingsPath}: ${detail}. ` +
        'Remove or adjust the conflicting top-level "extensions" entries and re-run ' +
        "`rolebox sync pi`.",
    );
  }
  writePiSettingsAtomically(state.settingsPath, nextSettings, state.mode);
  return {
    changed: true,
    alreadyRegistered: false,
    settingsPath: state.settingsPath,
    entryPath,
  };
}

/** Result of {@link unregisterPiExtension}. */
export interface UnregisterPiExtensionResult {
  /** True when settings.json was rewritten to drop rolebox extension entries. */
  changed: boolean;
  /** Number of rolebox extension entries removed. */
  removed: number;
  settingsPath: string;
  /** True when settings.json exists but could not be read/parsed; left untouched. */
  invalid: boolean;
}

function isRoleboxExtensionEntryTarget(targetPath: string): boolean {
  if (isRoleboxExtensionFile(targetPath)) return true;
  try {
    if (!statSync(targetPath).isDirectory()) return false;
    return readPackageManifest(targetPath)?.name === PLUGIN_ID || roleboxDirectoryCandidates(targetPath).length > 0;
  } catch {
    return false;
  }
}

/**
 * Remove rolebox extension entries appended by `rolebox sync pi` from the
 * top-level `extensions` array. Package registrations (`packages`) are
 * user-managed and preserved; all other keys, entries, modes and strict JSON
 * semantics match {@link registerPiExtension}. Missing, invalid or unrelated
 * settings are left untouched, and repeated calls are no-ops.
 */
export function unregisterPiExtension(
  configDir: string,
  entryPath?: string,
): UnregisterPiExtensionResult {
  const state = readPiSettings(configDir);
  if (state.status === "invalid") {
    return { changed: false, removed: 0, settingsPath: state.settingsPath, invalid: true };
  }
  if (state.status === "missing") {
    return { changed: false, removed: 0, settingsPath: state.settingsPath, invalid: false };
  }
  const extensions = state.settings.extensions;
  if (!Array.isArray(extensions)) {
    return { changed: false, removed: 0, settingsPath: state.settingsPath, invalid: false };
  }

  const kept: unknown[] = [];
  let removed = 0;
  for (const raw of extensions) {
    if (typeof raw !== "string") {
      kept.push(raw);
      continue;
    }
    const entry = raw.trim();
    if (entry === "" || isExtensionPatternEntry(entry) || entry.startsWith("builtin:")) {
      kept.push(raw);
      continue;
    }
    const target = resolveResourcePath(entry, configDir);
    const matchesEntry =
      target !== undefined && entryPath !== undefined && samePath(target, entryPath);
    if (target !== undefined && (matchesEntry || isRoleboxExtensionEntryTarget(target))) {
      removed++;
      continue;
    }
    kept.push(raw);
  }

  if (removed === 0) {
    return { changed: false, removed: 0, settingsPath: state.settingsPath, invalid: false };
  }
  const nextSettings: Record<string, unknown> = { ...state.settings };
  if (kept.length === 0) delete nextSettings.extensions;
  else nextSettings.extensions = kept;
  writePiSettingsAtomically(state.settingsPath, nextSettings, state.mode);
  return { changed: true, removed, settingsPath: state.settingsPath, invalid: false };
}
