import type { AsyncLocalStorage } from "node:async_hooks";
import { createSubLogger, formatError } from "../../../../logger.ts";
import { createWorkerCapabilityTools, createWorkerToolSession } from "../../../worker-tools/index.ts";
import { workerPresentationTools } from "../../../../graph/domain/worker-tools.ts";
import { DshToolFactory, type DshToolDefinition, type DshToolRunContext } from "../tools/tool-factory.ts";
import { usesDshRoleToolDiscovery } from "../preset-discovery.ts";
import {
  inspectDshToolBackend,
  type DshWorkerExecutorFactory,
  type DshWorkerRoot,
  type DshWorkerToolExecution,
  type DshWorkerToolExecutor,
} from "./worker-executor.ts";
import {
  dshWorkerTaskToolAllowed,
  nativeResultContent,
  nativeResultFailed,
  retiredWorkerBackend,
} from "./graph-worker-helpers.ts";
import type {
  DshGraphWorkerRegistry,
  DshWorkerAgent,
  DshWorkerStartupTools,
  DshWorkerToolSchema,
} from "./graph-worker-types.ts";

export interface DshWorkerState {
  startup: DshWorkerStartupTools;
  activated: Set<string>;
  /** Code may inspect a schema without activating a native tool. */
  selected: Set<string>;
  root?: DshWorkerRoot;
  executor?: () => DshWorkerToolExecutor;
  refresh?: (grant: DshWorkerStartupTools) => void;
  captureStep?: (step: object) => void;
}

export type DshWorkerCall = DshToolRunContext & { token?: unknown; toolStep?: object };

export interface DshWorkerPrepareContext {
  readonly tools: DshGraphWorkerRegistry;
  readonly createExecutor?: DshWorkerExecutorFactory;
  readonly rolePromptOf?: (agent: DshWorkerAgent, startup: DshWorkerStartupTools) => string;
  readonly prepared: WeakMap<DshWorkerAgent, DshWorkerState>;
  readonly workerSessions: Set<string>;
  readonly disposers: Array<() => void>;
  /** Adopt per-agent owned disposers so agent disposal/boundary close releases them. */
  readonly adoptOwned: (agent: DshWorkerAgent, owned: readonly (() => void)[]) => void;
  readonly isWorker: (agent?: DshWorkerAgent) => boolean;
  readonly descriptorStartup: (agent?: DshWorkerAgent) => DshWorkerStartupTools | undefined;
  readonly grantOf: (agent?: DshWorkerAgent) => DshWorkerStartupTools;
  readonly catalogOf: (agent: DshWorkerAgent, toolSet?: unknown) => readonly DshWorkerToolSchema[] | undefined;
  readonly checkAvailability: (agent: DshWorkerAgent, grant: DshWorkerStartupTools) => void;
  readonly visibleToWorker: (name: string, grant: DshWorkerStartupTools, activated?: Set<string>) => boolean;
  readonly calls: AsyncLocalStorage<DshWorkerCall>;
  nextSubcall(): number;
}

const log = createSubLogger("dsh-graph-worker-prepare");

function isWorkerCapabilityTool(value: unknown): value is DshToolDefinition {
  if (value === null || typeof value !== "object") return false;
  const tool = value as Record<string, unknown>;
  const output = tool.output;
  return typeof tool.name === "string" &&
    typeof tool.description === "string" &&
    typeof tool.execute === "function" &&
    output !== null && typeof output === "object" &&
    typeof (output as { render?: unknown }).render === "function";
}

/** Serialize a worker tool result for display without throwing on hostile values. */
function serializeWorkerResult(result: unknown): string {
  try {
    return JSON.stringify(result) ?? "null";
  } catch {
    return "[unserializable result]";
  }
}

function releaseOwned(owned: readonly (() => void)[]): void {
  for (const dispose of [...owned].reverse()) {
    try {
      dispose();
    } catch (error) {
      log.debug("dsh graph worker rollback disposer failed", { error: formatError(error) });
    }
  }
}

/**
 * Prepare one graph worker's scoped tool surface.
 *
 * Split from `installDshGraphWorkerBoundary`, which still owns the guard,
 * catalog reads and event wiring: this module owns only the per-agent
 * activation, backend projection/executor selection, role section registration
 * and discovery/code presentation tools, with every cross-cutting capability
 * injected through {@link DshWorkerPrepareContext}.
 */
export function prepareDshGraphWorker(
  boundary: DshWorkerPrepareContext,
  agent?: DshWorkerAgent,
  admitted = false,
  startup: DshWorkerStartupTools = {},
): void {
    if (!agent || (!admitted && !boundary.isWorker(agent)) || boundary.prepared.has(agent)) return;
    const owner = agent.ctx;
    const scoped = owner?.tools;
    if (!scoped) throw new Error("Graph workers require a scoped tool registry");
    // A host may publish the child after the async start scope has already closed.
    const state: DshWorkerState = { startup: { ...boundary.descriptorStartup(agent), ...startup }, activated: new Set(), selected: new Set() };
    boundary.prepared.set(agent, state);
    const sessionId = agent.session?.id ?? agent.id;
    const owned: (() => void)[] = [];
    try {
      const rolePromptOf = boundary.rolePromptOf;
      if (rolePromptOf) {
        const registry = agent.ctx?.systemPrompt;
        if (!registry) throw new Error("Graph workers require an agent-scoped system-prompt registry");
        // Validate the worker role prompt before publishing the section; an
        // unresolvable role must fail preparation instead of registering a
        // section that throws during prompt assembly.
        rolePromptOf(agent, state.startup);
        owned.push(registry.section({ name: "rolebox:role", order: 50, interpolate: false, text: () => rolePromptOf(agent, state.startup) }));
      }
      let invoke = boundary.tools.execute ? (execution: DshWorkerToolExecution) => boundary.tools.execute!(execution) : undefined;
      const worker = (scoped.setRoot || scoped.setExecutor) && boundary.createExecutor?.(agent);
      const roleDiscovery = usesDshRoleToolDiscovery({ agent });
      const backend = worker && roleDiscovery
        ? inspectDshToolBackend(boundary.tools, agent, worker, boundary.createExecutor?.parentScopeOf, Reflect.get(agent, retiredWorkerBackend) === true)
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
        let grant = boundary.grantOf(agent);
        // DSH forbids a root from reading ctx.tools recursively, including the
        // parent's registry. Refresh outside root lookups; the guard separately
        // rechecks the current grant on each actual execution.
        state.refresh = current => { grant = current; };
        const visible = (name: string) => boundary.visibleToWorker(name, grant, state.activated);
        ownBackend(scoped.setRoot({
          register: tool => root.register(tool),
          include: source => backend?.inheritedRoot ? () => {} : root.include(source),
          get: (name, scope) => visible(name) ? root.get(name, scope) : undefined,
          getAll: scope => root.getAll(scope).filter(tool => visible(tool.name)),
        }));
        const refresh = () => { grant = boundary.grantOf(agent); };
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
            const grant = boundary.grantOf(agent);
            return executorOf().describe(definitions.filter(tool => boundary.visibleToWorker(tool.name, grant, state.activated)));
          },
          execute: input => executorOf().execute(input),
        }));
      } else {
        const native = scoped.presentAs?.("native");
        if (native) owned.push(native);
      }
      if (sessionId) boundary.workerSessions.add(sessionId);
      const grant = boundary.grantOf(agent);
      boundary.checkAvailability(agent, grant);
      const presentation = grant.toolPresentation ?? { mode: "native" };
      if (presentation.mode === "native") {
        boundary.adoptOwned(agent, owned);
        return;
      }
      const discoveryOnly = presentation.mode === "discover" && roleDiscovery;
      if (!discoveryOnly && worker && "captureStep" in worker) state.captureStep = worker.captureStep;
      if (!scoped.register || (!state.root && !boundary.tools.schemas) || !invoke) {
        throw new Error("Worker discovery and code presentation require scoped registration, tool schemas and registry execution");
      }
      const catalogFor = (outer: DshWorkerCall): readonly DshWorkerToolSchema[] => {
        const catalog = boundary.catalogOf(agent, outer.toolSet);
        if (catalog === undefined) throw new Error("Worker tool catalog is unavailable");
        return catalog;
      };
      const sessionFor = (outer: DshWorkerCall) => createWorkerToolSession({
        presentation,
        allowedTools: () => {
          const current = boundary.grantOf(agent);
          return catalogFor(outer).filter(tool => dshWorkerTaskToolAllowed(tool.name, current.inheritedTools))
            .map(tool => tool.name);
        },
        registry: {
          list: () => catalogFor(outer).map(schema => {
            const definition = (state.root ? state.root.get(schema.name, agent) : boundary.tools.get?.(schema.name, agent)) as { output?: { schema?: unknown } } | undefined;
            return { name: schema.name, description: schema.description, inputSchema: schema.parameters,
              ...(definition?.output?.schema === undefined ? {} : { outputSchema: definition.output.schema }),
            };
          }),
          invoke: async (name, args, executionContext) => {
            const result = await invoke!({ name, arguments: args, agent,
              callId: `${outer.callId}:worker:${boundary.nextSubcall()}`, rootCallId: outer.rootCallId ?? outer.callId,
              ...(outer.token === undefined ? {} : { parent: outer.token }),
              ...(outer.toolStep === undefined ? {} : { toolStep: outer.toolStep }),
              ...(outer.toolSet === undefined ? {} : { toolSet: outer.toolSet }), signal: executionContext.signal });
            if (result !== null && typeof result === "object") {
              const delivered = result as { additionalContexts?: unknown; concludesTurn?: unknown };
              if (delivered.additionalContexts !== undefined) {
                if (!Array.isArray(delivered.additionalContexts)) {
                  throw new Error("Worker tool result additionalContexts must be an array");
                }
                for (const context of delivered.additionalContexts) outer.deferContext(context);
              }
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
          const outer = boundary.calls.getStore();
          if (!outer || outer.agent !== agent) throw new Error("Worker tool invocation requires its original host execution");
          return sessionFor(outer);
        },
        formatResult: result => ({ output: serializeWorkerResult(result), metadata: {
          nativeResult: result, ...(nativeResultFailed(result) ? { error: true } : {}),
        } }),
      }));
      for (const name of workerPresentationTools(presentation)) {
        const compiled = capabilities[name];
        if (!isWorkerCapabilityTool(compiled)) {
          throw new Error(`Worker capability tool is unavailable: ${name}`);
        }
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
          execute: (args, execution) => boundary.calls.run(execution, () => execute(args, execution)),
        }));
      }
      boundary.adoptOwned(agent, owned);
    } catch (error) {
      releaseOwned(owned);
      boundary.prepared.delete(agent);
      if (sessionId) boundary.workerSessions.delete(sessionId);
      throw error;
    }
}
