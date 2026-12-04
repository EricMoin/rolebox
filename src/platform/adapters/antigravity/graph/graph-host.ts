/**
 * Antigravity declared-graph execution host (`graph_*` tools).
 *
 * Wires rolebox's shared `GraphApplication` (v2 outcome engine) and `GraphWait`
 * onto `AntigravitySessionAdapter`:
 *   - Public roles and direct private children of the acting role are valid
 *     `graph_declare` node targets; another role's private children are refused.
 *   - Workers launch as Antigravity conversations via
 *     `ConversationService/CreateConversation` with their role prompt, attempt
 *     delivery instructions, and `graph_submit_outcome` contract.
 *   - `graph_wait` waits for run completion, stop, or attention without polling
 *     `graph_status`.
 */

import type { ResolvedRole } from "../../../../types.ts";
import type { CanonicalToolDef } from "../../../types.ts";
import { GraphApplication } from "../../../../graph/application/graph-application.ts";
import { GraphWait } from "../../../../graph/application/graph-wait.ts";
import { createGraphWaitTool } from "../../../../graph/tools/wait.ts";
import {
  buildAttemptDeliveryPrompt,
  type DeliveredInputView,
  type HostDispatchDelivery,
} from "../../../../graph/host/index.ts";
import type {
  HostExecutionObservation,
  OutcomeHost,
} from "../../../../graph/host/outcome-host.ts";
import type {
  OutcomeDispatchEffectKey,
  OutcomeDispatchRequest,
} from "../../../../graph/outcome/dispatch-effects.ts";
import {
  buildGraphWorkerToolGrantBlock,
  findGraphWorkerRole,
} from "../../../../prompt/graph-worker.ts";
import { GraphStore } from "../../../../graph/store/graph-store.ts";
import { decodeStoredDefinition } from "../../../../graph/persistence/declared-record.ts";
import { applyGraphControl } from "../../../../graph/control/application.ts";
import { createSubLogger } from "../../../../logger.ts";
import { AntigravitySessionAdapter } from "../session.ts";

export interface AntigravityGraphHostOptions {
  directory: string;
  storeRoot: string;
  roles: readonly ResolvedRole[];
  sessions: AntigravitySessionAdapter;
  env?: Readonly<Record<string, string | undefined>>;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

export class AntigravityGraphHost {
  readonly application: GraphApplication;
  readonly host: OutcomeHost;
  private closed = false;
  private readonly waits: GraphWait;
  private readonly deadlines = new Set<ReturnType<typeof setTimeout>>();
  private readonly log = createSubLogger("antigravity-graph");

  constructor(private readonly options: AntigravityGraphHostOptions) {
    const deliver: HostDispatchDelivery = (request, effect, invocation, inputView) => {
      if (this.closed) throw new Error("Antigravity graph host closed");
      if (!options.sessions.client.configured) {
        throw new Error(
          "Antigravity graph execution requires ANTIGRAVITY_LS_ADDRESS and ANTIGRAVITY_CSRF_TOKEN for ConversationService.",
        );
      }
      if (request.toolPresentation && request.toolPresentation.mode !== "native") {
        throw new Error("Antigravity graph workers currently support native tool presentation only");
      }
      if (!request.agent || !findGraphWorkerRole(options.roles, request.agent)) {
        throw new Error("The graph worker role is not installed");
      }

      const timeout = this.timeoutOf(request);
      let expired = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      if (timeout !== undefined && timeout > 0) {
        const deadline = Date.now() + timeout;
        const arm = () => {
          timer = setTimeout(() => {
            this.deadlines.delete(timer!);
            if (this.closed) return;
            if (Date.now() < deadline) {
              arm();
              return;
            }
            expired = true;
            void this.expire(request, invocation?.sessionId).catch(() =>
              this.log.warn("Antigravity graph timeout could not be recorded"),
            );
          }, Math.min(Math.max(0, deadline - Date.now()), 2_147_483_647));
          timer.unref();
          this.deadlines.add(timer);
        };
        arm();
      }

      void this.start(request, effect, invocation?.sessionId, inputView, () => expired).finally(() => {
        if (timer) {
          clearTimeout(timer);
          this.deadlines.delete(timer);
        }
      });
    };

    this.application = GraphApplication.open({
      workspaceDir: options.directory,
      storeRoot: options.storeRoot,
      env: options.env ?? process.env,
      deliver,
      declareInvocationIdentity: false,
      workerSessionOf: (execution) => execution.executionId,
      workerTaskToolsOf: () => [
        "load_role_skill",
        "load_reference",
        "reference_search",
        "asset_search",
        "asset_inspect",
        "asset_validate",
      ],
      observeExecution: (execution) => this.observe(execution.executionId),
      watchCompletion: (entry, onEnded) => {
        if (this.observe(entry.executionId).kind === "unknown") return "unsupported";
        void options.sessions
          .wait(entry.executionId)
          .then(() => {
            if (!this.closed) onEnded();
          })
          .catch(() => {});
        return "watching";
      },
      cancelExecution: {
        cancel: async () => ({
          kind: "unsupported",
          reason: "Antigravity ConversationService does not expose a conversation abort RPC",
        }),
      },
    });

    this.host = this.application.host;
    this.waits = new GraphWait(options.storeRoot);
  }

  createTools(): Record<string, CanonicalToolDef> {
    const agentOf = (id?: string) => this.options.sessions.agentOf(id);
    const tools: Record<string, CanonicalToolDef> = {
      ...this.application.createTools(agentOf),
      ...this.host.bindTools({ graph_wait: createGraphWaitTool(this.waits) }, agentOf),
    };

    return Object.fromEntries(
      Object.entries(tools).map(([name, tool]) => [
        name,
        {
          ...tool,
          execute: async (input, context) => {
            if (name === "graph_declare") {
              if (!this.options.sessions.client.configured) {
                throw new Error(
                  "Antigravity graph_declare requires ANTIGRAVITY_LS_ADDRESS and ANTIGRAVITY_CSRF_TOKEN for ConversationService.",
                );
              }
              this.validateTargets(input.declaration, context.agent);
            }
            return tool.execute(input, context);
          },
        } satisfies CanonicalToolDef,
      ]),
    );
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const deadline of this.deadlines) clearTimeout(deadline);
    this.deadlines.clear();
    this.waits.close();
    this.application.close();
  }

  private observe(id: string): HostExecutionObservation {
    const reading = this.options.sessions.executionState(id);
    return reading.kind === "failed" || reading.kind === "unknown"
      ? { kind: reading.kind, reason: reading.reason ?? "Antigravity execution state unavailable" }
      : { kind: reading.kind };
  }

  private validateTargets(declaration: unknown, actor: string): void {
    let value = declaration;
    if (typeof value === "string") {
      try {
        value = JSON.parse(value);
      } catch {
        return;
      }
    }
    const nodes = asRecord(value)?.nodes;
    if (!Array.isArray(nodes)) return;

    const own = findGraphWorkerRole(this.options.roles, actor);
    const allowed = new Set([
      ...this.options.roles.map((role) => role.id),
      ...(own?.subagents.map((child) => child.id) ?? []),
    ]);

    for (const node of nodes) {
      const record = asRecord(node);
      if (typeof record?.agent === "string" && !allowed.has(record.agent)) {
        throw new Error(
          "Antigravity graph targets must be public roles or a direct private child of the acting role",
        );
      }
      const presentation = asRecord(record?.toolPresentation);
      if (presentation && presentation.mode !== "native") {
        throw new Error("Antigravity graph workers currently support native tool presentation only");
      }
      const budget = asRecord(record?.budget);
      if (budget && ["max_input_tokens", "max_output_tokens", "max_cost_usd"].some((k) => k in budget)) {
        throw new Error(
          "Antigravity graph workers do not yet report measured token/cost usage. Use execution-count and timeout budgets instead of token/cost ceilings.",
        );
      }
    }
  }

  private timeoutOf(request: OutcomeDispatchRequest): number | undefined {
    const store = GraphStore.openFile(this.options.storeRoot);
    try {
      const row = store.readDefinition(request.graphId);
      const reading = row && decodeStoredDefinition(row);
      if (!reading || reading.kind !== "ok" || reading.declared.plan.planRevision !== request.planRevision) {
        throw new Error("The Antigravity worker's compiled budget could not be read");
      }
      return reading.declared.plan.nodes.find((node) => node.id === request.nodeId)?.budget?.timeout_ms;
    } finally {
      store.close();
    }
  }

  private async expire(request: OutcomeDispatchRequest, parentID?: string): Promise<void> {
    if (this.closed || !parentID) return;
    const store = GraphStore.openFile(this.options.storeRoot);
    try {
      const result = applyGraphControl(store, {
        graphId: request.graphId,
        nodeId: request.nodeId,
        attemptId: request.attemptId,
        command: "timeout",
        reason: "The Antigravity worker exceeded its declared timeout_ms",
        principal: { sessionId: parentID, agentId: this.options.sessions.agentOf(parentID) || undefined },
        at: Date.now(),
      });
      if (result.kind === "applied") await this.host.deliverCancelIntents(request.graphId);
    } finally {
      store.close();
    }
  }

  private stopped(request: OutcomeDispatchRequest): boolean {
    const store = GraphStore.openFile(this.options.storeRoot);
    try {
      return store.readStoppingDecision(request.graphId, request.attemptId) !== undefined;
    } finally {
      store.close();
    }
  }

  private async start(
    request: OutcomeDispatchRequest,
    effect: OutcomeDispatchEffectKey,
    parentID?: string,
    inputView?: DeliveredInputView,
    expired: () => boolean = () => false,
  ): Promise<void> {
    try {
      const role = request.agent ? findGraphWorkerRole(this.options.roles, request.agent) : undefined;
      if (!role) throw new Error("The graph worker role is not installed");

      const promptParts = [
        role.prompt,
        buildAttemptDeliveryPrompt(request, inputView),
        buildGraphWorkerToolGrantBlock(request.declaredTools, request.toolPresentation),
        "Use native Antigravity tools for file and shell operations and call `graph_submit_outcome` to settle your explicit attempt outcome.",
      ].filter(Boolean);

      const session = await this.options.sessions.createWorkerConversation({
        directory: this.options.directory,
        agent: role.id,
        parentID,
        promptText: promptParts.join("\n\n"),
        title: `rolebox graph ${request.nodeId} (${role.id})`,
      });

      if (this.closed) return;
      if (!this.host.confirmExecution(effect, { executionId: session.id })) {
        throw new Error("The Antigravity execution could not be bound to this attempt");
      }
      if (expired() || this.stopped(request)) {
        await this.host.deliverCancelIntents(request.graphId);
        return;
      }

      await this.options.sessions.wait(session.id);
      if (this.closed) return;

      const observation = this.host.recordExecutionObservation(request.graphId, request.attemptId);
      if (observation.kind === "failed") {
        await this.host.failObservedExecution(request.graphId, request.nodeId, request.attemptId);
      } else if (observation.kind === "completed") {
        await this.host.complete(request.graphId, request.attemptId);
      }
    } catch {
      if (!this.closed) {
        this.host.reportDeliveryFailure(
          effect,
          "Antigravity worker delivery failed; the execution claim is retained. Check ConversationService connectivity and retry explicitly.",
        );
      }
    }
  }
}
