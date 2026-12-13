import { AsyncLocalStorage } from "node:async_hooks";
import {
  declaredToolsAllow,
  type OutcomeWorkerPrincipal,
} from "../../../../graph/host/tool-binding.ts";
import { workerPresentationTools } from "../../../../graph/domain/worker-tools.ts";
import type { DshWorkerExecutorFactory } from "./worker-executor.ts";
import { readDshSessionEvents } from "../session/session-events.ts";
import { installDshOutcomeSubmissionRepair } from "./outcome-submission-repair.ts";
import { setBoundedMap } from "../../../collections.ts";
import { createSubLogger, formatError } from "../../../../logger.ts";
import {
  DSH_GRAPH_WORKER_GRANT,
  DSH_GRAPH_WORKER_TOOLS,
  MAX_TRACKED_WORKER_LABELS,
  checkWorkerToolAvailability,
  createWorkerGrantPredicates,
  dshWorkerTaskToolAllowed,
  message,
  nativeResultFailed,
  workerGuardRefusal,
  workerGuidance,
} from "./graph-worker-helpers.ts";
import { prepareDshGraphWorker, type DshWorkerCall, type DshWorkerState } from "./graph-worker-prepare.ts";
import type {
  DshGraphWorkerGrantHost,
  DshGraphWorkerRegistry,
  DshWorkerAgent,
  DshWorkerStartupTools,
  DshWorkerToolSchema,
  WorkerPromptSection,
} from "./graph-worker-types.ts";

export { DSH_GRAPH_WORKER_GRANT, DSH_GRAPH_WORKER_TOOLS, dshWorkerTaskToolAllowed };
export type {
  DshGraphWorkerGrantHost,
  DshGraphWorkerRegistry,
  DshWorkerAgent,
  DshWorkerStartupTools,
  DshWorkerToolSchema,
} from "./graph-worker-types.ts";

/** Read the calling Agent's catalog from its host generation's scoped registry. */
export function readDshToolCatalog(tools: Pick<DshGraphWorkerRegistry, "schemas" | "getAll">, agent?: DshWorkerAgent, toolSet?: unknown) {
  return tools.schemas?.(agent, toolSet) ?? tools.getAll?.(agent);
}

/** Keep authorization in the registry guard and filter the worker's model tool surface. */
export function installDshGraphWorkerBoundary(host: DshGraphWorkerGrantHost, tools: DshGraphWorkerRegistry,
  subscribe: (event: string, listener: (...args: unknown[]) => unknown) => (() => void) | void,
  createExecutor?: DshWorkerExecutorFactory,
  rolePromptOf?: (agent: DshWorkerAgent, startup: DshWorkerStartupTools) => string,
  publishedToolNames?: ReadonlyMap<string, string>) {
  const log = createSubLogger("dsh-graph-worker");
  const labels = new Map<string, DshWorkerStartupTools>();
  const prepared = new WeakMap<DshWorkerAgent, DshWorkerState>();
  const workerSessions = new Set<string>();
  const starting = new AsyncLocalStorage<{ active: boolean; tools: DshWorkerStartupTools }>();
  const calls = new AsyncLocalStorage<DshWorkerCall>();
  /** Boundary-lifetime disposers (guard, subscriptions, repair). */
  const disposers: (() => void)[] = [];
  /** Per-agent disposers released when the agent is disposed or the boundary closes. */
  const agentResources = new Map<DshWorkerAgent, { sessionId?: string; disposers: (() => void)[] }>();
  const releaseDisposers = (items: readonly (() => void)[]): void => {
    for (const dispose of [...items].reverse()) {
      try {
        dispose();
      } catch (error) {
        log.debug("dsh graph worker disposer failed", { error: formatError(error) });
      }
    }
  };
  const releaseAgent = (agent: DshWorkerAgent): void => {
    const owned = agentResources.get(agent);
    if (!owned) return;
    agentResources.delete(agent);
    prepared.delete(agent);
    if (owned.sessionId) workerSessions.delete(owned.sessionId);
    releaseDisposers(owned.disposers.splice(0));
  };
  const adoptOwned = (agent: DshWorkerAgent, owned: readonly (() => void)[]): void => {
    const existing = agentResources.get(agent);
    if (existing) {
      existing.disposers.push(...owned);
      return;
    }
    agentResources.set(agent, { sessionId: agent.session?.id ?? agent.id, disposers: [...owned] });
  };
  const descriptorStartup = (agent?: DshWorkerAgent): DshWorkerStartupTools | undefined => {
    const descriptor = readDshSessionEvents(agent?.session).findLast(event => event.type === "subagent/descriptor");
    const data = descriptor?.data;
    return data !== null && typeof data === "object" && "label" in data && typeof data.label === "string"
      ? labels.get(data.label) : undefined;
  };
  const isWorker = (agent?: DshWorkerAgent) => {
    if (!agent) return false;
    if (prepared.has(agent)) return true;
    const sessionId = agent.session?.id ?? agent.id ?? "";
    if (workerSessions.has(sessionId) || host.workerPrincipalOf(sessionId)) return true;
    return descriptorStartup(agent) !== undefined;
  };
  const grantOf = (agent?: DshWorkerAgent): DshWorkerStartupTools => {
    if (!agent) return { inheritedTools: [] };
    const principal: OutcomeWorkerPrincipal | undefined = host.workerPrincipalOf(agent.session?.id ?? agent.id ?? "");
    if (!principal) return prepared.get(agent)?.startup ?? { inheritedTools: [] };
    try {
      if (host.workerToolGrantOf) return host.workerToolGrantOf(principal);
      return { toolPresentation: host.workerToolPresentationOf?.(principal) };
    } catch { return { inheritedTools: [] }; }
  };
  const grantPredicates = createWorkerGrantPredicates(publishedToolNames);
  const {
    publishedGraphTool,
    canonicalGraphToolOf,
    isBaselineGraphTool,
    isGrantedGraphTool,
    grantedBy,
  } = grantPredicates;
  const grantedToWorker = (name: string, agent?: DshWorkerAgent): boolean => {
    if (isBaselineGraphTool(name)) return true;
    const grant = grantOf(agent);
    if (agent) prepared.get(agent)?.refresh?.(grant);
    return grantedBy(name, grant);
  };
  const guard = tools.guard?.(({ name, agent }) => {
    if (!isWorker(agent) || grantedToWorker(name, agent)) return;
    const submitTool = publishedGraphTool("graph_submit_outcome") ?? "graph_submit_outcome";
    return workerGuardRefusal(name, canonicalGraphToolOf(name), submitTool);
  });
  if (guard) disposers.push(guard);
  const catalogOf = (agent: DshWorkerAgent, toolSet?: unknown): readonly DshWorkerToolSchema[] | undefined => {
    try {
      const state = prepared.get(agent);
      const executor = state?.executor?.();
      if (executor && tools.definitions) return executor.describe(tools.definitions(agent, toolSet)).schemas;
      return state?.root?.getAll(agent) ?? readDshToolCatalog(tools, agent, toolSet);
    }
    catch (error) { throw new Error(`Worker tool catalog is unavailable: ${message(error)}`); }
  };
  const checkAvailability = (agent: DshWorkerAgent, grant: DshWorkerStartupTools): void =>
    checkWorkerToolAvailability(agent, grant, catalogOf);
  let subcall = 0;
  const visibleToWorker = (name: string, grant: DshWorkerStartupTools, activated?: Set<string>): boolean => {
    if (!grantedBy(name, grant)) return false;
    const presentation = grant.toolPresentation;
    return !presentation || presentation.mode === "native" || isGrantedGraphTool(name, grant) ||
      workerPresentationTools(presentation).some(tool => tool === name) ||
      declaredToolsAllow(name, presentation.preload ?? []) || (presentation.mode === "discover" && activated?.has(name) === true);
  };
  const prepareContext = {
    tools,
    createExecutor,
    rolePromptOf,
    prepared,
    workerSessions,
    disposers,
    isWorker,
    descriptorStartup,
    grantOf,
    catalogOf,
    checkAvailability,
    visibleToWorker,
    calls,
    adoptOwned,
    nextSubcall: () => ++subcall,
  };
  const prepare = (agent?: DshWorkerAgent, admitted = false, startup: DshWorkerStartupTools = {}) =>
    prepareDshGraphWorker(prepareContext, agent, admitted, startup);
  const created = subscribe("agent/created", (...args) => {
    const scope = starting.getStore();
    prepare((args[0] as { agent?: DshWorkerAgent }).agent, scope?.active === true, scope?.tools);
  });
  if (created) disposers.push(created);
  const assemble = subscribe("system-prompt/assemble", async (...args) => {
    const assembly = await (args[2] as () => Promise<{ tools?: DshWorkerToolSchema[]; sections?: WorkerPromptSection[] }>)();
    const { scope: agent, toolStep } = args[1] as { scope?: DshWorkerAgent; toolStep?: object };
    if (!isWorker(agent)) return assembly;
    prepare(agent);
    const grant = grantOf(agent);
    const state = agent && prepared.get(agent);
    state?.refresh?.(grant);
    if (toolStep && grant.toolPresentation && grant.toolPresentation.mode !== "native") state?.captureStep?.(toolStep);
    const activated = state?.activated;
    if (agent) checkAvailability(agent, grant);
    return { ...assembly,
      ...(assembly.sections === undefined ? {} : { sections: assembly.sections.map(section => workerGuidance(section, grant)) }),
      // Newer hosts keep tool declarations outside the text presentation waterfall.
      ...(assembly.tools === undefined ? {} : { tools: assembly.tools.filter(tool => visibleToWorker(tool.name, grant, activated)) }),
    };
  });
  if (assemble) disposers.push(assemble);
  const stop = subscribe("agent/pre-step", async (...args) => {
    const decision = await (args[1] as () => Promise<unknown>)();
    const agent = (args[0] as { agent?: DshWorkerAgent }).agent;
    prepare(agent);
    if (agent) prepared.get(agent)?.refresh?.(grantOf(agent));
    return decision;
  });
  if (stop) disposers.push(stop);
  const repair = installDshOutcomeSubmissionRepair(subscribe, isWorker);
  if (repair) disposers.push(repair);
  const disposed = subscribe("agent/disposed", (...args) => {
    const payload = args[0];
    const agent = payload !== null && typeof payload === "object" && "agent" in payload
      ? (payload as { agent?: DshWorkerAgent }).agent : undefined;
    if (!agent) return;
    try {
      releaseAgent(agent);
    } catch (error) {
      log.debug("dsh graph worker agent release failed", { error: formatError(error) });
    }
  });
  if (disposed) disposers.push(disposed);
  return {
    isWorker,
    toolGrantOf: grantOf,
    catalogOf: (agent: DshWorkerAgent) => {
      const grant = grantOf(agent);
      return catalogOf(agent)?.filter(tool => dshWorkerTaskToolAllowed(tool.name, grant.inheritedTools));
    },
    rawCatalogOf: (agent: DshWorkerAgent) => catalogOf(agent),
    selectedToolsOf: (agent: DshWorkerAgent) => [...(prepared.get(agent)?.selected ?? [])],
    roleOf: (agent?: DshWorkerAgent) => agent ? prepared.get(agent)?.startup.agent : undefined,
    async start<T>(label: string, create: () => Promise<T>, startup: DshWorkerStartupTools = {}): Promise<T> {
      if (!guard) throw new Error("This dsh host cannot enforce the graph worker execution guard");
      const grant = { agent: startup.agent, declaredTools: startup.declaredTools, inheritedTools: startup.inheritedTools,
        toolPresentation: startup.toolPresentation,
        ...(startup.delegationTools === undefined ? {} : { delegationTools: startup.delegationTools }) };
      setBoundedMap(labels, label, grant, MAX_TRACKED_WORKER_LABELS);
      const scope = { active: true, tools: grant };
      try { return await starting.run(scope, create); }
      finally { scope.active = false; }
    },
    prepare,
    dispose() {
      for (const agent of [...agentResources.keys()]) releaseAgent(agent);
      releaseDisposers(disposers.splice(0));
      labels.clear(); workerSessions.clear(); starting.disable(); calls.disable();
    },
  };
}
