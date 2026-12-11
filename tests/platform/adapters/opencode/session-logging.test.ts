import { describe, expect, it, vi } from "vitest";
import { OpencodeSessionAdapter } from "../../../../src/platform/adapters/opencode/session.ts";

describe("OpencodeSessionAdapter failure logging (M-13)", () => {
  it("logs read failures with their reason and preserves the empty-result contract", async () => {
    const debug = vi.fn();
    const logger = { debug, info: vi.fn(), warn: vi.fn(), error: vi.fn() } as never;
    const failing = () => Promise.reject(new Error("host unreachable"));
    const client = {
      session: {
        list: failing,
        get: failing,
        messages: failing,
        status: () => Promise.resolve({ error: { message: "denied" } }),
      },
    } as never;
    const adapter = new OpencodeSessionAdapter(client, { logger });

    expect(await adapter.list("/ws")).toEqual([]);
    expect(debug).toHaveBeenCalledWith(
      "opencode session list failed",
      expect.objectContaining({ error: expect.stringContaining("host unreachable") }),
    );
    expect(await adapter.get("s1", "/ws")).toBeNull();
    expect(await adapter.messages("s1")).toEqual([]);
    expect(await adapter.status("s1")).toBeNull();
    expect(debug).toHaveBeenCalledWith(
      "opencode session status failed",
      expect.objectContaining({ error: expect.stringContaining("denied") }),
    );
  });

  it("calls compact through a structural optional capability and degrades when absent", async () => {
    const debug = vi.fn();
    const logger = { debug, info: vi.fn(), warn: vi.fn(), error: vi.fn() } as never;
    const compact = vi.fn(async () => ({ data: {} }));
    const withCompact = new OpencodeSessionAdapter(
      { session: { compact } } as never,
      { logger },
    );
    expect(await withCompact.compact("s1")).toBe(true);
    expect(compact).toHaveBeenCalledWith({ path: { id: "s1" } });

    const withoutCompact = new OpencodeSessionAdapter(
      { session: {} } as never,
      { logger },
    );
    expect(await withoutCompact.compact("s2")).toBe(false);
    expect(debug).toHaveBeenCalledWith(
      "opencode session compact unsupported — method absent",
      expect.objectContaining({ id: "s2" }),
    );
  });
});
