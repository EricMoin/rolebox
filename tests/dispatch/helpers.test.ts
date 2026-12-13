import { describe, it, expect } from "vitest";
import { makeTask, createMockClient, parentContext, makeSessionInfo } from "./helpers.ts";

// One contract smoke for the shared fixtures themselves: they must produce
// complete default shapes (including fields production requires such as
// `depth`/`priority` and full `SessionInfo`) so tests built on them exercise
// realistic inputs instead of partial mocks.
describe("dispatch test helpers", () => {
  it("provide complete default fixtures and apply overrides", async () => {
    const task = makeTask({ status: "completed", agent: "specialist" });
    expect(task).toMatchObject({
      id: "bg_test123",
      sessionId: "ses_abc",
      parentSessionId: "ses_parent",
      depth: 0,
      status: "completed",
      agent: "specialist",
      prompt: "do something",
      priority: 0,
      progress: { toolCalls: 0 },
    });
    expect(task.startedAt).toBeInstanceOf(Date);

    const ctx = parentContext({ sessionID: "custom-parent" });
    expect(ctx).toEqual({
      sessionID: "custom-parent",
      agent: "parent-agent",
      directory: "/tmp/test",
    });

    const client = createMockClient();
    await expect(client.create({ directory: "/tmp" })).resolves.toEqual(makeSessionInfo());
  });
});
