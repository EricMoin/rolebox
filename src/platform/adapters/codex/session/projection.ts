/** Pure thread/turn/item projections for Codex session records. */

import type { FileDiff, Message, SessionInfo, SessionStatus } from "../../../types.ts";
import { codexRecord } from "../app-server/app-server.ts";
import type { CodexRecord } from "../app-server/app-server.ts";
import { records, seconds, text } from "./types.ts";

export function projectThread(thread: CodexRecord, managedParentID?: unknown): SessionInfo {
  const parentID = managedParentID ?? thread.parentThreadId ?? thread.forkedFromId;
  return {
    id: text(thread.id),
    directory: text(thread.cwd),
    projectID: text(thread.projectId) || text(thread.cwd),
    title: text(thread.name) || text(thread.preview) || "Codex thread",
    version: text(thread.cliVersion),
    ...(typeof parentID === "string" ? { parentID } : {}),
    time: { created: seconds(thread.createdAt), updated: seconds(thread.updatedAt) },
  };
}

export function projectThreadStatus(thread: CodexRecord): SessionStatus | null {
  const state = codexRecord(thread.status)?.type;
  if (state === "active") return { type: "busy" };
  if (state === "idle") return { type: "idle" };
  return null;
}

export function projectMessage(
  thread: CodexRecord,
  turn: CodexRecord,
  item: CodexRecord,
  agentOf: (threadId: string) => string,
): Message | undefined {
  const sessionID = text(thread.id);
  const id = text(item.id);
  const created = typeof item.startedAtMs === "number" ? item.startedAtMs : seconds(turn.startedAt ?? thread.createdAt);
  const completed = typeof item.completedAtMs === "number" ? item.completedAtMs : seconds(turn.completedAt);
  const common = { id: `${id}:part`, sessionID, messageID: id };
  const role = item.type === "userMessage" ? "user" : "assistant";
  const message: Message = {
    info: {
      id,
      sessionID,
      role,
      time: { created, ...(completed ? { completed } : {}) },
      ...(agentOf(sessionID) ? { agent: agentOf(sessionID) } : {}),
      ...(typeof thread.model === "string" ? { model: { modelID: thread.model, providerID: text(thread.modelProvider) } } : {}),
    },
    parts: [],
  };
  if (item.type === "userMessage") {
    message.parts = records(item.content).filter(part => part.type === "text").map((part, index) =>
      ({ ...common, id: `${id}:${index}`, type: "text", text: text(part.text) }));
  } else if (item.type === "agentMessage" || item.type === "plan") {
    message.parts = [{ ...common, type: "text", text: text(item.text) }];
  } else if (item.type === "reasoning") {
    message.parts = [{
      ...common,
      type: "reasoning",
      text: [...(Array.isArray(item.summary) ? item.summary : []), ...(Array.isArray(item.content) ? item.content : [])].join("\n"),
      time: { start: created, ...(completed ? { end: completed } : {}) },
    }];
  } else if (["commandExecution", "fileChange", "mcpToolCall", "dynamicToolCall"].includes(text(item.type))) {
    const output = item.type === "commandExecution" ? text(item.aggregatedOutput) :
      item.type === "fileChange" ? records(item.changes).map(change => text(change.diff)).join("\n") :
        records(item.contentItems ?? codexRecord(item.result)?.content).map(part => text(part.text)).join("\n");
    const tool = item.type === "commandExecution" ? "shell" : item.type === "fileChange" ? "apply_patch" : text(item.tool);
    const status = item.status === "inProgress" ? "running" : item.status === "failed" ? "error" : "completed";
    const input = codexRecord(item.arguments) ?? (typeof item.command === "string" && item.command.length > 0 ? { command: item.command } : {});
    message.parts = [{
      ...common,
      type: "tool",
      callID: id,
      tool,
      state: status === "running" ? { status, input } :
        status === "error" ? { status, error: text(codexRecord(item.error)?.message) || output, time: { start: created, end: completed || created } } :
          { status, input, output, title: tool, metadata: {}, time: { start: created, end: completed || created } },
    }];
  } else return undefined;
  return message;
}

/** Select turns through a message/turn id using the same truthy-id check as patches. */
export function selectPatchTurns(turns: CodexRecord[], messageID?: string): CodexRecord[] {
  if (!messageID) return turns;
  const index = turns.findIndex(turn =>
    turn.id === messageID || records(turn.items).some(item => item.id === messageID));
  if (index < 0) throw new Error("The Codex message or turn ID was not found");
  return turns.slice(0, index + 1);
}

export function projectFilePatches(turns: CodexRecord[]): Array<FileDiff & { patch: string }> {
  return turns.flatMap(turn => records(turn.items).filter(item => item.type === "fileChange").flatMap(item =>
    records(item.changes).map(change => {
      const patch = text(change.diff);
      const lines = patch.split("\n");
      return {
        file: text(change.path),
        before: "",
        after: "",
        patch,
        additions: lines.filter(line => line.startsWith("+") && !line.startsWith("+++")).length,
        deletions: lines.filter(line => line.startsWith("-") && !line.startsWith("---")).length,
      };
    }),
  ));
}
