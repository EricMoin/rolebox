/**
 * PiProcessSessionAdapter — pi 0.81.x agent-run JSON event stream tests.
 *
 * Feeds realistic newline-delimited JSON event lines from the pi 0.81.1
 * `--mode json` vocabulary into _handleJsonEvent via an adapter record
 * obtained from create(), and verifies the parsed message state:
 *
 *   1. Assistant text accumulates exactly once across many text_delta
 *      message_update events, and message_end's finalized content does not
 *      double-count on top of the delta-assembled text.
 *   2. No tool part is left in "running" or "pending" state after
 *      tool_execution_end is processed.
 *   3. extractLastAssistantText returns non-empty finalized text after
 *      message_end.
 *   4. message_end with stopReason "error" propagates the errorMessage
 *      through detectCompletion as an error signal.
 *   5. detectCompletion reports "completed" with idle session status after
 *      a fully successful event stream.
 *   6. The dead pi literals removed by the two-source audit (step-finish,
 *      reasoning) contribute nothing to the transcript, while the
 *      runtime-only plain-text event still parses.
 *
 * Fixture shapes mirror the field names actually read by the rewrite of
 * _handleJsonEvent in src/platform/adapters/pi/session/process-session.ts
 * (event.message, event.assistantMessageEvent{type, contentIndex, delta},
 * message.content array on message_end, toolCallId/toolName/args/partial
 * Result/result/isError on tool_execution_*, stopReason/errorMessage on the
 * finalized message).
 *
 * @module
 */

import { describe, it, expect, beforeEach } from "vitest";
import { PiProcessSessionAdapter, buildSpawnArgs } from "../../../../../src/platform/adapters/pi/session/process-session.ts";
import { extractLastAssistantText } from "../../../../../src/platform/adapters/pi/session/process-session-helpers.ts";
import { detectCompletion } from "../../../../../src/dispatch/completion/completion-detector.ts";
import { PI_SUBAGENT_TOOLS } from "../../../../../src/entries/pi.ts";
import type {
  SessionMessageSnapshot,
  TaskEventState,
} from "../../../../../src/dispatch/types.ts";

// ── Helpers ────────────────────────────────────────────────────────────────

/**
 * Serialize event fixtures into a single newline-delimited JSON stream,
 * mirroring what `pi --mode json` emits on stdout (one object per line).
 */
function jsonl(...events: Array<Record<string, unknown>>): string {
  return events.map((e) => JSON.stringify(e)).join("\n");
}

/**
 * Feed a JSONL stream through the adapter's _handleJsonEvent, following the
 * production stdout loop: split lines, trim, skip blanks, JSON.parse each.
 */
function feedJsonl(
  adapter: PiProcessSessionAdapter,
  record: any,
  stream: string,
): void {
  for (const line of stream.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    (adapter as any)._handleJsonEvent(JSON.parse(trimmed), record);
  }
}

/**
 * Create a session via the public create() path and return its internal
 * ProcessRecord (the established (adapter as any) access convention).
 */
async function createRecord(
  adapter: PiProcessSessionAdapter,
): Promise<any> {
  const info = await adapter.create({ directory: "/tmp/rolebox-test-project" });
  if (!info) throw new Error("adapter.create() returned null");
  return (adapter as any).processes.get(info.id);
}

/** Find the most recent assistant message in a ProcessRecord. */
function lastAssistantMessage(record: any): any {
  const msgs = record.messages ?? [];
  for (let i = msgs.length - 1; i >= 0; i--) {
    if (msgs[i].info?.role === "assistant") return msgs[i];
  }
  return undefined;
}

/** Collect text parts from a parsed Message. */
function textParts(msg: any): Array<{ text?: string }> {
  return (msg?.parts ?? []).filter((p: any) => p.type === "text");
}

/** Collect every tool part across all messages of a ProcessRecord. */
function toolParts(record: any): any[] {
  const out: any[] = [];
  for (const msg of record.messages ?? []) {
    for (const part of msg.parts ?? []) {
      if (part.type === "tool") out.push(part);
    }
  }
  return out;
}

/** Minimal TaskEventState accepted by detectCompletion's pollState param. */
function defaultEventState(): TaskEventState {
  return {
    lastMessageCount: 0,
    lastProgressUpdate: Date.now(),
    hasProducedOutput: false,
    messageCountAtStart: 0,
    lastEventAt: Date.now(),
    consecutiveFetchFailures: 0,
  };
}

// ── Fixtures — successful agent-run stream (pi 0.81.1 shapes) ───────────────

const SESSION_ID = "ses_pi_0001";
const MESSAGE_ID = "msg_assistant_0001";
const TOOL_CALL_ID = "toolu_call_abc123";

/** text_delta payloads — assembled exactly, in order. */
const DELTAS = [
  "Implement a REST ",
  "endpoint that ",
  "sums two numbers.",
];
const FINAL_ASSISTANT_TEXT = "Implement a REST endpoint that sums two numbers.";
const TOOL_OUTPUT = "README.md\nsrc/\ntests/\n";

/** pi 0.81.x lifecycle no-op event. */
const AGENT_START_EVENT = {
  type: "agent_start",
  agentRunId: "agent_run_0001",
  sessionID: SESSION_ID,
  timestamp: 1700000000000,
};

/** message_start — role comes from event.message.role, not event.role. */
const MESSAGE_START_EVENT = {
  type: "message_start",
  id: "evt_msg_start_0001",
  messageID: MESSAGE_ID,
  sessionID: SESSION_ID,
  message: { role: "assistant", timestamp: 1700000001000 },
};

/** message_update deltas — assistantMessageEvent { text_delta, delta }. */
const MESSAGE_UPDATE_EVENTS = DELTAS.map((delta, i) => ({
  type: "message_update",
  id: `evt_msg_update_000${i + 1}`,
  messageID: MESSAGE_ID,
  sessionID: SESSION_ID,
  assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta },
}));

/**
 * message_end — finalized message content replaces the delta-built parts.
 * The toolCall entry id matches toolCallId in the tool_execution_* events.
 */
const MESSAGE_END_EVENT = {
  type: "message_end",
  id: "evt_msg_end_0001",
  messageID: MESSAGE_ID,
  sessionID: SESSION_ID,
  message: {
    role: "assistant",
    content: [
      { type: "text", text: FINAL_ASSISTANT_TEXT },
      {
        type: "toolCall",
        id: TOOL_CALL_ID,
        name: "bash",
        arguments: { command: "ls -la" },
        providerSpecific: { type: "function" },
      },
    ],
    stopReason: "tool_use",
    timestamp: 1700000002000,
  },
};

/** tool_execution_start — keyed by toolCallId. */
const TOOL_EXECUTION_START_EVENT = {
  type: "tool_execution_start",
  id: "evt_tool_start_0001",
  toolCallId: TOOL_CALL_ID,
  toolName: "bash",
  args: { command: "ls -la" },
};

/** tool_execution_update — merges partialResult into the tool part state. */
const TOOL_EXECUTION_UPDATE_EVENT = {
  type: "tool_execution_update",
  id: "evt_tool_update_0001",
  toolCallId: TOOL_CALL_ID,
  toolName: "bash",
  args: { command: "ls -la" },
  partialResult: "README.md\nsrc/\n",
};

/** tool_execution_end — final result, not an error. */
const TOOL_EXECUTION_END_EVENT = {
  type: "tool_execution_end",
  id: "evt_tool_end_0001",
  toolCallId: TOOL_CALL_ID,
  toolName: "bash",
  result: TOOL_OUTPUT,
  isError: false,
};

/** agent_end — lifecycle no-op marking the run as settled. */
const AGENT_END_EVENT = { type: "agent_end", sessionID: SESSION_ID };

/** agent_settled — the adapter's safety-net completion signal. */
const AGENT_SETTLED_EVENT = { type: "agent_settled", sessionID: SESSION_ID };

// ── Fixtures — the model's tool-free FINAL answer turn ──────────────────────
//
// A tool-free message_end mirrors the terminal turn of a real multi-turn
// agent run: pi emits turn_end after it, and the turn IS the final answer
// (no tool parts, non-tool stopReason). This is the turn whose turn_end
// must complete — in contrast to a tool-use turn's turn_end, which must not.

const FINAL_MESSAGE_ID = "msg_assistant_final_0001";

/** message_start for the final answer turn. */
const FINAL_MESSAGE_START_EVENT = {
  type: "message_start",
  id: "evt_msg_start_final_0001",
  messageID: FINAL_MESSAGE_ID,
  sessionID: SESSION_ID,
  message: { role: "assistant", timestamp: 1700000003100 },
};

/** message_end — pure text content, stopReason not tool-related. */
const FINAL_MESSAGE_END_EVENT = {
  type: "message_end",
  id: "evt_msg_end_final_0001",
  messageID: FINAL_MESSAGE_ID,
  sessionID: SESSION_ID,
  message: {
    role: "assistant",
    content: [{ type: "text", text: FINAL_ASSISTANT_TEXT }],
    stopReason: "end_turn",
    timestamp: 1700000003200,
  },
};

/** The full successful 0.81.1 stream, as one line per event. */
const SUCCESS_STREAM = jsonl(
  AGENT_START_EVENT,
  MESSAGE_START_EVENT,
  ...MESSAGE_UPDATE_EVENTS,
  MESSAGE_END_EVENT,
  TOOL_EXECUTION_START_EVENT,
  TOOL_EXECUTION_UPDATE_EVENT,
  TOOL_EXECUTION_END_EVENT,
  AGENT_END_EVENT,
);

// ── Fixtures — errored agent-run stream ────────────────────────────────────

const ERROR_SESSION_ID = "ses_pi_0002";
const ERROR_MESSAGE_ID = "msg_assistant_0002";

/** message_start for the errored run. */
const ERROR_MESSAGE_START_EVENT = {
  type: "message_start",
  id: "evt_err_start_0001",
  messageID: ERROR_MESSAGE_ID,
  sessionID: ERROR_SESSION_ID,
  message: { role: "assistant", timestamp: 1700000101000 },
};

/** message_end whose finalized message carries stopReason "error". */
const ERROR_MESSAGE_END_EVENT = {
  type: "message_end",
  id: "evt_err_end_0001",
  messageID: ERROR_MESSAGE_ID,
  sessionID: ERROR_SESSION_ID,
  message: {
    role: "assistant",
    stopReason: "error",
    errorMessage: "Pi worker crashed",
    timestamp: 1700000102000,
  },
};

/** Errored 0.81.1 stream, as one line per event. */
const ERROR_STREAM = jsonl(
  ERROR_MESSAGE_START_EVENT,
  ERROR_MESSAGE_END_EVENT,
  AGENT_END_EVENT,
);

// ── Tests ───────────────────────────────────────────────────────────────────

describe("PiProcessSessionAdapter — pi 0.81.x JSON event stream", () => {
  let adapter: PiProcessSessionAdapter;

  beforeEach(() => {
    adapter = new PiProcessSessionAdapter();
  });

  it("create() reports SessionInfo with no projectID — pi has no project concept", async () => {
    const info = await adapter.create({ directory: "/tmp/rolebox-test-project" });
    expect(info).not.toBeNull();
    expect(info!.directory).toBe("/tmp/rolebox-test-project");
    expect(info!.projectID).toBeUndefined();
  });

  it("assistant text accumulates exactly once — deltas stream, then message_end finalizes without double-counting", async () => {
    const record = await createRecord(adapter);

    // ── Stage 1: lifecycle no-op + message_start opens one message shell.
    feedJsonl(adapter, record, jsonl(AGENT_START_EVENT, MESSAGE_START_EVENT));
    expect(record.messages).toHaveLength(1);
    expect(record.messages[0].info.role).toBe("assistant");
    expect(record.messages[0].info.id).toBe(MESSAGE_ID);

    // ── Stage 2: several text_delta updates accumulate into ONE text part.
    feedJsonl(adapter, record, jsonl(...MESSAGE_UPDATE_EVENTS));
    const midMsg = lastAssistantMessage(record);
    const midTextParts = textParts(midMsg);
    expect(midTextParts).toHaveLength(1);
    expect(midTextParts[0].text).toBe(FINAL_ASSISTANT_TEXT);

    // ── Stage 3: message_end replaces the delta-built parts with the
    //    finalized content. The recorded text must equal the assembled
    //    content EXACTLY ONCE — not the delta text with the finalized
    //    content appended on top, and not two stacked copies.
    feedJsonl(adapter, record, jsonl(MESSAGE_END_EVENT));
    expect(record.messages).toHaveLength(1); // no extra shell stacked

    const finalized = lastAssistantMessage(record);
    const textPartList = textParts(finalized);
    expect(textPartList).toHaveLength(1); // exactly one text part
    expect(textPartList[0].text).toBe(FINAL_ASSISTANT_TEXT);

    // Sum of ALL text in the message must equal the content once — a
    // duplicated append would double this.
    const totalText = textPartList
      .map((p) => p.text ?? "")
      .join("");
    expect(totalText).toBe(FINAL_ASSISTANT_TEXT);
    expect(finalized.info.finish).toBe("tool_use");
  });

  it("no tool part is left in running or pending state after tool_execution_end", async () => {
    const record = await createRecord(adapter);

    // Feed everything BEFORE the tool end event: the tool part adopted from
    // message_end's toolCall content is mid-execution and must be running.
    feedJsonl(
      adapter,
      record,
      jsonl(
        AGENT_START_EVENT,
        MESSAGE_START_EVENT,
        ...MESSAGE_UPDATE_EVENTS,
        MESSAGE_END_EVENT,
        TOOL_EXECUTION_START_EVENT,
        TOOL_EXECUTION_UPDATE_EVENT,
      ),
    );

    let tools = toolParts(record);
    expect(tools).toHaveLength(1);
    expect(tools[0].callID).toBe(TOOL_CALL_ID);
    expect(tools[0].tool).toBe("bash");
    expect(tools[0].state.status).toBe("running");
    expect(tools[0].state.input).toEqual({ command: "ls -la" });
    expect(tools[0].state.partialResult).toBe("README.md\nsrc/\n");

    // ── Process tool_execution_end (+ lifecycle no-op).
    feedJsonl(
      adapter,
      record,
      jsonl(TOOL_EXECUTION_END_EVENT, AGENT_END_EVENT),
    );

    tools = toolParts(record);
    expect(tools).toHaveLength(1); // still exactly one tool part
    for (const part of tools) {
      expect(part.state.status).toBe("completed");
      expect(part.state.status === "running").toBe(false);
      expect(part.state.status === "pending").toBe(false);
    }
    expect(tools[0].state.output).toBe(TOOL_OUTPUT);
    expect(typeof tools[0].state.time.end).toBe("number");
  });

  it("extractLastAssistantText returns the finalized assistant text after message_end", async () => {
    const record = await createRecord(adapter);

    feedJsonl(
      adapter,
      record,
      jsonl(
        MESSAGE_START_EVENT,
        ...MESSAGE_UPDATE_EVENTS,
        MESSAGE_END_EVENT,
      ),
    );

    const extracted = extractLastAssistantText(record.messages);
    expect(typeof extracted).toBe("string");
    expect(extracted).not.toBe("");
    expect(extracted).toBe(FINAL_ASSISTANT_TEXT);
  });

  it("message_end with stopReason 'error' propagates the error through detectCompletion", async () => {
    const record = await createRecord(adapter);

    feedJsonl(adapter, record, ERROR_STREAM);

    // Parser state: the finalized message's stopReason/errorMessage lands on
    // the message info as finish/error.
    const errMsg = lastAssistantMessage(record);
    expect(errMsg).toBeDefined();
    expect(errMsg.info.finish).toBe("error");
    expect(errMsg.info.error).toBe("Pi worker crashed");

    // Detector contract: detectCompletion(messages, sessionStatus,
    // pollState, skipStabilityGating) returns the error signal for an idle
    // session whose last assistant message carries info.error.
    const snapshots = record.messages as unknown as SessionMessageSnapshot[];
    const signal = detectCompletion(
      snapshots,
      { type: "idle" },
      defaultEventState(),
      true,
    );
    expect(signal.type).toBe("error");
    expect((signal as { message: string }).message).toBe("Pi worker crashed");
  });

  it("detectCompletion reports not_ready for a stream ending in a tool-use turn — the agentic loop must continue", async () => {
    // The detector (completion-detector.ts) treats ANY tool part on the
    // last assistant message — settled included — as "the agent issued
    // tool calls; the loop must continue" (Bug 1 part c). SUCCESS_STREAM
    // ends with agent_end after a tool-use turn, so it is NOT a complete
    // run under the hardened semantics: the model's follow-up answer has
    // not been written yet.
    const record = await createRecord(adapter);

    feedJsonl(adapter, record, SUCCESS_STREAM);

    // Sanity on the rebuilt snapshot: assistant output present, tool settled.
    const last = lastAssistantMessage(record);
    expect(textParts(last)).toHaveLength(1);
    expect(toolParts(record).every((p) => p.state.status === "completed"))
      .toBe(true);

    const snapshots = record.messages as unknown as SessionMessageSnapshot[];
    const signal = detectCompletion(
      snapshots,
      { type: "idle" },
      defaultEventState(),
      true,
    );
    expect(signal).toEqual({ type: "not_ready" });
  });

  it("detectCompletion reports completed for a tool-free final-answer stream", async () => {
    // A genuinely complete run ends with the model's tool-free final
    // answer — that is the shape detectCompletion must accept.
    const record = await createRecord(adapter);

    feedJsonl(
      adapter,
      record,
      jsonl(
        FINAL_MESSAGE_START_EVENT,
        FINAL_MESSAGE_END_EVENT,
      ),
    );

    const snapshots = record.messages as unknown as SessionMessageSnapshot[];
    const signal = detectCompletion(
      snapshots,
      { type: "idle" },
      defaultEventState(),
      true,
    );
    expect(signal).toEqual({ type: "completed" });
  });

  it("detectCompletion reports not_ready while the session status is busy", async () => {
    const record = await createRecord(adapter);

    feedJsonl(adapter, record, SUCCESS_STREAM);

    const snapshots = record.messages as unknown as SessionMessageSnapshot[];
    const signal = detectCompletion(
      snapshots,
      { type: "busy" },
      defaultEventState(),
      true,
    );
    expect(signal).toEqual({ type: "not_ready" });
  });

  // ── message_start role classification (Bug 1 part b) ────────────────────
  //
  // pi 0.81.x emits tool results as SEPARATE messages whose message.role is
  // "toolResult" (verified: pi-ai 0.81.1 types.d.ts ToolResultMessage, and
  // real `--mode json` sidecar streams). The old mapping — any non-"user"
  // role → "assistant" — turned tool-result content into "assistant text",
  // which then satisfied _isFinalTurn and surfaced as the session's "final
  // answer" (the tool-echo). Assistant must be assigned ONLY for the exact
  // "assistant" role.

  it("message_start with role 'toolResult' is not classified assistant (tool-result content is not assistant text)", async () => {
    const record = await createRecord(adapter);

    // Mirror the real sidecar shape: message_start carries message.role
    // "toolResult" with toolCallId/toolName/content (pi 0.81.x).
    feedJsonl(
      adapter,
      record,
      jsonl(
        { type: "message_start", messageID: "msg-tool-1", sessionID: SESSION_ID, message: { role: "toolResult", toolCallId: TOOL_CALL_ID, toolName: "bash", timestamp: 1700000004000 } },
        { type: "message_end", messageID: "msg-tool-1", sessionID: SESSION_ID, message: { role: "toolResult", content: [{ type: "text", text: TOOL_OUTPUT }], timestamp: 1700000005000 } },
      ),
    );

    expect(record.messages).toHaveLength(1);
    expect(record.messages[0].info.role).not.toBe("assistant");
    expect(record.messages[0].info.role).toBe("toolResult");
    // The tool result must never be extracted as the assistant's text.
    expect(extractLastAssistantText(record.messages)).toBe("");
  });

  it("message_start with an undefined or unknown role is not classified assistant", async () => {
    const record = await createRecord(adapter);

    // No role field at all (malformed/foreign stream) and a foreign role.
    feedJsonl(
      adapter,
      record,
      jsonl(
        { type: "message_start", messageID: "msg-u-1", sessionID: SESSION_ID, message: { timestamp: 1700000006000 } },
        { type: "message_end", messageID: "msg-u-1", sessionID: SESSION_ID, message: { role: "tool", content: "foreign", timestamp: 1700000006500 } },
        { type: "message_start", messageID: "msg-u-2", sessionID: SESSION_ID, message: { role: "tool", timestamp: 1700000007000 } },
      ),
    );

    expect(record.messages).toHaveLength(2);
    expect(record.messages[0].info.role).not.toBe("assistant");
    expect(record.messages[1].info.role).not.toBe("assistant");
    expect(record.messages[1].info.role).toBe("tool");
  });

  it("message_start with role 'assistant' is still classified assistant (exact match only)", async () => {
    const record = await createRecord(adapter);
    feedJsonl(adapter, record, jsonl(MESSAGE_START_EVENT));
    expect(record.messages[0].info.role).toBe("assistant");
  });

  // ── status() in-flight-tool guard (bug #2: no false idle while a node
  // ── executes shell commands) ────────────────────────────────────────────

  it("status() returns busy when the last message has a running tool part", async () => {
    const record = await createRecord(adapter);

    // Feed everything up to (but excluding) tool_execution_end: the adopted
    // tool part stays mid-execution (running) — status() must report busy so
    // the node is never surfaced idle while the shell command is in flight.
    feedJsonl(
      adapter,
      record,
      jsonl(
        AGENT_START_EVENT,
        MESSAGE_START_EVENT,
        ...MESSAGE_UPDATE_EVENTS,
        MESSAGE_END_EVENT,
        TOOL_EXECUTION_START_EVENT,
      ),
    );

    const status = await adapter.status(record.id);
    expect(status).toEqual({ type: "busy" });
  });

  it("status() returns busy when the last message has an in-flight toolCall before execution starts", async () => {
    const record = await createRecord(adapter);

    // message_end's toolCall content builds a tool part with status "running"
    // before tool_execution_start ever fires. status() must report busy in
    // that window too — never a false idle while a node's shell command is
    // queued/executing.
    feedJsonl(
      adapter,
      record,
      jsonl(
        AGENT_START_EVENT,
        MESSAGE_START_EVENT,
        ...MESSAGE_UPDATE_EVENTS,
        MESSAGE_END_EVENT,
      ),
    );

    const status = await adapter.status(record.id);
    expect(status).toEqual({ type: "busy" });
  });

  it("status() returns idle when the last message tool part is completed", async () => {
    const record = await createRecord(adapter);

    feedJsonl(adapter, record, SUCCESS_STREAM);

    const status = await adapter.status(record.id);
    expect(status).toEqual({ type: "idle" });
  });

  // ── turn_end early completion (pi 0.81.1 never exits json -p children) ──

  /** turn_end — the completion signal, mirroring the live 0.81.1 payload. */
  const TURN_END_EVENT = {
    type: "turn_end",
    sessionID: SESSION_ID,
    turnIndex: 0,
    willRetry: false,
  };

  it("turn_end after a tool-free final message resolves the pending promptSync wait with the accumulated assistant text", async () => {
    const record = await createRecord(adapter);

    const resolved: unknown[] = [];
    const kills: unknown[] = [];
    record.resolve = (value: unknown) => {
      resolved.push(value);
    };
    record.proc = { killed: false, kill: (sig: unknown) => kills.push(sig) };
    record.exitCode = null;

    // The turn's last message is the model's tool-free final answer, so
    // its turn_end IS terminal and completes exactly as before.
    feedJsonl(
      adapter,
      record,
      jsonl(
        MESSAGE_START_EVENT,
        ...MESSAGE_UPDATE_EVENTS,
        FINAL_MESSAGE_END_EVENT,
        TURN_END_EVENT,
      ),
    );

    expect(resolved).toHaveLength(1);
    const result = resolved[0] as { parts: Array<{ type: string; text?: string }> };
    expect(result.parts[0].type).toBe("text");
    expect(result.parts[0].text).toBe(FINAL_ASSISTANT_TEXT);
    expect(record.resolve).toBeNull();

    // The still-running child is terminated instead of idling until the
    // 600s timeout (pi 0.81.1 json -p never exits on its own).
    expect(kills).toEqual(["SIGTERM"]);
  });

  it("turn_end after tool calls does NOT complete; the following tool-free turn_end completes with the final answer", async () => {
    // Regression for the "skill echo": pi emits turn_end after EVERY turn.
    // A turn that ended with tool calls must NOT complete/kill the child —
    // the model continues in a new turn and writes its answer there.
    const record = await createRecord(adapter);

    const resolved: unknown[] = [];
    const kills: unknown[] = [];
    record.resolve = (value: unknown) => {
      resolved.push(value);
    };
    record.proc = { killed: false, kill: (sig: unknown) => kills.push(sig) };
    record.exitCode = null;

    // ── Turn 1: assistant issues a tool call; the result streams back; pi
    //    then emits turn_end (stopReason "tool_use", toolCall in content).
    feedJsonl(
      adapter,
      record,
      jsonl(
        MESSAGE_START_EVENT,
        ...MESSAGE_UPDATE_EVENTS,
        MESSAGE_END_EVENT,
        TOOL_EXECUTION_START_EVENT,
        TOOL_EXECUTION_UPDATE_EVENT,
        TOOL_EXECUTION_END_EVENT,
        TURN_END_EVENT,
      ),
    );

    // The child must survive this turn_end: no resolve, no SIGTERM, no idle.
    expect(resolved).toHaveLength(0);
    expect(kills).toEqual([]);
    expect(record.idleEmitted).toBe(false);

    // ── Turn 2: the model's tool-free final answer; this turn_end IS
    //    terminal — the completed result must be the answer text, not the
    //    earlier tool result.
    feedJsonl(
      adapter,
      record,
      jsonl(
        FINAL_MESSAGE_START_EVENT,
        FINAL_MESSAGE_END_EVENT,
        TURN_END_EVENT,
      ),
    );

    expect(resolved).toHaveLength(1);
    const result = resolved[0] as { parts: Array<{ type: string; text?: string }> };
    expect(result.parts[0].type).toBe("text");
    expect(result.parts[0].text).toBe(FINAL_ASSISTANT_TEXT);
    expect(record.resolve).toBeNull();
    expect(kills).toEqual(["SIGTERM"]);
  });

  it("agent_end/agent_settled after a tool-call turn does NOT complete the session and does NOT emit session.idle", async () => {
    // Regression for the premature-completion bug: agent_end/agent_settled
    // used to call _completeTurn unconditionally, firing session.idle and
    // SIGTERM'ing the child while it was still mid-tool-round-trip (the
    // model's follow-up answer had not been written yet — the "tool echo"
    // root cause). They must now apply the SAME _isFinalTurn guard as
    // turn_end: a last assistant message carrying tool parts is NOT the
    // final answer.
    const record = await createRecord(adapter);

    const resolved: unknown[] = [];
    const kills: unknown[] = [];
    const emitted: Array<{ type: string; rawType: unknown }> = [];
    record.resolve = (value: unknown) => {
      resolved.push(value);
    };
    record.proc = { killed: false, kill: (sig: unknown) => kills.push(sig) };
    record.exitCode = null;
    (adapter as any).setEventBridge({
      emit: (event: { type: string; rawType: unknown }) => {
        emitted.push(event);
        return Promise.resolve();
      },
    });

    // Tool turn only — the assistant's message carries a toolCall, the tool
    // executes, then the run settles. NO tool-free final answer follows.
    feedJsonl(
      adapter,
      record,
      jsonl(
        MESSAGE_START_EVENT,
        ...MESSAGE_UPDATE_EVENTS,
        MESSAGE_END_EVENT,
        TOOL_EXECUTION_START_EVENT,
        TOOL_EXECUTION_END_EVENT,
        TURN_END_EVENT, // tool turn — not terminal, no completion
        AGENT_SETTLED_EVENT, // settles mid-tool-round-trip — must not complete
        AGENT_END_EVENT, // same guard on agent_end
      ),
    );

    // No completion: no resolved prompt, no SIGTERM, no idle emission.
    expect(resolved).toHaveLength(0);
    expect(kills).toEqual([]);
    expect(record.idleEmitted).toBe(false);
    expect(emitted.filter((e) => e.type === "session.idle")).toHaveLength(0);
  });

  it("agent_settled after a tool-free final answer still completes (guard passes — real final answers are not broken)", async () => {
    // The guard must not break genuine final-answer completion: when the
    // last message IS the tool-free final answer, agent_settled completes
    // exactly as before (idempotent with turn_end via record.idleEmitted).
    const record = await createRecord(adapter);

    const resolved: unknown[] = [];
    const kills: unknown[] = [];
    record.resolve = (value: unknown) => {
      resolved.push(value);
    };
    record.proc = { killed: false, kill: (sig: unknown) => kills.push(sig) };
    record.exitCode = null;

    feedJsonl(
      adapter,
      record,
      jsonl(
        MESSAGE_START_EVENT,
        ...MESSAGE_UPDATE_EVENTS,
        FINAL_MESSAGE_END_EVENT, // tool-free final answer
        AGENT_SETTLED_EVENT, // settles after the real final turn
      ),
    );

    expect(resolved).toHaveLength(1);
    const result = resolved[0] as { parts: Array<{ type: string; text?: string }> };
    expect(result.parts[0].text).toBe(FINAL_ASSISTANT_TEXT);
    expect(kills).toEqual(["SIGTERM"]);
    expect(record.idleEmitted).toBe(true);
  });

  it("turn_end emits exactly one session.idle — duplicates and later exits do not re-emit", async () => {
    const record = await createRecord(adapter);
    const emitted: Array<{ type: string; rawType: unknown }> = [];
    (adapter as any).setEventBridge({
      emit: (event: { type: string; rawType: unknown }) => {
        emitted.push(event);
        return Promise.resolve();
      },
    });

    feedJsonl(
      adapter,
      record,
      jsonl(
        MESSAGE_START_EVENT,
        ...MESSAGE_UPDATE_EVENTS,
        FINAL_MESSAGE_END_EVENT,
        TURN_END_EVENT,
        // duplicated turn_end (defensive: agent-core re-emits messages)
        TURN_END_EVENT,
      ),
    );

    expect(record.idleEmitted).toBe(true);
    const idles = emitted.filter((e) => e.type === "session.idle");
    expect(idles).toHaveLength(1);
    expect(idles[0].rawType).toBe("pi.turn_end");
    expect(idles[0] as unknown as { properties: { sessionID: string } })
      .toMatchObject({ properties: { sessionID: record.id } });
  });

  // ── Liveness activity relay (node-anomaly-detection regression) ──────────
  //
  // A graph node's dispatched subagent runs as a SEPARATE `pi --mode json -p`
  // child process, so the host's `pi.on("tool_call")` / `pi.on("message_*")`
  // events never fire for its activity. The adapter is the ONLY observer of
  // the child's activity — it must relay it to the event bridge as canonical
  // `part.created` / `part.updated` heartbeats or the graph engine's liveness
  // monitor freezes every long-running node at its dispatch heartbeat and
  // falsely hard-stalls (escalate/timeout) healthy work.

  describe("child activity relays liveness heartbeats to the event bridge", () => {
    it("emits part.created/part.updated activity heartbeats carrying the session id — and NO session.idle before turn_end", async () => {
      // Interval 0 → every activity event relays (deterministic, no throttle).
      const unthrottled = new PiProcessSessionAdapter(undefined, undefined, {
        activityHeartbeatIntervalMs: 0,
      });
      const record = await createRecord(unthrottled);
      const emitted: Array<{
        type: string;
        rawType: string;
        properties: Record<string, unknown>;
      }> = [];
      (unthrottled as any).setEventBridge({
        emit: (event: {
          type: string;
          rawType: string;
          properties: Record<string, unknown>;
        }) => {
          emitted.push(event);
          return Promise.resolve();
        },
      });

      // A realistic active subagent stream: streaming text deltas + a tool
      // execution + the finalized message. NO turn_end and NO agent_end —
      // the session keeps working well past the liveness deadline. (agent_end
      // is deliberately excluded: it is now a completion signal — the
      // agent_settled/agent_end safety net — so a stream that carries it is
      // no longer "actively working".)
      feedJsonl(
        unthrottled,
        record,
        jsonl(
          AGENT_START_EVENT,
          MESSAGE_START_EVENT,
          ...MESSAGE_UPDATE_EVENTS,
          MESSAGE_END_EVENT,
          TOOL_EXECUTION_START_EVENT,
          TOOL_EXECUTION_UPDATE_EVENT,
          TOOL_EXECUTION_END_EVENT,
        ),
      );

      const parts = emitted.filter(
        (e) => e.type === "part.created" || e.type === "part.updated",
      );
      expect(parts.length).toBeGreaterThan(0);
      for (const p of parts) {
        expect(p.properties.sessionID).toBe(record.id);
      }
      // tool_execution_start maps to part.created (a new tool part appears)…
      const creates = emitted.filter((e) => e.type === "part.created");
      expect(
        creates.some((e) => e.rawType === "pi.tool_execution_start"),
      ).toBe(true);
      // …streaming text deltas map to part.updated.
      const updates = emitted.filter((e) => e.type === "part.updated");
      expect(updates.some((e) => e.rawType === "pi.message_update")).toBe(true);

      // A heartbeat must never look like a terminal event: no completion
      // signal while the child is still actively working.
      expect(emitted.filter((e) => e.type === "session.idle")).toHaveLength(0);
    });

    it("throttles to at most one heartbeat per second per record", async () => {
      const record = await createRecord(adapter); // default 1s throttle
      const emitted: Array<{ type: string }> = [];
      (adapter as any).setEventBridge({
        emit: (event: { type: string }) => {
          emitted.push(event);
          return Promise.resolve();
        },
      });

      // 50 rapid activity events (an order of magnitude above realistic
      // streaming density) inside the throttle window — only the first
      // relays; the rest are suppressed.
      const burst: Array<Record<string, unknown>> = [];
      for (let i = 0; i < 50; i++) {
        burst.push({
          type: "message_update",
          sessionID: SESSION_ID,
          assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: `d${i}` },
        });
      }
      feedJsonl(adapter, record, jsonl(...burst));

      const parts = emitted.filter(
        (e) => e.type === "part.created" || e.type === "part.updated",
      );
      expect(parts.length).toBeLessThanOrEqual(2);
    });

    it("does not relay terminal events — bare turn_end (no finalized message) yields no completion signal and no heartbeats", async () => {
      // Interval 0: even unthrottled, non-activity types must not relay.
      const unthrottled = new PiProcessSessionAdapter(undefined, undefined, {
        activityHeartbeatIntervalMs: 0,
      });
      const record = await createRecord(unthrottled);
      const emitted: Array<{ type: string }> = [];
      (unthrottled as any).setEventBridge({
        emit: (event: { type: string }) => {
          emitted.push(event);
          return Promise.resolve();
        },
      });

      feedJsonl(unthrottled, record, jsonl(TURN_END_EVENT));

      // A turn_end with no finalized assistant message is NOT a terminal
      // turn (there is no answer to extract) — no completion signal, and
      // turn_end itself relays no activity heartbeat.
      expect(emitted.filter((e) => e.type === "session.idle")).toHaveLength(0);
      expect(record.idleEmitted).toBe(false);
      expect(
        emitted.filter(
          (e) => e.type === "part.created" || e.type === "part.updated",
        ),
      ).toHaveLength(0);
    });
  });
});

// ── Spawn argument builder (deterministic child toolset, subtask S3) ───────

describe("buildSpawnArgs — deterministic spawn arguments", () => {
  // The test file itself is guaranteed to exist, so the
  // --append-system-prompt ordering branch is exercised hermetically.
  const sysPromptPath = import.meta.filename;

  it("--tools carries the full PI_SUBAGENT_TOOLS allowlist, comma-joined", () => {
    const args = buildSpawnArgs(
      "claude-sonnet-4",
      PI_SUBAGENT_TOOLS,
      sysPromptPath,
      "Do the thing",
    );
    const toolsIdx = args.indexOf("--tools");
    expect(toolsIdx).toBeGreaterThan(-1);
    expect(args[toolsIdx + 1]).toBe(PI_SUBAGENT_TOOLS.join(","));
  });

  it("keeps the --model / --append-system-prompt / Task: ordering with the allowlist", () => {
    const args = buildSpawnArgs(
      "claude-sonnet-4",
      PI_SUBAGENT_TOOLS,
      sysPromptPath,
      "Do the thing",
    );
    expect(args).toEqual([
      "--mode", "json",
      "-p",
      "--no-session",
      "--model", "claude-sonnet-4",
      "--tools", PI_SUBAGENT_TOOLS.join(","),
      "--append-system-prompt", sysPromptPath,
      "Task: Do the thing",
    ]);
  });

  it("omits --tools for empty tool lists — non-agent configs spawn unchanged", () => {
    const args = buildSpawnArgs(
      "claude-sonnet-4",
      [],
      sysPromptPath,
      "Hi",
    );
    expect(args).not.toContain("--tools");
    expect(args).toEqual([
      "--mode", "json",
      "-p",
      "--no-session",
      "--model", "claude-sonnet-4",
      "--append-system-prompt", sysPromptPath,
      "Task: Hi",
    ]);
  });

  it("omits --append-system-prompt when the prompt file does not exist", () => {
    const args = buildSpawnArgs(
      "claude-sonnet-4",
      [],
      "/nonexistent/rolebox/system-prompt.txt",
      "Hi",
    );
    expect(args).not.toContain("--append-system-prompt");
    expect(args).toEqual([
      "--mode", "json",
      "-p",
      "--no-session",
      "--model", "claude-sonnet-4",
      "Task: Hi",
    ]);
  });
});

// ── Dead-vocabulary regression (two-source audit) ───────────────────────────

describe("PiProcessSessionAdapter — dead pi vocabulary vs the runtime-only text event", () => {
  let adapter: PiProcessSessionAdapter;

  beforeEach(() => {
    adapter = new PiProcessSessionAdapter();
  });

  it("ignores step-finish / reasoning events that no installed pi source emits", async () => {
    const record = await createRecord(adapter);

    feedJsonl(
      adapter,
      record,
      jsonl(
        {
          type: "message_start",
          messageID: MESSAGE_ID,
          sessionID: SESSION_ID,
          message: { role: "assistant" },
        },
        {
          type: "step-finish",
          id: "evt_dead_step_finish",
          messageID: MESSAGE_ID,
          sessionID: SESSION_ID,
          reason: "stop",
          cost: 0.01,
          tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
        },
        {
          type: "reasoning",
          id: "evt_dead_reasoning",
          messageID: MESSAGE_ID,
          sessionID: SESSION_ID,
          text: "dead reasoning text",
        },
      ),
    );

    // The message shell exists; neither dead event contributed a part.
    expect(record.messages).toHaveLength(1);
    expect(record.messages[0].parts).toEqual([]);
  });

  it("still parses the runtime-only plain-text stream event", async () => {
    const record = await createRecord(adapter);

    feedJsonl(
      adapter,
      record,
      jsonl(
        {
          type: "message_start",
          messageID: MESSAGE_ID,
          sessionID: SESSION_ID,
          message: { role: "assistant" },
        },
        {
          type: "text",
          id: "evt_text_1",
          messageID: MESSAGE_ID,
          sessionID: SESSION_ID,
          text: "legacy ",
        },
        {
          type: "text",
          id: "evt_text_2",
          messageID: MESSAGE_ID,
          sessionID: SESSION_ID,
          text: "text",
        },
      ),
    );

    // The two plain-text events accumulate into one text part, exactly as before.
    const parts = textParts(lastAssistantMessage(record));
    expect(parts).toHaveLength(1);
    expect(parts[0].text).toBe("legacy text");
  });
});
