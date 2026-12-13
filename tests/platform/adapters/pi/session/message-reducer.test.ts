/**
 * M-2 regression: the live process adapter and retained-sidecar reader share
 * the pure Pi transcript reducer and produce the same canonical transcript for
 * the same JSON event stream, including tool partial-result merging and
 * unknown finalized content passthrough.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyPiTranscriptEvent } from "../../../../../src/platform/adapters/pi/session/message-reducer.ts";
import { PiSessionAdapter } from "../../../../../src/platform/adapters/pi/session/session.ts";
import { PiProcessSessionAdapter } from "../../../../../src/platform/adapters/pi/session/process-session.ts";

let workspace: string;
let originalCwd: string;

beforeEach(() => {
  workspace = realpathSync(mkdtempSync(join(tmpdir(), "pi-reducer-parity-")));
  originalCwd = process.cwd();
  process.chdir(workspace);
});
afterEach(() => {
  process.chdir(originalCwd);
  rmSync(workspace, { recursive: true, force: true });
});

const EVENTS = [
  { type: "message_start", sessionID: "s-parity", messageID: "m1", message: { role: "user", timestamp: 1000 } },
  { type: "message_end", sessionID: "s-parity", messageID: "m1", message: { role: "user", content: "do the task", stopReason: "stop" } },
  { type: "message_start", sessionID: "s-parity", messageID: "m2", message: { role: "assistant", timestamp: 2000 } },
  { type: "message_update", sessionID: "s-parity", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "Hel" } },
  { type: "message_update", sessionID: "s-parity", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "lo" } },
  { type: "message_update", sessionID: "s-parity", assistantMessageEvent: { type: "thinking_delta", contentIndex: 1, delta: "plan" } },
  {
    type: "message_end",
    sessionID: "s-parity",
    messageID: "m2",
    message: {
      role: "assistant",
      content: [
        { type: "text", text: "Hello" },
        { type: "toolCall", id: "tc1", name: "bash", arguments: { cmd: "ls" } },
        { type: "customBlock", payload: { kept: true } },
      ],
      stopReason: "tool_use",
    },
  },
  { type: "tool_execution_start", sessionID: "s-parity", toolCallId: "tc1", toolName: "bash", args: { cmd: "ls" } },
  { type: "tool_execution_update", sessionID: "s-parity", toolCallId: "tc1", partialResult: "part-a" },
  { type: "tool_execution_update", sessionID: "s-parity", toolCallId: "tc1", partialResult: "-b" },
  { type: "tool_execution_end", sessionID: "s-parity", toolCallId: "tc1", result: "final output", isError: false },
];

function normalize(messages: any[]): unknown {
  return messages.map((message) => ({
    role: message.info.role,
    finish: message.info.finish,
    error: message.info.error,
    parts: message.parts.map((part: any) => {
      if (part.type === "text" || part.type === "reasoning") {
        return { type: part.type, text: part.text };
      }
      if (part.type === "tool") {
        return {
          type: part.type,
          callID: part.callID,
          tool: part.tool,
          state: {
            status: part.state?.status,
            input: part.state?.input,
            partialResult: part.state?.partialResult,
            output: part.state?.output,
          },
        };
      }
      return { type: part.type, payload: part.payload };
    }),
  }));
}

describe("Pi transcript reducer parity (M-2)", () => {
  it("produces the same semantic transcript for direct replay, sidecar replay, and live process events", async () => {
    const direct: any[] = [];
    for (const event of EVENTS) applyPiTranscriptEvent(direct, event);

    const sidecarDir = join(workspace, ".rolebox", "pi-sessions");
    mkdirSync(sidecarDir, { recursive: true });
    writeFileSync(
      join(sidecarDir, "s-parity.jsonl"),
      EVENTS.map((event) => JSON.stringify(event)).join("\n") + "\n",
      "utf-8",
    );
    const readAdapter = new PiSessionAdapter(join(workspace, "no-native-sessions"));
    const sidecar = await readAdapter.messages("s-parity");

    const liveAdapter = new PiProcessSessionAdapter();
    const info = await liveAdapter.create({ directory: workspace });
    const record = (liveAdapter as any).processes.get(info!.id);
    for (const event of EVENTS) (liveAdapter as any)._handleJsonEvent(event, record);

    expect(normalize(sidecar)).toEqual(normalize(direct));
    expect(normalize(record.messages)).toEqual(normalize(direct));

    // Regression details the shared reducer must preserve on BOTH paths.
    const tool = (direct[1].parts.find((part: any) => part.type === "tool")) as any;
    expect(tool.state.partialResult).toBe("part-a-b");
    expect(tool.state.status).toBe("completed");
    expect(tool.state.output).toBe("final output");
    expect(direct[1].parts.some((part: any) => part.type === "customBlock" && part.payload?.kept === true)).toBe(true);
  });
});

describe("Pi transcript reducer projection boundaries (P3-1/P3-2)", () => {
  it("preserves tool input and partialResult when a tool ends with an error", () => {
    const messages: any[] = [];
    applyPiTranscriptEvent(messages, {
      type: "message_start",
      sessionID: "s-error",
      messageID: "m1",
      message: { role: "assistant", timestamp: 1000 },
    });
    applyPiTranscriptEvent(messages, {
      type: "tool_execution_start",
      toolCallId: "tc-err",
      toolName: "bash",
      args: { command: "false" },
    });
    applyPiTranscriptEvent(messages, {
      type: "tool_execution_update",
      toolCallId: "tc-err",
      partialResult: "partial",
    });
    applyPiTranscriptEvent(messages, {
      type: "tool_execution_end",
      toolCallId: "tc-err",
      result: "exit 1",
      isError: true,
    });
    const part = messages[0].parts.find((entry: any) => entry.type === "tool");
    expect(part.state).toMatchObject({
      status: "error",
      error: "exit 1",
      input: { command: "false" },
      partialResult: "partial",
    });
  });

  it("keeps a message_end that has no preceding message_start", () => {
    const messages: any[] = [];
    applyPiTranscriptEvent(messages, {
      type: "message_end",
      sessionID: "s-no-start",
      messageID: "m-final",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "final answer" }],
        stopReason: "stop",
        timestamp: 5000,
      },
    });
    expect(messages).toHaveLength(1);
    expect(messages[0].info.id).toBe("m-final");
    expect(messages[0].info.role).toBe("assistant");
    expect(messages[0].info.time).toEqual({ created: 5000, completed: 5000 });
    expect(messages[0].parts).toEqual([
      expect.objectContaining({ type: "text", text: "final answer" }),
    ]);
  });

  it("appends a standalone message_end after an earlier message instead of overwriting it", () => {
    const messages: any[] = [];
    applyPiTranscriptEvent(messages, {
      type: "message_start",
      sessionID: "s-standalone",
      messageID: "m1",
      message: { role: "user", timestamp: 1000 },
    });
    applyPiTranscriptEvent(messages, {
      type: "message_end",
      sessionID: "s-standalone",
      messageID: "m1",
      message: { role: "user", content: "first", stopReason: "stop" },
    });
    applyPiTranscriptEvent(messages, {
      type: "message_end",
      sessionID: "s-standalone",
      messageID: "m2",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "second" }],
        stopReason: "stop",
        timestamp: 2000,
      },
    });
    expect(messages).toHaveLength(2);
    expect(messages[0].info.id).toBe("m1");
    expect(messages[0].parts[0]).toMatchObject({ type: "text", text: "first" });
    expect(messages[1].info.id).toBe("m2");
    expect(messages[1].info.role).toBe("assistant");
    expect(messages[1].parts[0]).toMatchObject({ type: "text", text: "second" });
    expect(messages[1].info.time).toEqual({ created: 2000, completed: 2000 });
  });

  it("creates containers for legacy events without a preceding message", () => {
    const messages: any[] = [];
    applyPiTranscriptEvent(messages, { type: "text", sessionID: "s-legacy", id: "t1", text: "legacy text" });
    expect(messages).toHaveLength(1);
    expect(messages[0].info.role).toBe("assistant");
    expect(messages[0].parts[0]).toMatchObject({ id: "t1", type: "text", text: "legacy text" });

    applyPiTranscriptEvent(messages, {
      type: "tool_call",
      sessionID: "s-legacy",
      id: "tc1",
      callID: "call-legacy",
      tool: "bash",
      input: { cmd: "ls" },
    });
    expect(messages[0].parts).toHaveLength(2);
    expect(messages[0].parts[1]).toMatchObject({
      type: "tool",
      callID: "call-legacy",
      tool: "bash",
      state: { status: "running", input: { cmd: "ls" } },
    });

    const standalone: any[] = [];
    applyPiTranscriptEvent(standalone, {
      type: "tool_call",
      sessionID: "s-legacy",
      callID: "call-alone",
      tool: "read_file",
      input: {},
    });
    expect(standalone).toHaveLength(1);
    expect(standalone[0].parts[0]).toMatchObject({ type: "tool", callID: "call-alone" });
  });

  it("finds a legacy tool_result across earlier messages and honors isError", () => {
    const messages: any[] = [];
    applyPiTranscriptEvent(messages, {
      type: "message_start",
      sessionID: "s-result",
      messageID: "m1",
      message: { role: "assistant", timestamp: 1000 },
    });
    applyPiTranscriptEvent(messages, {
      type: "tool_call",
      sessionID: "s-result",
      callID: "call-1",
      tool: "bash",
      input: { cmd: "false" },
    });
    applyPiTranscriptEvent(messages, {
      type: "message_start",
      sessionID: "s-result",
      messageID: "m2",
      message: { role: "assistant", timestamp: 2000 },
    });
    applyPiTranscriptEvent(messages, {
      type: "tool_result",
      sessionID: "s-result",
      callID: "call-1",
      output: "permission denied",
      isError: true,
    });
    const tool = messages[0].parts.find((entry: any) => entry.type === "tool");
    expect(tool?.state).toMatchObject({
      status: "error",
      error: "permission denied",
      input: { cmd: "false" },
    });
  });

  it("projects assistant provider/model metadata from host message events", () => {
    const messages: any[] = [];
    applyPiTranscriptEvent(messages, {
      type: "message_start",
      sessionID: "s",
      messageID: "m1",
      message: { role: "assistant", timestamp: 1000, provider: "example-provider", model: "model-a" },
    });
    expect(messages[0].info).toMatchObject({
      providerID: "example-provider",
      modelID: "model-a",
      model: { providerID: "example-provider", modelID: "model-a" },
    });
  });

  it("produces identical snapshots regardless of call-time Date.now()", () => {
    const now = vi.spyOn(Date, "now");
    try {
      now.mockReturnValue(111_111);
      const first: any[] = [];
      for (const event of EVENTS) applyPiTranscriptEvent(first, event);
      now.mockReturnValue(999_999);
      const second: any[] = [];
      for (const event of EVENTS) applyPiTranscriptEvent(second, event);
      expect(second).toEqual(first);

      // Events with no ids/timestamps still produce stable ids and times.
      const sparse = [
        { type: "message_start", sessionID: "s", message: { role: "assistant" } },
        { type: "text", sessionID: "s", text: "hello" },
        { type: "tool_call", sessionID: "s", tool: "bash", input: {} },
        { type: "tool_result", sessionID: "s", callID: "call-msg-0-1", output: "ok" },
        { type: "message_end", sessionID: "s", message: { role: "assistant", content: "hello", stopReason: "stop" } },
      ];
      const a: any[] = [];
      for (const event of sparse) applyPiTranscriptEvent(a, event);
      now.mockReturnValue(222_222);
      const b: any[] = [];
      for (const event of sparse) applyPiTranscriptEvent(b, event);
      expect(b).toEqual(a);
      expect(JSON.stringify(a)).not.toContain("111111");
      expect(JSON.stringify(a)).not.toContain("222222");
    } finally {
      now.mockRestore();
    }
  });
});
