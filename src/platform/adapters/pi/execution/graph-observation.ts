import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { HostExecutionObservation } from "../../../../graph/host/outcome-host.ts";

const UNSUCCESSFUL_TERMINAL_REASON = "Pi reported an unsuccessful terminal response";
const UNSUCCESSFUL_STOP_REASONS = new Set(["error", "aborted", "length"]);

/**
 * Shared stopReason → graph observation mapping for live and recovered
 * Pi workers. Returns null when the reason does not prove a terminal state.
 */
export function classifyPiGraphStopReason(stopReason: unknown): HostExecutionObservation | null {
  if (stopReason === "stop") return { kind: "completed" };
  if (typeof stopReason === "string" && UNSUCCESSFUL_STOP_REASONS.has(stopReason)) {
    return { kind: "failed", reason: UNSUCCESSFUL_TERMINAL_REASON };
  }
  return null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The parent writes this stream; graph workers can write only their separate native session file. */
export function readPiGraphObservation(workspace: string, sessionId: string): HostExecutionObservation {
  const unknown = { kind: "unknown" as const, reason: "No confirmed terminal Pi event in the host transcript" };
  if (!/^[a-zA-Z0-9_-]+$/.test(sessionId)) return unknown;
  try {
    const source = readFileSync(join(workspace, ".rolebox", "pi-sessions", `${sessionId}.jsonl`), "utf8");
    let observation: HostExecutionObservation = unknown;
    for (const line of source.split("\n")) {
      if (!line.trim()) continue;
      const parsed: unknown = JSON.parse(line);
      if (!isRecord(parsed)) continue;
      const type = parsed.type;
      if (type === "agent_start" || type === "turn_start") observation = unknown;
      if (type !== "agent_end") continue;
      const messages = Array.isArray(parsed.messages) ? parsed.messages : [];
      const lastValue = messages.at(-1);
      const last = isRecord(lastValue) ? lastValue : undefined;
      if (parsed.willRetry === true || last?.role !== "assistant") {
        observation = unknown;
        continue;
      }
      observation = classifyPiGraphStopReason(last.stopReason) ?? unknown;
    }
    return observation;
  } catch { return unknown; }
}
