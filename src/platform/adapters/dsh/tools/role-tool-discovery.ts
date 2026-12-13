import { z } from "zod";
import { createSubLogger, formatError } from "../../../../logger.ts";
import { pageToolCatalog, uniqueToolCatalog } from "../../../worker-tools/catalog.ts";
import type { DshWorkerAgent, DshWorkerToolSchema } from "../execution/graph-worker.ts";
import { inspectDshToolBackend, readDshEffectiveToolCatalog, type DshHostToolSelections, type DshWorkerExecutorFactory,
  type DshWorkerRoot, type DshWorkerToolExecutor } from "../execution/worker-executor.ts";
import { usesDshRoleToolDiscovery } from "../preset-discovery.ts";
import { readDshSessionEvents } from "../session/session-events.ts";
import type { DshToolDefinition } from "./tool-factory.ts";

const log = createSubLogger("dsh-role-tool-discovery");

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

interface DshRoleToolDiscoveryOptions {
  tools: DshHostToolSelections & {
    schemas?(agent?: DshWorkerAgent, toolSet?: unknown): readonly DshWorkerToolSchema[];
  };
  subscribe(
    event: string,
    listener: (...args: unknown[]) => unknown,
    options?: boolean | { prepend?: boolean },
  ): (() => void) | void;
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
  disclosedInStep?: { step: unknown; names: Set<string> };
  roleId?: string;
  root?: Pick<DshWorkerRoot, "get" | "getAll">;
  executor?: () => DshWorkerToolExecutor;
  disposers: Array<() => void>;
}

const workerOnly = new Set(["graph_submit_outcome", "graph_worker_tools", "graph_worker_code"]);
// The Agent survives a plugin reload, including one that reloads this module.
const retiredSurface = Symbol.for("rolebox.dsh.workbench.discovery.retired");
// Execute-time validation. The host's enforced raw JSON Schema subset has no
// bounds keywords (minimum/maxLength/minItems are rejected), so the model-
// facing schema below mirrors only the types/enums while these limits stay
// enforced inside execute().
const directoryArgs = z.object({
  action: z.enum(["list", "search", "describe"]),
  query: z.string().max(4096).optional(),
  offset: z.number().int().nonnegative().optional(),
  limit: z.number().int().min(1).max(100).optional(),
  name: z.string().min(1).max(1024).optional(),
  names: z.array(z.string().min(1).max(1024)).min(1).max(50).optional(),
});

function stepTokenOf(execution: { toolStep?: unknown; toolSet?: unknown }): unknown {
  return execution.toolStep ?? execution.toolSet;
}

function markDisclosedInStep(state: PrimarySurface, step: unknown, name: string) {
  if (step === undefined) return;
  if (state.disclosedInStep?.step !== step) {
    state.disclosedInStep = { step, names: new Set([name]) };
  } else {
    state.disclosedInStep.names.add(name);
  }
}

function wasDisclosedInStep(state: PrimarySurface, step: unknown, name: string): boolean {
  return step !== undefined && state.disclosedInStep?.step === step && state.disclosedInStep.names.has(name);
}

function formatAutoDisclosure(tool: DshWorkerToolSchema): string {
  return [
    `Tool ${JSON.stringify(tool.name)} was not loaded yet and has now been enabled for your next step. Review its schema below and retry the call.`,
    JSON.stringify({ name: tool.name, description: tool.description, inputSchema: tool.parameters }),
  ].join("\n");
}

export function installDshRoleToolDiscovery(options: DshRoleToolDiscoveryOptions) {
  const surfaces = new Map<DshWorkerAgent, PrimarySurface>();
  const subscriptions: Array<() => void> = [];
  const { tools } = options;

  function currentRole(agent: DshWorkerAgent, state: PrimarySurface) {
    const role = options.roleOf(agent);
    if (state.roleId !== role.id) {
      state.roleId = role.id;
      state.selected.clear();
      state.disclosedInStep = undefined;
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
      state.disclosedInStep = undefined;
      return (name: string) => name !== state.name;
    }
    const role = currentRole(agent, state);
    return (name: string) => name === state.name ||
      ((role.preload?.includes(name) || state.selected.has(name)) && allowed(role.id, name));
  }

  function selectTools(agent: DshWorkerAgent, state: PrimarySurface, found: readonly DshWorkerToolSchema[], step: unknown) {
    const visible = visibility(agent, state);
    let changed = false;
    for (const tool of found) {
      const wasVisible = visible(tool.name);
      if (!state.selected.has(tool.name)) {
        state.selected.add(tool.name);
        changed = true;
      }
      if (!wasVisible) markDisclosedInStep(state, step, tool.name);
    }
    if (changed) options.notifyChange?.();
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
      description: "Find tools available to your role. List or search for names; describe one exact name or a list of names to expose their schemas for direct use on your next step.",
      parameters: {
        type: "object", additionalProperties: false, required: ["action"],
        properties: {
          action: { type: "string", enum: ["list", "search", "describe"] },
          query: { type: "string" }, offset: { type: "integer" }, limit: { type: "integer" },
          name: { type: "string", description: "Exact tool name to describe." },
          names: { type: "array", items: { type: "string" }, description: "Multiple exact tool names to describe in one call." },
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
          const step = stepTokenOf(execution as { toolStep?: unknown; toolSet?: unknown });
          if (args.names === undefined) {
            const tool = args.name ? catalog.find(candidate => candidate.name === args.name) : undefined;
            if (!tool) throw new Error("describe requires the exact name of a tool available to this role.");
            selectTools(agent, state, [tool], step);
            return { name: tool.name, description: tool.description, inputSchema: tool.parameters };
          }
          const requested = [...new Set([...(args.name ? [args.name] : []), ...args.names])];
          const byName = new Map(catalog.map(tool => [tool.name, tool]));
          const found: DshWorkerToolSchema[] = [];
          const unavailable: string[] = [];
          for (const toolName of requested) {
            const tool = byName.get(toolName);
            if (tool) found.push(tool);
            else unavailable.push(toolName);
          }
          if (!found.length) {
            throw new Error(`describe requires exact names of tools available to this role. Unavailable: ${unavailable.join(", ")}.`);
          }
          selectTools(agent, state, found, step);
          return {
            tools: found.map(tool => ({ name: tool.name, description: tool.description, inputSchema: tool.parameters })),
            ...(unavailable.length ? { unavailable } : {}),
          };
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

  function on(
    event: string,
    listener: (...args: unknown[]) => unknown,
    listenerOptions?: boolean | { prepend?: boolean },
  ) {
    const dispose = options.subscribe(event, listener, listenerOptions);
    if (dispose) subscriptions.push(dispose);
  }
  /** Run prepare from host event callbacks without throwing into host dispatch. */
  function prepareSafely(agent: DshWorkerAgent | undefined): void {
    if (!agent) return;
    try {
      prepare(agent);
    } catch (err) {
      log.warn("Role tool discovery preparation failed", { error: formatError(err) });
    }
  }
  // A blank DSH session can still rebind to a different preset, including a
  // different executor. At turn/start its preset is locked and tool admission
  // has not yet captured the first model step.
  on("session/event", (session, event) => {
    if (!isRecord(event) || event.type !== "turn/start") return;
    if (!isRecord(session) || typeof session.id !== "string") return;
    try {
      prepareSafely(options.agentOf(session.id));
    } catch (err) {
      log.warn("Role tool discovery session/event handler failed", { error: formatError(err) });
    }
  });
  on("agent/created", payload => {
    if (!isRecord(payload) || payload.source !== "resume" || !isRecord(payload.agent)) return;
    const agent = payload.agent as unknown as DshWorkerAgent;
    try {
      if (readDshSessionEvents(agent.session).some(event => event.type === "turn/start")) {
        prepareSafely(agent);
      }
    } catch (err) {
      log.warn("Role tool discovery agent/created handler failed", { error: formatError(err) });
    }
  });
  on("agent/disposed", payload => {
    if (!isRecord(payload) || !isRecord(payload.agent)) return;
    try {
      release(payload.agent as unknown as DshWorkerAgent);
    } catch (err) {
      log.warn("Role tool discovery agent/disposed handler failed", { error: formatError(err) });
    }
  });

  // Auto-disclose authorized tools called before describe() so the model receives
  // their schema immediately and can retry on the next step without an extra
  // role_tools(describe) round-trip. Prepended so approval prompts do not fire
  // before the tool is even disclosed.
  on("tools/pre-execute", (rawExec, next) => {
    const proceed = next as () => unknown;
    const exec = rawExec as {
      name?: string;
      agent?: DshWorkerAgent;
      parent?: unknown;
      toolSet?: unknown;
      toolStep?: unknown;
    };
    const agent = exec?.agent;
    const state = agent && surfaces.get(agent);
    if (!agent || !state || exec.parent !== undefined || !exec.name || exec.name === state.name ||
        !usesDshRoleToolDiscovery({ agent }) || options.skipAgent(agent)) {
      return proceed();
    }
    const visible = visibility(agent, state);
    const step = stepTokenOf(exec);
    if (wasDisclosedInStep(state, step, exec.name)) {
      return {
        kind: "deny",
        reason: `Tool ${JSON.stringify(exec.name)} was just enabled during this step and was not executed yet. Retry it on your next step.`,
        info: { name: "ToolDisclosureNotice", code: "TOOL_DISCLOSED" },
      };
    }
    if (visible(exec.name)) return proceed();
    const tool = authorizedCatalog(agent, exec.toolSet).find(candidate => candidate.name === exec.name);
    if (!tool) return proceed();
    selectTools(agent, state, [tool], step);
    return {
      kind: "deny",
      reason: formatAutoDisclosure(tool),
      info: { name: "ToolDisclosureNotice", code: "TOOL_DISCLOSED" },
    };
  }, { prepend: true });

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
      if (state) { state.selected.clear(); state.disclosedInStep = undefined; options.notifyChange?.(); }
    },
    dispose() {
      for (const dispose of subscriptions.splice(0).reverse()) dispose();
      for (const agent of surfaces.keys()) release(agent);
    },
  };
}
