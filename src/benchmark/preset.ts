/**
 * DSH agent-preset declarations for benchmark suites.
 *
 * The parent process turns an explicitly configured declaration source into a
 * frozen, self-contained preset definition and never imports a DSH runtime
 * module. Only the Loader YAML dialect package (a declarative parser) is
 * imported lazily, and only when a suite configures presets, so a suite
 * without presets keeps its previous behaviour and dependencies.
 *
 * A frozen definition is identified by `sha256(canonicalJson(definition))`, so
 * whitespace or comments never change a digest while any configuration change
 * does. The child processes only ever read the materialized definition and
 * re-check that digest; they never read the declaration file.
 */

import { createRequire } from "node:module";
import { lstat, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { load as loadYaml } from "js-yaml";
import { canonicalJson, sha256Hex } from "./digest.ts";
import { BenchmarkSpecError } from "./errors.ts";
import { resolveDshRuntime } from "./hosts/dsh-runtime.ts";
import type {
  BenchmarkPreset,
  BenchmarkPresetDefinition,
  BenchmarkPresetRef,
  BenchmarkPresetSelection,
  BenchmarkPresetSource,
  LoadedBenchmarkSuite,
} from "./types.ts";

/** Preset ids are bounded so they can appear in plan/record/report fields. */
export const BENCHMARK_PRESET_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

export function isBenchmarkPresetId(value: string): boolean {
  return BENCHMARK_PRESET_ID_PATTERN.test(value);
}

/** Declaration files are bounded the same way a role snapshot is. */
const MAX_DECLARATION_BYTES = 262_144;
/** A frozen definition is bounded so a materialized file stays small. */
export const MAX_PRESET_DEFINITION_BYTES = 262_144;
/** A materialized definition is re-read by children under this ceiling. */
export const MAX_MATERIALIZED_PRESET_BYTES = 512 * 1_024;
const MAX_NAME_LENGTH = 200;
const MAX_DESCRIPTION_LENGTH = 2_000;
const MAX_PATCHES = 8;

const PRESET_PLUGIN = "@deepseek-ai/dsh-agent-preset";
const BUILTIN_MODULES: ReadonlySet<string> = new Set(["cordis:group", "cordis:include"]);
const RESERVED_FIELDS: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);
const CREDENTIAL_FIELD = /(?:apikey|token$|password|passwd|secret|privatekey|authorization|credential|accesskey|cookie$|^key$)/i;
const PACKAGE_SPECIFIER = /^(?:@[A-Za-z0-9._-]+\/)?[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/;

function fail(message: string): never {
  throw new BenchmarkSpecError(message);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The Loader YAML dialect used by dsh declaration files. */
export interface PresetLoaderDialect {
  parse(source: string): unknown;
  applyEntryPatches(
    data: unknown[],
    patches: unknown[] | undefined,
    warn: (format: string, ...args: unknown[]) => void,
  ): unknown[];
}

const dialects = new Map<string, Promise<PresetLoaderDialect>>();

/**
 * Resolve the loader dialect package from an explicit base.
 *
 * A suite without presets never reaches this function; a suite with presets
 * fails loudly when the installed dsh loader packages are unavailable instead
 * of silently skipping preset support.
 */
export function loadPresetDialect(moduleRoot?: string): Promise<PresetLoaderDialect> {
  const key = moduleRoot ? resolve(moduleRoot) : "";
  let pending = dialects.get(key);
  if (pending) return pending;
  pending = (async (): Promise<PresetLoaderDialect> => {
    const base = moduleRoot ? createRequire(join(resolve(moduleRoot), "package.json")) : createRequire(import.meta.url);
    let resolved: string;
    try {
      resolved = base.resolve("@deepseek-ai/cordis-plugin-include");
    } catch {
      fail("Agent preset declarations require the installed dsh loader packages; run `bench doctor` or configure host.moduleRoot.");
    }
    let imported: Record<string, unknown>;
    try {
      imported = await import(pathToFileURL(resolved).href) as Record<string, unknown>;
    } catch {
      fail("Agent preset declarations require the installed dsh loader packages; run `bench doctor` or configure host.moduleRoot.");
    }
    const applyPatches = imported.applyEntryPatches;
    const parseEntryYaml = imported.parseEntryYaml;
    const entryListSchema = imported.entryListSchema;
    if (typeof applyPatches !== "function" || (typeof parseEntryYaml !== "function" && !isPlainObject(entryListSchema))) {
      fail("The installed dsh loader packages do not expose the agent preset declaration dialect; run `bench doctor` or configure host.moduleRoot.");
    }
    const parse = typeof parseEntryYaml === "function"
      ? (source: string): unknown => (parseEntryYaml as (text: string) => unknown)(source)
      : (source: string): unknown => loadYaml(source, { schema: entryListSchema as never });
    return {
      parse,
      applyEntryPatches(data, patches, warn) {
        const applied = (applyPatches as (
          entries: unknown[],
          overlays: unknown[] | undefined,
          onWarn: (format: string, ...args: unknown[]) => void,
        ) => unknown)(data, patches, warn);
        if (isPlainObject(applied) && Array.isArray(applied.data)) return applied.data;
        if (Array.isArray(applied)) return applied;
        throw new Error("unexpected applyEntryPatches result");
      },
    };
  })();
  dialects.set(key, pending);
  return pending;
}

function parseDeclaration(source: string, dialect: PresetLoaderDialect, label: string): unknown[] {
  let parsed: unknown;
  try {
    parsed = dialect.parse(source);
  } catch {
    fail(`${label} is not a valid dsh loader declaration file`);
  }
  if (!Array.isArray(parsed)) fail(`${label} must hold a top-level list of loader rows`);
  return parsed;
}

function decodeDeclaration(bytes: Uint8Array, label: string): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    fail(`${label} must contain valid UTF-8 text`);
  }
}

async function readDeclarationFile(
  path: string,
  dialect: PresetLoaderDialect,
  label: string,
  allowSymlink: boolean,
): Promise<unknown[]> {
  let info;
  try {
    info = allowSymlink ? await stat(path) : await lstat(path);
  } catch {
    fail(`${label} could not be read`);
  }
  if (info.isSymbolicLink() || !info.isFile()) fail(`${label} must be a regular file`);
  if (info.size > MAX_DECLARATION_BYTES) fail(`${label} must be a file no larger than ${MAX_DECLARATION_BYTES} bytes`);
  let bytes: Buffer;
  try {
    bytes = await readFile(path);
  } catch {
    fail(`${label} could not be read`);
  }
  if (bytes.length > MAX_DECLARATION_BYTES) fail(`${label} exceeds ${MAX_DECLARATION_BYTES} bytes`);
  return parseDeclaration(decodeDeclaration(bytes, label), dialect, label);
}

/**
 * Resolve a suite-local declaration file: inside the suite tree, without
 * symlinks in any segment, and never through the reserved `.rolebox`
 * namespace. The authored path never appears in plan/record/report output.
 */
async function resolveSuitePresetFile(directory: string, input: string, label: string): Promise<string> {
  const normalized = input.startsWith("./") ? input.slice(2) : input;
  if (normalized.split("/").some((part) => part.toLowerCase() === ".rolebox")) {
    fail(`${label} must not use the reserved .rolebox namespace`);
  }
  const candidate = resolve(directory, normalized);
  const fromBase = relative(directory, candidate);
  if (fromBase === "" || fromBase === ".." || fromBase.startsWith(`..${sep}`) || isAbsolute(fromBase)) {
    fail(`${label} must stay inside the suite directory`);
  }
  let location = directory;
  for (const part of normalized.split("/")) {
    location = join(location, part);
    let info;
    try {
      info = await lstat(location);
    } catch {
      fail(`${label} must be an existing file inside the suite directory`);
    }
    if (info.isSymbolicLink()) fail(`${label} must not use symlinks`);
  }
  return candidate;
}

/** Resolve an explicitly configured installed declaration path (may be outside the suite). */
function resolveInstalledPresetFile(directory: string, input: string, label: string): string {
  if (/^file:/i.test(input)) fail(`${label} must name a filesystem path`);
  const candidate = isAbsolute(input) ? input : resolve(directory, input);
  if (!candidate) fail(`${label} must name a filesystem path`);
  return candidate;
}

interface UnappliedPatch {
  readonly format: string;
  readonly args: readonly unknown[];
}

/** The entry id an upstream patch diagnostic refers to, when it names one. */
function patchTarget(patch: UnappliedPatch): string | undefined {
  const [target] = patch.args;
  return typeof target === "string" && target !== "" ? boundedLabel(target) : undefined;
}

/**
 * A preset patch that matches nothing is a load error, never a warning that
 * leaves the definition unpatched. The message names the patch position and
 * its target id only; declaration paths never enter a diagnostic.
 */
function unappliedPatchMessage(label: string, patch: UnappliedPatch): string {
  const target = patchTarget(patch);
  if (target === undefined) {
    return `${label} does not apply to the agent preset declaration; every preset patch must match a declared entry`;
  }
  const action = patch.format.includes("insert") ? "insert into group" : "override entry";
  return `${label} cannot ${action} "${target}"; every preset patch must match a declared entry`;
}

/**
 * Apply patch rows on top of a declaration composition.
 *
 * `applyEntryPatches` reports an unmatched target through its warning channel
 * and keeps the input composition, so a captured warning must abort the load:
 * a silently unpatched preset would be a different condition than the suite
 * declared.
 */
function applyPatchRows(
  dialect: PresetLoaderDialect,
  rows: readonly unknown[],
  patches: readonly unknown[],
  label: string,
): unknown[] {
  const diagnostics: UnappliedPatch[] = [];
  let applied: unknown[];
  try {
    applied = dialect.applyEntryPatches([...rows], [...patches], (format, ...args) => {
      diagnostics.push({ format, args });
    });
  } catch {
    fail(`${label} could not be applied to the agent preset declaration`);
  }
  const [first] = diagnostics;
  if (first !== undefined) fail(unappliedPatchMessage(label, first));
  return applied;
}

/**
 * Whether a declaration row is a patch item rather than part of the base
 * composition (architecture §7.1: a declaration names the preset row directly
 * or through `insert`).
 *
 * `insert` rows are patch items by definition. A row that only addresses an
 * existing entry by `id` — the shape a profile `cordis.patch.yml` uses for an
 * override — is a patch item as well, so a direct declaration can still be
 * refined by a later by-id override in the same file.
 */
function isDeclarationPatchRow(row: unknown): boolean {
  if (!isPlainObject(row)) return false;
  if (row.insert !== undefined) return true;
  return row.id !== undefined && row.name === undefined;
}

/** The upstream `entryListProblem` rule, kept local so the parent loads no DSH runtime module. */
function entryListProblem(rows: unknown, at = ""): string | undefined {
  if (!Array.isArray(rows)) {
    return at === "" ? "the composition must be a top-level list of plugin rows" : `group ${at} must hold a list of plugin rows`;
  }
  for (const [index, row] of rows.entries()) {
    const label = at === "" ? `row ${index + 1}` : `${at} row ${index + 1}`;
    if (!isPlainObject(row)) return `${label} is not a plugin row (expected a map with a "name")`;
    const { name, group, config } = row;
    if (typeof name !== "string" || name === "") return `${label} names no plugin (a "name" string is required)`;
    if (group === true) {
      const nested = entryListProblem(config, label);
      if (nested !== undefined) return nested;
    }
  }
  return undefined;
}

function moduleRowProblem(name: string): string | undefined {
  if (BUILTIN_MODULES.has(name)) return undefined;
  if (/^(?:\.{1,2}[\\/]|[\\/]|[A-Za-z]:[\\/]|file:)/.test(name)) {
    return "preset plugin rows must name packages resolvable from the configured dsh runtime";
  }
  if (!PACKAGE_SPECIFIER.test(name)) return "preset plugin rows must name a package specifier";
  return undefined;
}

function walkRows(rows: readonly unknown[], visit: (row: Record<string, unknown>) => void, depth = 0): void {
  if (depth > 16) fail("Agent preset plugin rows exceed the nesting limit");
  for (const row of rows) {
    if (!isPlainObject(row)) continue;
    visit(row);
    if (Array.isArray(row.config)) walkRows(row.config, visit, depth + 1);
  }
}

function scanPresetConfig(
  value: unknown,
  label: string,
  depth = 0,
  ancestors = new Set<object>(),
  budget = { nodes: 0 },
): void {
  if (++budget.nodes > 10_000) fail(`${label} exceeds the configuration node limit`);
  if (depth > 24) fail(`${label} exceeds the configuration nesting limit`);
  if (value === null || typeof value === "boolean") return;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) fail(`${label} must contain finite numbers`);
    return;
  }
  if (typeof value === "string") {
    if (value.length > 65_536) fail(`${label} exceeds the configuration string limit`);
    if (/^https?:\/\//i.test(value)) {
      let url: URL;
      try {
        url = new URL(value);
      } catch {
        fail(`${label} contains an invalid URL`);
      }
      if (url.username || url.password
        || [...url.searchParams.keys()].some((key) => CREDENTIAL_FIELD.test(key.replace(/[-_\s]/g, "")))) {
        fail(`${label} must use an environment or loader expression reference for credential-bearing URLs`);
      }
    }
    return;
  }
  if (typeof value !== "object") fail(`${label} must contain JSON-compatible values`);
  if (ancestors.has(value)) fail(`${label} must not contain cyclic aliases`);
  if (Array.isArray(value)) {
    if (value.length > 1_024) fail(`${label} exceeds the configuration array limit`);
    ancestors.add(value);
    try {
      value.forEach((item, index) => scanPresetConfig(item, `${label}[${index}]`, depth + 1, ancestors, budget));
    } finally {
      ancestors.delete(value);
    }
    return;
  }
  const fields = Object.entries(value);
  if (fields.length > 1_024) fail(`${label} exceeds the configuration field limit`);
  // `!!js` expressions and `$env` references are evaluated by the child at
  // mount time; freezing their source text is safe and keeps credentials out.
  if (Object.hasOwn(value, "__jsExpr")) {
    if (fields.length !== 1 || typeof (value as Record<string, unknown>).__jsExpr !== "string") {
      fail(`${label} must use a single loader expression reference`);
    }
    return;
  }
  if (Object.hasOwn(value, "$env")) {
    if (fields.length !== 1 || typeof (value as Record<string, unknown>).$env !== "string") {
      fail(`${label} must use a single environment reference`);
    }
    return;
  }
  ancestors.add(value);
  try {
    for (const [key, child] of fields) {
      if (RESERVED_FIELDS.has(key)) fail(`${label} contains a reserved field`);
      if (CREDENTIAL_FIELD.test(key.replace(/[-_\s]/g, "")) && (typeof child === "string" || typeof child === "number")) {
        fail(`${label} credential fields must use environment or loader expression references`);
      }
      scanPresetConfig(child, `${label}.${key}`, depth + 1, ancestors, budget);
    }
  } finally {
    ancestors.delete(value);
  }
}

function requiredPresetModules(rows: readonly unknown[]): string[] {
  const required = new Set<string>();
  const walk = (list: readonly unknown[], depth = 0): void => {
    if (depth > 16) fail("Agent preset plugin rows exceed the nesting limit");
    for (const row of list) {
      if (!isPlainObject(row)) continue;
      const name = row.name;
      if (typeof name === "string" && name) {
        const disabled = row.disabled;
        // A literal `disabled: true` row never activates; an expression row is
        // conditional and is left to the runtime diagnostic.
        if (disabled === undefined || disabled === false) required.add(name);
      }
      if (Array.isArray(row.config)) walk(row.config, depth + 1);
    }
  };
  walk(rows);
  return [...required].sort();
}

/** Required active row modules of a frozen definition (child-side re-derivation). */
export function requiredPresetModuleNames(definition: Pick<BenchmarkPresetDefinition, "plugins">): string[] {
  return requiredPresetModules(definition.plugins);
}

export interface FrozenPreset {
  definition: BenchmarkPresetDefinition;
  digest: string;
  requiredModules: string[];
}

function boundedLabel(value: unknown): string {
  const text = typeof value === "string" ? value : "";
  return text.length > 200 ? `${text.slice(0, 200)}…` : text;
}

function freezePresetConfig(config: Record<string, unknown>, label: string): FrozenPreset {
  const id = config.id;
  if (typeof id !== "string" || !isBenchmarkPresetId(id)) {
    fail(`${label} declares an invalid agent preset id; ids must match ${BENCHMARK_PRESET_ID_PATTERN.source}`);
  }
  const plugins = config.plugins;
  if (!Array.isArray(plugins)) fail(`${label} must declare a plugins list`);
  const problem = entryListProblem(plugins);
  if (problem !== undefined) fail(`${label} has an invalid plugin row: ${problem}`);
  walkRows(plugins, (row) => {
    const name = row.name as string;
    const nameProblem = moduleRowProblem(name);
    if (nameProblem !== undefined) fail(`${label} row "${boundedLabel(name)}" is invalid: ${nameProblem}`);
    if (row.config !== undefined) scanPresetConfig(row.config, `${label}.plugins`);
    if (row.disabled !== undefined) scanPresetConfig(row.disabled, `${label}.plugins.disabled`);
  });
  if (config.name !== undefined && (typeof config.name !== "string" || config.name.length > MAX_NAME_LENGTH)) {
    fail(`${label} has an invalid name`);
  }
  if (config.description !== undefined
    && (typeof config.description !== "string" || config.description.length > MAX_DESCRIPTION_LENGTH)) {
    fail(`${label} has an invalid description`);
  }
  if (config.order !== undefined && (typeof config.order !== "number" || !Number.isFinite(config.order))) {
    fail(`${label} has an invalid order`);
  }
  const definition: BenchmarkPresetDefinition = {
    id,
    ...(typeof config.name === "string" ? { name: config.name } : {}),
    ...(typeof config.description === "string" ? { description: config.description } : {}),
    ...(typeof config.order === "number" ? { order: config.order } : {}),
    plugins,
  };
  let canonical: string;
  try {
    canonical = canonicalJson(definition);
  } catch {
    fail(`${label} must contain JSON-compatible values`);
  }
  if (canonical.length > MAX_PRESET_DEFINITION_BYTES) {
    fail(`${label} exceeds the ${MAX_PRESET_DEFINITION_BYTES}-byte preset definition budget`);
  }
  return { definition, digest: sha256Hex(canonical), requiredModules: requiredPresetModules(plugins) };
}

interface CollectedPreset {
  config: Record<string, unknown>;
  label: string;
}

/** Collect `@deepseek-ai/dsh-agent-preset` rows, including nested groups. */
function collectPresetConfigs(rows: readonly unknown[], label: string, collected: CollectedPreset[] = [], depth = 0): CollectedPreset[] {
  if (depth > 16) fail(`${label} exceeds the plugin row nesting limit`);
  for (const row of rows) {
    if (!isPlainObject(row)) continue;
    if (row.name === PRESET_PLUGIN) {
      if (!isPlainObject(row.config)) fail(`${label} has an agent preset row without a configuration object`);
      if (typeof row.config.id !== "string" || row.config.id === "") {
        fail(`${label} has an agent preset row without a preset id`);
      }
      collected.push({ config: row.config, label });
    }
    if (Array.isArray(row.config)) collectPresetConfigs(row.config, label, collected, depth + 1);
  }
  return collected;
}

function presetList(presets: readonly BenchmarkPreset[]): string {
  return presets.map((preset) => preset.id).sort().join(", ") || "none";
}

export interface BenchmarkPresetSourceConfig {
  local?: ReadonlyArray<{ file: string }>;
  installed?: ReadonlyArray<{ declaration: string; patches?: readonly string[] }>;
  expectPromptContains?: Readonly<Record<string, string>>;
}

export interface LoadBenchmarkPresetsOptions {
  /** Suite directory used to resolve suite-local declaration files. */
  suiteDirectory: string;
  /** Explicit dsh installation anchor for the declaration dialect. */
  moduleRoot?: string;
  /** Test seam: supply the loader dialect without an installed runtime. */
  dialect?: PresetLoaderDialect;
}

interface SourceFile {
  path: string;
  role: "declaration" | "patch";
}

async function readSourceRows(
  declaration: SourceFile,
  patches: readonly SourceFile[],
  dialect: PresetLoaderDialect,
  label: string,
  allowSymlink: boolean,
): Promise<unknown[]> {
  const declarationRows = await readDeclarationFile(declaration.path, dialect, label, allowSymlink);
  // Directly declared rows form the base composition; `insert` rows and by-id
  // overrides from the same file are patch items applied on top of it in
  // order. Treating every declaration row as a patch is what silently dropped
  // a preset row that was named directly.
  let rows: unknown[] = declarationRows.filter((row) => !isDeclarationPatchRow(row));
  for (const [index, row] of declarationRows.entries()) {
    if (!isDeclarationPatchRow(row)) continue;
    rows = applyPatchRows(dialect, rows, [row], `${label} declaration row ${index + 1}`);
  }
  for (const [index, patch] of patches.entries()) {
    const patchRows = await readDeclarationFile(patch.path, dialect, label, allowSymlink);
    rows = applyPatchRows(dialect, rows, patchRows, `${label}.patches[${index}]`);
  }
  return rows;
}

function freezeSource(
  rows: readonly unknown[],
  source: BenchmarkPresetSource,
  files: readonly SourceFile[],
  label: string,
  presets: Map<string, BenchmarkPreset>,
): void {
  const collected = collectPresetConfigs(rows, label);
  if (collected.length === 0) fail(`The ${label} declaration source declares no agent preset`);
  for (const item of collected) {
    const frozen = freezePresetConfig(item.config, `${label} agent preset "${boundedLabel(item.config.id)}"`);
    if (presets.has(frozen.definition.id)) {
      fail(`Agent preset "${frozen.definition.id}" is declared more than once; preset ids must be unique across all sources`);
    }
    presets.set(frozen.definition.id, {
      id: frozen.definition.id,
      source,
      definition: frozen.definition,
      digest: frozen.digest,
      requiredModules: frozen.requiredModules,
      files: files.map((file) => ({ ...file })),
    });
  }
}

/** Re-freeze one declaration source and require the selected id to still be present. */
function refreezeSelected(
  rows: readonly unknown[],
  id: string,
  label: string,
): FrozenPreset {
  const collected = collectPresetConfigs(rows, label).find((item) => item.config.id === id);
  if (!collected) fail(`Agent preset "${id}" is no longer declared by its source`);
  return freezePresetConfig(collected.config, `${label} agent preset "${id}"`);
}

/**
 * Resolve every configured declaration source into frozen presets.
 *
 * Both sources are explicit: suite-local files must stay inside the suite
 * tree, and installed declarations are the authored path itself (no `~`, no
 * environment expansion, no implicit profile or `$DSH_HOME` lookup).
 */
export async function loadBenchmarkPresets(
  config: BenchmarkPresetSourceConfig | undefined,
  options: LoadBenchmarkPresetsOptions,
): Promise<BenchmarkPreset[]> {
  const local = config?.local ?? [];
  const installed = config?.installed ?? [];
  const markers = config?.expectPromptContains ?? {};
  if (local.length === 0 && installed.length === 0) {
    // A marker without a declared preset is a configuration error, not an
    // empty declaration set to ignore.
    const [first] = Object.keys(markers);
    if (first !== undefined) {
      fail(`presets.expectPromptContains references unknown agent preset "${boundedLabel(first)}"; available agent presets: none`);
    }
    return [];
  }
  const dialect = options.dialect ?? await loadPresetDialect(options.moduleRoot);
  const presets = new Map<string, BenchmarkPreset>();
  for (const [index, entry] of local.entries()) {
    const label = `presets.local[${index}]`;
    const path = await resolveSuitePresetFile(options.suiteDirectory, entry.file, label);
    const rows = await readSourceRows({ path, role: "declaration" }, [], dialect, label, false);
    freezeSource(rows, "suite", [{ path, role: "declaration" }], label, presets);
  }
  for (const [index, entry] of installed.entries()) {
    const label = `presets.installed[${index}]`;
    const patches = entry.patches ?? [];
    if (patches.length > MAX_PATCHES) fail(`${label}.patches exceeds the ${MAX_PATCHES}-patch limit`);
    const declaration: SourceFile = {
      path: resolveInstalledPresetFile(options.suiteDirectory, entry.declaration, `${label}.declaration`),
      role: "declaration",
    };
    const patchFiles: SourceFile[] = patches.map((patch, patchIndex) => ({
      path: resolveInstalledPresetFile(options.suiteDirectory, patch, `${label}.patches[${patchIndex}]`),
      role: "patch",
    }));
    const rows = await readSourceRows(declaration, patchFiles, dialect, label, true);
    freezeSource(rows, "installed", [declaration, ...patchFiles], label, presets);
  }
  const entries = Object.entries(markers);
  if (entries.length > 16) fail("presets.expectPromptContains exceeds the 16-marker limit");
  for (const [id, marker] of entries) {
    const preset = presets.get(id);
    if (!preset) {
      fail(`presets.expectPromptContains references unknown agent preset "${boundedLabel(id)}"; available agent presets: ${[...presets.keys()].sort().join(", ") || "none"}`);
    }
    (preset as { promptContains?: string }).promptContains = marker;
  }
  return [...presets.values()].sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
}

export interface BenchmarkPresetSelectionInput {
  target?: string;
  /** Matrix candidates in canonical order; each may select its own preset. */
  candidates?: ReadonlyArray<{ id: string; preset?: string }>;
  judge?: { preset?: string; presets?: readonly string[] };
  /** Preset the interaction simulator composes. */
  simulator?: string;
  /** Presets named by case assertions and grader self-test samples. */
  assertionPresets: readonly string[];
  /** Whether the suite declares a presets block at all. */
  configured: boolean;
}

function requireDeclared(
  presets: readonly BenchmarkPreset[],
  id: string,
  label: string,
): BenchmarkPreset {
  const preset = presets.find((candidate) => candidate.id === id);
  if (!preset) {
    fail(`${label} references unknown agent preset "${boundedLabel(id)}"; available agent presets: ${presetList(presets)}`);
  }
  return preset;
}

/**
 * Resolve the suite selection: target preset, default judge preset, the judge
 * preset set (default + explicit + assertion/grader ids) and the simulator
 * preset.
 */
export function resolveBenchmarkPresetSelection(
  presets: readonly BenchmarkPreset[],
  input: BenchmarkPresetSelectionInput,
): BenchmarkPresetSelection {
  const candidatePresets = (input.candidates ?? [])
    .filter((candidate): candidate is { id: string; preset: string } => candidate.preset !== undefined);
  const explicitlySelected = input.target !== undefined
    || candidatePresets.length > 0
    || input.judge?.preset !== undefined
    || (input.judge?.presets?.length ?? 0) > 0
    || input.simulator !== undefined
    || input.assertionPresets.length > 0;
  if (explicitlySelected && !input.configured) {
    fail("Suite configuration selects an agent preset but declares no presets block");
  }
  if (input.target !== undefined) requireDeclared(presets, input.target, "target.preset");
  for (const candidate of candidatePresets) {
    requireDeclared(presets, candidate.preset, `candidate "${boundedLabel(candidate.id)}" preset`);
  }
  if (input.simulator !== undefined) requireDeclared(presets, input.simulator, "interaction.simulator.preset");
  if (input.judge?.preset !== undefined) requireDeclared(presets, input.judge.preset, "judge.preset");
  for (const [index, id] of (input.judge?.presets ?? []).entries()) {
    requireDeclared(presets, id, `judge.presets[${index}]`);
  }
  for (const id of input.assertionPresets) requireDeclared(presets, id, "A judge assertion");
  const explicit = input.judge?.presets ?? [];
  if (new Set(explicit).size !== explicit.length) fail("judge.presets must not contain duplicate agent preset ids");
  const selected = new Set<string>(explicit);
  if (input.judge?.preset !== undefined) selected.add(input.judge.preset);
  for (const id of input.assertionPresets) selected.add(id);
  const all = new Set<string>(selected);
  if (input.target !== undefined) all.add(input.target);
  for (const candidate of candidatePresets) all.add(candidate.preset);
  if (input.simulator !== undefined) all.add(input.simulator);
  if (all.size > 16) fail("The suite selects more than 16 agent presets");
  const candidateSelection: Record<string, string> = {};
  for (const candidate of [...candidatePresets].sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0))) {
    candidateSelection[candidate.id] = candidate.preset;
  }
  return {
    ...(input.target !== undefined ? { target: input.target } : {}),
    ...(input.candidates !== undefined ? { candidates: candidateSelection } : {}),
    judge: {
      ...(input.judge?.preset !== undefined ? { default: input.judge.preset } : {}),
      selected: [...selected].sort(),
    },
    ...(input.simulator !== undefined ? { simulator: input.simulator } : {}),
  };
}

/**
 * Every preset the suite actually selected (target + judge set), sorted by id.
 *
 * A selection that names an id the loaded set does not contain is a load
 * inconsistency, not an empty selection: it fails loudly so no run can silently
 * fall back to "no preset".
 */
export function selectedBenchmarkPresets(
  loaded: Pick<LoadedBenchmarkSuite, "presets" | "presetSelection">,
): BenchmarkPreset[] {
  const ids = new Set<string>();
  if (loaded.presetSelection?.target !== undefined) ids.add(loaded.presetSelection.target);
  for (const id of Object.values(loaded.presetSelection?.candidates ?? {})) ids.add(id);
  if (loaded.presetSelection?.simulator !== undefined) ids.add(loaded.presetSelection.simulator);
  for (const id of loaded.presetSelection?.judge.selected ?? []) ids.add(id);
  const presets = loaded.presets ?? [];
  const declared = new Set(presets.map((preset) => preset.id));
  const missing = [...ids].filter((id) => !declared.has(id)).sort();
  if (missing.length > 0) {
    fail(`The suite selects undeclared agent preset(s): ${missing.join(", ")}`);
  }
  return presets
    .filter((preset) => ids.has(preset.id))
    .sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
}

/** Serializable reference used in requests, plan and records (never a path). */
export function presetRef(preset: BenchmarkPreset): BenchmarkPresetRef {
  return {
    id: preset.id,
    source: preset.source,
    digest: preset.digest,
    ...(preset.promptContains !== undefined ? { promptContains: preset.promptContains } : {}),
  };
}

/** Digest input for one selected preset: id + content digest + optional marker. */
export function presetDigestRef(preset: BenchmarkPreset): {
  id: string;
  digest: string;
  promptContains?: string;
} {
  return {
    id: preset.id,
    digest: preset.digest,
    ...(preset.promptContains !== undefined ? { promptContains: preset.promptContains } : {}),
  };
}

/**
 * Write the selected preset definitions into a fresh directory.
 *
 * The materialized file holds only the canonical definition. Children re-read
 * it and re-check the digest, so a tampered or stale file is an infrastructure
 * failure instead of a silently different model condition.
 */
export async function materializeBenchmarkPresets(
  presets: readonly BenchmarkPreset[],
  presetsDirectory: string,
): Promise<void> {
  if (presets.length === 0) return;
  await mkdir(presetsDirectory, { recursive: true, mode: 0o700 });
  for (const preset of presets) {
    await writeFile(join(presetsDirectory, `${preset.id}.json`), `${canonicalJson(preset.definition)}\n`, {
      mode: 0o400,
      flag: "wx",
    });
  }
}

export interface BenchmarkPresetSelectionSummary {
  target: string | null;
  /** Candidate id -> selected preset id; matrix suites only. */
  candidates?: Record<string, string>;
  judgeDefault: string | null;
  judgeSelected: string[];
  declared: Array<{ id: string; source: BenchmarkPresetSource }>;
  selected: Array<{
    id: string;
    source: BenchmarkPresetSource;
    digest: string;
    modules: string[];
    promptVerified: boolean;
  }>;
}

/**
 * Serializable preset information for `bench validate`/`bench doctor`. It
 * never contains a declaration path or a credential, only ids, provenance,
 * digests and the expected row modules.
 */
export function describeBenchmarkPresetSelection(
  loaded: Pick<LoadedBenchmarkSuite, "presets" | "presetSelection"> & { candidates?: LoadedBenchmarkSuite["candidates"] },
): BenchmarkPresetSelectionSummary {
  const selection = loaded.presetSelection;
  const candidateSelection = [...Object.entries(selection?.candidates ?? {})]
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  return {
    target: selection?.target ?? null,
    ...(loaded.candidates !== undefined
      ? { candidates: Object.fromEntries(candidateSelection) }
      : {}),
    judgeDefault: selection?.judge.default ?? null,
    judgeSelected: [...(selection?.judge.selected ?? [])],
    declared: (loaded.presets ?? [])
      .map((preset) => ({ id: preset.id, source: preset.source }))
      .sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0)),
    selected: selectedBenchmarkPresets(loaded).map((preset) => ({
      id: preset.id,
      source: preset.source,
      digest: preset.digest,
      modules: [...preset.requiredModules],
      promptVerified: preset.promptContains !== undefined,
    })),
  };
}

export interface AssertBenchmarkPresetsOptions {
  /** Test seam: resolve the dsh runtime anchor without an installation. */
  resolveRuntime?: (moduleRoot?: string) => { anchor: string };
  /** Test seam: supply the declaration dialect without an installed runtime. */
  dialect?: PresetLoaderDialect;
}

/**
 * Re-verify every selected preset before a run record exists.
 *
 * A declaration edited after the suite was loaded, or a preset row whose
 * module cannot be resolved from the configured runtime, aborts the run here
 * so no half-written record or silently different condition can exist.
 */
export async function assertBenchmarkPresets(
  loaded: LoadedBenchmarkSuite,
  options: AssertBenchmarkPresetsOptions = {},
): Promise<void> {
  const selected = selectedBenchmarkPresets(loaded);
  if (selected.length === 0) return;
  const dialect = options.dialect ?? await loadPresetDialect(loaded.suite.host.moduleRoot);
  for (const preset of selected) {
    const declaration = preset.files.find((file) => file.role === "declaration");
    if (!declaration) fail(`Agent preset "${preset.id}" has no declaration file to re-verify`);
    const patches = preset.files.filter((file) => file.role === "patch");
    const frozen = await verifyPresetFiles(declaration, patches, preset.id, dialect, preset.source === "installed");
    if (frozen.digest !== preset.digest) {
      fail(`Agent preset "${preset.id}" changed after the suite was loaded.`);
    }
  }
  let runtime: { anchor: string };
  try {
    runtime = (options.resolveRuntime ?? resolveDshRuntime)(loaded.suite.host.moduleRoot);
  } catch (error) {
    fail(error instanceof Error ? error.message : "Agent presets require a complete dsh runtime.");
  }
  const hostRequire = createRequire(runtime.anchor);
  for (const preset of selected) {
    for (const module of preset.requiredModules) {
      if (module.startsWith("cordis:")) continue;
      try {
        hostRequire.resolve(module);
      } catch {
        fail(`Agent preset "${preset.id}" row module "${module}" cannot be resolved from the configured dsh runtime.`);
      }
    }
  }
}

async function verifyPresetFiles(
  declaration: SourceFile,
  patches: readonly SourceFile[],
  id: string,
  dialect: PresetLoaderDialect,
  allowSymlink: boolean,
): Promise<FrozenPreset> {
  const rows = await readSourceRows(declaration, patches, dialect, `Agent preset "${id}"`, allowSymlink);
  return refreezeSelected(rows, id, `Agent preset "${id}"`);
}

export interface PresetModuleResolution {
  module: string;
  resolved: boolean;
  installation: "runtime" | "other";
}

/** The dsh installation root that contains the configured runtime's packages. */
export function dshRuntimeRoot(anchor: string): string {
  let current = dirname(anchor);
  for (;;) {
    if (basename(current) === "node_modules") return dirname(current);
    const parent = dirname(current);
    if (parent === current) return dirname(anchor);
    current = parent;
  }
}

/**
 * Resolve each required preset row module from an explicit runtime anchor and
 * report whether it came from that installation tree or another one.
 */
export function describeBenchmarkPresetModules(
  preset: Pick<BenchmarkPreset, "requiredModules">,
  runtime: { anchor: string },
): PresetModuleResolution[] {
  const hostRequire = createRequire(runtime.anchor);
  const root = dshRuntimeRoot(runtime.anchor);
  return preset.requiredModules.map((module) => {
    if (module.startsWith("cordis:")) return { module, resolved: true, installation: "runtime" as const };
    try {
      const resolved = hostRequire.resolve(module);
      const inside = relative(root, resolved);
      return {
        module,
        resolved: true,
        installation: inside === "" || (!isAbsolute(inside) && inside !== ".." && !inside.startsWith(`..${sep}`))
          ? "runtime" as const
          : "other" as const,
      };
    } catch {
      return { module, resolved: false, installation: "other" as const };
    }
  });
}

const CONTROL_CHARACTERS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;

/**
 * Sanitize a runtime preset diagnostic before it enters a record or report:
 * no absolute paths, no line breaks, bounded length.
 */
export function sanitizePresetDiagnostic(message: string): string {
  let text = message.replace(/file:\/\/[^\s"')]*/gi, "<path>");
  text = text.replace(/[A-Za-z]:\\[^\s"')]*/g, "<path>");
  text = text.replace(/(^|[\s("'=:,;])\/(?!\/)[^\s"')]+/g, "$1<path>");
  text = text.replace(/[\r\n]+/g, "; ").replace(CONTROL_CHARACTERS, " ");
  text = text.replace(/\s+/g, " ").trim();
  return text.length > 1_024 ? `${text.slice(0, 1_024)}` : text;
}
