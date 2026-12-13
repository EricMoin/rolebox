/**
 * DshSessionAdapter contract tests against the REAL installed
 * `@deepseek-ai/dsh-session` package.
 *
 * Regression for DH-01: the pinned Session exposes `snapshotEvents()` /
 * `eventAt()` / `ownEvents()` and no public `events` array. These tests mount
 * the real SessionStore, build a real Session log, and drive the adapter's
 * log-backed operations (`messages`, `todo`, `diff`, `status`, `fork`, `list`,
 * `get`) so a regression back to reading `session.events` fails here.
 *
 * @module
 */

import { afterEach, describe, expect, it } from "vitest";
import { Context } from "@deepseek-ai/cordis";
import SessionStore, { SessionId } from "@deepseek-ai/dsh-session";
import { DshSessionAdapter } from "../../../../../src/platform/adapters/dsh/session/session.ts";
import type { DshSessionStoreLike } from "../../../../../src/platform/adapters/dsh/session/session.ts";

let fibers: Array<{ dispose(): void }> = [];

afterEach(() => {
  for (const fiber of fibers) fiber.dispose();
  fibers = [];
});

async function mountStore() {
  const ctx = new Context();
  const fiber = await ctx.plugin(SessionStore as never, {} as never);
  fibers.push(fiber as unknown as { dispose(): void });
  return ctx.sessions;
}

function appendTodo(session: { append(type: never, data: never): unknown }, todos: unknown[]): void {
  session.append("todo/write" as never, { todos } as never);
}

/** Mount the real SessionStore and seed one complete turn with tool activity. */
async function seedRealSession() {
  const sessions = await mountStore();
  const session = sessions.create(SessionId("real-session"), {
    meta: { cwd: "/repo/real" },
  });

  session.append("turn/start", { turn: 1 });
  appendTodo(session, [
    { content: "Fix bug", status: "pending", priority: "high", id: "t1" },
  ]);
  const userEvent = session.append(
    "user/message",
    {
      id: "m1" as never,
      role: "user",
      content: [{ type: "text", text: "Build the widget" }],
      source: { kind: "user" },
    } as never,
    { surfaceOp: "append" },
  );
  session.append(
    "assistant/message",
    {
      turn: 1,
      step: 1,
      stream: [],
      message: {
        id: "m2" as never,
        role: "assistant",
        source: {
          kind: "model",
          provider: "example-provider",
          model: "example-model",
        },
        content: [
          { type: "text", text: "On it" },
          {
            type: "tool-call",
            id: "call-1",
            name: "bash",
            arguments: '{"command":"ls"}',
          },
        ],
      },
    } as never,
    { surfaceOp: "append" },
  );
  session.append(
    "tool/result",
    {
      turn: 1,
      step: 1,
      message: {
        id: "m3" as never,
        role: "tool",
        source: { kind: "tool", callId: "call-1" },
        toolCallId: "call-1",
        isError: false,
        content: [
          {
            type: "text",
            text: '[{"file":"a.ts","before":"x","after":"y","additions":1,"deletions":1}]',
          },
        ],
      },
    } as never,
    { surfaceOp: "append" },
  );
  session.append("turn/end", { turn: 1, reason: { kind: "completed" } });

  const adapter = new DshSessionAdapter(sessions as unknown as DshSessionStoreLike);
  return { sessions, session, adapter, userEvent };
}

describe("DshSessionAdapter against the real installed Session", () => {
  it("exposes no public events array on the pinned Session surface", async () => {
    const { session } = await seedRealSession();
    // Pinned host surface: the public events array does not exist.
    expect("events" in session).toBe(false);
    expect((session as unknown as { events?: unknown }).events).toBeUndefined();
  });

  it("lists and gets sessions from real header.cwd, user title and event times", async () => {
    const { session, adapter, userEvent } = await seedRealSession();
    // list / get: real header.cwd, title from user/message, real event times.
    const times = session.snapshotEvents().map((event) => event.time);
    const listed = await adapter.list("/repo/real");
    expect(listed.map((info) => info.id)).toEqual(["real-session"]);
    expect(listed[0]).toMatchObject({
      title: "Build the widget",
      directory: "/repo/real",
      version: String(session.header.version),
    });
    expect(userEvent.time).toBeGreaterThan(0);
    expect(listed[0]!.time.created).toBe(Math.min(...times));
    expect(listed[0]!.time.updated).toBe(Math.max(...times));
    expect(listed[0]!.time.created).toBeGreaterThan(0);

    const got = await adapter.get("real-session");
    expect(got?.title).toBe("Build the widget");
    expect(got?.time).toEqual(listed[0]!.time);
  });

  it("reads todo, diff and idle status from snapshotEvents-backed log", async () => {
    const { adapter } = await seedRealSession();
    // todo / diff / status from snapshotEvents().
    const todos = await adapter.todo("real-session");
    expect(todos).toHaveLength(1);
    expect(todos[0]).toMatchObject({ content: "Fix bug", status: "pending", id: "t1" });

    const diffs = await adapter.diff("real-session");
    expect(diffs).toEqual([
      { file: "a.ts", before: "x", after: "y", additions: 1, deletions: 1 },
    ]);
    expect(await adapter.status("real-session")).toEqual({ type: "idle" });
  });

  it("maps messages with real timestamps and paired tool call parts", async () => {
    const { adapter } = await seedRealSession();
    // messages: real timestamps and paired tool call (tool-role result merged).
    const messages = await adapter.messages("real-session");
    expect(messages.map((message) => message.info.id)).toEqual(["m1", "m2"]);
    expect(messages[0]!.info.time.created).toBeGreaterThan(0);
    expect(messages[0]!.parts[0]).toMatchObject({ type: "text", text: "Build the widget" });
    const toolPart = messages[1]!.parts.find((part) => part.type === "tool") as {
      tool: string;
      state: { status: string; output: string };
    };
    expect(toolPart.tool).toBe("bash");
    expect(toolPart.state.status).toBe("completed");
    expect(toolPart.state.output).toContain("a.ts");
  });

  it("forks at a messageID resolved to the real event seq", async () => {
    const { adapter } = await seedRealSession();
    // fork: messageID resolves to the real event seq and forks successfully.
    const fork = await adapter.fork("real-session", { messageID: "m1" });
    expect(fork).not.toBeNull();
    expect(fork?.parentID).toBe("real-session");
    expect(fork?.title).toBe("Build the widget");
  });

  it("derives busy status from a real Session with an open turn", async () => {
    const sessions = await mountStore();
    const busy = sessions.create(SessionId("busy-session"), {
      meta: { cwd: "/repo/real" },
    });
    busy.append("turn/start", { turn: 1 });
    const idle = sessions.create(SessionId("idle-session"), {
      meta: { cwd: "/repo/real" },
    });
    const adapter = new DshSessionAdapter(sessions as unknown as DshSessionStoreLike);
    expect(await adapter.status("busy-session")).toEqual({ type: "busy" });
    expect(await adapter.status("idle-session")).toEqual({ type: "idle" });
  });
});
