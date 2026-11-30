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

export type DshWorkerExecutorFactory = (agent: DshWorkerAgent) => {
  invoke(execution: DshWorkerToolExecution): Promise<unknown>;
} & ({ executor: DshWorkerToolExecutor } | {
  registry: DshWorkerRoot;
  captureStep(step: object): void;
});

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
  });
  if (!factory) throw new Error("The dsh plugin loader did not activate for graph worker executors");
  return factory;
}
