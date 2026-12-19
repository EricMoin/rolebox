/**
 * Pi memory event wiring tests: `message_start` captures the current user
 * prompt (and clears it for synthetic injections), `session_compact` records
 * only a timestamp marker, and teardown unsubscribes host listeners.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPiMemoryRuntime } from "../../../../../src/platform/adapters/pi/memory/memory-runtime.ts";
import { wirePiMemoryEvents } from "../../../../../src/platform/adapters/pi/memory/wiring.ts";
import { MemoryStore } from "../../../../../src/memory/store.ts";
import type { ResolvedRole } from "../../../../../src/types.ts";

const SESSION = "sess-wiring";
const MEMORY_TOOLS = ["memory_read", "memory_recall", "memory_list", "memory_write", "memory_update"];
const SUMMARY_BODY = "SECRET COMPACTION SUMMARY BODY";

function makeRole(id: string): ResolvedRole {
  return {
    id,
    config: { name: id, description: id, prompt: id },
    prompt: id,
    skills: [],
    functions: [],
    references: [],
    subagents: [],
  };
}

describe("Pi memory event wiring", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "rolebox-pi-memory-wiring-"));
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function fixture() {
    const runtime = createPiMemoryRuntime({
      roles: () => [makeRole("role-a")],
      workspace: () => root,
      activeAgent: () => "role-a",
      availableTools: () => MEMORY_TOOLS,
    });
    const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
    const unsubscribed: string[] = [];
    const pi = {
      on(event: string, handler: (event: unknown, ctx: unknown) => unknown) {
        handlers.set(event, handler);
        return () => {
          unsubscribed.push(event);
        };
      },
    };
    const wiring = wirePiMemoryEvents({ pi, memory: runtime });
    return {
      runtime,
      handlers,
      unsubscribed,
      wiring,
      ctx: { sessionManager: { getSessionId: () => SESSION } },
    };
  }

  it("captures the current user prompt from message_start and ignores non-user messages", () => {
    const f = fixture();
    const store = MemoryStore.open(root);
    try {
      store.write({
        scope: "workspace",
        role_id: "shared",
        category: "fact",
        title: "Deployment migration",
        content: "Run the migration before restarting.",
        tags: [],
        relevance: "high",
        session_id: "seed",
        source_sessions: ["seed"],
      });
    } finally {
      store.close();
    }

    const messageStart = f.handlers.get("message_start");
    expect(messageStart).toBeDefined();
    messageStart!(
      { type: "message_start", message: { role: "assistant", content: "deployment migration", timestamp: 1 } },
      f.ctx,
    );
    expect(f.runtime.renderRecall({ sessionId: SESSION, agentId: "role-a" })).toBe("");

    messageStart!(
      { type: "message_start", message: { role: "user", content: "deployment migration", timestamp: 2 } },
      f.ctx,
    );
    expect(f.runtime.renderRecall({ sessionId: SESSION, agentId: "role-a" })).toContain(
      "Run the migration before restarting.",
    );
  });

  it("clears a captured prompt on a synthetic user message", () => {
    const f = fixture();
    const messageStart = f.handlers.get("message_start")!;
    messageStart!(
      { type: "message_start", message: { role: "user", content: "deployment migration", timestamp: 1 } },
      f.ctx,
    );
    expect(f.runtime.promptOf(SESSION)).toBeDefined();

    messageStart!(
      {
        type: "message_start",
        message: { role: "user", content: "<system-reminder>[auto-continue] deployment migration", timestamp: 2 },
      },
      f.ctx,
    );
    expect(f.runtime.promptOf(SESSION)).toBeUndefined();
  });

  it("records a session_compact marker without touching summary text", () => {
    const f = fixture();
    const store = MemoryStore.open(root);
    let focusId = "";
    try {
      focusId = store.write({
        scope: "workspace_role",
        role_id: "role-a",
        category: "note",
        title: "Session focus — sess-wir",
        content: "Goal: update after compaction.",
        tags: ["session-focus"],
        relevance: "high",
        session_id: SESSION,
        source_sessions: [SESSION],
      });
    } finally {
      store.close();
    }
    const future = new Date(Date.now() + 60_000).toISOString();
    f.handlers.get("session_compact")!(
      {
        type: "session_compact",
        compactionEntry: {
          type: "compaction",
          id: "cmp-1",
          parentId: "e1",
          timestamp: future,
          summary: SUMMARY_BODY,
        },
      },
      f.ctx,
    );

    const rendered = f.runtime.renderFocus({ sessionId: SESSION, agentId: "role-a", ctx: {} });
    expect(rendered).toContain(`refresh this entry with memory_update(id=${focusId})`);
    expect(rendered).not.toContain(SUMMARY_BODY);
  });

  it("unsubscribes and makes handlers inert after teardown", () => {
    const f = fixture();
    const messageStart = f.handlers.get("message_start")!;
    f.wiring.unsubscribe();
    expect(f.unsubscribed.sort()).toEqual(["message_start", "session_compact"]);
    messageStart!(
      { type: "message_start", message: { role: "user", content: "deployment migration", timestamp: 3 } },
      f.ctx,
    );
    expect(f.runtime.promptOf(SESSION)).toBeUndefined();
  });
});
