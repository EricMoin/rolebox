/**
 * Pure lifecycle/projection helpers for the dsh team-session adapter.
 *
 * Everything here preserves the adapter's existing behavior verbatim:
 * bounded peer materialization with late-handle cleanup, option comparison,
 * role-option validation, pending-delivery scrubbing and event projections.
 */

import type { Message } from "../../../types.ts";
import { isRecord } from "./session-log.ts";
import { sessionEvents } from "./session-events.ts";
import type { DshSessionEventLike, DshSessionLike } from "./session-types.ts";
import type {
  DshTeamAgent,
  DshTeamAgentHandle,
  DshTeamAgentOptions,
} from "./team-session-types.ts";

/** Compare persisted and freshly resolved options so a descriptor is only rewritten on a real change. */
export function sameAgentOptions(
  a: DshTeamAgentOptions | undefined,
  b: DshTeamAgentOptions | undefined,
): boolean {
  return a?.provider === b?.provider && a?.model === b?.model
    && a?.reasoningEffort === b?.reasoningEffort && a?.maxTokens === b?.maxTokens;
}

/** Options for a resolved role, or a clear refusal when the role cannot run a turn. */
export function requireAgentOptions(
  roleId: string,
  role: { agentOptions?: DshTeamAgentOptions },
): DshTeamAgentOptions {
  if (!role.agentOptions?.provider || !role.agentOptions.model) {
    throw new Error(`DSH team member role "${roleId}" has no usable provider/model; set model in its role.yaml or configure a host default model`);
  }
  return role.agentOptions;
}

/** Bounded peer materialization; a late handle from a timed-out host is disposed. */
export async function materializeTeamPeer(
  operation: (signal: AbortSignal) => Promise<DshTeamAgentHandle>,
): Promise<DshTeamAgentHandle> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let settled = false;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      if (settled) return;
      const error = new Error("DSH team session setup timed out");
      controller.abort(error);
      reject(error);
    }, 25_000);
  });
  const pending = Promise.resolve().then(() => operation(controller.signal));
  try {
    const handle = await Promise.race([pending, timeout]);
    settled = true;
    return handle;
  } catch (error) {
    settled = true;
    controller.abort(error);
    // A host that ignores the signal may still resolve a handle later; release
    // it instead of leaking the unpublished peer.
    void pending.then(
      handle => {
        try {
          void Promise.resolve(handle.dispose()).catch(() => undefined);
        } catch { /* best-effort late-handle cleanup */ }
      },
      () => undefined,
    );
    throw error;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** Drop queued rolebox-team deliveries before a replay or cancellation. */
export function removePendingTeamDeliveries(agent: DshTeamAgent): void {
  for (const message of [...agent.inbox.nextTurn, ...agent.inbox.nextStep]) {
    const firstText = message.content.find(block => isRecord(block) && block.type === "text");
    if (message.source?.kind === "rolebox" && isRecord(firstText) && typeof firstText.text === "string"
      && firstText.text.startsWith("[rolebox-team ")) agent.inbox.remove(message.id);
  }
}

/** Durable-flush change marker for a team peer session log. */
export function teamSessionMarker(session: DshSessionLike): string {
  const events = sessionEvents(session);
  const last = events.at(-1);
  return `${events.length}:${last?.seq ?? ""}:${last?.time ?? ""}`;
}

/** Derive busy-ness from turn events without waking or mutating the peer. */
export function observeTeamEventsActivity(
  events: readonly DshSessionEventLike[],
): "interrupted" | "idle" {
  let busy = false;
  for (const event of events) {
    if (event.type === "turn/start") busy = true;
    else if (event.type === "turn/end") busy = false;
  }
  return busy ? "interrupted" : "idle";
}

/**
 * Project a team peer's event log into rolebox messages.
 *
 * `turn/start` becomes an empty user marker, `turn/end` an idle marker with
 * the mapped finish outcome, and user/assistant event messages keep only text
 * blocks. `limit` slices from the end when positive.
 */
export function mapTeamSessionMessages(
  id: string,
  events: readonly DshSessionEventLike[],
  limit?: number,
): Message[] {
  const result: Message[] = [];
  events.forEach((event, index) => {
    const data = isRecord(event.data) ? event.data : {};
    const eventId = `${id}:event:${event.seq ?? index}`;
    if (event.type === "turn/start") {
      result.push({ info: { id: eventId, sessionID: id, role: "user", time: { created: event.time } }, parts: [] });
    } else if (event.type === "turn/end") {
      const reason = isRecord(data.reason) ? data.reason : {};
      const outcome = reason.kind === "completed" ? "succeeded"
        : reason.kind === "aborted" || reason.kind === "interrupted" ? "interrupted" : "failed";
      result.push({ info: { id: eventId, sessionID: id, role: "idle", finish: outcome,
        time: { created: event.time, completed: event.time },
        ...(outcome === "succeeded" ? {} : { error: reason.error ?? `DSH turn ended: ${String(reason.kind)}` }) }, parts: [] });
    } else if (event.type === "user/message" || event.type === "assistant/message") {
      const message = event.type === "user/message" ? data : isRecord(data.message) ? data.message : undefined;
      if (!message || typeof message.id !== "string" || !Array.isArray(message.content)) return;
      const messageId = message.id;
      result.push({ info: { id: messageId, sessionID: id,
        role: event.type === "assistant/message" ? "assistant" : "user", time: { created: event.time } },
        parts: message.content.flatMap((block, partIndex) => isRecord(block) && block.type === "text" && typeof block.text === "string"
          ? [{ id: `${messageId}:${partIndex}`, sessionID: id, messageID: messageId, type: "text" as const, text: block.text }] : []) });
    }
  });
  return limit && limit > 0 ? result.slice(-limit) : result;
}
