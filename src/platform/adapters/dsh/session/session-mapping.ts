/**
 * Pure projections from structural dsh sessions/messages into rolebox shapes.
 *
 * Extracted from the session adapter facade so event-log parsing and message
 * mapping stay independent of the `ISessionClient` surface; every fallback,
 * pairing rule and timestamp source is unchanged.
 */

import type { Message, SessionInfo } from "../../../types.ts";
import { sessionEvents } from "./session-events.ts";
import {
  deriveTimes,
  deriveTitle,
  extractBlockText,
  isRecord,
} from "./session-log.ts";
import type {
  DshMessageLike,
  DshSessionLike,
  DshToolOutcome,
} from "./session-types.ts";
import type { DshContentBlock } from "../roles/agent-registrar.ts";

/** Minimal debug-log surface used for malformed tool-call arguments. */
export interface DshSessionDebugLog {
  debug(message: unknown, ...args: unknown[]): void;
}

/**
 * Map a dsh Session into a rolebox SessionInfo. Title is derived from the
 * first user message text; `time` is the min/max event `time` (rc.6 stamps
 * every event with a required top-level `time: number`).
 */
export function mapDshSessionInfo(
  session: DshSessionLike,
  directory?: string,
): SessionInfo {
  const header = isRecord(session.header) ? session.header : undefined;
  const cwd =
    header && typeof header.cwd === "string" ? header.cwd : undefined;
  const dir = directory ?? cwd ?? session.id;
  const events = sessionEvents(session);
  const title = deriveTitle(events) ?? session.id;
  const [created, updated] = deriveTimes(events);

  return {
    id: session.id,
    directory: dir,
    summary: { additions: 0, deletions: 0, files: 0, diffs: [] },
    title,
    version:
      header && typeof header.version === "number"
        ? String(header.version)
        : "1.0",
    time: { created, updated },
  };
}

/**
 * Map a dsh Message into a rolebox `{ info, parts }` message.
 *
 * Message time is taken from the owning session event's `time` (via
 * `messageTimes`), because rc.6 `Message` carries no `timestamp` and no
 * source `time` (`dsh-llm/lib/types/message.d.ts:120-128`). A message id
 * absent from the event log (e.g. a synthetic/derived message) gets `0` —
 * there is no reliable timestamp to fall back to, and inventing `Date.now()`
 * would silently fabricate a time.
 */
export function mapDshMessage(
  dshMessage: DshMessageLike,
  sessionID: string,
  messageTimes: ReadonlyMap<string, number>,
  toolCallNames: ReadonlyMap<string, string>,
  toolResults: ReadonlyMap<string, DshToolOutcome>,
  log: DshSessionDebugLog,
): Message {
  // Preserve the host role verbatim. Paired tool-role result messages are
  // skipped before mapping, but an unpaired one must stay a non-user role
  // (never fall through to "user" or assistant text).
  const role = typeof dshMessage.role === "string" && dshMessage.role.length > 0
    ? dshMessage.role
    : "unknown";
  const info: Message["info"] = {
    id: dshMessage.id,
    sessionID,
    role,
    time: { created: messageTimes.get(dshMessage.id) ?? 0 },
  };

  // Best-effort metadata from the dsh message `source`. rc.6 model messages
  // carry `provider`/`model` (`dsh-llm/lib/types/message.d.ts:15-24`); no
  // message source has `agent`, so `info.agent` is intentionally unset.
  const source = isRecord(dshMessage.source) ? dshMessage.source : undefined;
  if (source) {
    if (typeof source.model === "string") info.modelID = source.model;
    if (typeof source.provider === "string") info.providerID = source.provider;
  }

  const parts: Message["parts"] = [];
  (dshMessage.content ?? []).forEach((block, index) => {
    // A paired tool-result is merged into its tool-call part (below); emit
    // it once instead of as a second type:"tool" part.
    if (
      block.type === "tool-result" &&
      typeof block.toolCallId === "string" &&
      toolCallNames.has(block.toolCallId)
    ) {
      return;
    }
    parts.push(
      mapDshPart(block, sessionID, dshMessage.id, index, toolCallNames, toolResults, log),
    );
  });
  return { info, parts };
}

/**
 * Map a dsh ContentBlock into a rolebox message Part.
 *
 * A `tool-call` block's `arguments` is a raw JSON string and is parsed into
 * the part's `state.input`. A `tool-result` block has no `name` in rc.6, so
 * its label is resolved by pairing `toolCallId` against the `tool-call`
 * blocks in the same derived message set (`toolCallNames`); an unpaired
 * result is labeled `"unknown"`.
 */
function mapDshPart(
  block: DshContentBlock,
  sessionID: string,
  messageID: string,
  index: number,
  toolCallNames: ReadonlyMap<string, string>,
  toolResults: ReadonlyMap<string, DshToolOutcome>,
  log: DshSessionDebugLog,
): Message["parts"][number] {
  const id =
    typeof block.id === "string" ? block.id : `${messageID}-part-${index}`;

  switch (block.type) {
    case "text":
      return { id, sessionID, messageID, type: "text", text: block.text ?? "" };
    case "reasoning":
      return {
        id,
        sessionID,
        messageID,
        type: "reasoning",
        text: block.text ?? "",
        time: { start: 0 },
      };
    case "tool-call": {
      // rc.6 `ToolCallBlock.arguments` is a RAW JSON STRING as produced by
      // the model (`dsh-llm/lib/types/types.d.ts:59-66`). Parse it; a
      // malformed or non-object payload degrades to `{}` and never throws.
      let input: Record<string, unknown> = {};
      if (typeof block.arguments === "string") {
        try {
          const parsed: unknown = JSON.parse(block.arguments);
          if (isRecord(parsed)) {
            input = parsed;
          } else {
            log.debug(
              "toPart() tool-call arguments parsed to a non-object; using empty input",
              { id, raw: block.arguments.slice(0, 200) },
            );
          }
        } catch {
          log.debug(
            "toPart() failed to parse tool-call arguments JSON; using empty input",
            { id, raw: block.arguments.slice(0, 200) },
          );
        }
      }
      const callID = typeof block.id === "string" ? block.id : id;
      const tool = block.name ?? "unknown";
      const result =
        typeof block.id === "string" ? toolResults.get(block.id) : undefined;
      if (result !== undefined) {
        const output = extractBlockText(result.content);
        if (result.isError) {
          return {
            id,
            sessionID,
            messageID,
            type: "tool",
            callID,
            tool,
            state: {
              status: "error",
              error: output || "tool failed",
              time: { start: 0, end: 0 },
            },
          };
        }
        return {
          id,
          sessionID,
          messageID,
          type: "tool",
          callID,
          tool,
          state: {
            status: "completed",
            input,
            output,
            title: tool,
            metadata: {},
            time: { start: 0, end: 0 },
          },
        };
      }
      return {
        id,
        sessionID,
        messageID,
        type: "tool",
        callID,
        tool,
        state: {
          status: "running",
          input,
        },
      };
    }
    case "tool-result": {
      // rc.6 `ToolResultBlock` carries only `toolCallId` and NO `name`
      // (`dsh-llm/lib/types/types.d.ts:68-74`). Recover the label by pairing
      // `toolCallId` with the matching `tool-call`; unpaired → "unknown".
      const callID = block.toolCallId ?? block.id ?? id;
      const tool =
        (typeof block.toolCallId === "string"
          ? toolCallNames.get(block.toolCallId)
          : undefined) ?? "unknown";
      const output = extractBlockText(block.content);
      const base = { id, sessionID, messageID, type: "tool" as const, callID, tool };
      if (block.isError) {
        return {
          ...base,
          state: {
            status: "error",
            error: output || "tool failed",
            time: { start: 0, end: 0 },
          },
        };
      }
      return {
        ...base,
        state: {
          status: "completed",
          input: {},
          output,
          title: tool,
          metadata: {},
          time: { start: 0, end: 0 },
        },
      };
    }
    default:
      return { id, sessionID, messageID, type: block.type || "unknown" };
  }
}
