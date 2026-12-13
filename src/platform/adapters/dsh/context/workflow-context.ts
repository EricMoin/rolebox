import { workerTaskToolAllowed } from "../../../../graph/host/tool-binding.ts";
import {
  resolveDshSessionContext,
  type DshContextAgent,
  type DshContextOptions,
} from "./session-context.ts";
import type { DshWorkerStartupTools } from "../execution/graph-worker.ts";
import { showWorkflowOverview } from "./workflow-disclosure.ts";

/** A resolved workflow family: only tools registered, granted and worker-allowed. */
export interface DshWorkflowToolSelection {
  readonly session: ReturnType<typeof resolveDshSessionContext>;
  readonly tools: readonly string[];
  readonly actual: (name: string) => string;
}

/**
 * Shared tool-family selection for the browse and computer context blocks:
 * keeps only tools the host registered (under their collision alias), the
 * acting role's `tools:` map grants, the family policy grants and — for a
 * graph worker — the worker's inherited grant admits.
 */
function selectDshWorkflowTools(
  options: DshContextOptions,
  agent: DshContextAgent,
  roleOverride: string | undefined,
  workerOverride: DshWorkerStartupTools | undefined,
  toolNames: readonly string[],
  decideGrant: (input: { toolName: string; roleId: string | null | undefined; roles: ReturnType<DshContextOptions["roles"]> }) => {
    granted: boolean;
  },
): DshWorkflowToolSelection | undefined {
  const session = resolveDshSessionContext(options, agent, roleOverride, workerOverride);
  const { requestedRoleId, worker } = session;
  const registered = new Set(options.tools(agent));
  const names = options.names?.();
  const actual = (name: string) => names?.get(name) ?? name;
  const tools = toolNames.filter((name) => registered.has(actual(name)) &&
    session.role?.config.tools?.[actual(name)] !== false &&
    decideGrant({ toolName: name, roleId: requestedRoleId, roles: options.roles() }).granted &&
    (worker === undefined || workerTaskToolAllowed(actual(name), worker.declaredTools, worker.inheritedTools)));
  if (!tools.length) return undefined;
  return { session, tools, actual };
}

/** One resolved workflow prompt presentation shared by browse and computer. */
export interface DshWorkflowPresentation extends DshWorkflowToolSelection {
  readonly worker: DshWorkerStartupTools | undefined;
  readonly broker: string | undefined;
  readonly overview: boolean;
}

/**
 * Resolve the shared browse/computer prompt inputs in their original call
 * order: tool-family selection, then the primary-discovery broker label, then
 * the overview disclosure check. The per-family renderers wrap this in their
 * fail-soft boundary, so a throwing resolver renders the block empty.
 */
export function resolveDshWorkflowPresentation(
  options: DshContextOptions,
  agent: DshContextAgent,
  roleOverride: string | undefined,
  workerOverride: DshWorkerStartupTools | undefined,
  toolNames: readonly string[],
  decideGrant: Parameters<typeof selectDshWorkflowTools>[5],
): DshWorkflowPresentation | undefined {
  const selected = selectDshWorkflowTools(
    options,
    agent,
    roleOverride,
    workerOverride,
    toolNames,
    decideGrant,
  );
  if (selected === undefined) return undefined;
  const worker = selected.session.worker;
  const broker = options.primaryDiscovery?.(agent)?.name;
  const overview = showWorkflowOverview(
    options,
    agent,
    selected.session,
    selected.tools.map(selected.actual),
  );
  return { ...selected, worker, broker, overview };
}
