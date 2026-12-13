import { describe, expect, it } from "vitest";
import { formatWorkerToolResult } from "../../../src/platform/worker-tools/tools.ts";
import type { ToolResult } from "../../../src/platform/types.ts";

function objectResult(value: unknown): Exclude<ToolResult, string> {
  const result = formatWorkerToolResult(value);
  if (typeof result === "string") throw new Error("expected an object ToolResult");
  return result;
}

describe("formatWorkerToolResult", () => {
  it("collects attachments from nested emitted values", () => {
    const result = objectResult({
      emitted: [
        { content: [{ type: "image", data: "abc", mimeType: "image/png" }] },
        { content: [{ type: "resource_link", uri: "file:///a", mimeType: "text/plain", name: "a.txt" }] },
      ],
      value: {
        attachments: [{ type: "file", mime: "text/csv", url: "file:///data.csv" }],
      },
    });
    expect(result.attachments).toEqual([
      { type: "file", mime: "image/png", url: "data:image/png;base64,abc" },
      { type: "file", mime: "text/plain", url: "file:///a", filename: "a.txt" },
      { type: "file", mime: "text/csv", url: "file:///data.csv" },
    ]);
    expect(typeof result.output).toBe("string");
  });

  it("handles cyclic emitted payloads without recursion or stringify crashes", () => {
    const cyclic: Record<string, unknown> = {
      emitted: [
        { content: [{ type: "image", data: "abc", mimeType: "image/png" }] },
      ],
    };
    cyclic.value = cyclic;
    (cyclic.emitted as unknown[]).push(cyclic);

    const result = objectResult(cyclic);
    expect(result.output).toBe("[unserializable result]");
    expect(result.attachments).toEqual([
      { type: "file", mime: "image/png", url: "data:image/png;base64,abc" },
    ]);
    expect(result.metadata?.nativeResult).toBe(cyclic);
  });

  it("stops at the depth limit instead of overflowing on deep nested values", () => {
    let nested: Record<string, unknown> = {
      content: [{ type: "image", data: "abc", mimeType: "image/png" }],
    };
    for (let i = 0; i < 100; i += 1) {
      nested = { emitted: [nested] };
    }
    const result = objectResult(nested);
    expect(result.attachments).toBeUndefined();
    expect(typeof result.output).toBe("string");
  });
});
