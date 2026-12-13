import {
  isGraphToolName,
  workerTaskToolAllowed,
  type GraphToolName,
} from "../../../../graph/host/tool-binding.ts";
import { workerPresentationTools } from "../../../../graph/domain/worker-tools.ts";
import type { DshContentBlock } from "../roles/agent-registrar.ts";
import { usesDshRoleToolDiscovery } from "../preset-discovery.ts";
import type {
  DshWorkerAgent,
  DshWorkerStartupTools,
  DshWorkerToolSchema,
  WorkerPromptSection,
} from "./graph-worker-types.ts";

export const MAX_TRACKED_WORKER_LABELS = 512;

export const DSH_GRAPH_WORKER_GRANT: readonly GraphToolName[] = Object.freeze([
  "graph_submit_outcome",
]);

export const DSH_GRAPH_WORKER_TOOLS: readonly string[] = DSH_GRAPH_WORKER_GRANT;

const standardDelegationTools = new Set(["subagent", "subagent_fork", "workflow"]);
export const retiredWorkerBackend = Symbol.for("rolebox.dsh.workbench.worker.retired");

export function dshWorkerTaskToolAllowed(name: string, inherited?: readonly string[]): boolean {
  return !standardDelegationTools.has(name) && workerTaskToolAllowed(name, undefined, inherited);
}

export function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// The host exposes the effective text but not the owner of a section. Only
// adjust the known built-in wording below (the pinned host's versioned match
// table); a preset can reuse any of these names and unknown wording is left
// untouched. Prefer section metadata or the tool catalog once the host exposes
// section ownership, and extend these variants together with host upgrades.
const bashGuidance = "Check the [exit code: N] marker on every bash result; investigate failures before moving on.";
const editGuidance = [
  "Read a file before editing it unless you just created or edited it in this session.",
  "Read a file before editing it (the default fs-observation-policy requires it), unless you just created or edited it in this session.",
];
const writeGuidance = [
  "Read an existing file before overwriting it with write",
  "Read an existing file before overwriting it with write (the default fs-observation-policy requires it)",
];
const preferEdit = " and prefer edit for targeted changes";

export function workerGuidance(section: WorkerPromptSection, grant: DshWorkerStartupTools): WorkerPromptSection {
  if (section.complete || section.retire || section.replacement !== undefined) return section;
  const allowed = (name: string) => dshWorkerTaskToolAllowed(name, grant.inheritedTools);
  let text = section.text;
  if (section.name === "tool:bash" && text === bashGuidance && !allowed("bash")) text = "";
  if (section.name === "tool:edit" && editGuidance.includes(text) && !allowed("edit")) text = "";
  if (section.name === "tool:write") {
    const base = writeGuidance.find(prefix => text === prefix + "." || text === prefix + preferEdit + ".");
    if (base !== undefined) {
      if (!allowed("write")) text = "";
      else if (!allowed("edit")) text = base + ".";
    }
  }
  // Empty text withdraws a previously admitted instruction on incremental
  // hosts; omitting the section would leave that instruction in force.
  return text === section.text ? section : { ...section, text };
}

export interface WorkerGrantPredicates {
  publishedGraphTool(canonical: GraphToolName): string | undefined;
  canonicalGraphToolOf(name: string): GraphToolName | undefined;
  isBaselineGraphTool(name: string): boolean;
  isDelegationGraphTool(name: string, grant: DshWorkerStartupTools): boolean;
  isGrantedGraphTool(name: string, grant: DshWorkerStartupTools): boolean;
  grantedBy(name: string, grant: DshWorkerStartupTools): boolean;
}

/** Build the pure published-name/grant predicates once per installed boundary. */
export function createWorkerGrantPredicates(
  publishedToolNames?: ReadonlyMap<string, string>,
): WorkerGrantPredicates {
  const publishedGraphTool = (canonical: GraphToolName): string | undefined =>
    publishedToolNames === undefined ? canonical : publishedToolNames.get(canonical);
  const canonicalGraphToolOf = (name: string): GraphToolName | undefined => {
    if (publishedToolNames === undefined) {
      return isGraphToolName(name) ? name : undefined;
    }
    for (const [canonical, published] of publishedToolNames) {
      if (published === name && isGraphToolName(canonical)) return canonical;
    }
    return undefined;
  };
  const isBaselineGraphTool = (name: string): boolean => {
    const canonical = canonicalGraphToolOf(name);
    return canonical !== undefined && DSH_GRAPH_WORKER_GRANT.includes(canonical);
  };
  const isDelegationGraphTool = (name: string, grant: DshWorkerStartupTools): boolean => {
    const canonical = canonicalGraphToolOf(name);
    return canonical !== undefined && grant.delegationTools?.includes(canonical) === true;
  };
  const isGrantedGraphTool = (name: string, grant: DshWorkerStartupTools): boolean =>
    isBaselineGraphTool(name) || isDelegationGraphTool(name, grant);
  const grantedBy = (name: string, grant: DshWorkerStartupTools): boolean =>
    isGrantedGraphTool(name, grant) ||
    workerPresentationTools(grant.toolPresentation).some(tool => tool === name) ||
    (canonicalGraphToolOf(name) === undefined && dshWorkerTaskToolAllowed(name, grant.inheritedTools));
  return {
    publishedGraphTool,
    canonicalGraphToolOf,
    isBaselineGraphTool,
    isDelegationGraphTool,
    isGrantedGraphTool,
    grantedBy,
  };
}

function isDshContentBlock(value: unknown): value is DshContentBlock {
  if (value === null || typeof value !== "object") return false;
  const block = value as Record<string, unknown>;
  if (typeof block.type !== "string") return false;
  for (const key of ["text", "id", "name", "arguments", "toolCallId"]) {
    if (block[key] !== undefined && typeof block[key] !== "string") return false;
  }
  return block.isError === undefined || typeof block.isError === "boolean";
}

export function nativeResultContent(value: unknown): DshContentBlock[] {
  if (value === null || typeof value !== "object") return [];
  const result = value as { content?: unknown; emitted?: unknown[]; value?: unknown };
  if (Array.isArray(result.content)) {
    return result.content.filter(isDshContentBlock);
  }
  const emitted = Array.isArray(result.emitted) ? result.emitted : [];
  return [nativeResultContent(result.value), ...emitted.map(nativeResultContent)].flat();
}

export function nativeResultFailed(value: unknown): boolean {
  if (value === null || typeof value !== "object") return false;
  const result = value as { isError?: unknown; metadata?: { error?: unknown } };
  return result.isError === true || result.metadata?.error === true;
}

export function checkWorkerToolAvailability(
  agent: DshWorkerAgent,
  grant: DshWorkerStartupTools,
  catalogOf: (agent: DshWorkerAgent) => readonly DshWorkerToolSchema[] | undefined,
): void {
  // Discovery preloads come from the role. A narrower child scope simply
  // omits unavailable hints when the host enumerates its tools.
  if (usesDshRoleToolDiscovery({ agent })) return;
  const catalog = catalogOf(agent);
  const exact = grant.toolPresentation?.preload ?? [];
  const names = catalog && new Set(catalog.map(tool => tool.name));
  const missing = names ? [...new Set(exact.filter(name => !names.has(name)))] : [];
  if (missing.length) throw new Error(`Worker preload names unavailable host tools: ${missing.join(", ")}`);
  const deniedPreloads = exact.filter(name => !dshWorkerTaskToolAllowed(name, grant.inheritedTools));
  if (deniedPreloads.length) throw new Error(`Worker preload is outside the worker's authorized tools: ${deniedPreloads.join(", ")}`);

}

export function workerGuardRefusal(
  name: string,
  canonical: GraphToolName | undefined,
  submitTool: string,
): string {
  const reason = name === "graph_worker_tools" || name === "graph_worker_code"
    ? "This worker's tool presentation does not enable that entry point."
    : canonical === undefined && dshWorkerTaskToolAllowed(name)
      ? "This task tool is unavailable in the session catalog or disabled for the assigned worker role."
      : "Orchestration tools belong to the parent.";
  return `Graph workers may only use their granted tools. ${JSON.stringify(name)} was refused. ${reason} Follow the handoff and use ${submitTool} to settle this attempt.`;
}
