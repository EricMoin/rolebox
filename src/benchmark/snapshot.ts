import { createHash } from "node:crypto";
import { lstat, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import yaml from "js-yaml";
import { DEFAULT_FUNCTIONS } from "../constants.ts";
import { compositeRoleDigest } from "./digest.ts";
import { isBenchmarkRoleId } from "./role-id.ts";

export interface BenchmarkRoleSnapshot {
  roleId: string;
  digest: string;
  /** Sanitized root `role.yaml` `name`; role metadata, never prompt text. */
  displayName?: string;
  files: ReadonlyMap<string, Buffer>;
  executableFiles: ReadonlySet<string>;
}

export interface BenchmarkRoleSnapshotSet {
  primary: string;
  /** Sorted by role id; includes the primary. */
  roles: BenchmarkRoleSnapshot[];
  /** Composite digest over the sorted per-role digests. */
  digest: string;
}

const MAX_BYTES = 16 * 1024 * 1024;
const MAX_FILES = 2048;
const KNOWN_HOOK_EVENTS: ReadonlySet<string> = new Set([
  "chat.message", "tool.execute.before", "tool.execute.after", "system.transform", "event",
]);

function localPath(base: string, name: string, boundary = base): string {
  const path = resolve(base, name);
  const rel = relative(boundary, path);
  if (isAbsolute(name) || rel === ".." || rel.startsWith(`..${sep}`)) {
    throw new Error("Benchmark role dependencies must stay inside their role directory");
  }
  return path;
}

interface SnapshotInspectionState {
  root: string;
  builtinDir: string;
  files: Map<string, Buffer>;
  bytes: number;
}

function snapshotFileName(root: string, path: string): string {
  return relative(root, path).split(sep).join("/");
}

function hasSnapshotFile(state: SnapshotInspectionState, path: string): boolean {
  return state.files.has(snapshotFileName(state.root, path));
}

function validateSnapshotRoleHeader(
  config: unknown,
  isRole: boolean,
  inlineDepth: number,
): Record<string, unknown> {
  if (!config || typeof config !== "object" || Array.isArray(config)) throw new Error("Invalid benchmark role definition");
  const role = config as Record<string, unknown>;
  if (JSON.stringify(role).includes("{env:")) throw new Error("Benchmark role snapshots do not support environment substitutions");
  for (const key of ["open_roles", "opencode_skills", "skills", "functions", "disable_functions", "subagents"]) {
    if (role[key] !== undefined && !Array.isArray(role[key])) throw new Error("Benchmark role list fields must be arrays");
  }
  if (isRole && (typeof role.name !== "string" || !role.name.trim() || (role.prompt_file === undefined && (typeof role.prompt !== "string" || !role.prompt.trim())))) {
    throw new Error("Benchmark roles and subagents require a name and a prompt or prompt_file");
  }
  if (isRole && inlineDepth > 0 && typeof role.name === "string" && role.name.includes("--")) {
    throw new Error("Benchmark subagent names must not contain the reserved separator");
  }
  if (Array.isArray(role.open_roles) && role.open_roles.length > 0) throw new Error("Benchmark roles must be self-contained without open_roles");
  if (Array.isArray(role.opencode_skills) && role.opencode_skills.length > 0) throw new Error("Copy global skills into the benchmark role before running");
  return role;
}

function validateSnapshotPromptFile(
  state: SnapshotInspectionState,
  role: Record<string, unknown>,
  promptBase: string,
): void {
  if (role.prompt_file === undefined) return;
  if (typeof role.prompt_file !== "string") {
    throw new Error("A benchmark role prompt_file is missing from its snapshot");
  }
  const promptPath = localPath(promptBase, role.prompt_file, state.root);
  if (!hasSnapshotFile(state, promptPath)) {
    throw new Error("A benchmark role prompt_file is missing from its snapshot");
  }
  const prompt = state.files.get(snapshotFileName(state.root, promptPath))!;
  if (prompt.includes("{env:")) throw new Error("Benchmark role snapshots do not support environment substitutions");
}

function validateSnapshotSkills(
  state: SnapshotInspectionState,
  role: Record<string, unknown>,
  base: string,
): void {
  for (const name of Array.isArray(role.skills) ? role.skills : []) {
    if (typeof name !== "string") throw new Error("Invalid benchmark role skill name");
    const skill = localPath(join(base, "skills"), name);
    if (!hasSnapshotFile(state, join(skill, "SKILL.md")) && !hasSnapshotFile(state, `${skill}.md`)) throw new Error(`Missing local skill: ${name}`);
  }
}

async function validateSnapshotFunctions(
  state: SnapshotInspectionState,
  role: Record<string, unknown>,
  base: string,
  isRole: boolean,
): Promise<void> {
  const functions = isRole ? [...new Set([...DEFAULT_FUNCTIONS, ...(Array.isArray(role.functions) ? role.functions : [])])].filter(name => !(Array.isArray(role.disable_functions) && role.disable_functions.includes(name))) : [];
  for (const name of functions) {
    if (typeof name !== "string") throw new Error("Invalid benchmark role function name");
    const fn = localPath(join(base, "functions"), `${name}.md`);
    if (hasSnapshotFile(state, fn)) continue;
    try {
      const builtinPath = localPath(state.builtinDir, `${name}.md`);
      const info = await lstat(builtinPath);
      if (!info.isFile() || info.isSymbolicLink()) throw new Error("Not a regular built-in function");
      if (state.bytes + info.size > MAX_BYTES || state.files.size >= MAX_FILES) throw new Error("Function snapshot exceeds size limit");
      const content = await readFile(builtinPath);
      state.bytes += content.length;
      if (state.bytes > MAX_BYTES || state.files.size >= MAX_FILES) throw new Error("Function snapshot exceeds size limit");
      state.files.set(snapshotFileName(state.root, fn), content);
    } catch {
      throw new Error(`Missing local or built-in function: ${name}`);
    }
  }
}

function validateSnapshotReferences(
  state: SnapshotInspectionState,
  role: Record<string, unknown>,
  base: string,
): void {
  if (role.references !== undefined && (!role.references || typeof role.references !== "object" || Array.isArray(role.references))) throw new Error("Benchmark references must be a mapping");
  if (!role.references || typeof role.references !== "object" || Array.isArray(role.references)) return;
  for (const value of Object.values(role.references)) {
    const ref = value && typeof value === "object" ? (value as Record<string, unknown>).path : undefined;
    const path = typeof value === "string" ? value : ref;
    if (typeof path !== "string" || !path) throw new Error("Benchmark references require a file path");
    if (!hasSnapshotFile(state, localPath(base, path, state.root))) throw new Error("An explicit reference is missing from the role snapshot");
  }
}

/**
 * Custom hook modules declared under `hooks.custom[]` are part of the snapshot
 * contract: each module must be a relative path inside the declaring role and
 * must exist as a regular file in the snapshot.
 */
function validateSnapshotHooks(
  state: SnapshotInspectionState,
  role: Record<string, unknown>,
  base: string,
): void {
  const hooks = role.hooks;
  if (hooks === undefined) return;
  if (!hooks || typeof hooks !== "object" || Array.isArray(hooks)) throw new Error("Benchmark role hooks must be a mapping");
  const custom = (hooks as Record<string, unknown>).custom;
  if (custom === undefined) return;
  if (!Array.isArray(custom)) throw new Error("Benchmark role hooks.custom must be an array");
  for (const [index, entry] of custom.entries()) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new Error(`Benchmark custom hook ${index + 1} must be an object`);
    }
    const hook = entry as Record<string, unknown>;
    if (typeof hook.name !== "string" || !hook.name.trim()) {
      throw new Error("Benchmark custom hooks require a name");
    }
    if (!Array.isArray(hook.events) || hook.events.length === 0
      || hook.events.some(event => typeof event !== "string" || !KNOWN_HOOK_EVENTS.has(event))) {
      throw new Error(`Benchmark custom hook ${hook.name} must declare known events`);
    }
    if (typeof hook.module !== "string" || !hook.module.trim()) {
      throw new Error(`Benchmark custom hook ${hook.name} must declare a module`);
    }
    if (isAbsolute(hook.module)) {
      throw new Error(`Benchmark custom hook ${hook.name} must use a relative module path`);
    }
    const modulePath = localPath(base, hook.module, state.root);
    if (!hasSnapshotFile(state, modulePath)) {
      throw new Error(`Benchmark custom hook module is missing from the role snapshot: ${hook.name}`);
    }
  }
}

async function inspectSnapshotSubagents(
  state: SnapshotInspectionState,
  role: Record<string, unknown>,
  base: string,
  promptBase: string,
  inlineDepth: number,
): Promise<void> {
  for (const child of Array.isArray(role.subagents) ? role.subagents : []) {
    if (typeof child === "string") throw new Error("Benchmark requires inline or role-local file-based subagents");
    const name = child && typeof child === "object" ? (child as Record<string, unknown>).name : undefined;
    const childDirectory = typeof name === "string" ? localPath(join(base, "subagents"), name.toLowerCase().replace(/\s+/g, "-")) : base;
    const namedDirectory = typeof name === "string" ? localPath(join(base, "subagents"), name) : base;
    const prefix = `${snapshotFileName(state.root, childDirectory)}/`;
    const namedPrefix = `${snapshotFileName(state.root, namedDirectory)}/`;
    const assets = [...state.files.keys()].some(path => path.startsWith(prefix)) ? childDirectory : [...state.files.keys()].some(path => path.startsWith(namedPrefix)) ? namedDirectory : base;
    const childPromptBase = inlineDepth >= 2 && typeof role.prompt_file === "string" ? dirname(localPath(promptBase, role.prompt_file, state.root)) : promptBase;
    await inspectSnapshotConfig(state, child, assets, childPromptBase, true, inlineDepth + 1);
  }
}

async function inspectSnapshotConfig(
  state: SnapshotInspectionState,
  config: unknown,
  base: string,
  promptBase = base,
  isRole = true,
  inlineDepth = 0,
): Promise<void> {
  const role = validateSnapshotRoleHeader(config, isRole, inlineDepth);
  validateSnapshotPromptFile(state, role, promptBase);
  validateSnapshotSkills(state, role, base);
  await validateSnapshotFunctions(state, role, base, isRole);
  validateSnapshotReferences(state, role, base);
  validateSnapshotHooks(state, role, base);
  await inspectSnapshotSubagents(state, role, base, promptBase, inlineDepth);
}

function parseSnapshotYaml(source: string): unknown {
  try { return yaml.load(source, { schema: yaml.JSON_SCHEMA }); }
  catch { throw new Error("Benchmark role metadata is not valid YAML"); }
}

/** Read and parse a role's `role.yaml` with the snapshot's own safety rules. */
export async function readBenchmarkRoleConfig(directory: string): Promise<Record<string, unknown>> {
  const path = join(resolve(directory), "role.yaml");
  let info;
  try { info = await lstat(path); }
  catch { throw new Error("Benchmark target is missing role.yaml"); }
  if (info.isSymbolicLink() || !info.isFile()) throw new Error("Benchmark role.yaml must be a regular file");
  if (info.size > 1_048_576) throw new Error("Benchmark role.yaml exceeds the size limit");
  const content = await readFile(path);
  let parsed: unknown;
  try { parsed = parseSnapshotYaml(content.toString("utf8")); }
  catch { throw new Error("Benchmark role metadata is not valid YAML"); }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Benchmark role.yaml must be a mapping");
  }
  return parsed as Record<string, unknown>;
}

export async function snapshotBenchmarkRole(directory: string): Promise<BenchmarkRoleSnapshot> {
  const root = resolve(directory);
  const roleId = basename(root);
  if (!isBenchmarkRoleId(roleId)) {
    throw new Error("Benchmark role directory must have a valid role identifier");
  }
  const files = new Map<string, Buffer>();
  const executableFiles = new Set<string>();
  let bytes = 0;
  async function collect(path: string): Promise<void> {
    const stat = await lstat(path);
    if (stat.isSymbolicLink()) throw new Error("Benchmark roles require assets without symlinks");
    if (stat.isDirectory()) {
      for (const name of (await readdir(path)).sort()) {
        if ([".git", "node_modules", ".rolebox"].includes(name)) {
          throw new Error("Benchmark role bundles must not contain repository, dependency, or runtime state directories");
        }
        await collect(join(path, name));
      }
      return;
    }
    if (!stat.isFile()) throw new Error("Benchmark role bundles only support regular files");
    if (bytes + stat.size > MAX_BYTES || files.size >= MAX_FILES) throw new Error("Benchmark role snapshot exceeds its size limit");
    const content = await readFile(path);
    bytes += content.length;
    if (bytes > MAX_BYTES || files.size >= MAX_FILES) throw new Error("Benchmark role snapshot exceeds its size limit");
    const name = snapshotFileName(root, path);
    files.set(name, content);
    if (stat.mode & 0o111) executableFiles.add(name);
  }
  await collect(root);
  const initial = new Map(files);
  const initialExecutable = new Set(executableFiles);
  files.clear();
  executableFiles.clear();
  bytes = 0;
  await collect(root);
  if (files.size !== initial.size || [...files].some(([name, content]) => !initial.get(name)?.equals(content) || executableFiles.has(name) !== initialExecutable.has(name))) {
    throw new Error("Role files changed while taking the snapshot; retry after saving finishes");
  }
  if (!files.has("role.yaml")) throw new Error("Benchmark target is missing role.yaml");

  const state: SnapshotInspectionState = {
    root,
    builtinDir: fileURLToPath(new URL("../../functions/", import.meta.url)),
    files,
    bytes,
  };
  for (const [name, content] of files) {
    if (basename(name) === "role.yaml") await inspectSnapshotConfig(state, parseSnapshotYaml(content.toString("utf8")), dirname(join(root, name)), undefined, true, name === "role.yaml" ? 0 : 1);
    if (name.endsWith(".md")) {
      const frontmatter = content.toString("utf8").match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
      if (frontmatter) {
        const metadata = parseSnapshotYaml(frontmatter[1]);
        if (metadata && typeof metadata === "object" && "references" in metadata) {
          await inspectSnapshotConfig(state, { references: (metadata as Record<string, unknown>).references }, dirname(join(root, name)), undefined, false);
        }
      }
    }
  }
  const hash = createHash("sha256");
  for (const [name, content] of [...files].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) hash.update(JSON.stringify([name, content.length, executableFiles.has(name)])).update(content);
  const displayName = roleDisplayName(files.get("role.yaml"));
  return {
    roleId, digest: hash.digest("hex"),
    ...(displayName !== undefined ? { displayName } : {}),
    files, executableFiles,
  };
}

/** Sanitized authored role name from root role.yaml; never prompt or path text. */
function roleDisplayName(roleYaml: Buffer | undefined): string | undefined {
  if (roleYaml === undefined) return undefined;
  let parsed: unknown;
  try { parsed = parseSnapshotYaml(roleYaml.toString("utf8")); }
  catch { return undefined; }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
  const name = (parsed as Record<string, unknown>).name;
  if (typeof name !== "string") return undefined;
  const cleaned = name.replace(/[\p{Cc}\p{Cf}]/gu, "").trim();
  if (!cleaned) return undefined;
  return cleaned.length > 200 ? cleaned.slice(0, 200) : cleaned;
}

/** Snapshot the primary and every teammate into one frozen set. */
export async function snapshotBenchmarkRoles(
  primaryDirectory: string,
  teammateDirectories: readonly string[],
): Promise<BenchmarkRoleSnapshotSet> {
  const snapshots = [await snapshotBenchmarkRole(primaryDirectory)];
  for (const teammateDirectory of teammateDirectories) {
    snapshots.push(await snapshotBenchmarkRole(teammateDirectory));
  }
  const ids = new Set<string>();
  for (const snapshot of snapshots) {
    if (ids.has(snapshot.roleId)) throw new Error("Benchmark role ids must be unique across the primary and teammates");
    ids.add(snapshot.roleId);
  }
  const primary = snapshots[0]!.roleId;
  const roles = [...snapshots].sort((left, right) => (left.roleId < right.roleId ? -1 : left.roleId > right.roleId ? 1 : 0));
  return {
    primary,
    roles,
    digest: compositeRoleDigest(roles.map((role) => ({ id: role.roleId, digest: role.digest }))),
  };
}

/** Role directories of one target/candidate for `snapshotBenchmarkTargetRoles`. */
export interface BenchmarkTargetRoleDirectories {
  primaryDirectory: string;
  teammateDirectories: readonly string[];
}

/**
 * Snapshot every candidate/target role set, deduplicated by real directory.
 *
 * A role directory shared by several candidates is snapshotted once and reused;
 * two different directories claiming one role id fail instead of silently
 * choosing one. The union covers every distinct role for run snapshots, record
 * `roles` and the union role digest.
 */
export async function snapshotBenchmarkTargetRoles(
  targets: ReadonlyArray<BenchmarkTargetRoleDirectories>,
): Promise<{ targets: BenchmarkRoleSnapshotSet[]; union: BenchmarkRoleSnapshotSet }> {
  const byDirectory = new Map<string, BenchmarkRoleSnapshot>();
  const directoryById = new Map<string, string>();
  const sets: BenchmarkRoleSnapshotSet[] = [];
  for (const target of targets) {
    const roleSnapshots: BenchmarkRoleSnapshot[] = [];
    const ids = new Set<string>();
    for (const directory of [target.primaryDirectory, ...target.teammateDirectories]) {
      const key = resolve(directory);
      let snapshot = byDirectory.get(key);
      if (snapshot === undefined) {
        snapshot = await snapshotBenchmarkRole(directory);
        const existingDirectory = directoryById.get(snapshot.roleId);
        if (existingDirectory !== undefined && existingDirectory !== key) {
          throw new Error(`Benchmark role id "${snapshot.roleId}" maps to two different directories`);
        }
        directoryById.set(snapshot.roleId, key);
        byDirectory.set(key, snapshot);
      }
      if (ids.has(snapshot.roleId)) throw new Error("Benchmark role ids must be unique across the primary and teammates");
      ids.add(snapshot.roleId);
      roleSnapshots.push(snapshot);
    }
    const primary = roleSnapshots[0]!.roleId;
    const roles = [...roleSnapshots].sort((left, right) => (left.roleId < right.roleId ? -1 : left.roleId > right.roleId ? 1 : 0));
    sets.push({
      primary,
      roles,
      digest: compositeRoleDigest(roles.map((role) => ({ id: role.roleId, digest: role.digest }))),
    });
  }
  const unionRoles = [...byDirectory.values()]
    .sort((left, right) => (left.roleId < right.roleId ? -1 : left.roleId > right.roleId ? 1 : 0));
  return {
    targets: sets,
    union: {
      primary: sets[0]?.primary ?? "",
      roles: unionRoles,
      digest: compositeRoleDigest(unionRoles.map((role) => ({ id: role.roleId, digest: role.digest }))),
    },
  };
}

export async function materializeBenchmarkRole(snapshot: BenchmarkRoleSnapshot, rolesDirectory: string): Promise<void> {
  for (const [name, content] of snapshot.files) {
    const path = join(rolesDirectory, snapshot.roleId, name);
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    await writeFile(path, content, { mode: snapshot.executableFiles.has(name) ? 0o500 : 0o400, flag: "wx" });
  }
}

/**
 * Snapshot roles that were frozen at load with their own digest.
 *
 * A role that is also a declared target role reuses that target snapshot; every
 * other role is snapshotted from its own directory. Both paths require the
 * load-time identity and digest, so a role edited after the suite was loaded
 * aborts the run instead of evaluating a stale role.
 */
export async function snapshotBenchmarkRolesByDigest(
  roles: ReadonlyArray<{ id: string; directory: string; digest: string }>,
  known: ReadonlyMap<string, BenchmarkRoleSnapshot> = new Map(),
  label = "Judge role",
): Promise<BenchmarkRoleSnapshot[]> {
  const snapshots: BenchmarkRoleSnapshot[] = [];
  for (const role of roles) {
    const snapshot = known.get(resolve(role.directory)) ?? await snapshotBenchmarkRole(role.directory);
    if (snapshot.roleId !== role.id) throw new Error(`${label} "${role.id}" does not match its snapshot`);
    if (snapshot.digest !== role.digest) throw new Error(`${label} "${role.id}" changed after the suite was loaded`);
    snapshots.push(snapshot);
  }
  return snapshots;
}

/** Snapshot each judge role (see `snapshotBenchmarkRolesByDigest`). */
export async function snapshotBenchmarkJudgeRoles(
  roles: ReadonlyArray<{ id: string; directory: string; digest: string }>,
  known: ReadonlyMap<string, BenchmarkRoleSnapshot> = new Map(),
): Promise<BenchmarkRoleSnapshot[]> {
  return snapshotBenchmarkRolesByDigest(roles, known, "Judge role");
}

/** Materialize snapshots under `<rolesDirectory>/<roleId>/...`. */
export async function materializeBenchmarkRoleSnapshots(
  roles: readonly BenchmarkRoleSnapshot[],
  rolesDirectory: string,
): Promise<void> {
  for (const role of roles) await materializeBenchmarkRole(role, rolesDirectory);
}

/** Materialize every role of a snapshot set under `<rolesDirectory>/<roleId>/`. */
export async function materializeBenchmarkRoles(set: BenchmarkRoleSnapshotSet, rolesDirectory: string): Promise<void> {
  await materializeBenchmarkRoleSnapshots(set.roles, rolesDirectory);
}
