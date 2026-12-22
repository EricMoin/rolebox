/**
 * Minimal cordis DSH host bootstrap shared by benchmark trial workers and the
 * LLM judge worker.
 *
 * The runtime resolution, fixed core package list, session-persistence mount
 * and plugin loading live here so both children boot byte-for-byte the same
 * host. The benchmark-specific activation/episode/settlement logic stays in
 * `dsh.ts`.
 */

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { BenchmarkHostPlugin } from "../types.ts";

export const corePackages = [
  "cordis", "dsh-session-store", "dsh-session-data-persisted", "dsh-agent", "dsh-llm", "dsh-system-prompt",
  "dsh-tools", "dsh-tool-registry-native", "dsh-subagent", "dsh-agent-loop", "dsh-skill", "dsh-tool-skill", "dsh-subagent-spawn",
  "dsh-fs-local", "dsh-working-directory", "dsh-session-projection", "dsh-session-persistence-jsonl",
] as const;

export interface DshRuntime {
  anchor: string;
  modules: Record<(typeof corePackages)[number], string>;
  version: string;
  capabilities: {
    /** The runtime declares the `agent/inbox/claimed` event. */
    inboxClaimed: boolean;
  };
  workspaceModules?: { policy: string; tools: string };
}

export class DshRuntimeError extends Error {}

export function resolveDshRuntime(moduleRoot?: string, workspaceTools = false): DshRuntime {
  try {
    const base = moduleRoot ? createRequire(join(resolve(moduleRoot), "package.json")) : createRequire(import.meta.url);
    const anchor = base.resolve("@deepseek-ai/dsh-agent-loop");
    const hostRequire = createRequire(anchor);
    const modules = Object.fromEntries(corePackages.map(name => {
      if (name === "dsh-subagent-spawn") {
        try { return [name, hostRequire.resolve("@deepseek-ai/dsh-subagent-spawn-in-process")]; }
        catch { return [name, hostRequire.resolve("@deepseek-ai/dsh-subagent-spawn")]; }
      }
      return [name, hostRequire.resolve(`@deepseek-ai/${name}`)];
    })) as DshRuntime["modules"];
    const packageInfo = JSON.parse(readFileSync(join(dirname(anchor), "../package.json"), "utf8")) as { version?: string };
    const version = packageInfo.version;
    if (!version || !/^\d+\.\d+\.\d+/.test(version)) throw new DshRuntimeError("The dsh runtime does not declare a valid version.");
    for (const name of corePackages.filter(name => name !== "cordis")) {
      const manifest = JSON.parse(readFileSync(join(dirname(modules[name]), "../package.json"), "utf8")) as { version?: string };
      if (manifest.version !== version) throw new DshRuntimeError("The resolved dsh packages mix incompatible release versions; configure one complete runtime.");
    }
    const declarations = readFileSync(join(dirname(modules["dsh-subagent"]), "types/index.d.ts"), "utf8");
    if (!/\bstartActivation\s*\(/.test(declarations)) {
      throw new DshRuntimeError("The dsh runtime lacks the required subagent activation API; update the complete runtime.");
    }
    // The claim event is the only deterministic way to attribute a driven turn.
    // Read the declaration instead of assuming the pinned release: a minimal or
    // older runtime keeps the weaker turn/start fallback.
    let inboxClaimed = false;
    try {
      inboxClaimed = /'agent\/inbox\/claimed'/.test(
        readFileSync(join(dirname(modules["dsh-agent"]), "types/runtime-types.d.ts"), "utf8"),
      );
    } catch { /* older runtimes keep the weaker fallback */ }
    const capabilities = { inboxClaimed };
    let workspaceModules: DshRuntime["workspaceModules"];
    if (workspaceTools) {
      workspaceModules = { policy: hostRequire.resolve("@deepseek-ai/dsh-fs-observation-policy"), tools: hostRequire.resolve("@deepseek-ai/dsh-tool-fs") };
      for (const module of Object.values(workspaceModules)) {
        const manifest = JSON.parse(readFileSync(join(dirname(module), "../package.json"), "utf8")) as { version?: string };
        if (manifest.version !== version) throw new DshRuntimeError("Workspace tools must use the same dsh release as the runtime.");
      }
    }
    return { anchor, modules, version, capabilities, ...(workspaceModules ? { workspaceModules } : {}) };
  } catch (error) {
    if (error instanceof DshRuntimeError) throw error;
    throw new DshRuntimeError("A complete compatible dsh runtime could not be resolved; configure host.moduleRoot.");
  }
}

export function doctorDshRuntime(moduleRoot?: string, workspaceTools = false): { available: boolean; version?: string; diagnostic?: string } {
  try {
    return { available: true, version: resolveDshRuntime(moduleRoot, workspaceTools).version };
  } catch (error) {
    return { available: false, diagnostic: error instanceof DshRuntimeError ? error.message : "DSH runtime inspection failed." };
  }
}

/** Packages the minimal host mounts only when a suite configures interaction. */
export const interactionRuntimePackages = [
  "@deepseek-ai/dsh-user-questions",
  "@deepseek-ai/dsh-tool-ask-user",
] as const;

export interface InteractionRuntime {
  /** Resolved package entry points: the service first, then the tool. */
  modules: { userQuestions: string; askUser: string };
  version: string;
}

/**
 * Resolve the interaction packages from the configured runtime anchor and
 * require them to be the runtime's own release.
 *
 * They are deliberately not part of `corePackages`: a suite without interaction
 * must keep working on a runtime that does not ship them, and joining the core
 * list would make every benchmark require the two extra packages.
 */
export function resolveInteractionRuntime(moduleRoot?: string): InteractionRuntime {
  const runtime = resolveDshRuntime(moduleRoot);
  return {
    modules: interactionModulesFor(runtime, createRequire(runtime.anchor)),
    version: runtime.version,
  };
}

/**
 * Resolve both package entry points from an already-resolved runtime. The
 * bootstrap reuses its own runtime handle so a configured interaction suite
 * does not resolve the whole host twice.
 */
function interactionModulesFor(
  runtime: DshRuntime,
  hostRequire: ReturnType<typeof createRequire>,
): InteractionRuntime["modules"] {
  const resolveOne = (name: string): string => {
    let resolved: string;
    try {
      resolved = hostRequire.resolve(name);
    } catch {
      throw new DshRuntimeError("The dsh runtime does not provide the benchmark interaction packages; install them at the runtime version.");
    }
    let manifest: { version?: string };
    try {
      manifest = JSON.parse(readFileSync(join(dirname(resolved), "../package.json"), "utf8")) as { version?: string };
    } catch {
      throw new DshRuntimeError("An installed benchmark interaction package could not be inspected.");
    }
    if (manifest.version !== runtime.version) {
      throw new DshRuntimeError("The installed benchmark interaction packages do not match the dsh runtime version.");
    }
    return resolved;
  };
  return {
    userQuestions: resolveOne(interactionRuntimePackages[0]),
    askUser: resolveOne(interactionRuntimePackages[1]),
  };
}

export function doctorInteractionRuntime(moduleRoot?: string): { available: boolean; version?: string; diagnostic?: string } {
  try {
    const runtime = resolveInteractionRuntime(moduleRoot);
    return { available: true, version: runtime.version };
  } catch (error) {
    return {
      available: false,
      diagnostic: error instanceof DshRuntimeError ? error.message : "Benchmark interaction runtime inspection failed.",
    };
  }
}

/** Packages the minimal host needs to mount a real agent-preset composition. */
export const presetRuntimePackages = [
  "@deepseek-ai/cordis-plugin-loader",
  "@deepseek-ai/dsh-agent-preset-registry",
  "@deepseek-ai/dsh-agent-preset",
  "@deepseek-ai/cordis-plugin-group",
  "@deepseek-ai/cordis-plugin-include",
] as const;

export interface PresetRuntimeCapabilities {
  loaderResolvable: boolean;
  registryResolvable: boolean;
  declarationResolvable: boolean;
  groupResolvable: boolean;
  includeResolvable: boolean;
}

/**
 * Report whether the configured runtime can mount agent presets at all.
 *
 * `loader`, `registry` and `declaration` are required; `group`/`include` are
 * builtins that a declaration may use. A missing optional package only makes
 * rows that name it unusable.
 */
export function doctorPresetRuntime(moduleRoot?: string): PresetRuntimeCapabilities {
  let hostRequire: ReturnType<typeof createRequire>;
  try {
    hostRequire = createRequire(resolveDshRuntime(moduleRoot).anchor);
  } catch {
    return {
      loaderResolvable: false,
      registryResolvable: false,
      declarationResolvable: false,
      groupResolvable: false,
      includeResolvable: false,
    };
  }
  const resolvable = (name: string): boolean => {
    try {
      hostRequire.resolve(name);
      return true;
    } catch {
      return false;
    }
  };
  return {
    loaderResolvable: resolvable("@deepseek-ai/cordis-plugin-loader"),
    registryResolvable: resolvable("@deepseek-ai/dsh-agent-preset-registry"),
    declarationResolvable: resolvable("@deepseek-ai/dsh-agent-preset"),
    groupResolvable: resolvable("@deepseek-ai/cordis-plugin-group"),
    includeResolvable: resolvable("@deepseek-ai/cordis-plugin-include"),
  };
}

export interface Fiber { await(): Promise<unknown>; dispose(): void | Promise<void> }

export interface DshAgentLike {
  id: string;
  status: string;
  /** Agent scope context (used to verify a composed agent preset). */
  ctx?: unknown;
  /** Session carrying the recorded preset selection. */
  session?: unknown;
  followup(message: unknown): void;
  whenIdle(): Promise<void>;
  cancel(cause: { kind: "user" | "disposed" }): void;
}

export interface DshAgentHandle { agent: DshAgentLike; dispose(): Promise<void> }

export interface DshStreamOptions {
  provider: string;
  model: string;
  sessionId?: string;
  purpose?: string;
  system?: string;
  tools?: Array<{ name: string; deferLoading?: boolean }>;
  messages?: Array<{ role?: string; content?: unknown }>;
}

export interface DshStreamChunk { type: string; usage?: Record<string, unknown> }

export interface DshToolExecutionLike {
  name: string;
  callId?: string;
  arguments: unknown;
  agent?: { id?: string; session?: { id?: string } };
}

/** Structural view of the host `fs/observed` target (never stored verbatim). */
export interface DshFsTargetLike {
  targetKey?: unknown;
  displayPath?: unknown;
}

/** Structural view of the host `fs/observed` observation. */
export interface DshFsObservationLike {
  kind?: unknown;
  version?: unknown;
}

/** Structural view of the host `subagent/start` run info. */
export interface DshSubagentRunInfoLike {
  id?: unknown;
  parentSessionId?: unknown;
  provider?: unknown;
  local?: unknown;
}

/** Structural view of the host `session/created` session (header only). */
export interface DshSessionCreatedLike {
  id: string;
  header?: {
    parentSession?: unknown;
    origin?: unknown;
  };
}

export interface DshToolResultLike {
  isError: boolean;
  content?: readonly unknown[];
  /** Tool-private durable metadata (e.g. `{ assetLoad }`); never stored raw. */
  meta?: unknown;
  /** Final structured success value; read only for whitelisted private keys. */
  value?: unknown;
  /** Structured failure identity (code only; message/reason never read). */
  error?: { info?: { name?: unknown; code?: unknown } };
}

/** One question as the host's user-questions service presents it. */
export interface DshUserQuestionItem {
  id: string;
  question: string;
  detail?: string;
  header?: string;
  options?: Array<{ label: string; description?: string }>;
  multiSelect?: boolean;
}

/** The agent-scoped request an answerer receives from the waterfall. */
export interface DshUserQuestionsRequest {
  questions: DshUserQuestionItem[];
  agent?: { id: string };
  signal?: AbortSignal;
}

export interface DshLoaderLike {
  builtins: Record<string, unknown>;
  internal?: unknown;
  entries?(): Iterable<unknown>;
}

export interface DshSessionLike { id: string }

export interface DshSessionEventLike {
  type: string;
  data: Record<string, unknown>;
  /** Monotonic session-log sequence number. */
  seq?: unknown;
  /** Epoch milliseconds at append. */
  time?: unknown;
}

/**
 * Structural cordis context consumed by the minimal bench host. The real dsh
 * host supplies the full Context; the typed overloads cover the events the
 * trial and judge workers subscribe to.
 */
export interface DshHostContext {
  plugin(plugin: unknown, config?: unknown): Fiber;
  provide(name: string, value: unknown): unknown;
  on(event: "session/event", listener: (session: DshSessionLike, event: DshSessionEventLike) => void): () => void;
  on(event: "llm/stream", listener: (options: DshStreamOptions, next: () => AsyncIterable<DshStreamChunk>) => AsyncIterable<DshStreamChunk>): () => void;
  on(event: "tools/result", listener: (exec: DshToolExecutionLike, result: DshToolResultLike) => void): () => void;
  on(event: "tools/pre-execute", listener: (exec: DshToolExecutionLike, next: () => Promise<unknown>) => Promise<unknown>): () => void;
  on(event: "tools/post-execute", listener: (exec: DshToolExecutionLike, result: DshToolResultLike, next: () => Promise<unknown>) => Promise<unknown>): () => void;
  on(event: "agent/pre-step", listener: (payload: unknown, next: () => Promise<unknown>) => Promise<unknown>): () => void;
  on(event: "agent/inbox/claimed", listener: (payload: { agent: { id: string }; message: { id: string; source?: unknown }; turn: number }) => void): () => void;
  on(event: "fs/observed", listener: (target: DshFsTargetLike, observation: DshFsObservationLike, actor: DshToolExecutionLike | undefined) => void): () => void;
  on(event: "subagent/start", listener: (info: DshSubagentRunInfoLike) => void): () => void;
  on(event: "session/created", listener: (session: DshSessionCreatedLike) => void): () => void;
  on(
    event: "user-questions/request",
    listener: (request: DshUserQuestionsRequest, next: () => Promise<unknown>) => Promise<unknown>,
  ): () => void;
  on(event: string, listener: (...args: unknown[]) => unknown): (() => void) | void;
  agents: { create(options: unknown): Promise<DshAgentHandle>; list(): DshAgentLike[] };
  llm: { listProviders(): Array<{ id: string }> };
  sessions?: { list(): DshSessionLike[] };
  get?(name: string): unknown;
  emit?(event: string, ...args: unknown[]): void;
}

export class BenchmarkHostError extends Error {
  constructor(readonly status: "invalid" | "infra_error", message: string) { super(message); }
}

/** Bound a host promise without leaking the timer. */
export async function bounded<T>(operation: Promise<T>, milliseconds: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([operation, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("DSH_TIMEOUT")), milliseconds);
    })]);
  } finally { clearTimeout(timer); }
}

export function resolvePluginConfig(value: unknown, allowedEnv: ReadonlySet<string>): unknown {
  if (Array.isArray(value)) return value.map(item => resolvePluginConfig(item, allowedEnv));
  if (!value || typeof value !== "object") return value;
  const object = value as Record<string, unknown>;
  if ("$env" in object) {
    if (Object.keys(object).length !== 1 || typeof object.$env !== "string" || !allowedEnv.has(object.$env)) {
      throw new BenchmarkHostError("invalid", "Plugin environment reference must name an explicitly allowed env variable.");
    }
    const secret = process.env[object.$env];
    if (secret === undefined) throw new BenchmarkHostError("invalid", "An explicitly requested plugin environment variable is unavailable.");
    return secret;
  }
  return Object.fromEntries(Object.entries(object).map(([key, child]) => [key, resolvePluginConfig(child, allowedEnv)]));
}

export function verifyPluginSource(modulePath: string, sourceDigest: string | undefined): void {
  if (sourceDigest === undefined) return;
  let digest: string;
  try { digest = createHash("sha256").update(readFileSync(modulePath, "utf8")).digest("hex"); }
  catch { throw new BenchmarkHostError("invalid", "A benchmark plugin entry could not be checked against its source snapshot."); }
  if (digest !== sourceDigest) {
    throw new BenchmarkHostError("invalid", "A benchmark plugin entry changed after its source snapshot was recorded.");
  }
}

export function resolvePluginModulePath(
  hostRequire: ReturnType<typeof createRequire>,
  moduleName: string,
): string {
  try { return hostRequire.resolve(moduleName); }
  catch { throw new BenchmarkHostError("infra_error", "An explicitly configured dsh plugin could not be resolved."); }
}

export async function loadConfiguredPlugins(
  plugins: readonly BenchmarkHostPlugin[],
  allowedEnv: readonly string[],
  hostRequire: ReturnType<typeof createRequire>,
  mount: (plugin: unknown, config?: unknown) => void,
): Promise<void> {
  for (const plugin of plugins) {
    const config = resolvePluginConfig(plugin.config, new Set(allowedEnv));
    const modulePath = resolvePluginModulePath(hostRequire, plugin.module);
    verifyPluginSource(modulePath, plugin.sourceDigest);
    let imported: Record<string, unknown>;
    try { imported = await import(pathToFileURL(modulePath).href); }
    catch { throw new BenchmarkHostError("infra_error", "An explicitly configured dsh plugin could not be loaded."); }
    verifyPluginSource(modulePath, plugin.sourceDigest);
    mount(imported.default ?? imported, config);
  }
}

export interface DshHostBootstrapOptions {
  workspace: string;
  moduleRoot?: string;
  workspaceTools?: boolean;
  timeoutMs: number;
  sessionRoot?: string;
  /**
   * Mount the real Loader service instead of the declaration stub so selected
   * agent presets can compose child plugins. The registry and the preset
   * declaration rows are mounted by `mountBenchmarkPresets` after every host
   * plugin has loaded; mounting them earlier would misreport a row that waits
   * for a host service as permanently broken.
   */
  presetRuntime?: boolean;
  /**
   * Mount the benchmark interaction seam: the `userQuestions` service and the
   * legacy blocking `ask_user_question` tool. Both packages are resolved lazily
   * from the configured runtime and mounted after the core fibers settle, so a
   * suite without interaction never requires or mounts them.
   */
  interaction?: boolean;
}

export interface DshHostBootstrap {
  runtime: DshRuntime;
  context: DshHostContext;
  hostRequire: ReturnType<typeof createRequire>;
  fibers: Fiber[];
  mount(plugin: unknown, config?: unknown): void;
  awaitFibers(milliseconds?: number): Promise<void>;
}

/**
 * Boot the fixed core host. Session persistence is mounted first (rooted under
 * the trial workspace), which is what makes durable teams wire.
 */
export async function bootstrapDshHost(options: DshHostBootstrapOptions): Promise<DshHostBootstrap> {
  const runtime = resolveDshRuntime(options.moduleRoot, options.workspaceTools);
  const hostRequire = createRequire(runtime.anchor);
  const modules = Object.fromEntries(await Promise.all(corePackages.map(async name => [name, await import(pathToFileURL(runtime.modules[name]).href)]))) as Record<string, Record<string, unknown>>;
  const Context = modules.cordis!.Context as new () => DshHostContext;
  const context = new Context();
  const ctx = context;
  if (options.presetRuntime !== true) {
    ctx.provide("loader", {
      import: (name: string) => import(pathToFileURL(hostRequire.resolve(name)).href),
    });
  }
  const fibers: Fiber[] = [];
  const mount = (plugin: unknown, config?: unknown): void => { fibers.push(ctx.plugin(plugin, config)); };
  const awaitFibers = async (milliseconds = Math.min(10_000, options.timeoutMs)): Promise<void> => {
    await bounded(Promise.all(fibers.map(fiber => fiber.await())), milliseconds);
  };

  mount(modules["dsh-session-persistence-jsonl"]!.default ?? modules["dsh-session-persistence-jsonl"], {
    root: options.sessionRoot ?? join(options.workspace, ".rolebox", "sessions"),
    compression: "none",
  });
  for (const name of ["dsh-session-store", "dsh-session-data-persisted", "dsh-session-projection", "dsh-agent", "dsh-llm", "dsh-system-prompt", "dsh-subagent", "dsh-skill"]) {
    mount(modules[name]!.default);
  }
  mount(modules["dsh-fs-local"]!.default, { cwd: options.workspace });
  mount(modules["dsh-working-directory"]!.default, { defaultDirectory: options.workspace });
  mount(modules["dsh-tools"]!.default);
  mount(modules["dsh-tool-registry-native"]!.default ?? modules["dsh-tool-registry-native"]);
  if (runtime.workspaceModules) {
    const policy = await import(pathToFileURL(runtime.workspaceModules.policy).href);
    const tools = await import(pathToFileURL(runtime.workspaceModules.tools).href);
    mount(policy.default ?? policy);
    mount(tools.default ?? tools);
  }
  mount(modules["dsh-agent-loop"]!.default, { agents: [], maxParallelToolCalls: 1 });
  mount(modules["dsh-subagent-spawn"]!.default ?? modules["dsh-subagent-spawn"], { providerName: "spawn" });
  mount(modules["dsh-tool-skill"]!.default ?? modules["dsh-tool-skill"], {});
  await awaitFibers();
  if (options.interaction === true) {
    // The service must be live before the tool row resolves `inject`, and both
    // must be mounted before the preset loader so a preset row that shadows the
    // ask tool composes over the root registration.
    const interactionModules = interactionModulesFor(runtime, hostRequire);
    mount(
      await importRuntimePlugin(interactionModules.userQuestions, "The configured dsh runtime cannot load the benchmark interaction service."),
      {},
    );
    await awaitFibers();
    if (ctx.get?.("userQuestions") === undefined) {
      throw new BenchmarkHostError("infra_error", "The benchmark interaction service did not mount.");
    }
    mount(
      await importRuntimePlugin(interactionModules.askUser, "The configured dsh runtime cannot load the benchmark ask-user tool."),
      { mode: "legacy" },
    );
    await awaitFibers();
  }
  if (options.presetRuntime === true) {
    // A real Loader owns entry semantics (groups, includes, `!!js`); the stub
    // cannot compose preset rows and a facade would fork the Loader's rules.
    const loaderModule = await importRuntimePackage(hostRequire, "@deepseek-ai/cordis-plugin-loader");
    const groupModule = await importRuntimePackage(hostRequire, "@deepseek-ai/cordis-plugin-group");
    mount(loaderModule.Loader, {});
    await awaitFibers();
    const loader = ctx.get?.("loader") as DshLoaderLike | undefined;
    if (!loader || !loader.builtins) {
      throw new BenchmarkHostError("infra_error", "The configured dsh runtime cannot mount agent presets.");
    }
    const group = loaderModule.Group ?? groupModule.default ?? groupModule.Group;
    if (!group) throw new BenchmarkHostError("infra_error", "The configured dsh runtime cannot mount agent presets.");
    loader.builtins.group = group;
    try {
      const includeModule = await importRuntimePackage(hostRequire, "@deepseek-ai/cordis-plugin-include");
      loader.builtins.include = includeModule.Include ?? includeModule.default ?? includeModule;
    } catch {
      // A declaration that names `cordis:include` then fails as invalid, which
      // is the correct classification: the row is unusable, not the runtime.
    }
    // Resolve preset rows from the configured runtime, never from the process
    // cwd (which is the model's workspace during a trial).
    loader.internal = {
      version: "v1",
      import: async (specifier: string) => {
        if (specifier.startsWith(".") || specifier.startsWith("/") || specifier.startsWith("file:")) {
          throw new Error("benchmark preset rows must name packages resolvable from the configured dsh runtime");
        }
        return import(pathToFileURL(hostRequire.resolve(specifier)).href);
      },
    };
  }
  return { runtime, context: ctx, hostRequire, fibers, mount, awaitFibers };
}

async function importRuntimePackage(
  hostRequire: ReturnType<typeof createRequire>,
  name: string,
): Promise<Record<string, unknown>> {
  let resolved: string;
  try {
    resolved = hostRequire.resolve(name);
  } catch {
    throw new BenchmarkHostError("infra_error", "The configured dsh runtime cannot mount agent presets.");
  }
  try {
    return await import(pathToFileURL(resolved).href) as Record<string, unknown>;
  } catch {
    throw new BenchmarkHostError("infra_error", "The configured dsh runtime cannot mount agent presets.");
  }
}

/** Import one already-resolved runtime package, keeping the failure an infra fault. */
async function importRuntimePlugin(path: string, diagnostic: string): Promise<unknown> {
  let imported: Record<string, unknown>;
  try {
    imported = await import(pathToFileURL(path).href) as Record<string, unknown>;
  } catch {
    throw new BenchmarkHostError("infra_error", diagnostic);
  }
  return imported.default ?? imported;
}
