import { describe, expect, it } from "vitest";
import { processHookPayload } from "../../../../../src/platform/adapters/antigravity/hooks/hook-runner.ts";

describe("Antigravity hook process fail-closed behavior", () => {
  it("returns an explicit deny when PreToolUse handler processing throws", async () => {
    const result = await processHookPayload(
      JSON.stringify({ hookEventName: "PreToolUse", conversationId: "conv-1" }),
      async () => {
        throw new Error("policy evaluation exploded");
      },
    );
    expect(result.stderr).toContain("policy evaluation exploded");
    const output = JSON.parse(result.output) as { decision?: string; reason?: string };
    expect(output.decision).toBe("deny");
    expect(output.reason).toContain("failed closed");
  });

  it("degrades to an empty object when a non-PreToolUse handler throws", async () => {
    const result = await processHookPayload(
      JSON.stringify({ hookEventName: "PostToolUse", conversationId: "conv-1" }),
      async () => {
        throw new Error("stop recording failed");
      },
    );
    expect(result.output).toBe("{}");
    expect(result.stderr).toContain("stop recording failed");
  });

  it("denies PreToolUse payloads with a malformed conversationId instead of throwing into allow", async () => {
    const result = await processHookPayload(
      JSON.stringify({
        hookEventName: "PreToolUse",
        conversationId: 123,
        toolCall: { name: "read_file" },
      }),
    );
    expect(result.stderr).toBeUndefined();
    expect(JSON.parse(result.output)).toMatchObject({ decision: "deny" });
  });

  it("returns empty objects for invalid JSON and non-object payloads", async () => {
    const invalid = await processHookPayload("{not json");
    expect(invalid.output).toBe("{}");
    expect(invalid.stderr).toContain("invalid stdin JSON");
    expect((await processHookPayload("[]")).output).toBe("{}");
    expect((await processHookPayload("null")).output).toBe("{}");
  });
});
