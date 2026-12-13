import { createGraphToolSet } from "../../../../graph/tools/graph-tools.ts";
import { createOutcomeGraphTools } from "../../../../graph/tools/index.ts";
import { invokeGraphWorkerChannel, WORKER_CHANNEL_GRAPH_TOOLS } from "../../../../graph/application/worker-channel.ts";
import type { CanonicalToolDef } from "../../../types.ts";
import { PiToolFactory, toPiResult } from "../tools/tool-factory.ts";
import { createWorkerCapabilityTools, createWorkerToolSession } from "../../../worker-tools/index.ts";
import { workerPresentationTools } from "../../../../graph/domain/worker-tools.ts";
import { parsePiWorkerToolConfig, piWorkerToolAllowed, validatePiWorkerTools } from "../tools/worker-tools.ts";

interface PiWorkerApi {
  registerTool(tool: unknown): void;
  getAllTools?(): readonly { name: string; description: string; parameters: unknown }[];
  setActiveTools?(names: string[]): void;
  on?(event: string, listener: (event: { toolName?: string }, context: { shutdown(): void }) => unknown): unknown;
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
  const definitions = createOutcomeGraphTools(createGraphToolSet());
  const factory = new PiToolFactory();
  // THE FACE IS THE CHANNEL'S OWN (one declaration, not a second literal): the
  // names this process registers and the names the channel will serve are the
  // same list, typed by the closed vocabulary.
  for (const name of WORKER_CHANNEL_GRAPH_TOOLS) {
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
    const baseVisible: readonly string[] = [
      ...config.baseline,
      ...capabilityNames,
      ...(config.presentation?.preload ?? []),
    ];
    let visible = new Set<string>(baseVisible);
    for (const tool of config.proxies) {
      pi.registerTool({ name: tool.name, label: tool.name, description: tool.description, parameters: tool.inputSchema,
        execute: async (_callId: string, args: Record<string, unknown>, signal?: AbortSignal) =>
          toPiResult(await invokeGraphWorkerChannel({ endpoint, token, routeFile }, tool.name, args, signal)),
      });
    }
    const runtime = createWorkerToolSession({
      presentation: config.presentation ?? { mode: "native" },
      allowedTools: () => hostGetAllTools().filter(tool => piWorkerToolAllowed(tool.name, config)).map(tool => tool.name),
      registry: {
        list: () => hostGetAllTools().map(tool => ({ name: tool.name, description: tool.description,
          inputSchema: tool.parameters, source: proxies.has(tool.name) ? "rolebox" : "pi" })),
        invoke: async name => { throw new Error(`Pi cannot broker ${name} through the complete host tool_call hooks. Describe it, then use the activated native tool.`); },
      },
      activate: tools => {
        for (const tool of tools) visible.add(tool.name);
        hostSetActiveTools([...visible].filter(name => piWorkerToolAllowed(name, config) || capabilitySet.has(name)));
      },
    });
    const capabilityDefinitions = createWorkerCapabilityTools({ resolveSession: () => runtime });
    const discovery = capabilityDefinitions.graph_worker_tools;
    if (discovery) discovery.description = "List, search, or describe tools granted to this worker. Describing a tool activates its native tool for the next model turn; call that native tool to execute it through host tool_call hooks. The call action is unsupported on Pi.";
    const capabilities = factory.compileAll(capabilityDefinitions);
    for (const name of capabilityNames) pi.registerTool(capabilities[name]);
    let failed = false;
    const prepare = (_event: unknown, context: { shutdown(): void }) => {
      try {
        // Discover-mode activations last for one turn: each run starts from the
        // baseline/preload/capability surface again instead of growing forever.
        visible = new Set(baseVisible);
        const available = hostGetAllTools();
        validatePiWorkerTools(config, available);
        const names = available.filter(tool => piWorkerToolAllowed(tool.name, config) || capabilitySet.has(tool.name))
          .filter(tool => config.presentation === undefined || config.presentation.mode === "native" || visible.has(tool.name))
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
      if (failed || (!piWorkerToolAllowed(name, config) && !capabilitySet.has(name))) {
        return { block: true, reason: `Tool ${name} is not granted to this graph worker` };
      }
    });
  }
  return true;
}
