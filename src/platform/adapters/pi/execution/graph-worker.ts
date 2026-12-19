import { createGraphToolSet } from "../../../../graph/tools/graph-tools.ts";
import { createOutcomeGraphTools } from "../../../../graph/tools/index.ts";
import { createGraphWaitTool } from "../../../../graph/tools/wait.ts";
import { GraphWait } from "../../../../graph/application/graph-wait.ts";
import { invokeGraphWorkerChannel, WORKER_CHANNEL_GRAPH_TOOLS } from "../../../../graph/application/worker-channel.ts";
import {
  WORKER_DELEGATION_GRAPH_TOOLS,
  isGraphToolName,
  isWorkerTaskTool,
  workerPresentationTools,
  type GraphToolName,
} from "../../../../graph/domain/worker-tools.ts";
import type { CanonicalToolContext, CanonicalToolDef } from "../../../types.ts";
import { PiToolFactory, toPiResult } from "../tools/tool-factory.ts";
import { createWorkerCapabilityTools, createWorkerToolSession, WorkerToolAccessError } from "../../../worker-tools/index.ts";
import { parsePiWorkerToolConfig, piWorkerToolAllowed, validatePiWorkerTools } from "../tools/worker-tools.ts";

interface PiWorkerApi {
  registerTool(tool: unknown): void;
  getAllTools?(): readonly { name: string; description: string; parameters: unknown }[];
  setActiveTools?(names: string[]): void;
  on?(event: string, listener: (event: { toolName?: string }, context: { shutdown(): void }) => unknown): unknown;
}

interface PiLoadoutShape {
  readonly declared?: readonly { readonly name?: unknown }[];
}

export function registerPiGraphWorker(pi: PiWorkerApi): boolean {
  const endpoint = process.env.ROLEBOX_GRAPH_WORKER_ENDPOINT;
  const token = process.env.ROLEBOX_GRAPH_WORKER_TOKEN;
  const routeFile = process.env.ROLEBOX_GRAPH_WORKER_ROUTE;
  const configuration = process.env.ROLEBOX_GRAPH_WORKER_TOOLS;
  if (!endpoint && !token) return false;
  // Scrub the channel credentials/configuration from the environment before
  // validating them: an incomplete channel must not leave its secret behind.
  delete process.env.ROLEBOX_GRAPH_WORKER_ENDPOINT;
  delete process.env.ROLEBOX_GRAPH_WORKER_TOKEN;
  delete process.env.ROLEBOX_GRAPH_WORKER_ROUTE;
  delete process.env.ROLEBOX_GRAPH_WORKER_TOOLS;
  if (!endpoint || !token) throw new Error("Incomplete graph worker channel");
  let config: ReturnType<typeof parsePiWorkerToolConfig> | undefined;
  let hostGetAllTools: NonNullable<PiWorkerApi["getAllTools"]> | undefined;
  let hostSetActiveTools: NonNullable<PiWorkerApi["setActiveTools"]> | undefined;
  let hostOn: NonNullable<PiWorkerApi["on"]> | undefined;
  if (configuration !== undefined) {
    // Validate the host surface and parse the configuration BEFORE any tool is
    // registered so a bad configuration fails without half-registered tools.
    if (!pi.getAllTools || !pi.setActiveTools || !pi.on) {
      throw new Error("Pi graph tool presentation requires getAllTools, setActiveTools and lifecycle hooks");
    }
    hostGetAllTools = pi.getAllTools;
    hostSetActiveTools = pi.setActiveTools;
    hostOn = pi.on;
    config = parsePiWorkerToolConfig(configuration);
  }
  const definitions: Record<string, CanonicalToolDef> = {
    ...createOutcomeGraphTools(createGraphToolSet()),
    graph_wait: createGraphWaitTool(new GraphWait("")),
  };
  const factory = new PiToolFactory();
  // THE FACE IS THE CHANNEL'S OWN (one declaration, not a second literal), plus
  // the downward delegation tools the host grant named for this worker role.
  const registrationNames: string[] = [...WORKER_CHANNEL_GRAPH_TOOLS];
  for (const name of config?.delegationTools ?? []) {
    if (!WORKER_DELEGATION_GRAPH_TOOLS.includes(name) || registrationNames.includes(name)) continue;
    registrationNames.push(name);
  }
  for (const name of registrationNames) {
    // A CHECKED LOOKUP: the surface is a `Record<string, …>`, so the definition
    // may be absent and is refused by name rather than asserted present. A
    // missing definition means this build would hand the worker a tool it
    // cannot serve, so it fails the registration loudly.
    const definition: CanonicalToolDef | undefined = definitions[name];
    if (definition === undefined) {
      throw new Error(`This build ships no ${name} definition, so the graph worker channel cannot expose it`);
    }
    const compiled = factory.compileAll({ [name]: {
      ...definition,
      execute: (args, context) => invokeGraphWorkerChannel({ endpoint, token, routeFile }, name, args, context?.abort),
    } });
    pi.registerTool(compiled[name]);
  }
  if (config !== undefined && hostGetAllTools !== undefined && hostSetActiveTools !== undefined && hostOn !== undefined) {
    const proxies = new Set(config.proxies.map(tool => tool.name));
    const capabilityNames = workerPresentationTools(config.presentation);
    const capabilitySet: ReadonlySet<string> = new Set(capabilityNames);
    const runtimePresentation = config.presentation ?? { mode: "native" as const };
    const delegationNames: readonly GraphToolName[] = config.delegationTools ?? [];
    const baseVisible: readonly string[] = [...new Set([
      ...config.baseline,
      "graph_submit_outcome",
      ...delegationNames,
      ...capabilityNames,
      ...(config.presentation?.preload ?? []),
    ])];
    let visible = new Set<string>(baseVisible);
    for (const tool of config.proxies) {
      pi.registerTool({ name: tool.name, label: tool.name, description: tool.description, parameters: tool.inputSchema,
        execute: async (_callId: string, args: Record<string, unknown>, signal?: AbortSignal) =>
          toPiResult(await invokeGraphWorkerChannel({ endpoint, token, routeFile }, tool.name, args, signal)),
      });
    }
    const granted = (name: string): boolean =>
      piWorkerToolAllowed(name, config) || capabilitySet.has(name);
    const syncActive = (): void => {
      hostSetActiveTools(hostGetAllTools()
        .filter(tool => granted(tool.name))
        .filter(tool => runtimePresentation.mode !== "discover" || visible.has(tool.name))
        .map(tool => tool.name));
    };
    const sessionFor = (context: CanonicalToolContext) => createWorkerToolSession({
      presentation: runtimePresentation,
      allowedTools: () => hostGetAllTools()
        .filter(tool => piWorkerToolAllowed(tool.name, config))
        .map(tool => tool.name),
      registry: {
        list: () => hostGetAllTools().map(tool => ({ name: tool.name, description: tool.description,
          inputSchema: tool.parameters, source: proxies.has(tool.name) ? "rolebox" : "pi" })),
        invoke: async (name, args, execution) => {
          if (!isWorkerTaskTool(name) || !piWorkerToolAllowed(name, config)
            || !hostGetAllTools().some(tool => tool.name === name)) {
            throw new WorkerToolAccessError(`Tool ${name} is unavailable or not authorized for this worker`);
          }
          if (context.hostToolCall === undefined) {
            throw new Error(`Pi cannot broker ${name} because host tool execution is unavailable in this context`);
          }
          // A discovery broker call executes through the host pipeline, which
          // only calls active direct tools: activate the granted target for
          // the call (the next agent start resets the discover surface).
          if (runtimePresentation.mode === "discover" && !visible.has(name)) {
            visible.add(name);
            syncActive();
          }
          return context.hostToolCall(name, args, { signal: execution.signal });
        },
      },
      activate: tools => {
        for (const tool of tools) visible.add(tool.name);
        syncActive();
      },
    });
    const capabilityDefinitions = createWorkerCapabilityTools({ resolveSession: context => sessionFor(context) });
    const capabilities = factory.compileAll(capabilityDefinitions);
    if (runtimePresentation.mode === "code") {
      const declaredInCode = (name: string): boolean =>
        capabilitySet.has(name) ||
        (isGraphToolName(name) && piWorkerToolAllowed(name, config)) ||
        (config.presentation?.preload ?? []).includes(name);
      const prepareLoadout = (loadout: PiLoadoutShape | undefined) => {
        const hiddenDeclarations = (Array.isArray(loadout?.declared) ? loadout.declared : [])
          .map(tool => tool?.name)
          .filter((name): name is string => typeof name === "string" && !declaredInCode(name));
        return hiddenDeclarations.length > 0 ? { hiddenDeclarations } : undefined;
      };
      for (const name of capabilityNames) {
        const compiled = capabilities[name];
        if (typeof compiled === "object" && compiled !== null) {
          (compiled as Record<string, unknown>).prepareLoadout = prepareLoadout;
        }
      }
    }
    for (const name of capabilityNames) pi.registerTool(capabilities[name]);
    let failed = false;
    const prepare = (_event: unknown, context: { shutdown(): void }) => {
      try {
        // Discover-mode activations last for one turn: each run starts from the
        // baseline/preload/capability surface again instead of growing forever.
        visible = new Set(baseVisible);
        const available = hostGetAllTools();
        validatePiWorkerTools(config, available);
        const names = available.filter(tool => granted(tool.name))
          .filter(tool => runtimePresentation.mode !== "discover" || visible.has(tool.name))
          .map(tool => tool.name);
        hostSetActiveTools(names);
      } catch (error) {
        failed = true;
        hostSetActiveTools([]);
        context.shutdown();
        throw error;
      }
    };
    hostOn("session_start", prepare);
    hostOn("before_agent_start", prepare);
    hostOn("tool_call", event => {
      const name = event.toolName ?? "";
      if (failed || !granted(name)) {
        return { block: true, reason: `Tool ${name} is not granted to this graph worker` };
      }
    });
  }
  return true;
}
