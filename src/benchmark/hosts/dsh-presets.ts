/**
 * Child-side agent-preset mounting and "actually effective" verification.
 *
 * The parent froze the definition and wrote it into the trial/judge working
 * directory; this module re-checks that materialized file, mounts the registry
 * and the declaration into the live minimal host, and proves the composed
 * agent is the selected revision instead of trusting the requested name.
 *
 * Three evidence layers are required:
 *   L1 identity    - `resolve(id)` accepts the declaration and reports no broken row.
 *   L2 composition - the live agent is composed under that id and records it.
 *   L3 inventory   - every required row module is an active module of that revision.
 * An optional prompt marker proves the preset's prompt contribution reached the
 * real model request when the suite declares one.
 */

import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { canonicalJson, sha256Hex } from "../digest.ts";
import { MAX_MATERIALIZED_PRESET_BYTES, sanitizePresetDiagnostic } from "../preset.ts";
import type {
  BenchmarkPresetActivation,
  BenchmarkPresetDefinition,
  BenchmarkPresetRef,
} from "../types.ts";
import { BenchmarkHostError, type DshHostBootstrap } from "./dsh-runtime.ts";

export interface AgentPresetIdentity {
  id: string;
  /**
   * Activation diagnostic: at least one declared row cannot run (unresolvable
   * module, waiting service, configuration mismatch). Present means unusable.
   */
  broken?: string;
}

export interface AgentPresetInspectionLike {
  id: string;
  modules: ReadonlyArray<{ moduleName: string }>;
  leakedServices: ReadonlyArray<string>;
}

/** The subset of the registry service the benchmark host uses. */
export interface AgentPresetRegistryLike {
  resolve(id: string): Promise<AgentPresetIdentity>;
  mount(ctx: unknown, id?: string): Promise<AgentPresetIdentity>;
  composedPreset(ctx: unknown): string | undefined;
  presetForSession(session: unknown): string | null | undefined;
  inspectCompositions(ctx?: unknown): ReadonlyArray<AgentPresetInspectionLike>;
}

export interface DshPresetMount {
  /** Preset the registry treats as its default while this host is alive. */
  default: string;
  /** Frozen definitions to register, including the selected one. */
  declarations: ReadonlyArray<BenchmarkPresetDefinition>;
}

/**
 * Read a materialized definition and re-check its frozen digest.
 *
 * A tampered, stale or unreadable materialization is an infrastructure fault
 * of this run, never a model-condition failure; a definition whose id does not
 * match the request is a configuration mismatch.
 */
export async function readMaterializedPreset(
  presetsDirectory: string,
  preset: BenchmarkPresetRef,
): Promise<BenchmarkPresetDefinition> {
  const path = join(presetsDirectory, `${preset.id}.json`);
  let file: Awaited<ReturnType<typeof open>>;
  try {
    const entry = await lstat(path);
    if (entry.isSymbolicLink() || !entry.isFile()) {
      throw new BenchmarkHostError("infra_error", "The materialized preset definition is not a bounded regular file.");
    }
    file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  } catch (error) {
    if (error instanceof BenchmarkHostError) throw error;
    throw new BenchmarkHostError("infra_error", "The materialized preset definition could not be read.");
  }
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > MAX_MATERIALIZED_PRESET_BYTES) {
      throw new BenchmarkHostError("infra_error", "The materialized preset definition is not a bounded regular file.");
    }
    const buffer = Buffer.alloc(info.size + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await file.read(buffer, length, buffer.length - length, length);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    if (length !== info.size) {
      throw new BenchmarkHostError("infra_error", "The materialized preset definition changed while it was read.");
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(buffer.subarray(0, length).toString("utf8"));
    } catch {
      throw new BenchmarkHostError("infra_error", "The materialized preset definition is not valid JSON.");
    }
    let digest: string;
    try {
      digest = sha256Hex(canonicalJson(parsed));
    } catch {
      throw new BenchmarkHostError("infra_error", "The materialized preset definition is not canonicalizable.");
    }
    if (digest !== preset.digest) {
      throw new BenchmarkHostError("infra_error", "The materialized preset definition does not match its frozen digest.");
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)
      || (parsed as Record<string, unknown>).id !== preset.id) {
      throw new BenchmarkHostError("invalid", "The materialized preset definition does not describe the selected agent preset.");
    }
    return parsed as BenchmarkPresetDefinition;
  } finally {
    await file.close();
  }
}

async function importPresetModule(
  host: DshHostBootstrap,
  name: string,
): Promise<Record<string, unknown>> {
  let resolved: string;
  try {
    resolved = host.hostRequire.resolve(name);
  } catch {
    throw new BenchmarkHostError("infra_error", "The configured dsh runtime cannot mount agent presets.");
  }
  try {
    return await import(pathToFileURL(resolved).href) as Record<string, unknown>;
  } catch {
    throw new BenchmarkHostError("infra_error", "The configured dsh runtime cannot mount agent presets.");
  }
}

/**
 * Mount the `agentPresets` registry and every declared preset.
 *
 * Must run after the host plugins have loaded and settled: a row that waits for
 * a host service then activates by itself instead of being reported broken.
 */
export async function mountBenchmarkPresets(
  host: DshHostBootstrap,
  presetMount: DshPresetMount,
): Promise<AgentPresetRegistryLike> {
  const registryModule = await importPresetModule(host, "@deepseek-ai/dsh-agent-preset-registry");
  const declarationModule = await importPresetModule(host, "@deepseek-ai/dsh-agent-preset");
  const Registry = registryModule.default ?? registryModule;
  const Declaration = declarationModule.default ?? declarationModule;
  host.mount(Registry, { default: presetMount.default });
  for (const definition of presetMount.declarations) host.mount(Declaration, definition);
  await host.awaitFibers();
  const registry = host.context.get?.("agentPresets") as Partial<AgentPresetRegistryLike> | undefined;
  if (!registry
    || typeof registry.resolve !== "function"
    || typeof registry.mount !== "function"
    || typeof registry.composedPreset !== "function"
    || typeof registry.presetForSession !== "function"
    || typeof registry.inspectCompositions !== "function") {
    throw new BenchmarkHostError("infra_error", "The configured dsh runtime cannot mount agent presets.");
  }
  return registry as AgentPresetRegistryLike;
}

/** Resolve the selected preset without starting an agent. */
export async function resolveBenchmarkPreset(
  registry: AgentPresetRegistryLike,
  id: string,
): Promise<AgentPresetIdentity> {
  let resolved: AgentPresetIdentity;
  try {
    resolved = await registry.resolve(id);
  } catch {
    throw new BenchmarkHostError("invalid", "The benchmark host could not resolve the selected agent preset.");
  }
  if (resolved?.broken) {
    throw new BenchmarkHostError(
      "invalid",
      `The selected agent preset is not usable: ${sanitizePresetDiagnostic(String(resolved.broken))}`,
    );
  }
  return resolved;
}

/** Bind the selected preset to one live agent; the setup callback calls this. */
export async function mountBenchmarkPreset(
  registry: AgentPresetRegistryLike,
  ctx: unknown,
  id: string,
): Promise<AgentPresetIdentity> {
  let bound: AgentPresetIdentity;
  try {
    bound = await registry.mount(ctx, id);
  } catch {
    throw new BenchmarkHostError("invalid", "The benchmark host could not mount the selected agent preset.");
  }
  if (bound?.id !== id) {
    throw new BenchmarkHostError("invalid", "The benchmark host mounted a different agent preset.");
  }
  return bound;
}

export interface PresetCompositionEvidence {
  modulesDigest: string;
  moduleCount: number;
}

/**
 * Prove the live agent is composed under the selected preset revision and that
 * every required row module is active.
 */
export function verifyBenchmarkPresetComposition(input: {
  registry: AgentPresetRegistryLike;
  agent: unknown;
  session: unknown;
  preset: { id: string; requiredModules: readonly string[] };
}): PresetCompositionEvidence {
  const { registry, agent, session, preset } = input;
  if (registry.composedPreset(agent) !== preset.id) {
    throw new BenchmarkHostError("invalid", "The agent's live composition is not the selected agent preset.");
  }
  if (registry.presetForSession(session) !== preset.id) {
    throw new BenchmarkHostError("invalid", "The session does not record the selected agent preset.");
  }
  const revisions = registry.inspectCompositions(agent) ?? [];
  const revision = revisions.find((item) => item?.id === preset.id);
  if (!revision) {
    throw new BenchmarkHostError("invalid", "The agent's live composition is not the selected agent preset.");
  }
  const active = new Set(revision.modules.map((module) => module.moduleName));
  if (preset.requiredModules.some((module) => !active.has(module))) {
    throw new BenchmarkHostError("invalid", "The agent's composition is missing a required preset module.");
  }
  return {
    modulesDigest: sha256Hex(canonicalJson([...active].sort())),
    moduleCount: active.size,
  };
}

/** The declared prompt marker must reach the real model request. */
export function presetPromptProblem(preset: { promptContains?: string }, prompt: string): string | undefined {
  if (preset.promptContains === undefined) return undefined;
  return prompt.includes(preset.promptContains)
    ? undefined
    : "The actual dsh system prompt does not contain the preset's declared prompt marker.";
}

/** Serializable evidence that a child proved the selected preset composed it. */
export function presetActivationEvidence(
  preset: Pick<BenchmarkPresetRef, "id" | "source" | "digest"> & { promptContains?: string },
  composition: PresetCompositionEvidence,
): BenchmarkPresetActivation {
  return {
    id: preset.id,
    source: preset.source,
    digest: preset.digest,
    modulesDigest: composition.modulesDigest,
    moduleCount: composition.moduleCount,
    promptVerified: preset.promptContains !== undefined,
  };
}
