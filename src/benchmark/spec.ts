import { createHash } from "node:crypto";
import { lstat, opendir, readFile, realpath, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { JSON_SCHEMA, load } from "js-yaml";
import { z } from "zod";
import { canonicalJson, sha256Hex } from "./digest.ts";
import { BenchmarkSpecError } from "./errors.ts";
import {
  BENCHMARK_ASK_USER_MODULE,
  interactionScriptDigest,
  validateInteractionScript,
} from "./interaction.ts";
import { assertJsonSchemaDocument } from "./json-schema.ts";
import { parseObservedSelector } from "./observed.ts";
import { benchmarkObservationsSchema } from "./observations.ts";
import {
  loadBenchmarkPresets,
  presetDigestRef,
  presetRef,
  resolveBenchmarkPresetSelection,
} from "./preset.ts";
import { readBenchmarkRoleConfig, snapshotBenchmarkRole } from "./snapshot.ts";
import { isBenchmarkRoleId } from "./role-id.ts";
import type {
  BenchmarkAssertion,
  BenchmarkCase,
  BenchmarkFileSnapshot,
  BenchmarkGraderTest,
  BenchmarkHostPlugin,
  BenchmarkInteractionConfig,
  BenchmarkJudgeConfig,
  BenchmarkJudgeRole,
  BenchmarkPreset,
  BenchmarkPresetSelection,
  BenchmarkSimulatorRole,
  BenchmarkSuite,
  BenchmarkWorkspaceInput,
  LoadedBenchmarkGraders,
  LoadedBenchmarkSuite,
} from "./types.ts";
import { safeBenchmarkRelativePath, snapshotBenchmarkFiles } from "./workspace.ts";

const identifier = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/);
const nonempty = z.string().trim().min(1).max(4_096);
const validUnicode = (value: string): boolean => !/[\p{Cs}]/u.test(value);
const relativePath = z.string().refine(value => safeBenchmarkRelativePath(value) && value.split("/")[0]!.toLowerCase() !== ".rolebox");
const workspacePath = z.string().refine(value => safeBenchmarkRelativePath(value.startsWith("./") ? value.slice(2) : value));
const environmentName = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/).max(128);
const turnNumber = z.number().int().min(1).max(20).optional();

const pluginSchema = z.object({
  module: nonempty,
  config: z.record(z.string(), z.unknown()).default({}),
}).strict();

/** A literal the preset must contribute to the real system prompt. */
const presetMarker = z.string().min(1).max(200).refine(
  (value) => validUnicode(value) && !/[\u0000-\u001f\u007f]/u.test(value),
);
const presetsSchema = z.object({
  local: z.array(z.object({ file: nonempty }).strict()).max(16).optional(),
  installed: z.array(z.object({
    declaration: nonempty,
    patches: z.array(nonempty).max(8).optional(),
  }).strict()).max(16).optional(),
  expectPromptContains: z.record(identifier, presetMarker).optional(),
}).strict();

/** One interaction rule: exactly one of answer/abort/timeout is validated below. */
const interactionAnswerSchema = z.object({
  selected: z.array(z.string().min(1).max(200).refine(validUnicode)).min(1).max(8).optional(),
  custom: z.string().min(1).max(4_096).refine(validUnicode).optional(),
}).strict();

const interactionRuleSchema = z.object({
  id: identifier,
  match: z.object({
    questionId: z.string().min(1).max(200).refine(validUnicode).optional(),
    questionContains: z.string().min(1).max(1_024).refine(validUnicode).optional(),
    questionRegex: z.string().min(1).max(1_024).refine(validUnicode).optional(),
    headerContains: z.string().min(1).max(200).refine(validUnicode).optional(),
    optionsContainAll: z.array(z.string().min(1).max(200).refine(validUnicode)).min(1).max(8).optional(),
    optionsContainAny: z.array(z.string().min(1).max(200).refine(validUnicode)).min(1).max(8).optional(),
    batchSize: z.number().int().min(1).max(16).optional(),
    any: z.literal(true).optional(),
  }).strict(),
  answer: interactionAnswerSchema.optional(),
  abort: z.literal(true).optional(),
  timeout: z.literal(true).optional(),
}).strict();

const interactionScriptSchema = z.object({
  onUnmatched: z.enum(["error", "abort", "timeout"]).default("error"),
  rules: z.array(interactionRuleSchema).min(1).max(64),
}).strict();

const interactionSchema = z.object({
  responder: z.enum(["script", "simulator"]),
  script: interactionScriptSchema.optional(),
  simulator: z.object({
    provider: nonempty,
    model: nonempty,
    plugins: z.array(pluginSchema).max(32).default([]),
    env: z.array(environmentName).max(64).default([]),
    timeoutMs: z.number().int().min(1_000).max(600_000).default(60_000),
    role: z.string().trim().min(1).max(1_024).optional(),
    preset: identifier.optional(),
  }).strict().optional(),
}).strict();

const suiteSchema = z.object({
  schemaVersion: z.literal(2),
  id: identifier,
  target: z.object({
    host: z.literal("dsh"),
    role: nonempty,
    teammates: z.array(workspacePath).max(16).default([]),
    provider: nonempty,
    model: nonempty,
    /** Selected DSH agent preset id. */
    preset: identifier.optional(),
  }).strict(),
  presets: presetsSchema.optional(),
  host: z.object({
    moduleRoot: nonempty.optional(),
    plugins: z.array(pluginSchema).max(64).default([]),
    env: z.array(environmentName).max(64).default([]),
  }).strict().default({ plugins: [], env: [] }),
  judge: z.object({
    provider: nonempty,
    model: nonempty,
    plugins: z.array(pluginSchema).max(32).default([]),
    env: z.array(environmentName).max(32).default([]),
    timeoutMs: z.number().int().min(1_000).max(600_000).default(120_000),
    /** Default judge role: a suite path or a declared role id. */
    role: z.string().trim().min(1).max(1_024).optional(),
    /** Additional selectable judge roles (paths or declared ids). */
    roles: z.array(z.string().trim().min(1).max(1_024)).max(8).optional(),
    /** Default judge agent preset id. */
    preset: identifier.optional(),
    /** Additional selectable judge agent preset ids. */
    presets: z.array(identifier).max(8).optional(),
  }).strict().optional(),
  interaction: interactionSchema.optional(),
  graders: workspacePath.optional(),
  dataset: nonempty.default("cases.jsonl"),
  run: z.object({
    repetitions: z.number().int().min(1).max(20).default(1),
    concurrency: z.number().int().min(1).max(8).default(1),
    timeoutMs: z.number().int().min(100).max(3_600_000).default(120_000),
  }).strict().default({ repetitions: 1, concurrency: 1, timeoutMs: 120_000 }),
}).strict();

const scalar = z.union([
  z.string().max(4_096).refine(validUnicode),
  z.number().finite(),
  z.boolean(),
  z.null(),
]);

const assertionSchema: z.ZodType<BenchmarkAssertion> = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("equals"), value: z.string().max(16_384).refine(validUnicode), turn: turnNumber }).strict(),
  z.object({ kind: z.literal("contains"), value: z.string().min(1).max(16_384).refine(validUnicode), turn: turnNumber }).strict(),
  z.object({
    kind: z.literal("regex"),
    pattern: z.string().min(1).max(4_096).refine(validUnicode),
    flags: z.string().max(4).regex(/^[imsu]*$/).optional(),
    turn: turnNumber,
  }).strict(),
  z.object({
    kind: z.literal("json_schema"),
    schema: z.record(z.string(), z.unknown()),
    turn: turnNumber,
  }).strict(),
  z.object({
    kind: z.literal("observed"),
    selector: z.string().min(1).max(200).refine(validUnicode),
    equals: scalar.optional(),
    gte: z.number().finite().optional(),
    lte: z.number().finite().optional(),
    contains: z.string().min(1).max(4_096).refine(validUnicode).optional(),
  }).strict().refine((value) => [value.equals, value.gte, value.lte, value.contains]
    .filter((entry) => entry !== undefined).length === 1, "observed requires exactly one comparator"),
  z.object({
    kind: z.literal("llm_judge"),
    rubric: z.string().min(1).max(16_384).refine(validUnicode),
    minScore: z.number().min(0).max(1).default(0.5),
    includeWorkspace: z.boolean().default(false),
    turn: turnNumber,
    role: z.string().refine(isBenchmarkRoleId).optional(),
    preset: identifier.optional(),
  }).strict(),
  z.object({ kind: z.literal("file_exists"), path: relativePath }).strict(),
  z.object({ kind: z.literal("file_equals"), path: relativePath, value: z.string().max(16_384).refine(validUnicode) }).strict(),
  z.object({ kind: z.literal("file_contains"), path: relativePath, value: z.string().min(1).max(16_384).refine(validUnicode) }).strict(),
  z.object({
    kind: z.literal("command"),
    argv: z.array(z.string().max(4_096).refine(value => validUnicode(value) && !value.includes("\0"))).min(1).max(64)
      .refine(argv => Boolean(argv[0]?.trim())),
    timeoutMs: z.number().int().min(100).max(60_000).default(10_000),
    expectedExitCode: z.number().int().min(0).max(255).default(0),
  }).strict(),
]) as unknown as z.ZodType<BenchmarkAssertion>;

const promptText = z.string().min(1).max(131_072).refine((value) => value.trim().length > 0 && validUnicode(value));

const caseSchema = z.object({
  id: identifier,
  prompt: promptText,
  turns: z.array(promptText).max(19).optional(),
  stopWhen: z.object({
    contains: z.string().min(1).max(4_096).refine(validUnicode).optional(),
    regex: z.string().min(1).max(4_096).refine(validUnicode).optional(),
  }).strict().refine((value) => value.contains !== undefined || value.regex !== undefined, "stopWhen requires contains or regex").optional(),
  assertions: z.array(assertionSchema).min(1).max(64),
  workspace: z.object({ fixture: workspacePath, checks: workspacePath.optional() }).strict().optional(),
  interaction: z.object({ script: interactionScriptSchema }).strict().optional(),
}).strict().refine((value) => (value.prompt + (value.turns ?? []).join("")).length <= 262_144,
  "case prompts exceed the 256 KiB prompt budget");

const graderExpectSchema = z.object({
  passed: z.boolean(),
  verdict: z.enum(["pass", "fail", "unscored"]),
  errorContains: z.string().min(1).max(1_024).refine(validUnicode).optional(),
  judge: z.union([
    z.object({
      verdict: z.enum(["pass", "fail"]),
      score: z.number().min(0).max(1),
      reason: z.string().min(1).max(4_000).refine(validUnicode),
      evidence: z.array(z.string().max(500).refine(validUnicode)).max(8),
      usage: z.object({
        inputTokens: z.number().int().nonnegative().nullable(),
        outputTokens: z.number().int().nonnegative().nullable(),
        costUsd: z.number().nonnegative().nullable(),
        source: z.enum(["host", "unavailable"]),
      }).strict().optional(),
      role: z.string().refine(isBenchmarkRoleId).optional(),
      activatedRole: z.string().refine(isBenchmarkRoleId).nullable().optional(),
      preset: identifier.optional(),
      activatedPreset: identifier.nullable().optional(),
    }).strict(),
    z.object({ kind: z.literal("infra"), diagnostic: z.string().max(1_024).refine(validUnicode).optional() }).strict(),
    z.object({ kind: z.literal("timeout") }).strict(),
  ]).optional(),
}).strict().refine((value) => value.passed === (value.verdict === "pass"),
  "expect.passed must match expect.verdict")
  .refine((value) => value.verdict !== "unscored" || value.errorContains !== undefined
    || (value.judge !== undefined && ("kind" in value.judge)), "unscored expectations require an error or an unscored judge sample");

const graderTestSchema = z.object({
  id: identifier,
  assertion: assertionSchema,
  input: z.object({
    status: z.enum(["completed", "task_failure", "task_timeout", "infra_error", "invalid", "cancelled"]).optional(),
    output: z.string().max(4_194_304).refine(validUnicode).optional(),
    turns: z.array(z.object({ index: z.number().int().min(0).max(19), output: z.string().max(1_048_576) }).strict()).max(20).optional(),
    stopReason: z.enum(["turns_complete", "stop_when", "turn_failed", "not_started"]).optional(),
    workspace: z.object({ fixture: workspacePath, checks: workspacePath.optional() }).strict().optional(),
    observations: benchmarkObservationsSchema.optional(),
  }).strict(),
  expect: graderExpectSchema,
}).strict();

const reservedEnvironment = /^(?:HOME|USERPROFILE|HOMEDRIVE|HOMEPATH|PATH|PWD|OLDPWD|TMPDIR|TMP|TEMP|NODE_.*|BUN_.*|XDG_.*|DSH_.*|ROLEBOX_.*|LD_.*|DYLD_.*)$/i;
const secretField = /(?:apikey|token$|password|passwd|secret|privatekey|authorization|credential|accesskey|cookie$|^key$)/i;

export { BenchmarkSpecError } from "./errors.ts";

function fail(message: string): never {
  throw new BenchmarkSpecError(message);
}

/** Interaction validation messages are already self-describing. */
function interactionMessage(error: unknown): string {
  return error instanceof Error && error.message.length > 0 ? error.message : "the interaction configuration is invalid";
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function readBounded(path: string, limit: number, label: string): Promise<string> {
  try {
    const info = await stat(path);
    if (!info.isFile() || info.size > limit) fail(`${label} must be a file no larger than ${limit} bytes`);
    const bytes = await readFile(path);
    if (bytes.length > limit) fail(`${label} exceeds ${limit} bytes`);
    try { return new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
    catch { fail(`${label} must contain valid UTF-8 text`); }
  } catch (error) {
    if (error instanceof BenchmarkSpecError) throw error;
    fail(`${label} could not be read`);
  }
}

function parse<T>(schema: z.ZodType<T>, data: unknown, label: string): T {
  const result = schema.safeParse(data);
  if (!result.success) {
    // Zod's rendered error can include submitted values; report only field locations.
    const locations = result.error.issues.map((issue) => issue.path.join(".") || "root");
    fail(`${label} has invalid or unsupported fields: ${[...new Set(locations)].join(", ")}`);
  }
  return result.data;
}

function isSecretField(key: string): boolean {
  return secretField.test(key.replace(/[-_\s]/g, ""));
}

function validateConfig(value: unknown, allowed: ReadonlySet<string>, label: string, depth = 0, ancestors = new Set<object>(), budget = { nodes: 0 }): void {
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
      try { url = new URL(value); } catch { fail(`${label} contains an invalid URL`); }
      if (url.username || url.password || [...url.searchParams.keys()].some(isSecretField)) {
        fail(`${label} must use an environment reference for credential-bearing URLs`);
      }
    }
    return;
  }
  if (typeof value !== "object") fail(`${label} must contain JSON-compatible values`);
  if (ancestors.has(value)) fail(`${label} must not contain cyclic aliases`);
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      if (value.length > 1_024) fail(`${label} exceeds the configuration array limit`);
      value.forEach((item, index) => validateConfig(item, allowed, `${label}[${index}]`, depth + 1, ancestors, budget));
      return;
    }
    const fields = Object.entries(value);
    if (fields.length > 1_024) fail(`${label} exceeds the configuration field limit`);
    if (Object.hasOwn(value, "$env")) {
      const env = (value as Record<string, unknown>).$env;
      if (fields.length !== 1 || typeof env !== "string" || !allowed.has(env)) {
        fail(`${label} must reference one environment variable declared in the plugin group env list`);
      }
      return;
    }
    for (const [key, child] of fields) {
      if (["__proto__", "constructor", "prototype"].includes(key)) fail(`${label} contains a reserved field`);
      if (isSecretField(key) && !(typeof child === "object" && child !== null && Object.hasOwn(child, "$env"))) {
        fail(`${label} credential fields must use { $env: NAME } references`);
      }
      validateConfig(child, allowed, `${label}.${key}`, depth + 1, ancestors, budget);
    }
  } finally {
    ancestors.delete(value);
  }
}

function localModule(specifier: string): boolean {
  return isAbsolute(specifier) || specifier.startsWith(".") || specifier.startsWith("file:");
}

async function resolveSuiteFile(base: string, input: string, label: string): Promise<string> {
  const normalized = input.startsWith("./") ? input.slice(2) : input;
  if (normalized.split("/").some((part) => part.toLowerCase() === ".rolebox")) {
    fail(`${label} must not use the reserved .rolebox namespace`);
  }
  const candidate = resolve(base, normalized);
  const fromBase = relative(base, candidate);
  if (fromBase === ".." || fromBase.startsWith(`..${sep}`) || isAbsolute(fromBase)) {
    fail(`${label} must stay inside the suite directory`);
  }
  return candidate;
}

async function resolveSuiteDirectory(base: string, input: string, label: string): Promise<string> {
  const normalized = input.startsWith("./") ? input.slice(2) : input;
  if (normalized.split("/").some((part) => part.toLowerCase() === ".rolebox")) {
    fail(`${label} must not use the reserved .rolebox namespace`);
  }
  const candidate = resolve(base, normalized);
  const fromBase = relative(base, candidate);
  if (fromBase === ".." || fromBase.startsWith(`..${sep}`) || isAbsolute(fromBase)) {
    fail(`${label} must stay inside the suite directory`);
  }
  let location = base;
  try {
    for (const part of normalized.split("/")) {
      location = join(location, part);
      const info = await lstat(location);
      if (info.isSymbolicLink() || !info.isDirectory()) {
        fail(`${label} must be a directory inside the suite without symlinks`);
      }
    }
    const real = await realpath(location);
    const baseReal = await realpath(base);
    const inside = relative(baseReal, real);
    if (inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside)) {
      fail(`${label} must stay inside the suite directory`);
    }
    return location;
  } catch (error) {
    if (error instanceof BenchmarkSpecError) throw error;
    fail(`${label} must be an existing directory inside the suite`);
  }
}

interface JudgeRoleCandidate {
  id: string;
  reference: string;
  source: BenchmarkJudgeRole["source"];
  directory: string;
}

/** The id a judge reference resolves to: a path reference uses its basename. */
function judgeReferenceId(base: string, reference: string): string {
  const normalized = reference.startsWith("./") ? reference.slice(2) : reference;
  return basename(resolve(base, normalized));
}

function judgeRoleIdList(candidates: ReadonlyMap<string, JudgeRoleCandidate>): string {
  return [...candidates.keys()].sort().join(", ") || "none";
}

/**
 * Candidate judge roles: every declared target role plus every role directory
 * declared by `judge.role`/`judge.roles`. Path references are resolved first so
 * an id reference can only select an already declared role; two different
 * directories claiming one id are a load error, never a silent precedence.
 */
async function resolveJudgeRoleCandidates(
  directory: string,
  targets: ReadonlyArray<{ id: string; directory: string; reference: string }>,
  judge: { role?: string; roles?: string[] } | undefined,
): Promise<{
  defaultRole?: string;
  configured: Set<string>;
  candidates: Map<string, JudgeRoleCandidate>;
}> {
  const candidates = new Map<string, JudgeRoleCandidate>();
  for (const target of targets) {
    candidates.set(target.id, { id: target.id, reference: target.reference, source: "declared", directory: target.directory });
  }
  const authored: Array<{ label: string; reference: string }> = [];
  if (judge?.role !== undefined) authored.push({ label: "judge.role", reference: judge.role });
  for (const [index, reference] of (judge?.roles ?? []).entries()) {
    authored.push({ label: `judge.roles[${index}]`, reference });
  }
  const configured = new Set<string>();
  for (const { label, reference } of authored) {
    if (!reference.includes("/")) continue;
    const resolved = await resolveSuiteDirectory(directory, reference, label);
    const id = basename(resolved);
    if (!isBenchmarkRoleId(id)) fail("Judge role directory must have a valid role identifier");
    const existing = candidates.get(id);
    if (existing) {
      if (resolve(existing.directory) !== resolve(resolved)) {
        fail(`Judge role "${id}" is declared by two different directories`);
      }
      configured.add(id);
      continue;
    }
    candidates.set(id, { id, reference, source: "directory", directory: resolved });
    configured.add(id);
  }
  for (const { reference } of authored) {
    if (reference.includes("/")) continue;
    if (!candidates.has(reference)) {
      fail(`Unknown judge role "${reference}"; valid judge roles: ${judgeRoleIdList(candidates)}`);
    }
  }
  for (const { reference } of authored) configured.add(judgeReferenceId(directory, reference));
  const defaultRole = judge?.role !== undefined ? judgeReferenceId(directory, judge.role) : undefined;
  return { ...(defaultRole !== undefined ? { defaultRole } : {}), configured, candidates };
}

/** Freeze the selected judge roles: model compatibility first, then snapshot. */
async function freezeJudgeRoles(
  candidates: ReadonlyMap<string, JudgeRoleCandidate>,
  selected: ReadonlySet<string>,
  judge: { provider: string; model: string },
): Promise<BenchmarkJudgeRole[]> {
  const roles: BenchmarkJudgeRole[] = [];
  for (const id of [...selected].sort()) {
    const candidate = candidates.get(id)!;
    let config: Record<string, unknown>;
    try {
      config = await readBenchmarkRoleConfig(candidate.directory);
    } catch (error) {
      fail(`Judge role "${id}": ${error instanceof Error ? error.message : "role.yaml could not be read"}`);
    }
    const model = config.model;
    if (typeof model === "string" && model !== judge.model && model !== `${judge.provider}/${judge.model}`) {
      fail(`Judge role "${id}" declares model "${model}" but the judge route is "${judge.provider}/${judge.model}"`);
    }
    let snapshot;
    try {
      snapshot = await snapshotBenchmarkRole(candidate.directory);
    } catch (error) {
      fail(`Judge role "${id}": ${error instanceof Error ? error.message : "the role could not be snapshotted"}`);
    }
    roles.push({
      id,
      reference: candidate.reference,
      source: candidate.source,
      directory: candidate.directory,
      digest: snapshot.digest,
    });
  }
  return roles;
}

interface ResolvedPlugins {
  resolved: BenchmarkHostPlugin[];
  descriptor: Array<{ module: string; sourceDigest?: string; config: unknown }>;
}

async function resolvePlugins(
  plugins: readonly BenchmarkHostPlugin[],
  allowedEnv: ReadonlySet<string>,
  label: string,
  directory: string,
): Promise<ResolvedPlugins> {
  const resolved: BenchmarkHostPlugin[] = [];
  const descriptor: ResolvedPlugins["descriptor"] = [];
  for (const [index, plugin] of plugins.entries()) {
    validateConfig(plugin.config, allowedEnv, `${label}[${index}].config`);
    if (localModule(plugin.module)) {
      let modulePath: string;
      try { modulePath = plugin.module.startsWith("file:") ? fileURLToPath(plugin.module) : resolve(directory, plugin.module); }
      catch { fail("A local plugin has an invalid file URL"); }
      const content = await readBounded(modulePath, 16_777_216, `${label}[${index}] local plugin`);
      const sourceDigest = sha256Hex(content);
      resolved.push({ module: modulePath, config: plugin.config, sourceDigest });
      descriptor.push({ module: `local:${sourceDigest}`, sourceDigest, config: plugin.config });
      continue;
    }
    if (!/^(?:@[A-Za-z0-9._-]+\/)?[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/.test(plugin.module)) {
      fail("Host plugins must name packages or local files");
    }
    resolved.push({ module: plugin.module, config: plugin.config });
    descriptor.push({ module: plugin.module, config: plugin.config });
  }
  return { resolved, descriptor };
}

function validateEnvironmentNames(names: readonly string[], label: string): void {
  if (new Set(names).size !== names.length) fail(`${label} must not contain duplicate names`);
  if (names.some((name) => reservedEnvironment.test(name))) fail(`${label} must not override execution isolation variables`);
}

function caseDigestPart(item: BenchmarkCase, workspaces: Record<string, BenchmarkWorkspaceInput>): unknown {
  const workspace = workspaces[item.id];
  return {
    id: item.id,
    prompt: item.prompt,
    turns: item.turns ?? [],
    stopWhen: item.stopWhen ?? null,
    assertions: item.assertions.map((assertion) => assertion.kind === "regex"
      ? { ...assertion, flags: assertion.flags ?? "" }
      : assertion),
    workspace: workspace
      ? { fixture: workspace.fixture.digest, ...(workspace.checks ? { checks: workspace.checks.digest } : {}) }
      : null,
    ...(item.interaction ? { interaction: item.interaction.script } : {}),
  };
}

/**
 * Resolve and freeze the optional simulator role.
 *
 * A reference containing `/` is a suite-relative role directory with the same
 * rules as `target.role`; any other reference must be a role id already declared
 * by `judge.role`/`judge.roles`. The target role and its teammates may never act
 * as the simulated user, so they are excluded from the candidate set: the
 * simulated user must be independent of the role under test. Its contents enter
 * the suite digest only as an id, so a role revision is identified by its own
 * digest (like judge roles).
 */
async function freezeSimulatorRole(
  directory: string,
  candidates: ReadonlyMap<string, JudgeRoleCandidate>,
  targetRoles: ReadonlyArray<{ id: string; directory: string }>,
  reference: string,
  route: { provider: string; model: string },
): Promise<BenchmarkSimulatorRole> {
  const forbiddenIds = new Set(targetRoles.map((role) => role.id));
  const forbiddenDirectories = new Set(targetRoles.map((role) => resolve(role.directory)));
  const allowedIds = [...candidates.keys()].filter((id) => !forbiddenIds.has(id)).sort().join(", ") || "none";
  let candidate: { id: string; reference: string; source: BenchmarkSimulatorRole["source"]; directory: string };
  if (reference.includes("/")) {
    const resolved = await resolveSuiteDirectory(directory, reference, "interaction.simulator.role");
    const id = basename(resolved);
    if (!isBenchmarkRoleId(id)) fail("Simulator role directory must have a valid role identifier");
    if (forbiddenDirectories.has(resolve(resolved))) {
      fail(`The simulated user role must be independent: "${reference}" is the target role or one of its teammates.`);
    }
    const clash = candidates.get(id);
    if (clash && resolve(clash.directory) !== resolve(resolved)) {
      fail(`Simulator role "${id}" is declared by two different directories`);
    }
    candidate = { id, reference, source: "directory", directory: resolved };
  } else {
    if (forbiddenIds.has(reference)) {
      fail(`The simulated user role must be independent: "${reference}" is the target role or one of its teammates.`);
    }
    const found = candidates.get(reference);
    if (found === undefined) {
      fail(`Unknown simulator role "${reference}"; valid simulator roles: ${allowedIds}`);
    }
    candidate = { id: found.id, reference: found.reference, source: "declared", directory: found.directory };
  }
  let config: Record<string, unknown>;
  try {
    config = await readBenchmarkRoleConfig(candidate.directory);
  } catch (error) {
    fail(`Simulator role "${candidate.id}": ${error instanceof Error ? error.message : "role.yaml could not be read"}`);
  }
  const model = config.model;
  if (typeof model === "string" && model !== route.model && model !== `${route.provider}/${route.model}`) {
    fail(`Simulator role "${candidate.id}" declares model "${model}" but the simulator route is "${route.provider}/${route.model}"`);
  }
  let snapshot;
  try {
    snapshot = await snapshotBenchmarkRole(candidate.directory);
  } catch (error) {
    fail(`Simulator role "${candidate.id}": ${error instanceof Error ? error.message : "the role could not be snapshotted"}`);
  }
  return {
    id: candidate.id,
    reference: candidate.reference,
    source: candidate.source,
    directory: candidate.directory,
    digest: snapshot.digest,
  };
}

/** Load, validate and freeze a suite (v1 suites are upgraded in memory). */
export async function loadBenchmarkSuite(path: string): Promise<LoadedBenchmarkSuite> {
  const inputPath = resolve(path);
  let suitePath: string;
  try { suitePath = (await stat(inputPath)).isDirectory() ? join(inputPath, "suite.yaml") : inputPath; }
  catch { fail("Benchmark suite does not exist"); }
  const directory = dirname(suitePath);
  const source = await readBounded(suitePath, 262_144, "Suite configuration");
  let raw: unknown;
  try { raw = load(source, { schema: JSON_SCHEMA }); }
  catch { fail("Suite configuration is not valid YAML"); }
  if (!isPlainObject(raw)) fail("Suite configuration must be a mapping");
  let upgradedFromV1 = false;
  if (raw.schemaVersion === 1) {
    upgradedFromV1 = true;
    const target = isPlainObject(raw.target) ? { ...raw.target, teammates: [] } : raw.target;
    raw = { ...raw, schemaVersion: 2, target };
  }
  const suite: BenchmarkSuite = parse(suiteSchema, raw, "Suite configuration");
  validateEnvironmentNames(suite.host.env, "host.env");
  if (suite.interaction?.responder === "script") {
    if (suite.interaction.script === undefined) fail("interaction.responder=script requires interaction.script");
    if (suite.interaction.simulator !== undefined) fail("interaction.responder=script must not configure interaction.simulator");
    try { validateInteractionScript(suite.interaction.script); }
    catch (error) { fail(interactionMessage(error)); }
  } else if (suite.interaction !== undefined) {
    const simulator = suite.interaction.simulator;
    if (simulator === undefined) fail("interaction.responder=simulator requires interaction.simulator");
    if (suite.interaction.script !== undefined) fail("interaction.responder=simulator must not configure interaction.script");
    validateEnvironmentNames(simulator.env, "interaction.simulator.env");
    if (simulator.timeoutMs > Math.floor(suite.run.timeoutMs / 2)) {
      fail("interaction.simulator.timeoutMs must not exceed half of run.timeoutMs, so an independent answer cannot consume the target's execution budget");
    }
  }

  // The module root is resolved before preset declarations: the declaration
  // YAML dialect and the runtime module check both anchor to it.
  let moduleRootDigest: string | null = null;
  if (suite.host.moduleRoot) {
    suite.host.moduleRoot = resolve(directory, suite.host.moduleRoot);
    try { if (!(await stat(suite.host.moduleRoot)).isDirectory()) fail("host.moduleRoot must be a directory"); }
    catch { fail("host.moduleRoot must be an existing directory"); }
    try { moduleRootDigest = sha256Hex(await readBounded(join(suite.host.moduleRoot, "package.json"), 1_048_576, "Host package manifest")); }
    catch { moduleRootDigest = "explicit-module-root"; }
  }

  // Preset declarations are frozen before the dataset so an assertion may
  // reference any declared id. A suite without presets loads no dsh package.
  const presets = await loadBenchmarkPresets(suite.presets, {
    suiteDirectory: directory,
    ...(suite.host.moduleRoot !== undefined ? { moduleRoot: suite.host.moduleRoot } : {}),
  });
  const presetIds = new Set(presets.map((preset) => preset.id));
  const requirePreset = (id: string, label: string): void => {
    if (presetIds.has(id)) return;
    fail(`${label} references unknown agent preset "${id}"; available agent presets: ${[...presetIds].sort().join(", ") || "none"}`);
  };
  if (suite.target.preset !== undefined && suite.presets === undefined) {
    fail("Suite configuration selects an agent preset but declares no presets block");
  }
  if (suite.target.preset !== undefined) requirePreset(suite.target.preset, "target.preset");
  if ((suite.judge?.preset !== undefined || (suite.judge?.presets?.length ?? 0) > 0) && suite.presets === undefined) {
    fail("Suite configuration selects an agent preset but declares no presets block");
  }
  if (suite.judge?.preset !== undefined) requirePreset(suite.judge.preset, "judge.preset");
  for (const [index, id] of (suite.judge?.presets ?? []).entries()) requirePreset(id, `judge.presets[${index}]`);

  // Resolve the primary and teammate roles: existing directories inside the
  // suite tree, no symlink escapes, unique ids, matching teammate models.
  const primaryDirectory = await resolveSuiteDirectory(directory, suite.target.role, "target.role");
  const teammateDirectories: string[] = [];
  for (const [index, teammate] of suite.target.teammates.entries()) {
    teammateDirectories.push(await resolveSuiteDirectory(directory, teammate, `target.teammates[${index}]`));
  }
  const roleDirectories = [primaryDirectory, ...teammateDirectories];
  const roleIds = roleDirectories.map((roleDirectory) => roleDirectory.split(sep).pop()!);
  const primaryRoleId = roleIds[0]!;
  const declaredRoles = roleDirectories.map((roleDirectory, index) => ({
    id: roleIds[index]!,
    directory: roleDirectory,
    reference: index === 0 ? suite.target.role : suite.target.teammates[index - 1]!,
  }));
  for (const [index, roleId] of roleIds.entries()) {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(roleId) || roleId.includes("--")) {
      fail(`Role directory ${index === 0 ? "target.role" : `target.teammates[${index - 1}]`} must have a valid role identifier`);
    }
  }
  if (new Set(roleIds).size !== roleIds.length) fail("Role ids must be unique across the primary and teammates");
  const expectedRoute = `${suite.target.provider}/${suite.target.model}`;
  for (const [index, roleDirectory] of roleDirectories.entries()) {
    await readBounded(join(roleDirectory, "role.yaml"), 1_048_576, index === 0 ? "Target role.yaml" : `Teammate role.yaml (${roleIds[index]})`);
    if (index === 0) continue;
    let config: Record<string, unknown>;
    try { config = await readBenchmarkRoleConfig(roleDirectory); }
    catch (error) {
      if (error instanceof BenchmarkSpecError) throw error;
      fail(`Teammate role (${roleIds[index]}) role.yaml could not be read`);
    }
    const model = config.model;
    if (typeof model !== "string" || (model !== expectedRoute && model !== suite.target.model)) {
      fail(`Teammate role ${roleIds[index]} must declare model "${expectedRoute}" or "${suite.target.model}"`);
    }
  }

  // Resolve the host plugins and the effective judge configuration before the
  // dataset so `llm_judge` assertions can require a real judge.
  const hostPlugins = await resolvePlugins(suite.host.plugins, new Set(suite.host.env), "host.plugins", directory);
  // The worker request carries this normalized list: local modules must be
  // absolute paths with a source digest so the child can resolve, verify and
  // re-verify them. Digests above are computed from the authored descriptors.
  suite.host.plugins = hostPlugins.resolved;
  let judge: BenchmarkJudgeConfig | undefined;
  if (suite.judge) {
    const explicitEnv = suite.judge.env;
    validateEnvironmentNames(explicitEnv, "judge.env");
    const judgeEnv = explicitEnv.length > 0 ? explicitEnv : suite.host.env;
    const judgePlugins = suite.judge.plugins.length > 0
      ? await resolvePlugins(suite.judge.plugins, new Set(judgeEnv), "judge.plugins", directory)
      : {
        resolved: hostPlugins.resolved.map((plugin) => ({ ...plugin, config: { ...plugin.config } })),
        descriptor: hostPlugins.descriptor,
      };
    if (judgePlugins.resolved.length === 0) fail("judge requires provider plugins");
    if (suite.judge.plugins.length === 0) {
      for (const [index, plugin] of judgePlugins.resolved.entries()) {
        validateConfig(plugin.config, new Set(judgeEnv), `judge.plugins[${index}].config`);
      }
    }
    judge = {
      provider: suite.judge.provider,
      model: suite.judge.model,
      plugins: judgePlugins.resolved,
      env: judgeEnv,
      timeoutMs: suite.judge.timeoutMs,
      roles: [],
    };
  }
  // Candidate judge roles always include the declared target roles, so an
  // assertion (or grader sample) can select one without a duplicate directory.
  const judgeRoleResolution = await resolveJudgeRoleCandidates(directory, declaredRoles, suite.judge);

  const assertionJudgeRoles = new Set<string>();
  const assertionJudgePresets = new Set<string>();
  const dataset = await readBounded(await resolveSuiteFile(directory, suite.dataset, "dataset"), 16_777_216, "Case dataset");
  const cases: BenchmarkCase[] = [];
  const workspaces: Record<string, BenchmarkWorkspaceInput> = Object.create(null);
  const snapshots = new Map<string, BenchmarkFileSnapshot>();
  let workspaceBytes = 0;
  let workspaceFiles = 0;
  let workspaceRoot: string;
  try { workspaceRoot = await realpath(directory); }
  catch { fail("Benchmark suite directory could not be read"); }
  async function workspaceSnapshot(path: string): Promise<BenchmarkFileSnapshot> {
    path = path.startsWith("./") ? path.slice(2) : path;
    const cached = snapshots.get(path);
    if (cached) return cached;
    let location = workspaceRoot;
    try {
      for (const part of path.split("/")) {
        location = join(location, part);
        const info = await lstat(location);
        if (info.isSymbolicLink() || !info.isDirectory()) fail("Workspace sources must be directories inside the suite without symlinks");
      }
      const snapshot = await snapshotBenchmarkFiles(location);
      const handle = await opendir(location);
      for await (const entry of handle) {
        if (entry.name.toLowerCase() === ".rolebox") fail("Workspace sources must not contain reserved .rolebox runtime state");
      }
      snapshots.set(path, snapshot);
      return snapshot;
    } catch (error) {
      if (error instanceof BenchmarkSpecError) throw error;
      if (error instanceof Error && error.message.startsWith("Benchmark workspace")) fail(error.message);
      fail("Workspace source could not be read");
    }
  }
  function accountWorkspace(item: BenchmarkWorkspaceInput): void {
    for (const snapshot of [item.fixture, ...(item.checks ? [item.checks] : [])]) {
      workspaceFiles += snapshot.files.length;
      for (const file of snapshot.files) workspaceBytes += Buffer.byteLength(file.content, "base64");
    }
    if (workspaceBytes > 67_108_864) fail("Workspace sources exceed the 64 MiB suite budget across all references");
    if (workspaceFiles > 50_000) fail("Workspace sources exceed the 50000-file suite budget across all references");
  }
  const ids = new Set<string>();
  for (const [index, line] of dataset.split(/\r?\n/).entries()) {
    if (!line.trim()) continue;
    if (line.length > 4_194_304) fail(`Case line ${index + 1} exceeds the line length limit`);
    let value: unknown;
    try { value = JSON.parse(line); }
    catch { fail(`Case line ${index + 1} is not valid JSON`); }
    const item = parse(caseSchema, value, `Case line ${index + 1}`);
    if (ids.has(item.id)) fail(`Case line ${index + 1} has a duplicate ID`);
    if (item.turns && item.turns.length > 19) fail(`Case line ${index + 1} exceeds the turns limit`);
    if (item.stopWhen?.regex !== undefined) {
      try { new RegExp(item.stopWhen.regex); }
      catch { fail(`Case line ${index + 1} has an invalid stopWhen regex`); }
    }
    let judgeAssertions = 0;
    for (const assertion of item.assertions) {
      const needsWorkspace = assertion.kind.startsWith("file_") || assertion.kind === "command";
      if (needsWorkspace && !item.workspace) {
        fail(`Case line ${index + 1} requires a workspace for file and command assertions`);
      }
      if (assertion.kind === "command" && assertion.argv.some(arg => arg.includes("{checks}")) && !item.workspace?.checks) {
        fail(`Case line ${index + 1} requires workspace.checks for the checks placeholder`);
      }
      if (assertion.kind === "regex") {
        try { new RegExp(assertion.pattern, assertion.flags ?? ""); }
        catch { fail(`Case line ${index + 1} has an invalid regex assertion`); }
        if (new Set(assertion.flags ?? "").size !== (assertion.flags ?? "").length) {
          fail(`Case line ${index + 1} has duplicate regex flags`);
        }
      }
      if (assertion.kind === "json_schema") {
        try { assertJsonSchemaDocument(assertion.schema); }
        catch (error) {
          fail(`Case line ${index + 1} has an invalid JSON schema: ${error instanceof Error ? error.message : "unsupported schema"}`);
        }
      }
      if (assertion.kind === "observed") {
        try { parseObservedSelector(assertion.selector); }
        catch { fail(`Case line ${index + 1} has an invalid observed selector`); }
      }
      if (assertion.kind === "llm_judge") {
        judgeAssertions++;
        if (judgeAssertions > 4) fail(`Case line ${index + 1} exceeds the llm_judge assertion limit`);
        if (!judge) fail(`Case line ${index + 1} requires an effective judge configuration`);
        if (assertion.role !== undefined) {
          if (!judgeRoleResolution.candidates.has(assertion.role)) {
            fail(`Case line ${index + 1} references unknown judge role "${assertion.role}"; valid judge roles: ${judgeRoleIdList(judgeRoleResolution.candidates)}`);
          }
          assertionJudgeRoles.add(assertion.role);
        }
        if (assertion.preset !== undefined) {
          if (suite.presets === undefined) fail("Suite configuration selects an agent preset but declares no presets block");
          requirePreset(assertion.preset, `Case line ${index + 1}`);
          assertionJudgePresets.add(assertion.preset);
        }
      }
    }
    if (item.interaction !== undefined) {
      if (suite.interaction === undefined) {
        fail(`Case line ${index + 1} declares interaction but the suite configures none`);
      }
      if (suite.interaction.responder === "simulator") {
        fail(`Case line ${index + 1} must not declare interaction for a simulator responder; a case override replaces a script only`);
      }
      try { validateInteractionScript(item.interaction.script); }
      catch (error) { fail(`Case line ${index + 1}: ${interactionMessage(error)}`); }
    }
    if (item.workspace) {
      const workspace: BenchmarkWorkspaceInput = {
        fixture: await workspaceSnapshot(item.workspace.fixture),
        ...(item.workspace.checks ? { checks: await workspaceSnapshot(item.workspace.checks) } : {}),
      };
      accountWorkspace(workspace);
      workspaces[item.id] = workspace;
    }
    ids.add(item.id);
    cases.push(item);
    if (cases.length > 1_000) fail("Case dataset exceeds the 1000-case limit");
  }
  if (!cases.length) fail("Case dataset must contain at least one case");

  // Freeze the interaction condition. The default script and every case override
  // were validated above; the simulator route, role and preset are resolved and
  // digested here, before any run record can exist.
  let interaction: BenchmarkInteractionConfig | undefined;
  let simulatorPreset: BenchmarkPreset | undefined;
  if (suite.interaction !== undefined) {
    if (suite.interaction.responder === "script") {
      const script = suite.interaction.script!;
      const overrides = cases
        .filter((item) => item.interaction !== undefined)
        .map((item) => ({ id: item.id, script: item.interaction!.script }));
      interaction = { responder: "script", script, scriptDigest: interactionScriptDigest(script, overrides) };
    } else {
      const simulator = suite.interaction.simulator!;
      const simulatorEnv = simulator.env.length > 0 ? simulator.env : suite.host.env;
      const simulatorPlugins = simulator.plugins.length > 0
        ? await resolvePlugins(simulator.plugins, new Set(simulatorEnv), "interaction.simulator.plugins", directory)
        : {
          resolved: hostPlugins.resolved.map((plugin) => ({ ...plugin, config: { ...plugin.config } })),
          descriptor: hostPlugins.descriptor,
        };
      if (simulatorPlugins.resolved.length === 0) fail("interaction.simulator requires provider plugins");
      if (simulator.plugins.length === 0) {
        for (const [index, plugin] of simulatorPlugins.resolved.entries()) {
          validateConfig(plugin.config, new Set(simulatorEnv), `interaction.simulator.plugins[${index}].config`);
        }
      }
      const role = simulator.role === undefined
        ? undefined
        : await freezeSimulatorRole(directory, judgeRoleResolution.candidates, declaredRoles, simulator.role, {
          provider: simulator.provider,
          model: simulator.model,
        });
      if (simulator.preset !== undefined) {
        if (suite.presets === undefined) fail("Suite configuration selects an agent preset but declares no presets block");
        requirePreset(simulator.preset, "interaction.simulator.preset");
      }
      simulatorPreset = simulator.preset === undefined
        ? undefined
        : presets.find((candidate) => candidate.id === simulator.preset);
      interaction = {
        responder: "simulator",
        simulator: {
          provider: simulator.provider,
          model: simulator.model,
          plugins: simulatorPlugins.resolved,
          env: simulatorEnv,
          timeoutMs: simulator.timeoutMs,
          ...(role !== undefined ? { role } : {}),
          ...(simulatorPreset !== undefined ? { preset: presetRef(simulatorPreset) } : {}),
        },
      };
    }
  }

  // Freeze the selected judge roles: the configured set plus every role named
  // by a case assertion. Role contents are identified by their own digests, so
  // only ids enter the suite digest.
  let judgeRoles: BenchmarkJudgeRole[] = [];
  if (judge) {
    const selected = new Set(judgeRoleResolution.configured);
    for (const id of assertionJudgeRoles) selected.add(id);
    if (selected.size > 16) fail("Judge roles exceed the 16-role limit");
    judgeRoles = await freezeJudgeRoles(judgeRoleResolution.candidates, selected, judge);
    judge = {
      ...judge,
      ...(judgeRoleResolution.defaultRole !== undefined ? { role: judgeRoleResolution.defaultRole } : {}),
      roles: judgeRoles,
    };
  }

  let graders: LoadedBenchmarkGraders | undefined;
  const graderAssertionPresets = new Set<string>();
  if (suite.graders !== undefined) {
    const gradersPath = await resolveSuiteFile(directory, suite.graders, "graders");
    const gradersSource = await readBounded(gradersPath, 8_388_608, "Grader self-tests");
    const graderWorkspaces: Record<string, BenchmarkWorkspaceInput> = Object.create(null);
    const tests: BenchmarkGraderTest[] = [];
    const testIds = new Set<string>();
    for (const [index, line] of gradersSource.split(/\r?\n/).entries()) {
      if (!line.trim()) continue;
      let value: unknown;
      try { value = JSON.parse(line); }
      catch { fail(`Grader line ${index + 1} is not valid JSON`); }
      const test = parse(graderTestSchema, value, `Grader line ${index + 1}`);
      if (testIds.has(test.id)) fail(`Grader line ${index + 1} has a duplicate ID`);
      testIds.add(test.id);
      if (test.assertion.kind === "regex") {
        try { new RegExp(test.assertion.pattern, test.assertion.flags ?? ""); }
        catch { fail(`Grader line ${index + 1} has an invalid regex assertion`); }
      }
      if (test.assertion.kind === "json_schema") {
        try { assertJsonSchemaDocument(test.assertion.schema); }
        catch (error) {
          fail(`Grader line ${index + 1} has an invalid JSON schema: ${error instanceof Error ? error.message : "unsupported schema"}`);
        }
      }
      if (test.assertion.kind === "observed") {
        try { parseObservedSelector(test.assertion.selector); }
        catch { fail(`Grader line ${index + 1} has an invalid observed selector`); }
      }
      const needsWorkspace = test.assertion.kind.startsWith("file_") || test.assertion.kind === "command";
      if (needsWorkspace && !test.input.workspace) {
        fail(`Grader line ${index + 1} requires input.workspace for file and command assertions`);
      }
      if (test.assertion.kind === "command" && test.assertion.argv.some(arg => arg.includes("{checks}")) && !test.input.workspace?.checks) {
        fail(`Grader line ${index + 1} requires input.workspace.checks for the checks placeholder`);
      }
      const judgeSample = test.expect.judge;
      if (test.assertion.kind === "llm_judge" && judgeSample === undefined) {
        fail(`Grader line ${index + 1} requires expect.judge for an llm_judge assertion`);
      }
      if (test.assertion.kind !== "llm_judge" && judgeSample !== undefined) {
        fail(`Grader line ${index + 1} must not declare expect.judge for a deterministic assertion`);
      }
      if (test.assertion.kind === "llm_judge" && test.assertion.role !== undefined
        && !judgeRoleResolution.candidates.has(test.assertion.role)) {
        fail(`Grader line ${index + 1} references unknown judge role "${test.assertion.role}"; valid judge roles: ${judgeRoleIdList(judgeRoleResolution.candidates)}`);
      }
      if (judgeSample !== undefined && !("kind" in judgeSample)) {
        const expectedRole = judgeSample.role;
        const resolvedRole = test.assertion.kind === "llm_judge" ? test.assertion.role ?? judge?.role : undefined;
        if (expectedRole !== undefined) {
          if (!judgeRoleResolution.candidates.has(expectedRole)) {
            fail(`Grader line ${index + 1} references unknown judge role "${expectedRole}"; valid judge roles: ${judgeRoleIdList(judgeRoleResolution.candidates)}`);
          }
          if (resolvedRole === undefined) {
            fail(`Grader line ${index + 1} expects a judge role but the suite configures none`);
          }
          if (resolvedRole !== expectedRole) {
            fail(`Grader line ${index + 1} expects judge role "${expectedRole}" but the suite resolves "${resolvedRole}"`);
          }
        }
        if (judgeSample.activatedRole !== undefined) {
          if (expectedRole === undefined) {
            fail(`Grader line ${index + 1} requires expect.judge.role when it declares activatedRole`);
          }
          if (judgeSample.activatedRole !== null && !judgeRoleResolution.candidates.has(judgeSample.activatedRole)) {
            fail(`Grader line ${index + 1} references unknown judge role "${judgeSample.activatedRole}"; valid judge roles: ${judgeRoleIdList(judgeRoleResolution.candidates)}`);
          }
        }
      }
      if (test.assertion.kind === "llm_judge" && test.assertion.preset !== undefined) {
        if (suite.presets === undefined) fail("Suite configuration selects an agent preset but declares no presets block");
        requirePreset(test.assertion.preset, `Grader line ${index + 1}`);
        graderAssertionPresets.add(test.assertion.preset);
      }
      if (judgeSample !== undefined && !("kind" in judgeSample)) {
        const expectedPreset = judgeSample.preset;
        const resolvedPreset = test.assertion.kind === "llm_judge" ? test.assertion.preset ?? suite.judge?.preset : undefined;
        if (expectedPreset !== undefined) {
          requirePreset(expectedPreset, `Grader line ${index + 1}`);
          if (resolvedPreset === undefined) {
            fail(`Grader line ${index + 1} expects a judge preset but the suite configures none`);
          }
          if (resolvedPreset !== expectedPreset) {
            fail(`Grader line ${index + 1} expects judge preset "${expectedPreset}" but the suite resolves "${resolvedPreset}"`);
          }
          graderAssertionPresets.add(expectedPreset);
        }
        if (judgeSample.activatedPreset !== undefined) {
          if (expectedPreset === undefined) {
            fail(`Grader line ${index + 1} requires expect.judge.preset when it declares activatedPreset`);
          }
          if (judgeSample.activatedPreset !== null) requirePreset(judgeSample.activatedPreset, `Grader line ${index + 1}`);
        }
      }
      if (test.input.workspace) {
        const workspace: BenchmarkWorkspaceInput = {
          fixture: await workspaceSnapshot(test.input.workspace.fixture),
          ...(test.input.workspace.checks ? { checks: await workspaceSnapshot(test.input.workspace.checks) } : {}),
        };
        accountWorkspace(workspace);
        graderWorkspaces[test.id] = workspace;
      }
      tests.push(test);
      if (tests.length > 256) fail("Grader self-tests exceed the 256-test limit");
    }
    graders = { tests, workspaces: graderWorkspaces, digest: sha256Hex(gradersSource) };
  }

  // Resolve the preset selection once: the target preset, the judge default and
  // every judge preset named by an assertion or a grader sample. Only selected
  // presets enter the suite digest, get materialized and are re-verified.
  const presetSelection: BenchmarkPresetSelection = resolveBenchmarkPresetSelection(presets, {
    ...(suite.target.preset !== undefined ? { target: suite.target.preset } : {}),
    ...(suite.judge
      ? {
        judge: {
          ...(suite.judge.preset !== undefined ? { preset: suite.judge.preset } : {}),
          ...(suite.judge.presets !== undefined ? { presets: suite.judge.presets } : {}),
        },
      }
      : {}),
    assertionPresets: [...assertionJudgePresets, ...graderAssertionPresets].sort(),
    ...(suite.interaction?.simulator?.preset !== undefined ? { simulator: suite.interaction.simulator.preset } : {}),
    configured: suite.presets !== undefined,
  });
  const judgePresets = presetSelection.judge.selected.flatMap((id) => {
    const preset = presets.find((candidate) => candidate.id === id);
    return preset ? [preset] : [];
  });
  if (judge && judgePresets.length > 0) {
    judge = {
      ...judge,
      ...(presetSelection.judge.default !== undefined ? { preset: presetSelection.judge.default } : {}),
      presets: judgePresets.map(presetRef),
    };
  }
  const targetPreset = suite.target.preset !== undefined
    ? presets.find((preset) => preset.id === suite.target.preset)
    : undefined;
  // A selected preset that mounts the ask tool without an interaction condition
  // keeps loading: the tool row never activates because its `userQuestions`
  // injection is unsatisfied, which is the documented no-answerer semantic. The
  // warning is derived, non-fatal and deliberately outside the suite digest; a
  // simulator preset cannot exist without interaction, so it is not consulted.
  const selectedPresetIds = new Set<string>([
    ...(presetSelection.target !== undefined ? [presetSelection.target] : []),
    ...presetSelection.judge.selected,
  ]);
  const presetsMountingAskToolWithoutResponder = interaction !== undefined
    ? []
    : presets
      .filter((preset) => selectedPresetIds.has(preset.id) && preset.requiredModules.includes(BENCHMARK_ASK_USER_MODULE))
      .map((preset) => preset.id)
      .sort();

  const suiteDigest = sha256Hex(canonicalJson({
    schemaVersion: suite.schemaVersion,
    id: suite.id,
    target: {
      host: suite.target.host,
      provider: suite.target.provider,
      model: suite.target.model,
      teammateIds: roleIds.slice(1).sort(),
      ...(targetPreset ? { preset: presetDigestRef(targetPreset) } : {}),
    },
    host: { moduleRootDigest, plugins: hostPlugins.descriptor, env: [...suite.host.env].sort() },
    judge: judge
      ? {
        provider: judge.provider,
        model: judge.model,
        plugins: suite.judge!.plugins.length > 0
          ? judge.plugins.map((plugin) => ({
            module: plugin.sourceDigest ? `local:${plugin.sourceDigest}` : plugin.module,
            ...(plugin.sourceDigest ? { sourceDigest: plugin.sourceDigest } : {}),
            config: plugin.config,
          }))
          : hostPlugins.descriptor,
        env: [...judge.env].sort(),
        timeoutMs: judge.timeoutMs,
        ...(judge.roles.length > 0
          ? { role: judge.role ?? null, roleIds: judge.roles.map((role) => role.id) }
          : {}),
        ...(judgePresets.length > 0
          ? {
            preset: presetSelection.judge.default ?? null,
            presets: judgePresets.map(presetDigestRef),
          }
          : {}),
      }
      : null,
    ...(interaction !== undefined ? {
      interaction: {
        responder: interaction.responder,
        script: interaction.script ?? null,
        simulator: interaction.simulator === undefined
          ? null
          : {
            provider: interaction.simulator.provider,
            model: interaction.simulator.model,
            plugins: suite.interaction!.simulator!.plugins.length > 0
              ? interaction.simulator.plugins.map((plugin) => ({
                module: plugin.sourceDigest ? `local:${plugin.sourceDigest}` : plugin.module,
                ...(plugin.sourceDigest ? { sourceDigest: plugin.sourceDigest } : {}),
                config: plugin.config,
              }))
              : hostPlugins.descriptor,
            env: [...interaction.simulator.env].sort(),
            timeoutMs: interaction.simulator.timeoutMs,
            roleId: interaction.simulator.role?.id ?? null,
            preset: simulatorPreset === undefined ? null : presetDigestRef(simulatorPreset),
          },
      },
    } : {}),
    cases: cases.map((item) => caseDigestPart(item, workspaces)),
    run: suite.run,
  }));
  return {
    suite,
    directory,
    roleDirectory: primaryDirectory,
    roleDirectories,
    primaryRoleId,
    cases,
    digest: suiteDigest,
    upgradedFromV1,
    ...(Object.keys(workspaces).length ? { workspaces } : {}),
    ...(graders ? { graders } : {}),
    ...(judge ? { judge } : {}),
    presets,
    presetSelection,
    ...(presetsMountingAskToolWithoutResponder.length > 0 ? { presetsMountingAskToolWithoutResponder } : {}),
    ...(interaction !== undefined ? { interaction } : {}),
  };
}
