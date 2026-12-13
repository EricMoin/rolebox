/**
 * Equivalence tests for the split Pi session modules: pure transcript
 * projections, SessionInfo projection and the stat-invalidated header cache.
 */
import { mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Message } from "../../../../../src/platform/types.ts";
import {
  deriveSessionStatus,
  extractDiffsFromMessages,
  extractTodosFromMessages,
  hasInFlightToolPart,
} from "../../../../../src/platform/adapters/pi/session/session-transcript.ts";
import { buildPiSessionInfo } from "../../../../../src/platform/adapters/pi/session/session-info.ts";
import { SessionHeaderCache } from "../../../../../src/platform/adapters/pi/session/session-header-cache.ts";

function message(
  id: string,
  role: string,
  parts: Array<Record<string, unknown>>,
  time?: { created?: number; completed?: number },
): Message {
  return { info: { id, role, ...(time === undefined ? {} : { time }) }, parts } as unknown as Message;
}

describe("Pi session transcript projections", () => {
  it("extracts todos from part payloads, tool inputs and tool metadata in order", () => {
    const msgs = [
      message("m1", "assistant", [
        {
          type: "text",
          todos: [
            { content: "first" },
            { content: "second", status: "in_progress", priority: "high", id: "custom" },
            { content: 42 },
          ],
        },
        {
          type: "tool",
          state: {
            input: { todos: [{ content: "from-input", id: "i1" }] },
            metadata: { todos: [{ content: "from-metadata", status: "completed" }] },
          },
        },
      ]),
    ];
    expect(extractTodosFromMessages(msgs)).toEqual([
      { content: "first", status: "pending", priority: "medium", id: "todo-0" },
      { content: "second", status: "in_progress", priority: "high", id: "custom" },
      { content: "from-input", status: "pending", priority: "medium", id: "i1" },
      { content: "from-metadata", status: "completed", priority: "medium", id: "todo-3" },
    ]);
  });

  it("extracts structured diffs with first-wins dedupe and messageID filtering", () => {
    const msgs = [
      message("m1", "assistant", [
        {
          type: "tool",
          state: {
            output: JSON.stringify([
              { file: "a.ts", before: "1", after: "2", additions: 1, deletions: 1 },
              { file: "b.ts" },
            ]),
            metadata: {
              diffs: [{ file: "a.ts", before: "x", after: "y" }],
            },
          },
        },
        { type: "text", diffs: [{ file: "c.ts", additions: 3 }] },
      ]),
      message("m2", "assistant", [
        { type: "text", diffs: [{ file: "d.ts", deletions: 2 }] },
      ]),
    ];
    expect(extractDiffsFromMessages(msgs)).toEqual([
      { file: "a.ts", before: "1", after: "2", additions: 1, deletions: 1 },
      { file: "b.ts", before: "", after: "", additions: 0, deletions: 0 },
      { file: "c.ts", before: "", after: "", additions: 3, deletions: 0 },
      { file: "d.ts", before: "", after: "", additions: 0, deletions: 2 },
    ]);
    expect(extractDiffsFromMessages(msgs, "m2")).toEqual([
      { file: "d.ts", before: "", after: "", additions: 0, deletions: 2 },
    ]);
  });

  it("derives status from in-flight tool parts and completion metadata", () => {
    expect(deriveSessionStatus([])).toBeNull();
    expect(
      hasInFlightToolPart(
        message("m", "assistant", [{ type: "tool", state: { status: "pending" } }]),
      ),
    ).toBe(true);
    expect(
      hasInFlightToolPart(
        message("m", "assistant", [{ type: "tool", state: { status: "running" } }]),
      ),
    ).toBe(true);
    expect(
      deriveSessionStatus([
        message(
          "m",
          "assistant",
          [{ type: "tool", state: { status: "running" } }],
          { created: 1, completed: 2 },
        ),
      ]),
    ).toEqual({ type: "busy" });
    expect(
      deriveSessionStatus([
        message("m", "assistant", [], { created: 1, completed: 2 }),
      ]),
    ).toEqual({ type: "idle" });
    expect(
      deriveSessionStatus([message("m", "user", [], { created: 1 })]),
    ).toEqual({ type: "idle" });
    expect(
      deriveSessionStatus([message("m", "assistant", [], { created: 1 })]),
    ).toEqual({ type: "busy" });
  });
});

describe("Pi SessionInfo projection", () => {
  it("derives title, model and timestamps with stable fallbacks", () => {
    const messages = [
      message("u1", "user", [{ type: "text", text: "Hello\nworld" }]),
      message("a1", "assistant", [{ type: "text", text: "answer" }]),
    ];
    (messages[1]!.info as Record<string, unknown>).modelID = "msg-model";
    const info = buildPiSessionInfo("sid", messages, "/workspace", {
      createdAt: 100,
      updatedAt: 200,
      model: "meta-model",
    });
    expect(info).toEqual({
      id: "sid",
      directory: "/workspace",
      parentID: undefined,
      summary: { additions: 0, deletions: 0, files: 0, diffs: [] },
      title: "Hello world",
      version: "meta-model",
      time: { created: 100, updated: 200 },
    });

    const fallback = buildPiSessionInfo(
      "sid-2",
      messages,
      undefined,
      {},
      "parent-1",
    );
    expect(fallback.directory).toBe("");
    expect(fallback.parentID).toBe("parent-1");
    expect(fallback.version).toBe("msg-model");
    expect(fallback.time.created).toBeGreaterThan(0);
    expect(fallback.time.updated).toBe(fallback.time.created);
  });
});

describe("Pi SessionHeaderCache", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "pi-header-cache-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function writeHeader(path: string, id: string, extra = ""): void {
    writeFileSync(
      path,
      JSON.stringify({
        type: "session",
        version: 3,
        id,
        timestamp: "2026-01-01T00:00:00.000Z",
        cwd: "/workspace",
      }) + "\n" + extra,
      "utf-8",
    );
  }

  it("returns defensive copies and invalidates on file changes or deletion", () => {
    const file = join(dir, "session.jsonl");
    writeHeader(file, "header-1");
    const cache = new SessionHeaderCache();
    const first = cache.read(file);
    expect(first?.id).toBe("header-1");
    (first as { id?: string }).id = "mutated";
    const second = cache.read(file);
    expect(second?.id).toBe("header-1");
    (second as { id?: string }).id = "mutated-again";
    expect(cache.read(file)?.id).toBe("header-1");
    expect(cache.size).toBe(1);

    writeHeader(file, "header-2", JSON.stringify({ type: "message", id: "e1" }));
    expect(cache.read(file)?.id).toBe("header-2");

    unlinkSync(file);
    expect(cache.read(file)).toBeNull();
    expect(cache.size).toBe(0);
  });

  it("bounds cached entries to its configured limit", () => {
    const fileA = join(dir, "a.jsonl");
    const fileB = join(dir, "b.jsonl");
    writeHeader(fileA, "a");
    writeHeader(fileB, "b");
    const cache = new SessionHeaderCache(1);
    expect(cache.read(fileA)?.id).toBe("a");
    expect(cache.read(fileB)?.id).toBe("b");
    expect(cache.size).toBe(1);
  });
});
