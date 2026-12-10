import { describe, expect, it, vi } from "vitest";
import { Opencode2SessionAdapter } from "../../../../src/platform/adapters/opencode2/session.ts";

describe("Opencode2SessionAdapter failure logging (M-13)", () => {
  it("logs read failures instead of silently folding host errors into empty values", async () => {
    const debug = vi.fn();
    const logger = { debug, info: vi.fn(), warn: vi.fn(), error: vi.fn() } as never;
    const failing = () => Promise.reject(new Error("v2 transport down"));
    const session = {
      get: failing,
      context: failing,
      prompt: failing,
      interrupt: failing,
    };
    const adapter = new Opencode2SessionAdapter(session as never, { logger });

    expect(await adapter.get("s1")).toBeNull();
    expect(await adapter.messages("s1")).toEqual([]);
    expect(await adapter.prompt("s1", { parts: [{ type: "text", text: "hi" }] })).toBeNull();
    expect(await adapter.abort("s1")).toBe(false);

    expect(debug).toHaveBeenCalledWith(
      "opencode2 session get failed",
      expect.objectContaining({ id: "s1", error: expect.stringContaining("v2 transport down") }),
    );
    expect(debug).toHaveBeenCalledWith(
      "opencode2 session messages failed",
      expect.objectContaining({ id: "s1", error: expect.stringContaining("v2 transport down") }),
    );
  });
});
