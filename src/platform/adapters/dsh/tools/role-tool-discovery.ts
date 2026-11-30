import { z } from "zod";
import { pageToolCatalog, uniqueToolCatalog } from "../../../worker-tools/catalog.ts";
import type { DshWorkerAgent, DshWorkerToolSchema } from "../execution/graph-worker.ts";
import { inspectDshToolBackend, readDshEffectiveToolCatalog, type DshHostToolSelections, type DshWorkerExecutorFactory,
  type DshWorkerRoot, type DshWorkerToolExecutor } from "../execution/worker-executor.ts";
import { usesDshRoleToolDiscovery } from "../preset-discovery.ts";
import { readDshSessionEvents } from "../session/session-events.ts";
import type { DshToolDefinition } from "./tool-factory.ts";

interface DshRoleToolDiscoveryOptions {
  tools: DshHostToolSelections & {
    schemas?(agent?: DshWorkerAgent, toolSet?: unknown): readonly DshWorkerToolSchema[];
  };
  subscribe(event: string, listener: (...args: unknown[]) => unknown): (() => void) | void;
  createExecutor?: DshWorkerExecutorFactory;
  agentOf(id: string): DshWorkerAgent | undefined;
  skipAgent(agent: DshWorkerAgent): boolean;
  roleOf(agent: DshWorkerAgent): { id?: string; preload?: readonly string[] };
  canonicalName(actualName: string): string | undefined;
  allowed(roleId: string | undefined, actualName: string): boolean;
  notifyChange?(): void;
}

interface PrimarySurface {
  name: string;
  selected: Set<string>;
  roleId?: string;
  root?: Pick<DshWorkerRoot, "get" | "getAll">;
  executor?: () => DshWorkerToolExecutor;
  disposers: Array<() => void>;
}

const workerOnly = new Set(["graph_submit_outcome", "graph_worker_tools", "graph_worker_code"]);
// The Agent survives a plugin reload, including one that reloads this module.
const retiredSurface = Symbol.for("rolebox.dsh.workbench.discovery.retired");
const directoryArgs = z.object({
  action: z.enum(["list", "search", "describe"]),
  query: z.string().max(4096).optional(),
  offset: z.number().int().nonnegative().optional(),
  limit: z.number().int().min(1).max(100).optional(),
  name: z.string().min(1).max(1024).optional(),
});

export function installDshRoleToolDiscovery(options: DshRoleToolDiscoveryOptions) {
  const surfaces = new Map<DshWorkerAgent, PrimarySurface>();
  const subscriptions: Array<() => void> = [];
  const { tools } = options;

  function currentRole(agent: DshWorkerAgent, state: PrimarySurface) {
    const role = options.roleOf(agent);
    if (state.roleId !== role.id) {
      state.roleId = role.id;
      state.selected.clear();
    }
    return role;
  }

  function allowed(roleId: string | undefined, name: string) {
    return !workerOnly.has(options.canonicalName(name) ?? name) && options.allowed(roleId, name);
  }

  function catalogOf(agent: DshWorkerAgent, toolSet?: unknown) {
    const state = surfaces.get(agent);
    const catalog = state?.root?.getAll(agent) ??
      (state?.executor && tools.definitions ? state.executor().describe(tools.definitions(agent, toolSet)).schemas : readDshEffectiveToolCatalog(tools, agent, toolSet));
    return state ? catalog?.filter(tool => tool.name !== state.name) : catalog;
  }

  function visibility(agent: DshWorkerAgent, state: PrimarySurface) {
    if (!usesDshRoleToolDiscovery({ agent })) {
      state.selected.clear();
      return (name: string) => name !== state.name;
    }
    const role = currentRole(agent, state);
    return (name: string) => name === state.name ||
      ((role.preload?.includes(name) || state.selected.has(name)) && allowed(role.id, name));
  }

  function authorizedCatalog(agent: DshWorkerAgent, toolSet?: unknown) {
    const state = surfaces.get(agent);
    if (!state || !usesDshRoleToolDiscovery({ agent })) return [];
    const role = currentRole(agent, state);
    return uniqueToolCatalog((catalogOf(agent, toolSet) ?? []).filter(tool => allowed(role.id, tool.name)));
  }

  function directory(agent: DshWorkerAgent, state: PrimarySurface): DshToolDefinition {
    return {
      name: state.name,
      description: "Find tools available to your role. List or search for names; describe one exact name to expose its schema for direct use on your next step.",
      parameters: {
        type: "object", additionalProperties: false, required: ["action"],
        properties: {
          action: { type: "string", enum: ["list", "search", "describe"] },
          query: { type: "string" }, offset: { type: "integer" }, limit: { type: "integer" }, name: { type: "string" },
        },
      },
      output: { schema: {}, render: (_args, value) => [{ type: "text", text: JSON.stringify(value) }] },
      async execute(input, execution) {
        execution.signal.throwIfAborted();
        if (execution.agent !== agent || surfaces.get(agent) !== state || !usesDshRoleToolDiscovery({ agent }) || options.skipAgent(agent)) {
          throw new Error("Tool discovery requires its owning role session.");
        }
        const args = directoryArgs.parse(input);
        // rc.5 can admit conditional registrations for just this model step.
        const catalog = authorizedCatalog(agent, execution.toolSet);
        if (args.action === "describe") {
          const tool = catalog.find(tool => tool.name === args.name);
          if (!tool) throw new Error("describe requires the exact name of a tool available to this role.");
          if (!state.selected.has(tool.name)) {
            state.selected.add(tool.name);
            options.notifyChange?.();
          }
          return { name: tool.name, description: tool.description, inputSchema: tool.parameters };
        }
        return pageToolCatalog(catalog, args);
      },
    };
  }

  function release(agent: DshWorkerAgent) {
    const state = surfaces.get(agent);
    surfaces.delete(agent);
    if (state && state.disposers.length) {
      for (const dispose of state.disposers.splice(0).reverse()) dispose();
      Reflect.set(agent, retiredSurface, true);
    }
  }

  function prepare(agent?: DshWorkerAgent) {
    if (!agent || surfaces.has(agent) || !usesDshRoleToolDiscovery({ agent }) || options.skipAgent(agent)) return;
    const scoped = agent.ctx?.tools;
    const factory = options.createExecutor;
    if (!scoped?.register || !factory || (!scoped.setRoot && !scoped.setExecutor)) return;
    const state: PrimarySurface = { name: "", selected: new Set(), disposers: [] };
    const native = factory(agent);
    const backend = inspectDshToolBackend(tools, agent, native, factory.parentScopeOf, Reflect.get(agent, retiredSurface) === true);
    if (!backend.canProject) return;
    surfaces.set(agent, state);
    try {
      if (scoped.setRoot && backend.inheritedRoot && "registry" in native) {
        const root = native.registry;
        root.include(backend.inheritedRoot);
        state.root = root;
        // The original root already includes the host's scoped registrations.
        state.disposers.push(scoped.setRoot({
          register: tool => root.register(tool),
          include: () => () => {},
          get: (name, scope) => visibility(agent, state)(name) ? root.get(name, scope) : undefined,
          getAll: scope => {
            const visible = visibility(agent, state);
            return root.getAll(scope).filter(tool => visible(tool.name));
          },
        }));
      } else if (scoped.setExecutor && backend.inheritedExecutor) {
        const executor = backend.inheritedExecutor;
        state.executor = executor;
        state.disposers.push(scoped.setExecutor({
          describe(definitions) {
            const visible = visibility(agent, state);
            const projection = executor().describe(definitions);
            return { ...projection, schemas: projection.schemas.filter(tool => visible(tool.name)) };
          },
          execute: input => executor().execute(input),
        }));
      } else throw new Error("Role tool discovery requires the scoped native tool adapter for this DSH version.");
      // Disposed agent roots leave a tombstone on DSH. Select the replacement
      // before inspecting the registrations so an in-place plugin reload can bind.
      const catalog = catalogOf(agent) ?? [];
      state.name = "role_tools";
      while (catalog.some(tool => tool.name === state.name)) state.name = "rb_" + state.name;
      state.disposers.push(scoped.register(directory(agent, state)));
      Reflect.deleteProperty(agent, retiredSurface);
    } catch (error) {
      release(agent);
      throw error;
    }
  }

  function on(event: string, listener: (...args: unknown[]) => unknown) {
    const dispose = options.subscribe(event, listener);
    if (dispose) subscriptions.push(dispose);
  }
  // A blank DSH session can still rebind to a different preset, including a
  // different executor. At turn/start its preset is locked and tool admission
  // has not yet captured the first model step.
  on("session/event", (session, event) => {
    if ((event as { type: string }).type === "turn/start") prepare(options.agentOf((session as { id: string }).id));
  });
  on("agent/created", payload => {
    const { agent, source } = payload as { agent: DshWorkerAgent; source?: string };
    if (source === "resume" && readDshSessionEvents(agent.session).some(event => event.type === "turn/start")) prepare(agent);
  });
  on("agent/disposed", payload => release((payload as { agent: DshWorkerAgent }).agent));

  // rc.5 describes a subset of the admitted definitions. A guessed call still
  // passes through the host's guards, including the current role's policy.
  const guard = tools.guard?.(({ name, agent }) => {
    const state = agent && surfaces.get(agent);
    if (!agent || !usesDshRoleToolDiscovery({ agent }) || options.skipAgent(agent) || name === state?.name) return;
    const role = state ? currentRole(agent, state) : options.roleOf(agent);
    if ((state || role.id) && !allowed(role.id, name)) return `Tool ${name} is unavailable to this role.`;
  });
  if (guard) subscriptions.push(guard);

  function selectedToolsOf(agent: DshWorkerAgent): string[] {
    const state = surfaces.get(agent);
    if (!state || !usesDshRoleToolDiscovery({ agent })) return [];
    const visible = visibility(agent, state);
    return (catalogOf(agent) ?? []).map(tool => tool.name).filter(visible);
  }

  return {
    prepare, catalogOf, selectedToolsOf,
    authorizedToolsOf: (agent: DshWorkerAgent) => authorizedCatalog(agent).map(tool => tool.name),
    discoveryNameOf: (agent: DshWorkerAgent) => usesDshRoleToolDiscovery({ agent }) ? surfaces.get(agent)?.name : undefined,
    isDiscoveryTool: (agent: DshWorkerAgent, name: string) => usesDshRoleToolDiscovery({ agent }) && surfaces.get(agent)?.name === name,
    reset(agent: DshWorkerAgent) {
      const state = surfaces.get(agent);
      if (state) { state.selected.clear(); options.notifyChange?.(); }
    },
    dispose() {
      for (const dispose of subscriptions.splice(0).reverse()) dispose();
      for (const agent of surfaces.keys()) release(agent);
    },
  };
}
