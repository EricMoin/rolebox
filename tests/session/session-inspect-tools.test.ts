import { describe, it, expect } from "vitest";
import {
  createSessionReadTool,
  createSessionInfoTool,
  createSessionDiffTool,
  createSessionForkTool,
} from "../../src/session/session-inspect-tools.ts";
import type { ISessionClient } from "../../src/platform/ports/session-client.ts";
import { createMockClient } from "../dispatch/helpers.ts";

/** Helper to build a mock ISessionClient. */
function mockClient(overrides?: Parameters<typeof createMockClient>[0]): ISessionClient {
  return createMockClient(overrides);
}

const defaultCtx = {
  sessionID: "ses_test",
  agent: "test-agent",
  directory: "/tmp",
} as never;

function makeSession(opts: {
  id: string;
  title?: string;
  created?: number;
  updated?: number;
  projectID?: string;
  directory?: string;
  parentID?: string;
  version?: string;
}) {
  return {
    id: opts.id,
    // projectID is host-reported and OPTIONAL: only set it when the caller
    // supplies one, like a host with a real project concept does.
    ...(opts.projectID !== undefined ? { projectID: opts.projectID } : {}),
    directory: opts.directory ?? "/tmp",
    title: opts.title ?? "Test Session",
    version: opts.version ?? "1",
    parentID: opts.parentID,
    time: {
      created: opts.created ?? 1000,
      updated: opts.updated ?? 2000,
    },
  };
}

describe("createSessionReadTool", () => {
  const defaultArgs = { session_id: "ses_1", include_todos: false, include_thinking: false, include_tool_results: false, offset: 0 };

  it('returns "Session not found" when session does not exist', async () => {
    const tool = createSessionReadTool(mockClient({ sessionGet: () => Promise.resolve(null) }));
    const result = await tool.execute(defaultArgs as never, defaultCtx);
    expect(result).toBe("Session not found: ses_1");
  });

  it('returns "has no messages" for empty session', async () => {
    const tool = createSessionReadTool(mockClient({
      sessionGet: () => Promise.resolve(makeSession({ id: "ses_1", title: "Empty" })),
      sessionMessages: () => Promise.resolve([]),
    }));
    const result = (await tool.execute(defaultArgs as never, defaultCtx)) as string;
    expect(result).toContain("Empty");
    expect(result).toContain("has no messages");
  });

  it("renders header with session information", async () => {
    const tool = createSessionReadTool(mockClient({
      sessionGet: () => Promise.resolve(makeSession({ id: "ses_1", title: "My Session", created: 1000, updated: 2000 })),
      sessionMessages: () => Promise.resolve([
        { info: { id: "msg_1", sessionID: "ses_1", role: "user" as const, time: { created: 1500 } }, parts: [] },
      ]),
    }));
    const result = (await tool.execute(defaultArgs as never, defaultCtx)) as string;
    expect(result).toContain("Session: My Session");
    expect(result).toContain("ID: ses_1");
    expect(result).toContain("Created: 1970-01-01 00:00:01");
    expect(result).toContain("Updated: 1970-01-01 00:00:02");
    expect(result).toContain("Duration: 1s");
  });

  it("includes todo section when include_todos is true", async () => {
    const tool = createSessionReadTool(mockClient({
      sessionGet: () => Promise.resolve(makeSession({ id: "ses_1" })),
      sessionMessages: () => Promise.resolve([
        { info: { id: "msg_1", sessionID: "ses_1", role: "user" as const, time: { created: 1500 } }, parts: [] },
      ]),
      sessionTodo: () => Promise.resolve([
        { content: "Task A", status: "completed", priority: "high", id: "1" },
      ]),
    }));
    const result = (await tool.execute({ ...defaultArgs, include_todos: true } as never, defaultCtx)) as string;
    expect(result).toContain("### Todos");
    expect(result).toContain("Task A");
  });

  it("paginates chronologically from the full transcript instead of the host tail window", async () => {
    const all = Array.from({ length: 6 }, (_, index) => ({
      info: { id: `msg_${index + 1}`, sessionID: "ses_1", role: "user" as const, time: { created: index } },
      parts: [{
        id: `p${index + 1}`, sessionID: "ses_1", messageID: `msg_${index + 1}`,
        type: "text", text: `Message body ${index + 1}`,
      }],
    }));
    let capturedLimit: number | undefined = 123;
    const tool = createSessionReadTool(mockClient({
      sessionGet: () => Promise.resolve(makeSession({ id: "ses_1" })),
      sessionMessages: ((_id: string, options?: { limit?: number }) => {
        capturedLimit = options?.limit;
        // Faithful to the port contract: a limit selects the most recent N.
        return Promise.resolve(options?.limit ? all.slice(-options.limit) : all);
      }) as never,
    }));
    const result = await tool.execute({ ...defaultArgs, limit: 2, offset: 2 } as never, defaultCtx) as string;
    expect(capturedLimit).toBeUndefined();
    expect(result).toContain("Message body 3");
    expect(result).toContain("Message body 4");
    expect(result).not.toContain("Message body 1");
    expect(result).not.toContain("Message body 5");
    expect(result).toContain("[Message 3]");
    expect(result).toContain("[Message 4]");

    const firstPage = await tool.execute({ ...defaultArgs, limit: 2, offset: 0 } as never, defaultCtx) as string;
    expect(firstPage).toContain("Message body 1");
    expect(firstPage).toContain("Message body 2");
    expect(firstPage).not.toContain("Message body 3");

    const empty = await tool.execute({ ...defaultArgs, limit: 2, offset: 99 } as never, defaultCtx) as string;
    expect(empty).toContain("has no messages in the requested range");
  });

  it("applies role filtering before limit/offset pagination", async () => {
    const messages = [
      { info: { id: "msg_1", sessionID: "ses_1", role: "user" as const, time: { created: 0 } }, parts: [{ id: "p1", sessionID: "ses_1", messageID: "msg_1", type: "text", text: "User 1" }] },
      { info: { id: "msg_2", sessionID: "ses_1", role: "assistant" as const, time: { created: 1 } }, parts: [{ id: "p2", sessionID: "ses_1", messageID: "msg_2", type: "text", text: "Assistant 1" }] },
      { info: { id: "msg_3", sessionID: "ses_1", role: "user" as const, time: { created: 2 } }, parts: [{ id: "p3", sessionID: "ses_1", messageID: "msg_3", type: "text", text: "User 2" }] },
      { info: { id: "msg_4", sessionID: "ses_1", role: "assistant" as const, time: { created: 3 } }, parts: [{ id: "p4", sessionID: "ses_1", messageID: "msg_4", type: "text", text: "Assistant 2" }] },
    ];
    const tool = createSessionReadTool(mockClient({
      sessionGet: () => Promise.resolve(makeSession({ id: "ses_1" })),
      sessionMessages: () => Promise.resolve(messages),
    }));
    const first = await tool.execute({
      ...defaultArgs, role_filter: "assistant", limit: 1, offset: 0,
    } as never, defaultCtx) as string;
    expect(first).toContain("Assistant 1");
    expect(first).toContain("[Message 2]");
    expect(first).not.toContain("User 1");
    expect(first).not.toContain("Assistant 2");

    const second = await tool.execute({
      ...defaultArgs, role_filter: "assistant", limit: 1, offset: 1,
    } as never, defaultCtx) as string;
    expect(second).toContain("Assistant 2");
    expect(second).toContain("[Message 4]");
    expect(second).not.toContain("Assistant 1");
  });

  it("applies offset to messages", async () => {
    const tool = createSessionReadTool(mockClient({
      sessionGet: () => Promise.resolve(makeSession({ id: "ses_1" })),
      sessionMessages: () => Promise.resolve([
        { info: { id: "msg_1", sessionID: "ses_1", role: "user" as const, time: { created: 0 } }, parts: [{ id: "p1", sessionID: "ses_1", messageID: "msg_1", type: "text", text: "First" }] },
        { info: { id: "msg_2", sessionID: "ses_1", role: "user" as const, time: { created: 100 } }, parts: [{ id: "p2", sessionID: "ses_1", messageID: "msg_2", type: "text", text: "Second" }] },
      ]),
    }));
    const result = (await tool.execute({ ...defaultArgs, offset: 1 } as never, defaultCtx)) as string;
    expect(result).toContain("[Message 2]");
    expect(result).not.toContain("[Message 1]");
  });
});

describe("createSessionInfoTool", () => {
  const args = { session_id: "ses_1" };

  it('returns "Session not found" when session does not exist', async () => {
    const tool = createSessionInfoTool(mockClient({ sessionGet: () => Promise.resolve(null) }));
    const result = await tool.execute(args as never, defaultCtx);
    expect(result).toBe("Session not found: ses_1");
  });

  it("renders comprehensive session info", async () => {
    const tool = createSessionInfoTool(mockClient({
      sessionGet: () => Promise.resolve(makeSession({ id: "ses_1", title: "Info Session", created: 1000, updated: 2000, projectID: "my-project", parentID: "parent_1" })),
      sessionMessages: () => Promise.resolve([
        {
          info: {
            id: "msg_1", sessionID: "ses_1", role: "assistant" as const,
            modelID: "gpt-4", providerID: "openai", cost: 0.005,
            tokens: { input: 200, output: 100, reasoning: 20, cache: { read: 10, write: 5 } },
            time: { created: 1500 },
          },
          parts: [],
        },
      ]),
      sessionChildren: () => Promise.resolve([makeSession({ id: "child_1", title: "Child" })]),
      sessionTodo: () => Promise.resolve([
        { content: "Task A", status: "completed", priority: "high", id: "1" },
      ]),
      sessionStatus: () => Promise.resolve(null),
    }));
    const result = (await tool.execute(args as never, defaultCtx)) as string;
    expect(result).toContain("Session: Info Session");
    expect(result).toContain("**ID:** ses_1");
    expect(result).toContain("**Project:** my-project");
    expect(result).toContain("**Parent Session:** parent_1");
    expect(result).toContain("**Messages:** 1");
    expect(result).toContain("**Children:** 1");
    expect(result).toContain("Total Cost: $0.005000");
    expect(result).toContain("openai/gpt-4: 1 messages");
  });

  it("omits the Project line when the host reports no projectID", async () => {
    const tool = createSessionInfoTool(mockClient({
      sessionGet: () => Promise.resolve(makeSession({ id: "ses_1", title: "Neutral Session", directory: "/work/space" })),
      sessionMessages: () => Promise.resolve([]),
      sessionChildren: () => Promise.resolve([]),
      sessionTodo: () => Promise.resolve([]),
      sessionStatus: () => Promise.resolve(null),
    }));
    const result = (await tool.execute(args as never, defaultCtx)) as string;

    // A host without a project concept (dsh, pi) omits projectID entirely, so
    // the report must not invent a Project line; `directory` still shows.
    expect(result).not.toContain("**Project:**");
    expect(result).toContain("**Directory:** /work/space");
  });

  it("counts unknown todo statuses separately from pending", async () => {
    const tool = createSessionInfoTool(mockClient({
      sessionGet: () => Promise.resolve(makeSession({ id: "ses_1", title: "Todos" })),
      sessionMessages: () => Promise.resolve([]),
      sessionChildren: () => Promise.resolve([]),
      sessionTodo: () => Promise.resolve([
        { content: "Pending", status: "pending", priority: "low", id: "1" },
        { content: "Cancelled", status: "cancelled", priority: "low", id: "2" },
      ]),
      sessionStatus: () => Promise.resolve(null),
    }));
    const result = (await tool.execute(args as never, defaultCtx)) as string;
    expect(result).toContain("0 completed, 0 in progress, 1 pending, 1 other");
  });

  it("renders a summary without diffs metadata", async () => {
    const sessionWithSummary = makeSession({ id: "ses_1", title: "Summary" }) as Record<string, unknown>;
    sessionWithSummary.summary = { additions: 4, deletions: 2, files: 2 };
    const tool = createSessionInfoTool(mockClient({
      sessionGet: () => Promise.resolve(sessionWithSummary),
      sessionMessages: () => Promise.resolve([]),
      sessionChildren: () => Promise.resolve([]),
      sessionTodo: () => Promise.resolve([]),
      sessionStatus: () => Promise.resolve(null),
    }));
    const result = (await tool.execute(args as never, defaultCtx)) as string;
    expect(result).toContain("+4 / -2 across 2 files");
  });

  it("shows todo progress when todos exist", async () => {
    const tool = createSessionInfoTool(mockClient({
      sessionGet: () => Promise.resolve(makeSession({ id: "ses_1", title: "Todos" })),
      sessionMessages: () => Promise.resolve([]),
      sessionChildren: () => Promise.resolve([]),
      sessionTodo: () => Promise.resolve([
        { content: "Done", status: "completed", priority: "high", id: "1" },
        { content: "Doing", status: "in_progress", priority: "medium", id: "2" },
        { content: "Pending", status: "pending", priority: "low", id: "3" },
      ]),
      sessionStatus: () => Promise.resolve(null),
    }));
    const result = (await tool.execute(args as never, defaultCtx)) as string;
    expect(result).toContain("Todo Progress");
    expect(result).toContain("1 completed, 1 in progress, 1 pending");
  });

  it("renders summary when available", async () => {
    const sessionWithSummary = makeSession({ id: "ses_1", title: "Summary" }) as Record<string, unknown>;
    (sessionWithSummary as Record<string, unknown>).summary = { additions: 10, deletions: 5, files: 3, diffs: [] };
    const tool = createSessionInfoTool(mockClient({
      sessionGet: () => Promise.resolve(sessionWithSummary),
      sessionMessages: () => Promise.resolve([]),
      sessionChildren: () => Promise.resolve([]),
      sessionTodo: () => Promise.resolve([]),
      sessionStatus: () => Promise.resolve(null),
    }));
    const result = (await tool.execute(args as never, defaultCtx)) as string;
    expect(result).toContain("Summary:");
    expect(result).toContain("+10 / -5 across 3 files");
  });
});

describe("createSessionDiffTool", () => {
  const args = { session_id: "ses_1" };

  it('returns "Session not found" for an unknown session', async () => {
    const tool = createSessionDiffTool(mockClient({ sessionGet: () => Promise.resolve(null) }));
    const result = await tool.execute(args as never, defaultCtx);
    expect(result).toBe("Session not found: ses_1");
  });

  it('returns "No file changes" when no diffs exist', async () => {
    const tool = createSessionDiffTool(mockClient({ sessionDiff: () => Promise.resolve([]) }));
    const result = (await tool.execute(args as never, defaultCtx)) as string;
    expect(result).toBe("No file changes in this session.");
  });

  it("renders diffs when present", async () => {
    const tool = createSessionDiffTool(mockClient({
      sessionDiff: () => Promise.resolve([
        { file: "src/a.ts", before: "old", after: "new", additions: 1, deletions: 1 },
      ]),
    }));
    const result = (await tool.execute(args as never, defaultCtx)) as string;
    expect(result).toContain("Files changed: 1");
    expect(result).toContain("--- a/src/a.ts");
    expect(result).toContain("-old");
    expect(result).toContain("+new");
  });

  it("passes message_id when provided", async () => {
    let capturedOpts: unknown = null;
    const tool = createSessionDiffTool(mockClient({
      sessionDiff: ((id: string, opts?: { directory?: string; messageID?: string }) => {
        capturedOpts = opts;
        return Promise.resolve([]);
      }) as () => unknown,
    }));
    await tool.execute({ session_id: "ses_1", message_id: "msg_5" } as never, defaultCtx);
    expect(capturedOpts).toHaveProperty("messageID", "msg_5");
  });
});

describe("createSessionForkTool", () => {
  const args = { session_id: "ses_1" };

  it('returns error message when session not found', async () => {
    const tool = createSessionForkTool(mockClient({ sessionGet: () => Promise.resolve(null) }));
    const result = await tool.execute(args as never, defaultCtx);
    expect(result).toBe("Session not found: ses_1");
  });

  it('returns failure message when fork returns null', async () => {
    const tool = createSessionForkTool(mockClient({
      sessionGet: () => Promise.resolve(makeSession({ id: "ses_1" })),
      sessionFork: () => Promise.resolve(null),
    }));
    const result = (await tool.execute(args as never, defaultCtx)) as string;
    expect(result).toContain("Failed to fork session");
  });

  it("fork refusal without message_id reports the session exists and does not mention message_id", async () => {
    const tool = createSessionForkTool(mockClient({
      sessionGet: () => Promise.resolve(makeSession({ id: "ses_1", title: "Existing" })),
      sessionFork: () => Promise.resolve(null),
    }));
    const result = (await tool.execute(args as never, defaultCtx)) as string;
    expect(result).toContain("Failed to fork session");
    expect(result).toContain("Existing");
    expect(result).toContain("ses_1");
    expect(result).toContain("exists");
    expect(result).not.toContain("may not exist");
    expect(result.toLowerCase()).not.toContain("message");
  });

  it("fork refusal with message_id supplied mentions the message_id", async () => {
    const tool = createSessionForkTool(mockClient({
      sessionGet: () => Promise.resolve(makeSession({ id: "ses_1", title: "Existing" })),
      sessionFork: () => Promise.resolve(null),
    }));
    const result = (await tool.execute({ session_id: "ses_1", message_id: "msg_3" } as never, defaultCtx)) as string;
    expect(result).toContain("Failed to fork session");
    expect(result.toLowerCase()).toContain("message");
    expect(result).toContain("msg_3");
  });

  it("returns success message with original and new session info", async () => {
    const forkedSession = makeSession({ id: "forked_1", title: "Forked Session", created: 3000 });
    const tool = createSessionForkTool(mockClient({
      sessionGet: () => Promise.resolve(makeSession({ id: "ses_1", title: "Original" })),
      sessionFork: () => Promise.resolve(forkedSession),
    }));
    const result = (await tool.execute(args as never, defaultCtx)) as string;
    expect(result).toContain("Session Forked Successfully");
    expect(result).toContain("**Original Session:** Original (ses_1)");
    expect(result).toContain("**New Session:** Forked Session (forked_1)");
    expect(result).toContain("**Forked at:** latest message");
  });

  it("includes fork message ID when provided", async () => {
    const tool = createSessionForkTool(mockClient({
      sessionGet: () => Promise.resolve(makeSession({ id: "ses_1", title: "Original" })),
      sessionFork: () => Promise.resolve(makeSession({ id: "forked_1", title: "Forked" })),
    }));
    const result = (await tool.execute({ session_id: "ses_1", message_id: "msg_3" } as never, defaultCtx)) as string;
    expect(result).toContain("**Forked at message:** msg_3");
  });
});
