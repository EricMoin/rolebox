import type { DshGraphWorkerRegistry, DshWorkerAgent, DshWorkerToolSchema } from "./graph-worker.ts";
import type { DshToolDefinition } from "../tools/tool-factory.ts";

export type DshWorkerToolExecution = Parameters<NonNullable<DshGraphWorkerRegistry["execute"]>>[0];

export interface DshWorkerToolExecutor {
  describe(tools: readonly DshToolDefinition[]): { schemas: readonly DshWorkerToolSchema[]; knownNames?: readonly string[] };
  execute(input: unknown): Promise<unknown>;
}

export interface DshWorkerRoot {
  include(source: Pick<DshWorkerRoot, "get" | "getAll">): () => void;
  register(tool: DshToolDefinition): () => void;
  get(name: string, scope?: DshWorkerAgent): DshToolDefinition | undefined;
  getAll(scope?: DshWorkerAgent): readonly DshToolDefinition[];
}

type NativeToolBackend = {
  invoke(execution: DshWorkerToolExecution): Promise<unknown>;
} & ({ executor: DshWorkerToolExecutor } | {
  registry: DshWorkerRoot;
  captureStep(step: object): void;
});

type ScopeParent = (agent: DshWorkerAgent) => DshWorkerAgent | undefined;
export type DshWorkerExecutorFactory = ((agent: DshWorkerAgent) => NativeToolBackend) & { parentScopeOf?: ScopeParent };

export interface DshHostToolSelections extends DshGraphWorkerRegistry {
  selectRoot?(agent?: DshWorkerAgent): DshWorkerRoot;
  selectExecutor?(agent?: DshWorkerAgent): DshWorkerToolExecutor;
}

/** Inspect the host's model-facing projection, including custom executor and PTC entries. */
export function readDshEffectiveToolCatalog(tools: DshHostToolSelections, agent: DshWorkerAgent, toolSet?: unknown) {
  if (tools.getAll) return tools.getAll(agent);
  if (tools.selectExecutor && tools.definitions) return tools.selectExecutor(agent).describe(tools.definitions(agent, toolSet)).schemas;
  // An executor host without a projection reader cannot safely expose its raw bindings.
  return tools.setExecutor || agent.ctx?.tools?.setExecutor ? [] : tools.schemas?.(agent);
}

/** Only the host's unmodified, inherited native backend can take a scoped presentation. */
export function inspectDshToolBackend(tools: DshHostToolSelections, agent: DshWorkerAgent, native: NativeToolBackend,
  parentScopeOf?: ScopeParent, replacing = false): { canProject: boolean; inheritedRoot?: Pick<DshWorkerRoot, "get" | "getAll">; inheritedExecutor?: () => DshWorkerToolExecutor } {
  if (!parentScopeOf) return { canProject: false };
  const parent = parentScopeOf(agent);
  const root = "registry" in native;
  const select = (scope?: DshWorkerAgent) => root ? tools.selectRoot?.(scope) : tools.selectExecutor?.(scope);
  const inherited = select(parent);
  const nativePrototype = Object.getPrototypeOf(root ? native.registry : native.executor);
  const methods = root ? ["get", "getAll"] : ["describe", "execute"];
  const isNative = (candidate: unknown) => !!candidate && Object.getPrototypeOf(candidate) === nativePrototype &&
    methods.every(name => !Object.hasOwn(candidate, name));
  if (!isNative(inherited)) return { canProject: false };
  try {
    if (select(agent) !== inherited) return { canProject: false };
  } catch (error) {
    // Both supported hosts retain a tombstone when our previous projection unloads.
    const code = (error as { code?: string }).code;
    if (!replacing || (code !== "TOOL_REGISTRY_UNAVAILABLE" && code !== "TOOL_EXECUTOR_UNAVAILABLE")) throw error;
  }
  const current = () => {
    const selected = select(parentScopeOf(agent));
    if (!isNative(selected)) {
      throw new Error("The inherited DSH tool backend changed. Start a new session to use its tool presentation.");
    }
    return selected;
  };
  if (!root) return { canProject: true, inheritedExecutor: () => current() as DshWorkerToolExecutor };
  // Using the preset's original root keeps its direct registrations, inclusions
  // and per-Agent resolution. Resolve it again so withdrawals stay effective.
  return { canProject: true, inheritedRoot: {
    get: (name, scope) => (current() as DshWorkerRoot).get(name, scope),
    getAll: scope => (current() as DshWorkerRoot).getAll(scope),
  } };
}

interface PipelineOutcome { kind: "post-result" | "final-result"; result: unknown }
interface WorkerPipeline {
  prepare(input: DshWorkerToolExecution): Promise<{ exec: unknown } & ({ kind: "dispatch" } | PipelineOutcome)>;
  dispatch(exec: unknown): Promise<PipelineOutcome>;
  complete(exec: unknown, outcome: PipelineOutcome): Promise<unknown>;
}

export interface DshWorkerExecutorContext {
  get(name: string): unknown;
  inject?(services: string[], callback: (context: DshWorkerExecutorContext) => Promise<void>): PromiseLike<unknown>;
}

/** Resolve executor plugins through the host loader so its Cordis and SDK instances stay aligned. */
export async function loadDshWorkerExecutorFactory(context: DshWorkerExecutorContext,
  mode: "registry" | "executor" = "executor"): Promise<DshWorkerExecutorFactory> {
  if (!context.get("loader") || !context.inject) throw new Error("Scoped graph worker executors require the dsh plugin loader and service injection");
  let factory: DshWorkerExecutorFactory | undefined;
  await context.inject(["loader"], async injected => {
    const loader = injected.get("loader") as { import(name: string): Promise<unknown> };
    const scope = await loader.import("@deepseek-ai/dsh-scope").catch(() => undefined) as { scopeParentOf?: ScopeParent } | undefined;
    type Source = { get(name: string, scope?: DshWorkerAgent, step?: object): DshToolDefinition | undefined };
    type Pipeline = new (context: unknown, source?: Source) => WorkerPipeline;
    const run = (pipeline: WorkerPipeline) => async (execution: DshWorkerToolExecution) => {
      const prepared = await pipeline.prepare(execution);
      const outcome = prepared.kind === "dispatch" ? await pipeline.dispatch(prepared.exec) : prepared;
      return pipeline.complete(prepared.exec, outcome);
    };
    if (mode === "registry") {
      const { NativeToolRegistry, ToolExecutionPipeline } = await loader.import("@deepseek-ai/dsh-tools/pipeline") as {
        NativeToolRegistry: new () => DshWorkerRoot;
        ToolExecutionPipeline: Pipeline;
      };
      factory = agent => {
        const registry = new NativeToolRegistry();
        const bindings = new WeakMap<object, Map<string, DshToolDefinition>>();
        const pipeline = new ToolExecutionPipeline(agent.ctx, {
          get(name, scope, step) {
            const current = registry.get(name, scope);
            return !step || bindings.get(step)?.get(name) === current ? current : undefined;
          },
        });
        return { registry, invoke: run(pipeline), captureStep(step) {
          // A broker may call tools hidden from direct model declarations. Pin
          // their identities so a replacement during the step cannot run.
          if (bindings.has(step)) return;
          bindings.set(step, new Map(registry.getAll(agent).map(tool => [tool.name, tool])));
        } };
      };
      factory.parentScopeOf = scope?.scopeParentOf;
      return;
    }
    const [native, pipeline] = await Promise.all([
      loader.import("@deepseek-ai/dsh-tool-executor-native") as Promise<{ NativeToolExecutor: new (context: unknown) => DshWorkerToolExecutor }>,
      loader.import("@deepseek-ai/dsh-tools/pipeline") as Promise<{ ToolExecutionPipeline: Pipeline }>,
    ]);
    factory = agent => {
      const executor = new native.NativeToolExecutor(agent.ctx);
      const invocation = new pipeline.ToolExecutionPipeline(agent.ctx);
      return { executor, invoke: run(invocation) };
    };
    factory.parentScopeOf = scope?.scopeParentOf;
  });
  if (!factory) throw new Error("The dsh plugin loader did not activate for graph worker executors");
  return factory;
}
