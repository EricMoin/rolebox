import { describe, it, expect } from "vitest";
import { formatMessages } from "../../src/session/formatters.ts";

describe("formatMessages", () => {
  it("returns empty string for empty messages", () => {
    expect(formatMessages([])).toBe("");
  });

  it("formats a user text message", () => {
    const result = formatMessages([
      {
        info: {
          id: "msg_1",
          sessionID: "ses_1",
          role: "user" as const,
          time: { created: 1705314600000 },
        },
        parts: [
          { id: "p1", sessionID: "ses_1", messageID: "msg_1", type: "text", text: "Hello" },
        ],
      },
    ]);
    expect(result).toContain("[Message 1] user");
    expect(result).toContain("2024-01-15 10:30:00");
    expect(result).toContain("Hello");
  });

  it("ignores text parts with ignored=true", () => {
    const result = formatMessages([
      {
        info: {
          id: "msg_1",
          sessionID: "ses_1",
          role: "user" as const,
          time: { created: 1705314600000 },
        },
        parts: [
          { id: "p1", sessionID: "ses_1", messageID: "msg_1", type: "text", text: "Secret", ignored: true },
        ],
      },
    ]);
    expect(result).not.toContain("Secret");
  });

  it("includes cost and model for assistant messages", () => {
    const result = formatMessages([
      {
        info: {
          id: "msg_2",
          sessionID: "ses_1",
          role: "assistant" as const,
          modelID: "gpt-4",
          providerID: "openai",
          cost: 0.002,
          time: { created: 1705314600000 },
        },
        parts: [
          { id: "p2", sessionID: "ses_1", messageID: "msg_2", type: "text", text: "Response" },
        ],
      },
    ]);
    expect(result).toContain("Model: openai/gpt-4");
    expect(result).toContain("Cost: $0.002000");
  });

  it("explains when filters remove every message", () => {
    const result = formatMessages(
      [
        {
          info: { id: "m1", sessionID: "s1", role: "user" as const, time: { created: 0 } },
          parts: [{ id: "p1", sessionID: "s1", messageID: "m1", type: "text", text: "User text" }],
        },
      ],
      { roleFilter: "assistant" },
    );
    expect(result).toBe("No messages match the requested filters.");
  });

  it("uses explicit messageIndices for original transcript numbers", () => {
    const result = formatMessages(
      [
        {
          info: { id: "m1", sessionID: "s1", role: "assistant" as const, time: { created: 0 } },
          parts: [{ id: "p1", sessionID: "s1", messageID: "m1", type: "text", text: "Hi" }],
        },
      ],
      { messageIndices: [3] },
    );
    expect(result).toContain("[Message 4]");
  });

  it("filters by role when roleFilter is set", () => {
    const result = formatMessages(
      [
        {
          info: { id: "m1", sessionID: "s1", role: "user" as const, time: { created: 0 } },
          parts: [{ id: "p1", sessionID: "s1", messageID: "m1", type: "text", text: "User text" }],
        },
        {
          info: { id: "m2", sessionID: "s1", role: "assistant" as const, modelID: "m", providerID: "p", time: { created: 0 } },
          parts: [{ id: "p2", sessionID: "s1", messageID: "m2", type: "text", text: "Assistant text" }],
        },
      ],
      { roleFilter: "assistant" },
    );
    expect(result).not.toContain("User text");
    expect(result).toContain("Assistant text");
  });

  it("applies offset to message index display", () => {
    const result = formatMessages(
      [
        {
          info: { id: "m1", sessionID: "s1", role: "user" as const, time: { created: 0 } },
          parts: [{ id: "p1", sessionID: "s1", messageID: "m1", type: "text", text: "Hello" }],
        },
      ],
      { offset: 5 },
    );
    expect(result).toContain("[Message 6]");
  });

  it("includes thinking content when includeThinking is true", () => {
    const result = formatMessages(
      [
        {
          info: { id: "m1", sessionID: "s1", role: "assistant" as const, modelID: "m", providerID: "p", time: { created: 0 } },
          parts: [
            {
              id: "p1", sessionID: "s1", messageID: "m1", type: "reasoning",
              text: "Deep thoughts", time: { start: 0 },
            },
          ],
        },
      ],
      { includeThinking: true },
    );
    expect(result).toContain("thinking:");
    expect(result).toContain("Deep thoughts");
  });

  it("excludes thinking content by default", () => {
    const result = formatMessages(
      [
        {
          info: { id: "m1", sessionID: "s1", role: "assistant" as const, modelID: "m", providerID: "p", time: { created: 0 } },
          parts: [
            {
              id: "p1", sessionID: "s1", messageID: "m1", type: "reasoning",
              text: "Hidden", time: { start: 0 },
            },
          ],
        },
      ],
    );
    expect(result).not.toContain("thinking:");
    expect(result).not.toContain("Hidden");
  });

  it("truncates long text", () => {
    const long = "x".repeat(600);
    const result = formatMessages([
      {
        info: { id: "m1", sessionID: "s1", role: "user" as const, time: { created: 0 } },
        parts: [{ id: "p1", sessionID: "s1", messageID: "m1", type: "text", text: long }],
      },
    ]);
    expect(result).toContain("...");
    expect(result.length).toBeLessThan(long.length + 200);
  });

  it('shows tool calls with pending/running status', () => {
    const result = formatMessages([
      {
        info: { id: "m1", sessionID: "s1", role: "assistant" as const, modelID: "m", providerID: "p", time: { created: 0 } },
        parts: [
          {
            id: "p1", sessionID: "s1", messageID: "m1", type: "tool", callID: "c1",
            tool: "bash", state: { status: "running" as const, input: {} },
          },
        ],
      },
    ]);
    expect(result).toContain("[tool: bash]");
    expect(result).toContain("running");
  });

  it('shows completed tool calls with title', () => {
    const result = formatMessages([
      {
        info: { id: "m1", sessionID: "s1", role: "assistant" as const, modelID: "m", providerID: "p", time: { created: 0 } },
        parts: [
          {
            id: "p1", sessionID: "s1", messageID: "m1", type: "tool", callID: "c1",
            tool: "read", state: {
              status: "completed" as const, input: {}, output: "file content",
              title: "Read file", metadata: {},
              time: { start: 0, end: 100 },
            },
          },
        ],
      },
    ]);
    expect(result).toContain("[tool: read]");
    expect(result).toContain("Read file");
  });

  it('includes tool output when includeToolResults is set', () => {
    const result = formatMessages([
      {
        info: { id: "m1", sessionID: "s1", role: "assistant" as const, modelID: "m", providerID: "p", time: { created: 0 } },
        parts: [
          {
            id: "p1", sessionID: "s1", messageID: "m1", type: "tool", callID: "c1",
            tool: "read", state: {
              status: "completed" as const, input: {}, output: "secret output",
              title: "Read", metadata: {}, time: { start: 0, end: 100 },
            },
          },
        ],
      },
    ], { includeToolResults: true });
    expect(result).toContain("output:");
    expect(result).toContain("secret output");
  });

  it('shows error tool calls', () => {
    const result = formatMessages([
      {
        info: { id: "m1", sessionID: "s1", role: "assistant" as const, modelID: "m", providerID: "p", time: { created: 0 } },
        parts: [
          {
            id: "p1", sessionID: "s1", messageID: "m1", type: "tool", callID: "c1",
            tool: "bash", state: { status: "error" as const, error: "command not found", time: { start: 0, end: 100 } },
          },
        ],
      },
    ]);
    expect(result).toContain("ERROR:");
    expect(result).toContain("command not found");
  });

  it("filters by tool name", () => {
    const result = formatMessages([
      {
        info: { id: "m1", sessionID: "s1", role: "assistant" as const, modelID: "m", providerID: "p", time: { created: 0 } },
        parts: [
          {
            id: "p1", sessionID: "s1", messageID: "m1", type: "tool", callID: "c1",
            tool: "bash", state: { status: "completed" as const, input: {}, output: "", title: "Run", metadata: {}, time: { start: 0, end: 100 } },
          },
          {
            id: "p2", sessionID: "s1", messageID: "m1", type: "tool", callID: "c2",
            tool: "read", state: { status: "completed" as const, input: {}, output: "", title: "Read", metadata: {}, time: { start: 0, end: 100 } },
          },
        ],
      },
    ], { toolFilter: "read" });
    expect(result).not.toContain("[tool: bash]");
    expect(result).toContain("[tool: read]");
  });

  it("skips unknown part types gracefully", () => {
    const result = formatMessages([
      {
        info: { id: "m1", sessionID: "s1", role: "user" as const, time: { created: 0 } },
        parts: [
          { id: "p1", sessionID: "s1", messageID: "m1", type: "unknown", someField: "xyz" },
        ],
      },
    ]);
    // Should not throw; unknown types are silently skipped
    expect(result).toContain("[Message 1] user (1970-01-01 00:00:00)");
  });

  it("does not throw and renders a fallback date for an invalid timestamp", () => {
    const result = formatMessages([
      {
        info: { id: "m1", sessionID: "s1", role: "user" as const, time: { created: NaN } },
        parts: [],
      },
    ]);
    expect(result).toContain("[Message 1] user (unknown)");
  });

  it("does not render NaN for a non-finite cost", () => {
    const result = formatMessages([
      {
        info: {
          id: "m2", sessionID: "s1", role: "assistant" as const,
          modelID: "gpt-4", providerID: "openai", cost: NaN, time: { created: 0 },
        },
        parts: [],
      },
    ]);
    expect(result).toContain("Cost: $?");
    expect(result).not.toContain("NaN");
  });

  it("truncates without splitting a surrogate pair", () => {
    const text = `a${"\u{1F600}".repeat(400)}`;
    const result = formatMessages([
      {
        info: { id: "m1", sessionID: "s1", role: "user" as const, time: { created: 0 } },
        parts: [{ id: "p1", sessionID: "s1", messageID: "m1", type: "text", text }],
      },
    ]);
    expect(result).toContain("...");
    expect(result).not.toContain("\uFFFD");
    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(result)).toBe(false);
    expect(/(^|[^\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(result)).toBe(false);
  });
});
