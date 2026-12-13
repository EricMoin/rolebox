/**
 * Antigravity declared-graph execution host (`graph_*` tools).
 *
 * Wires rolebox's shared `GraphApplication` (v2 outcome engine) and `GraphWait`
 * onto Antigravity in two modes:
 *   1. **ConversationService mode** (when `ANTIGRAVITY_LS_ADDRESS` and
 *      `ANTIGRAVITY_CSRF_TOKEN` are present): workers launch directly via
 *      `ConversationService/CreateConversation` and completion is watched over
 *      `GetConversation`.
 *   2. **Host-driven subagent mode** (default in Antigravity plugins, where
 *      dynamic LS credentials are not injected into stdio MCP servers):
 *      `graph_declare`, `graph_status`, `graph_control`, and `graph_wait`
 *      surface ready attempts as `pending_subagent_dispatches` carrying exact
 *      `define_subagent` (for private nested child roles) and `invoke_subagent`
 *      arguments. Antigravity's `SessionStart`/`PreInvocation`/`PreToolUse`
 *      hooks consume each one-shot launch token to bind the worker's
 *      host-trusted `conversationId`, `PostToolUse` tracks `invoke_subagent`
 *      launch, and `Stop` records worker termination for natural/failed runs.
 *
 * This module is the compatible public facade. Focused sibling modules own the
 * pure payload/result helpers (`graph-host-support.ts`), graph-store reads
 * (`graph-host-store.ts`), deadline scheduling (`deadline-scheduler.ts`),
 * host-driven runtime state (`host-driven-*.ts`), and ConversationService
 * delivery (`conversation-service-worker.ts`).
 */

import type { CanonicalToolDef } from "../../../types.ts";
import { GraphApplication } from "../../../../graph/application/graph-application.ts";
import { GraphWait } from "../../../../graph/application/graph-wait.ts";
import { createGraphWaitTool } from "../../../../graph/tools/wait.ts";
import type {
  OutcomeExecutionQuery,
} from "../../../../graph/outcome/dispatch-effects.ts";
import type { HostDispatchDelivery } from "../../../../graph/host/index.ts";
import type { HostExecutionObservation, OutcomeHost } from "../../../../graph/host/outcome-host.ts";
import { findGraphWorkerRole } from "../../../../prompt/graph-worker.ts";
import { createSubLogger, formatError } from "../../../../logger.ts";
import { ConversationServiceWorkerLauncher } from "./conversation-service-worker.ts";
import { DeadlineScheduler } from "./deadline-scheduler.ts";
import type {
  AntigravityGraphHostOptions,
  AntigravitySubagentDispatch,
  AntigravityUnrecoverableDispatch,
} from "./graph-host-types.ts";
import { readAttemptTimeoutMs } from "./graph-host-store.ts";
import {
  DEFAULT_HOST_DRIVEN_LAUNCH_TTL_MS,
  extractToolGraphId,
  resolveGraphIdArg,
  validateAntigravityGraphTargets,
} from "./graph-host-support.ts";
import { HostDrivenRuntime } from "./host-driven-runtime.ts";

export type {
  AntigravityDefineSubagentSpec,
  AntigravityGraphHostOptions,
  AntigravityInvokeSubagentSpec,
  AntigravitySubagentDispatch,
  AntigravitySubagentModel,
  AntigravityUnrecoverableDispatch,
} from "./graph-host-types.ts";

export class AntigravityGraphHost {
  readonly application: GraphApplication;
  readonly host: OutcomeHost;
  private closed = false;
  private readonly waits: GraphWait;
  private readonly launchTtlMs: number;
  private readonly scheduler: DeadlineScheduler;
  private readonly runtime: HostDrivenRuntime;
  private readonly launcher: ConversationServiceWorkerLauncher;
  private readonly log = createSubLogger("antigravity-graph");

  constructor(private readonly options: AntigravityGraphHostOptions) {
    const pollIntervalMs = options.pollIntervalMs ?? 250;
    this.launchTtlMs = options.launchTtlMs ?? DEFAULT_HOST_DRIVEN_LAUNCH_TTL_MS;

    // Best-effort GC of stale launch/confirmation/terminal files left by prior processes.
    options.sessions.stateStore.pruneStaleWorkerFiles();

    this.scheduler = new DeadlineScheduler((error) => {
      this.log.warn(`Antigravity graph deadline callback failed: ${formatError(error).message}`);
    });

    const query: OutcomeExecutionQuery = {
      lookup(probe) {
        const confirmed = options.sessions.stateStore.readConfirmedWorker(
          probe.effect.graphId,
          probe.effect.attemptId,
        );
        if (confirmed) {
          return {
            kind: "created",
            execution: { executionId: confirmed.conversationId },
          };
        }
        return {
          kind: "unknown",
          reason: "Antigravity subagent worker has not been confirmed by a child lifecycle hook yet",
        };
      },
    };

    const deliver: HostDispatchDelivery = (request, effect, invocation, inputView) => {
      if (this.closed) throw new Error("Antigravity graph host closed");
      if (request.toolPresentation && request.toolPresentation.mode !== "native") {
        throw new Error("Antigravity graph workers currently support native tool presentation only");
      }
      if (!request.agent || !findGraphWorkerRole(options.roles, request.agent)) {
        throw new Error("The graph worker role is not installed");
      }

      if (!this.useConversationService) {
        this.runtime.enqueueDispatch(request, effect, invocation?.sessionId, inputView);
        return;
      }

      const timeout = readAttemptTimeoutMs(options.storeRoot, request);
      let expired = false;
      let timer: ReturnType<DeadlineScheduler["arm"]> | undefined;
      if (timeout !== undefined && timeout > 0) {
        timer = this.scheduler.arm(timeout, () => {
          expired = true;
          void this.runtime.expire(request, invocation?.sessionId).catch((error) =>
            this.log.warn(
              `Antigravity graph timeout could not be recorded: ${formatError(error).message}`,
            ),
          );
        });
      }

      void this.launcher
        .start(request, effect, invocation?.sessionId, inputView, () => expired)
        .finally(() => {
          timer?.cancel();
        });
    };

    this.application = GraphApplication.open({
      workspaceDir: options.directory,
      storeRoot: options.storeRoot,
      env: options.env ?? process.env,
      deliver,
      query,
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
        if (this.runtime.hasHostDrivenObservation(entry.executionId)) {
          return "unsupported";
        }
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
          reason: this.useConversationService
            ? "Antigravity ConversationService does not expose a conversation abort RPC"
            : "Antigravity host-driven subagents are cancelled via native manage_subagents",
        }),
      },
    });

    this.host = this.application.host;
    this.waits = new GraphWait(options.storeRoot);
    this.runtime = new HostDrivenRuntime({
      options,
      host: this.host,
      scheduler: this.scheduler,
      waits: this.waits,
      log: this.log,
      isClosed: () => this.closed,
      pollIntervalMs,
      launchTtlMs: this.launchTtlMs,
    });
    this.launcher = new ConversationServiceWorkerLauncher({
      options,
      host: this.host,
      log: this.log,
      isClosed: () => this.closed,
      launchTtlMs: this.launchTtlMs,
    });
  }

  /** Whether ConversationService LS credentials are configured in the environment. */
  get useConversationService(): boolean {
    return this.options.sessions.client.configured;
  }

  createTools(): Record<string, CanonicalToolDef> {
    const agentOf = (id?: string) => this.options.sessions.agentOf(id);
    const baseWaitTool = createGraphWaitTool(this.waits);
    const tools: Record<string, CanonicalToolDef> = {
      ...this.application.createTools(agentOf),
      ...this.host.bindTools({ graph_wait: baseWaitTool }, agentOf),
    };

    return Object.fromEntries(
      Object.entries(tools).map(([name, tool]) => [
        name,
        {
          ...tool,
          execute: async (input, context) => {
            if (name === "graph_declare") {
              validateAntigravityGraphTargets(this.options.roles, input.declaration, context.agent);
            }

            const targetGraphId = resolveGraphIdArg(input);

            // Sync hook-confirmed worker executions, launch TTL expiry, retry
            // supersession, and Stop events before running any graph operation.
            if (!this.useConversationService) {
              await this.runtime.syncWorkers(targetGraphId);
            }

            if (name === "graph_wait" && !this.useConversationService) {
              const waitArgs = input as {
                graph_id?: string;
                run_id?: string;
                timeout_ms?: number;
                include_output?: boolean;
              };
              if (
                typeof waitArgs.graph_id === "string" &&
                this.runtime.isDeclaringSession(waitArgs.graph_id, context.sessionID)
              ) {
                return this.runtime.executeWait(
                  {
                    graph_id: waitArgs.graph_id,
                    run_id: waitArgs.run_id,
                    timeout_ms: waitArgs.timeout_ms,
                    include_output: waitArgs.include_output,
                  },
                  context,
                );
              }
            }

            const result = await tool.execute(input, context);

            if (!this.useConversationService) {
              if (name === "graph_submit_outcome") {
                this.runtime.evictSettledSubmittedAttempt(input, result);
              }
              const resolvedGraphId = extractToolGraphId(name, input, result) ?? targetGraphId;
              await this.runtime.syncWorkers(resolvedGraphId);
              if (
                resolvedGraphId &&
                (name === "graph_declare" || name === "graph_status" || name === "graph_control")
              ) {
                return this.runtime.augmentWithHostDispatches(
                  name,
                  resolvedGraphId,
                  context.sessionID,
                  result,
                );
              }
            }

            return result;
          },
        } satisfies CanonicalToolDef,
      ]),
    );
  }

  /**
   * Synchronize hook-written worker confirmations, launch token state transitions,
   * retry supersession, post-restart durable confirmations/terminals, and `Stop`
   * terminal states into `OutcomeHost`. Never throws on per-entry errors.
   */
  async syncHostDrivenWorkers(targetGraphId?: string): Promise<void> {
    if (this.closed) return;
    return this.runtime.syncWorkers(targetGraphId);
  }

  /**
   * Return unlaunched host-driven subagent dispatches for `graphId`, scoped
   * strictly to the graph's declaring session and current active run/attempts
   * so worker credentials are never exposed to unrelated conversations and
   * superseded or expired attempts are never re-surfaced.
   */
  pendingDispatchesFor(
    graphId: string,
    sessionId: string,
    opts: { excludeDispatched?: boolean } = {},
  ): AntigravitySubagentDispatch[] {
    if (!graphId || !sessionId) return [];
    return this.runtime.pendingDispatchesFor(graphId, sessionId, opts);
  }

  /**
   * Detect active current-run attempts whose in-memory dispatch payload was
   * lost across an MCP server restart before any worker confirmed execution.
   */
  unrecoverableDispatchesFor(graphId: string): AntigravityUnrecoverableDispatch[] {
    return this.runtime.unrecoverableDispatchesFor(graphId);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.scheduler.dispose();
    this.runtime.close();
    this.waits.close();
    this.application.close();
  }

  private observe(id: string): HostExecutionObservation {
    const hostDriven = this.runtime.getHostDrivenObservation(id);
    if (hostDriven) return hostDriven;
    const reading = this.options.sessions.executionState(id);
    return reading.kind === "failed" || reading.kind === "unknown"
      ? { kind: reading.kind, reason: reading.reason ?? "Antigravity execution state unavailable" }
      : { kind: reading.kind };
  }
}
