/**
 * ConversationService worker delivery path for the Antigravity graph host.
 */

import type {
  OutcomeDispatchEffectKey,
  OutcomeDispatchRequest,
} from "../../../../graph/outcome/dispatch-effects.ts";
import type { OutcomeHost } from "../../../../graph/host/outcome-host.ts";
import type { DeliveredInputView } from "../../../../graph/host/index.ts";
import type { SessionInfo } from "../../../types.ts";
import { findGraphWorkerRole } from "../../../../prompt/graph-worker.ts";
import { formatError } from "../../../../logger.ts";
import type { AntigravityGraphHostOptions } from "./graph-host-types.ts";
import { isAttemptStopped } from "./graph-host-store.ts";
import { buildWorkerAttemptPromptParts } from "./graph-host-support.ts";

export interface ConversationServiceWorkerOptions {
  readonly options: AntigravityGraphHostOptions;
  readonly host: OutcomeHost;
  readonly log: { warn(message: string): void };
  readonly isClosed: () => boolean;
  readonly launchTtlMs: number;
}

export class ConversationServiceWorkerLauncher {
  constructor(private readonly deps: ConversationServiceWorkerOptions) {}

  async start(
    request: OutcomeDispatchRequest,
    effect: OutcomeDispatchEffectKey,
    parentID?: string,
    inputView?: DeliveredInputView,
    expired: () => boolean = () => false,
  ): Promise<void> {
    const { options, host, log } = this.deps;
    let session: SessionInfo | undefined;
    let confirmed = false;
    try {
      const role = request.agent ? findGraphWorkerRole(options.roles, request.agent) : undefined;
      if (!role) throw new Error("The graph worker role is not installed");

      const promptParts = [
        role.prompt,
        ...buildWorkerAttemptPromptParts(request, inputView),
      ].filter(Boolean);

      session = await options.sessions.createWorkerConversation({
        directory: options.directory,
        agent: role.id,
        parentID,
        promptText: promptParts.join("\n\n"),
        title: `rolebox graph ${request.nodeId} (${role.id})`,
        workerGraph: {
          graphId: request.graphId,
          nodeId: request.nodeId,
          attemptId: request.attemptId,
          effectId: effect.effectId,
        },
        launchTtlMs: this.deps.launchTtlMs,
      });

      if (this.deps.isClosed()) {
        const reason = "Antigravity worker delivery aborted because the graph host closed";
        const created = session;
        session = undefined;
        await this.discardCreatedWorker(created.id, reason);
        return;
      }
      if (!host.confirmExecution(effect, { executionId: session.id })) {
        throw new Error("The Antigravity execution could not be bound to this attempt");
      }
      confirmed = true;
      if (expired() || isAttemptStopped(options.storeRoot, request)) {
        await host.deliverCancelIntents(request.graphId);
        return;
      }

      await options.sessions.wait(session.id);
      if (this.deps.isClosed()) {
        options.sessions.clearWorkerLaunchForConversation(session.id);
        return;
      }

      const observation = host.recordExecutionObservation(request.graphId, request.attemptId);
      if (observation.kind === "failed") {
        await host.failObservedExecution(request.graphId, request.nodeId, request.attemptId);
      } else if (observation.kind === "completed") {
        await host.complete(request.graphId, request.attemptId);
      }
    } catch (error) {
      const detail = formatError(error).message;
      log.warn(
        `Antigravity worker delivery failed for ${request.graphId}/${request.attemptId}: ${detail}`,
      );
      if (session && !confirmed) {
        const created = session;
        await this.discardCreatedWorker(
          created.id,
          `Antigravity worker delivery failed: ${detail}`,
        );
      }
      if (!this.deps.isClosed()) {
        host.reportDeliveryFailure(
          effect,
          `Antigravity worker delivery failed: ${detail}; the execution claim is retained. ` +
            "Check ConversationService connectivity and retry explicitly.",
        );
      }
    }
  }

  async discardCreatedWorker(conversationId: string, reason: string): Promise<void> {
    try {
      await this.deps.options.sessions.discardWorkerConversation(conversationId, reason);
    } catch (error) {
      this.deps.log.warn(
        `Antigravity worker cleanup failed for ${conversationId}: ${formatError(error).message}`,
      );
    }
  }
}
