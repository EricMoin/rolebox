/**
 * M-2 regression: the live process adapter and retained-sidecar reader share
 * the pure Pi transcript reducer and produce the same canonical transcript for
 * the same JSON event stream, including tool partial-result merging and
 * unknown finalized content passthrough.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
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
