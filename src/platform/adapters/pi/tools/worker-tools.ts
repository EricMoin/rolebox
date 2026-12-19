import { z } from "zod";
import { workerTaskToolAllowed } from "../../../../graph/host/tool-binding.ts";
import {
  WORKER_DELEGATION_GRAPH_TOOLS,
  isGraphToolName,
  normalizeWorkerToolPresentation,
  workerPresentationTools,
  type GraphToolName,
  type WorkerToolPresentation,
} from "../../../../graph/domain/worker-tools.ts";
import type { CanonicalToolDef } from "../../../types.ts";
import { zodShapeToJsonSchema } from "../../../tool-factory-helpers.ts";
import type { WorkerToolDescriptor } from "../../../worker-tools/types.ts";

const DELEGATION_TOOL_NAMES: ReadonlySet<string> = new Set(WORKER_DELEGATION_GRAPH_TOOLS);

/** Narrow a host-supplied delegation list to the closed downward-delegation vocabulary. */
export function normalizePiDelegationTools(value: readonly string[] | undefined): readonly GraphToolName[] {
  if (!Array.isArray(value)) return Object.freeze([]);
  const names = value.filter((name): name is GraphToolName =>
    typeof name === "string" && DELEGATION_TOOL_NAMES.has(name));
  return Object.freeze([...new Set(names)]);
}

export interface PiWorkerToolConfig {
  baseline: readonly string[];
  grants?: readonly string[];
  inheritedTools?: readonly string[];
  presentation?: WorkerToolPresentation;
  proxies: readonly WorkerToolDescriptor[];
  /** Downward graph-delegation tools granted to this worker role (empty for leaves). */
  delegationTools?: readonly GraphToolName[];
}

/**
 * Host-specific Pi worker tool policy:
 * - `graph_submit_outcome` is the worker's always-granted delivery channel
 *   (`WORKER_GRANTED_GRAPH_TOOLS`).
 * - Delegation graph tools are admitted only when the host grant names them;
 *   `graph_audit` and every other graph tool stay refused.
 * - `bash` stays callable when the parent put it on the baseline surface; the
 *   inherited-tool narrowing must not strip the shell the baseline explicitly
 *   granted.
 * Every other name follows the shared task-tool/inherited grants.
 */
export function piWorkerToolAllowed(name: string, config: PiWorkerToolConfig): boolean {
  if (name === "graph_submit_outcome") return true;
  if (isGraphToolName(name)) {
    return config.delegationTools?.includes(name) === true && DELEGATION_TOOL_NAMES.has(name);
  }
  if (name === "bash" && config.baseline.includes(name)) return true;
  return workerTaskToolAllowed(name, config.grants, config.inheritedTools);
}

export function piWorkerToolConfig(
  baseline: readonly string[], grants: readonly string[] | undefined,
  presentation: WorkerToolPresentation | undefined,
  definitions: Readonly<Record<string, CanonicalToolDef>>,
  inheritedTools?: readonly string[],
  delegationTools?: readonly string[],
): PiWorkerToolConfig {
  const config: PiWorkerToolConfig = {
    // Presentation modes need the baseline shell + outcome delivery channel
    // active regardless of the caller-supplied baseline list.
    baseline: presentation === undefined ? baseline : ["bash", "graph_submit_outcome"],
    grants, inheritedTools, presentation, proxies: [],
    ...(delegationTools === undefined ? {} : { delegationTools: normalizePiDelegationTools(delegationTools) }),
  };
  return { ...config, proxies: Object.entries(definitions)
    .filter(([name]) => !isGraphToolName(name) && piWorkerToolAllowed(name, config))
    .map(([name, tool]) => ({ name, description: tool.description,
      inputSchema: zodShapeToJsonSchema(tool.args), source: "rolebox" })) };
}

/**
 * The Pi CLI `--tools` allowlist for a spawned worker.
 *
 * Pi filters every registered tool (built-in and extension) through its
 * `--tools` allowlist, so the worker's baseline, proxy surface, delegation
 * graph tools and presentation capability tools must all be admitted for the
 * extension's own active-tool/visibility policy to be the deciding boundary.
 */
export function piWorkerSpawnTools(config: PiWorkerToolConfig): string[] {
  return [...new Set([
    ...config.baseline,
    ...config.proxies.map(tool => tool.name),
    ...(config.delegationTools ?? []),
    ...workerPresentationTools(config.presentation),
    ...(config.inheritedTools ?? []),
  ].filter(name => typeof name === "string" && name.length > 0))];
}

export function parsePiWorkerToolConfig(raw: string): PiWorkerToolConfig {
  const parsed = z.object({ baseline: z.array(z.string()), grants: z.array(z.string()).optional(), inheritedTools: z.array(z.string()).optional(),
    presentation: z.unknown().optional(),
    delegationTools: z.array(z.string()).optional(),
    proxies: z.array(z.object({ name: z.string(),
      description: z.string(), inputSchema: z.unknown(), source: z.string().optional() })) }).strict().parse(JSON.parse(raw));
  const { delegationTools: rawDelegationTools, presentation: rawPresentation, ...config } = parsed;
  const presentation = normalizeWorkerToolPresentation(rawPresentation);
  const delegationTools = normalizePiDelegationTools(rawDelegationTools);
  return {
    ...config,
    presentation,
    ...(rawDelegationTools === undefined ? {} : { delegationTools }),
  };
}

export function validatePiWorkerTools(config: PiWorkerToolConfig, tools: readonly { name: string }[]): void {
  for (const name of config.presentation?.preload ?? []) {
    if (!tools.some(tool => tool.name === name) || !piWorkerToolAllowed(name, config)) {
      throw new Error(`Pi worker preload ${JSON.stringify(name)} is unavailable or unauthorized`);
    }
  }
}
