import { AsyncLocalStorage } from "node:async_hooks";
import type { OutcomeHost } from "../../../../graph/host/outcome-host.ts";
import {
  declaredToolsAllow,
  workerTaskToolAllowed,
  isGraphToolName,
  type GraphToolName,
  type OutcomeWorkerPrincipal,
} from "../../../../graph/host/tool-binding.ts";
import { workerPresentationTools, type WorkerToolPresentation } from "../../../../graph/domain/worker-tools.ts";
import { createWorkerCapabilityTools, createWorkerToolSession } from "../../../worker-tools/index.ts";
import { DshToolFactory, type DshToolDefinition, type DshToolRunContext } from "../tools/tool-factory.ts";
import type { DshContentBlock } from "../roles/agent-registrar.ts";
import { readDshSessionEvents, type DshEventSource } from "../session/session-events.ts";
import { usesDshRoleToolDiscovery } from "../preset-discovery.ts";
import { inspectDshToolBackend, type DshWorkerExecutorFactory, type DshWorkerRoot, type DshWorkerToolExecution, type DshWorkerToolExecutor } from "./worker-executor.ts";
import type { DshSystemPromptRegistry } from "../context/system-prompt.ts";
import { installDshOutcomeSubmissionRepair } from "./outcome-submission-repair.ts";

export const DSH_GRAPH_WORKER_GRANT: readonly GraphToolName[] = Object.freeze([
  "graph_submit_outcome",
]);

export const DSH_GRAPH_WORKER_TOOLS: readonly string[] = DSH_GRAPH_WORKER_GRANT;

const standardDelegationTools = new Set(["subagent", "subagent_fork", "workflow"]);
const retiredWorkerBackend = Symbol.for("rolebox.dsh.workbench.worker.retired");

export function dshWorkerTaskToolAllowed(name: string, inherited?: readonly string[]): boolean {
  return !standardDelegationTools.has(name) && workerTaskToolAllowed(name, undefined, inherited);
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export interface DshWorkerAgent {
  readonly id?: string;
  readonly session?: DshEventSource & {
    readonly id?: string;
    append?(type: "user/message", data: unknown, intent: { surfaceOp: "append" }): unknown;
  };
  readonly ctx?: { readonly systemPrompt?: Pick<DshSystemPromptRegistry, "section">; readonly tools?: {
    /** DSH generations select native tools with presentAs, setExecutor, or setRoot. */
    presentAs?(mode: "native"): () => void;
    setExecutor?(executor: DshWorkerToolExecutor): () => void;
    setRoot?(root: DshWorkerRoot): () => void;
    register?(definition: DshToolDefinition): () => void;
  } };
}

export interface DshWorkerToolSchema {
  readonly name: string;
  readonly description: string;
  readonly parameters: unknown;
}

interface WorkerPromptSection {
  readonly name: string;
  readonly text: string;
  readonly complete?: boolean;
  readonly retire?: boolean;
  readonly replacement?: string;
}

// The host exposes the effective text but not the owner of a section. Only
// adjust known built-in wording, since a preset can reuse any of these names.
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

function workerGuidance(section: WorkerPromptSection, grant: DshWorkerStartupTools): WorkerPromptSection {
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

export interface DshGraphWorkerRegistry {
  setExecutor?(executor: DshWorkerToolExecutor): () => void;
  setRoot?(root: DshWorkerRoot): () => void;
  guard?(guard: (execution: { readonly name: string; readonly agent?: DshWorkerAgent }) => string | undefined): () => void;
  schemas?(scope?: DshWorkerAgent, toolSet?: unknown): readonly DshWorkerToolSchema[];
  definitions?(scope?: DshWorkerAgent, toolSet?: unknown): readonly DshToolDefinition[];
  getAll?(scope?: DshWorkerAgent): readonly DshToolDefinition[];
  get?(name: string, scope?: DshWorkerAgent): unknown;
  execute?(execution: {
    name: string;
    arguments: Record<string, unknown>;
    agent: DshWorkerAgent;
    callId: string;
    rootCallId?: string;
    parent?: unknown;
    toolSet?: unknown;
    toolStep?: object;
    signal: AbortSignal;
  }): Promise<unknown>;
}

/** Read the calling Agent's catalog from its host generation's scoped registry. */
export function readDshToolCatalog(tools: Pick<DshGraphWorkerRegistry, "schemas" | "getAll">, agent?: DshWorkerAgent, toolSet?: unknown) {
  return tools.schemas?.(agent, toolSet) ?? tools.getAll?.(agent);
}

export type DshGraphWorkerGrantHost = Pick<OutcomeHost, "workerPrincipalOf"> &
  Partial<Pick<OutcomeHost, "workerDeclaredToolsOf" | "workerToolPresentationOf" | "workerToolGrantOf">>;

export interface DshWorkerStartupTools {
  readonly agent?: string;
  readonly declaredTools?: readonly string[];
  readonly inheritedTools?: readonly string[];
  readonly toolPresentation?: WorkerToolPresentation;
  readonly delegationTools?: readonly GraphToolName[];
}

function nativeResultContent(value: unknown): DshContentBlock[] {
  if (value === null || typeof value !== "object") return [];
  const result = value as { content?: unknown; emitted?: unknown[]; value?: unknown };
  if (Array.isArray(result.content)) {
    return result.content.filter((block): block is DshContentBlock =>
      block !== null && typeof block === "object" && typeof block.type === "string");
  }
  return [nativeResultContent(result.value), ...(result.emitted ?? []).map(nativeResultContent)].flat();
}

function nativeResultFailed(value: unknown): boolean {
  if (value === null || typeof value !== "object") return false;
  const result = value as { isError?: unknown; metadata?: { error?: unknown } };
  return result.isError === true || result.metadata?.error === true;
}

/** Keep authorization in the registry guard and filter the worker's model tool surface. */
export function installDshGraphWorkerBoundary(host: DshGraphWorkerGrantHost, tools: DshGraphWorkerRegistry,
  subscribe: (event: string, listener: (...args: unknown[]) => unknown) => (() => void) | void,
  createExecutor?: DshWorkerExecutorFactory,
  rolePromptOf?: (agent: DshWorkerAgent, startup: DshWorkerStartupTools) => string,
  publishedToolNames?: ReadonlyMap<string, string>) {
  const labels = new Map<string, DshWorkerStartupTools>();
  interface WorkerState {
    startup: DshWorkerStartupTools;
    activated: Set<string>;
    /** Code may inspect a schema without activating a native tool. */
    selected: Set<string>;
    root?: DshWorkerRoot;
    executor?: () => DshWorkerToolExecutor;
    refresh?: (grant: DshWorkerStartupTools) => void;
    captureStep?: (step: object) => void;
  }
  const prepared = new WeakMap<DshWorkerAgent, WorkerState>();
  const workerSessions = new Set<string>();
  const starting = new AsyncLocalStorage<{ active: boolean; tools: DshWorkerStartupTools }>();
  type WorkerCall = DshToolRunContext & { token?: unknown; toolStep?: object };
  const calls = new AsyncLocalStorage<WorkerCall>();
  const disposers: (() => void)[] = [];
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
  const grantedToWorker = (name: string, agent?: DshWorkerAgent): boolean => {
    if (isBaselineGraphTool(name)) return true;
    const grant = grantOf(agent);
    if (agent) prepared.get(agent)?.refresh?.(grant);
    return grantedBy(name, grant);
  };
  const guard = tools.guard?.(({ name, agent }) => {
    if (!isWorker(agent) || grantedToWorker(name, agent)) return;
    const submitTool = publishedGraphTool("graph_submit_outcome") ?? "graph_submit_outcome";
    const reason = name === "graph_worker_tools" || name === "graph_worker_code"
      ? "This worker's tool presentation does not enable that entry point."
      : canonicalGraphToolOf(name) === undefined && dshWorkerTaskToolAllowed(name)
        ? "This task tool is unavailable in the session catalog or disabled for the assigned worker role."
        : "Orchestration tools belong to the parent.";
    return `Graph workers may only use their granted tools. ${JSON.stringify(name)} was refused. ${reason} Follow the handoff and use ${submitTool} to settle this attempt.`;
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
  const checkAvailability = (agent: DshWorkerAgent, grant: DshWorkerStartupTools): void => {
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

  };
  let subcall = 0;
  const visibleToWorker = (name: string, grant: DshWorkerStartupTools, activated?: Set<string>): boolean => {
    if (!grantedBy(name, grant)) return false;
    const presentation = grant.toolPresentation;
    return !presentation || presentation.mode === "native" || isGrantedGraphTool(name, grant) ||
      workerPresentationTools(presentation).some(tool => tool === name) ||
      declaredToolsAllow(name, presentation.preload ?? []) || (presentation.mode === "discover" && activated?.has(name) === true);
  };
  const prepare = (agent?: DshWorkerAgent, admitted = false, startup: DshWorkerStartupTools = {}) => {
    if (!agent || (!admitted && !isWorker(agent)) || prepared.has(agent)) return;
    const owner = agent.ctx;
    const scoped = owner?.tools;
    if (!scoped) throw new Error("Graph workers require a scoped tool registry");
    // A host may publish the child after the async start scope has already closed.
    const state: WorkerState = { startup: { ...descriptorStartup(agent), ...startup }, activated: new Set(), selected: new Set() };
    prepared.set(agent, state);
    const sessionId = agent.session?.id ?? agent.id;
    const owned: (() => void)[] = [];
    try {
      if (rolePromptOf) {
        const registry = agent.ctx?.systemPrompt;
        if (!registry) throw new Error("Graph workers require an agent-scoped system-prompt registry");
        rolePromptOf(agent, state.startup);
        owned.push(registry.section({ name: "rolebox:role", order: 50, interpolate: false, text: () => rolePromptOf(agent, state.startup) }));
      }
      let invoke = tools.execute ? (execution: DshWorkerToolExecution) => tools.execute!(execution) : undefined;
      const worker = (scoped.setRoot || scoped.setExecutor) && createExecutor?.(agent);
      const roleDiscovery = usesDshRoleToolDiscovery({ agent });
      const backend = worker && roleDiscovery
        ? inspectDshToolBackend(tools, agent, worker, createExecutor?.parentScopeOf, Reflect.get(agent, retiredWorkerBackend) === true)
        : undefined;
      if (backend && !backend.canProject) {
        throw new Error("Graph workers require a native DSH tool backend to enforce their role grant and expose graph_submit_outcome. The selected tool backend cannot be projected.");
      }
      const ownBackend = (dispose: () => void) => {
        Reflect.deleteProperty(agent, retiredWorkerBackend);
        owned.push(() => {
          dispose();
          if (backend) Reflect.set(agent, retiredWorkerBackend, true);
        });
      };
      if (scoped.setRoot) {
        if (!worker || !("registry" in worker)) throw new Error("Graph workers require the host native tool registry");
        const root = worker.registry;
        if (backend?.inheritedRoot) root.include(backend.inheritedRoot);
        state.root = root;
        invoke = worker.invoke;
        let grant = grantOf(agent);
        // DSH forbids a root from reading ctx.tools recursively, including the
        // parent's registry. Refresh outside root lookups; the guard separately
        // rechecks the current grant on each actual execution.
        state.refresh = current => { grant = current; };
        const visible = (name: string) => visibleToWorker(name, grant, state.activated);
        ownBackend(scoped.setRoot({
          register: tool => root.register(tool),
          include: source => backend?.inheritedRoot ? () => {} : root.include(source),
          get: (name, scope) => visible(name) ? root.get(name, scope) : undefined,
          getAll: scope => root.getAll(scope).filter(tool => visible(tool.name)),
        }));
        const refresh = () => { grant = grantOf(agent); };
        // A real scoped Cordis listener is also released when the worker ends.
        if (owner && "on" in owner && typeof owner.on === "function") {
          owned.push(owner.on("tools/change", refresh));
        }
      } else if (scoped.setExecutor) {
        if (!worker || !("executor" in worker)) throw new Error("Graph workers require the host native tool executor");
        const executorOf = backend?.inheritedExecutor ?? (() => worker.executor);
        state.executor = backend?.inheritedExecutor;
        invoke = execution => {
          executorOf();
          return worker.invoke(execution);
        };
        ownBackend(scoped.setExecutor({
          describe: definitions => {
            const grant = grantOf(agent);
            return executorOf().describe(definitions.filter(tool => visibleToWorker(tool.name, grant, state.activated)));
          },
          execute: input => executorOf().execute(input),
        }));
      } else {
        const native = scoped.presentAs?.("native");
        if (native) owned.push(native);
      }
      if (sessionId) workerSessions.add(sessionId);
      const grant = grantOf(agent);
      checkAvailability(agent, grant);
      const presentation = grant.toolPresentation ?? { mode: "native" };
      if (presentation.mode === "native") {
        disposers.push(...owned);
        return;
      }
      const discoveryOnly = presentation.mode === "discover" && roleDiscovery;
      if (!discoveryOnly && worker && "captureStep" in worker) state.captureStep = worker.captureStep;
      if (!scoped.register || (!state.root && !tools.schemas) || !invoke) {
        throw new Error("Worker discovery and code presentation require scoped registration, tool schemas and registry execution");
      }
      const sessionFor = (outer: WorkerCall) => createWorkerToolSession({
        presentation,
        allowedTools: () => {
          const current = grantOf(agent);
          return (catalogOf(agent, outer.toolSet) ?? []).filter(tool => dshWorkerTaskToolAllowed(tool.name, current.inheritedTools))
            .map(tool => tool.name);
        },
        registry: {
          list: () => catalogOf(agent, outer.toolSet)!.map(schema => {
            const definition = (state.root ? state.root.get(schema.name, agent) : tools.get?.(schema.name, agent)) as { output?: { schema?: unknown } } | undefined;
            return { name: schema.name, description: schema.description, inputSchema: schema.parameters,
              ...(definition?.output?.schema === undefined ? {} : { outputSchema: definition.output.schema }),
            };
          }),
          invoke: async (name, args, context) => {
            const result = await invoke!({ name, arguments: args, agent,
              callId: `${outer.callId}:worker:${++subcall}`, rootCallId: outer.rootCallId ?? outer.callId,
              ...(outer.token === undefined ? {} : { parent: outer.token }),
              ...(outer.toolStep === undefined ? {} : { toolStep: outer.toolStep }),
              ...(outer.toolSet === undefined ? {} : { toolSet: outer.toolSet }), signal: context.signal });
            if (result !== null && typeof result === "object") {
              const delivered = result as { additionalContexts?: unknown[]; concludesTurn?: boolean };
              for (const context of delivered.additionalContexts ?? []) outer.deferContext(context);
              if (delivered.concludesTurn === true) outer.concludeTurn();
            }
            return result;
          },
        },
        activate: descriptors => { for (const descriptor of descriptors) state.activated.add(descriptor.name); },
        onDescribe: name => state.selected.add(name),
      });
      const capabilities = new DshToolFactory().compileAll(createWorkerCapabilityTools({
        discoveryOnly,
        resolveSession: () => {
          const outer = calls.getStore();
          if (!outer || outer.agent !== agent) throw new Error("Worker tool invocation requires its original host execution");
          return sessionFor(outer);
        },
        formatResult: result => ({ output: JSON.stringify(result), metadata: {
          nativeResult: result, ...(nativeResultFailed(result) ? { error: true } : {}),
        } }),
      }));
      for (const name of workerPresentationTools(presentation)) {
        const compiled = capabilities[name] as DshToolDefinition;
        const execute = compiled.execute;
        const render = compiled.output.render;
        owned.push(scoped.register({ ...compiled,
          output: { ...compiled.output, render: (args, value) => {
            const raw = value !== null && typeof value === "object"
              ? (value as { metadata?: { nativeResult?: unknown } }).metadata?.nativeResult : undefined;
            const content = nativeResultContent(raw);
            if (!content.length) return render(args, value);
            return raw !== null && typeof raw === "object" && "content" in raw
              ? content : [...render(args, value), ...content];
          } },
          execute: (args, execution) => calls.run(execution, () => execute(args, execution)),
        }));
      }
      disposers.push(...owned);
    } catch (error) {
      for (const dispose of owned.reverse()) dispose();
      prepared.delete(agent);
      if (sessionId) workerSessions.delete(sessionId);
      throw error;
    }
  };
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
      labels.set(label, grant);
      const scope = { active: true, tools: grant };
      try { return await starting.run(scope, create); }
      finally { scope.active = false; }
    },
    prepare,
    dispose() {
      for (const dispose of disposers.splice(0).reverse()) dispose();
      labels.clear(); workerSessions.clear(); starting.disable(); calls.disable();
    },
  };
}
