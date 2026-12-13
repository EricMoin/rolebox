import { describe, it, expect, beforeEach, vi } from "vitest";
import type { ISessionClient } from "../../src/platform/ports/session-client.ts";
import { SessionMonitor } from "../../src/dispatch/completion/session-monitor.ts";

const SESSION_ID = "session-abc";

function createMockClient(getImpl: () => unknown): ISessionClient {
  return {
    get: vi.fn(getImpl),
  } as unknown as ISessionClient;
}

describe("SessionMonitor", () => {
  // ── verifyExistence ───────────────────────────────────────────────

  describe("verifyExistence", () => {
    let monitor: SessionMonitor;

    beforeEach(() => {
      monitor = new SessionMonitor();
    });

    it("returns exists when session.get returns data", async () => {
      const client = createMockClient(() =>
        Promise.resolve({ data: { id: SESSION_ID, title: "test" }, error: undefined }),
      );

      const result = await monitor.verifyExistence(client, SESSION_ID);
      expect(result).toBe("exists");
    });

    it("returns missing on 404 error (thrown)", async () => {
      const err = Object.assign(new Error("Not found"), { status: 404 });
      const client = createMockClient(() => Promise.reject(err));

      const result = await monitor.verifyExistence(client, SESSION_ID);
      expect(result).toBe("missing");
    });

    it("returns unknown when session.get returns null (adapter conflates not-found and errors)", async () => {
      const client = createMockClient(() => Promise.resolve(null));

      const result = await monitor.verifyExistence(client, SESSION_ID);
      expect(result).toBe("unknown");
    });

    it("returns unknown on network/transport error", async () => {
      const err = new Error("ECONNREFUSED");
      const client = createMockClient(() => Promise.reject(err));

      const result = await monitor.verifyExistence(client, SESSION_ID);
      expect(result).toBe("unknown");
    });

    it("returns unknown (not throw) when a thrown error has a null response field", async () => {
      const err = Object.assign(new Error("boom"), { response: null });
      const client = createMockClient(() => Promise.reject(err));

      const result = await monitor.verifyExistence(client, SESSION_ID);
      expect(result).toBe("unknown");
    });

    it("returns missing when a thrown error carries response.status 404", async () => {
      const err = Object.assign(new Error("not found"), { response: { status: 404 } });
      const client = createMockClient(() => Promise.reject(err));

      const result = await monitor.verifyExistence(client, SESSION_ID);
      expect(result).toBe("missing");
    });
  });
});
