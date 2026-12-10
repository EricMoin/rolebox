import type { OutcomeHost } from "../../../../graph/host/outcome-host.ts";
import type { GraphToolName } from "../../../../graph/host/tool-binding.ts";
import type { WorkerToolPresentation } from "../../../../graph/domain/worker-tools.ts";
import type { DshToolDefinition } from "../tools/tool-factory.ts";
import type { DshEventSource } from "../session/session-events.ts";
import type { DshSystemPromptRegistry } from "../context/system-prompt.ts";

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

export interface WorkerPromptSection {
  readonly name: string;
  readonly text: string;
  readonly complete?: boolean;
  readonly retire?: boolean;
  readonly replacement?: string;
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

export type DshGraphWorkerGrantHost = Pick<OutcomeHost, "workerPrincipalOf"> &
  Partial<Pick<OutcomeHost, "workerDeclaredToolsOf" | "workerToolPresentationOf" | "workerToolGrantOf">>;

export interface DshWorkerStartupTools {
  readonly agent?: string;
  readonly declaredTools?: readonly string[];
  readonly inheritedTools?: readonly string[];
  readonly toolPresentation?: WorkerToolPresentation;
  readonly delegationTools?: readonly GraphToolName[];
}
