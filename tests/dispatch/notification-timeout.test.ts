import { describe, expect, it, vi } from "vitest";
import type { ISessionClient } from "../../src/platform/ports/session-client.ts";
import type { DispatchTask } from "../../src/dispatch/types.ts";
import { createNotificationState, notifyParent } from "../../src/dispatch/notification.ts";

function makeTask(id: string, description: string): DispatchTask {
  return {
    id,
    sessionId: `child-${id}`,
    parentSessionId: "parent-1",
    depth: 0,
    status: "completed",
    agent: "helper",
    prompt: "work",
    description,
    startedAt: new Date(Date.now() - 1000),
    completedAt: new Date(),
    progress: { lastUpdate: new Date(), toolCalls: 0 },
    priority: 0,
  };
}

describe("notifyParent prompt deadline", () => {
  it("times out a never-settling host prompt and keeps the per-parent queue moving", async () => {
    vi.useFakeTimers();
    const state = createNotificationState();
    const calls: Array<{ id: string; text: string }> = [];
    const client = {
      prompt: vi.fn((id: string, opts: { parts?: Array<{ text?: string }> }) => {
        const text = opts.parts?.[0]?.text ?? "";
        calls.push({ id, text });
        if (text.includes("never-settling-task")) {
          return new Promise<never>(() => { /* host hang */ });
        }
        return Promise.resolve({ id: "prompt-ok" });
      }),
    } as unknown as ISessionClient;

    try {
      const hung = makeTask("bg_hung", "never-settling-task");
      const next = makeTask("bg_next", "next-task");

      const first = notifyParent(client, hung, 0, { state, maxRetries: 0, promptTimeoutMs: 25 });
      const second = notifyParent(client, next, 0, { state, promptTimeoutMs: 100 });

      await vi.advanceTimersByTimeAsync(25);
      const [firstResult, secondResult] = await Promise.all([first, second]);
      expect(firstResult).toBe(false);
      expect(secondResult).toBe(true);
      expect(calls).toHaveLength(2);
      expect(calls[0]!.id).toBe("parent-1");
      expect(calls[1]!.text).toContain("next-task");
      expect(state.hasSent(hung.id)).toBe(false);
      expect(state.hasSent(next.id)).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      state.dispose();
      vi.useRealTimers();
    }
  });
});
