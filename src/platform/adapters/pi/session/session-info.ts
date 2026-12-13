/**
 * Pure SessionInfo projection for Pi sessions (title, model, timestamps).
 *
 * @module
 */

import type { Message, SessionInfo } from "../../../types.ts";
import { messageText } from "./native-session.ts";

/** Optional metadata that overrides message-derived SessionInfo fields. */
export interface PiSessionInfoMetadata {
  createdAt?: number;
  updatedAt?: number;
  model?: string;
  sessionName?: string;
}

function deriveSessionTitle(
  id: string,
  messages: readonly Message[],
  sessionName?: string,
): string {
  for (const msg of messages) {
    if (msg.info?.role !== "user") continue;
    const text = messageText(msg).replace(/\n/g, " ").trim();
    if (text.length > 0) return text.slice(0, 80).trim() || id;
  }
  return sessionName && sessionName.length > 0 ? sessionName : id;
}

function deriveSessionModel(
  messages: readonly Message[],
  model?: string,
): string {
  if (model && model.length > 0) return model;
  for (const msg of messages) {
    if (typeof msg.info?.modelID === "string" && msg.info.modelID.length > 0) {
      return msg.info.modelID;
    }
  }
  return "1.0";
}

/** Build the canonical SessionInfo for a Pi session transcript. */
export function buildPiSessionInfo(
  id: string,
  messages: readonly Message[],
  directory: string | undefined,
  metadata?: PiSessionInfoMetadata,
  parentID?: string,
): SessionInfo {
  const first = messages[0];
  const last = messages[messages.length - 1];
  const title = deriveSessionTitle(id, messages, metadata?.sessionName);
  const version = deriveSessionModel(messages, metadata?.model);
  const created =
    metadata?.createdAt ?? first?.info?.time?.created ?? Date.now();
  const lastCompleted = last?.info?.time?.completed;
  const updated =
    metadata?.updatedAt ??
    (typeof lastCompleted === "number" && lastCompleted > 0 ? lastCompleted : last?.info?.time?.created) ??
    created;
  return {
    id,
    directory: directory ?? "",
    parentID,
    summary: {
      additions: 0,
      deletions: 0,
      files: 0,
      diffs: [],
    },
    title,
    version,
    time: {
      created,
      updated,
    },
  };
}
