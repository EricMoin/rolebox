/**
 * Pi turn-recall tests — the bounded `## Relevant memory` block from
 * `src/platform/adapters/pi/memory/memory-runtime.ts`.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createPiMemoryRuntime,
  type PiMemoryRuntimeOptions,
} from "../../../../../src/platform/adapters/pi/memory/memory-runtime.ts";
import { MemoryStore } from "../../../../../src/memory/store.ts";
import type { ResolvedRole } from "../../../../../src/types.ts";

const SESSION = "session-recall";
const CITATION =
  "When a retrieved memory changes what you do or say, name it (title or id) so the user can see what you remembered.";
const MEMORY_TOOLS = [
  "memory_read",
  "memory_recall",
  "memory_list",
  "memory_write",
  "memory_update",
];
const E2E_TASK = [
  "This is a controlled memory-recall check. Treat the following paragraphs as a fixed test harness: do not use outside knowledge, do not browse the web, do not ask clarifying questions, and do not write to memory. The workspace already contains every fact you need. Respond with a single short sentence, and name the memory entries you relied on so the operator can verify that retrieval found them.",
  'Question: what are the "cobalt sentinel" code and the "蓝鲸哨兵" number? Reply with both values on one line.',
].join("\n\n");

function makeRole(id: string, overrides?: Partial<ResolvedRole>): ResolvedRole {
  return {
    id,
    config: { name: id, description: id, prompt: id },
    prompt: id,
    skills: [],
    functions: [],
    references: [],
    subagents: [],
    ...overrides,
  };
}

function userMessageStart(text: string, timestamp = 123) {
  return {
    type: "message_start",
    message: { role: "user", content: text, timestamp },
  };
}

describe("Pi turn recall", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "rolebox-pi-memory-recall-"));
  });
  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(root, { recursive: true, force: true });
  });

  function fixture(options: {
    roles?: ResolvedRole[];
    workspace?: string;
    availableTools?: readonly string[];
    runtime?: Partial<PiMemoryRuntimeOptions>;
  } = {}) {
    const roles = options.roles ?? [makeRole("role-a"), makeRole("role-b")];
    const activeRoles = new Map<string, string>();
    const configuredWorkspace = "workspace" in options ? options.workspace : root;
    const runtime = createPiMemoryRuntime({
      roles: () => roles,
      workspace: () => configuredWorkspace,
      activeAgent: sessionId => activeRoles.get(sessionId) ?? null,
      availableTools: () => options.availableTools ?? MEMORY_TOOLS,
      ...options.runtime,
    });
    return {
      roles,
      runtime,
      setActive(sessionId: string, roleId: string | null) {
        if (roleId === null) activeRoles.delete(sessionId);
        else activeRoles.set(sessionId, roleId);
      },
      render(sessionId = SESSION, ctx?: Record<string, unknown>) {
        return runtime.renderRecall({ sessionId, ctx });
      },
      async renderTurn(sessionId = SESSION, ctx?: Record<string, unknown>) {
        return runtime.renderTurn({ sessionId, ctx });
      },
    };
  }

  function seed(overrides: {
    title?: string;
    content?: string;
    tags?: string[];
    scope?: "workspace" | "workspace_role" | "role";
    roleId?: string;
    relevance?: "high" | "medium" | "low";
    sessionId?: string | null;
  } = {}): string {
    const scope = overrides.scope ?? "workspace";
    const store = MemoryStore.open(root);
    try {
      return store.write({
        scope,
        role_id: overrides.roleId ?? (scope === "workspace" ? "shared" : "role-a"),
        category: "fact",
        title: overrides.title ?? "Deployment migration",
        content: overrides.content ?? "Run the migration before restarting.",
        tags: overrides.tags ?? [],
        relevance: overrides.relevance ?? "high",
        session_id: overrides.sessionId ?? "seed-session",
        source_sessions: [overrides.sessionId ?? "seed-session"],
      });
    } finally {
      store.close();
    }
  }

  function entryCount(): number {
    const store = MemoryStore.open(root);
    try {
      return store.list().length;
    } finally {
      store.close();
    }
  }

  it("renders ids, content, tool hints and the citation for the captured prompt", () => {
    const f = fixture();
    f.setActive(SESSION, "role-a");
    const id = seed({ content: "Run the migration\nbefore restarting." });
    f.runtime.noteEvent(SESSION, userMessageStart("deployment migration"));

    const rendered = f.render();

    expect(rendered).toContain("## Relevant memory");
    expect(rendered).toContain("Retrieved from workspace memory for this request.");
    expect(rendered).toContain(`- **Deployment migration** (\`${id}\`, workspace, high)`);
    expect(rendered).toContain("Run the migration before restarting.");
    expect(rendered).toContain("You can read a full entry with `memory_read` and search for more with `memory_recall`.");
    expect(rendered).toContain(CITATION);
  });

  it("captures the current prompt from before_agent_start and ignores the stale transcript", () => {
    const f = fixture();
    f.setActive(SESSION, "role-a");
    const id = seed();
    const ctx = {
      sessionManager: {
        // A previous user message in the host transcript must never drive recall.
        getEntries: () => [{
          type: "message",
          id: "old",
          message: { role: "user", content: "stale previous prompt migration" },
        }],
      },
    };

    expect(f.render(SESSION, ctx)).toBe("");

    f.runtime.noteEvent(SESSION, {
      type: "before_agent_start",
      messageType: "user",
      prompt: "deployment migration",
    });
    const rendered = f.render(SESSION, ctx);
    expect(rendered).toContain(id);
    expect(rendered).toContain("Run the migration before restarting.");
  });

  it("keeps the prompt key from message_start when before_agent_start repeats the same text", () => {
    const f = fixture();
    f.setActive(SESSION, "role-a");
    seed();
    f.runtime.noteEvent(SESSION, userMessageStart("deployment migration", 100));
    const firstKey = f.runtime.promptOf(SESSION)?.key;
    f.runtime.noteEvent(SESSION, {
      type: "before_agent_start",
      messageType: "user",
      prompt: "deployment migration",
    });
    expect(f.runtime.promptOf(SESSION)?.key).toBe(firstKey);
    expect(f.render()).toContain("## Relevant memory");
  });

  it("uses a newer prompt after the previous turn and hides synthetic injections", () => {
    const f = fixture();
    f.setActive(SESSION, "role-a");
    seed({ title: "Deployment migration", content: "Rollout migration content." });
    seed({ title: "Compression rollback", content: "Rollback compression content." });
    f.runtime.noteEvent(SESSION, userMessageStart("compression rollback", 1));
    expect(f.render()).toContain("Rollback compression content.");

    f.runtime.noteEvent(SESSION, userMessageStart("deployment migration", 2));
    const next = f.render();
    expect(next).toContain("Rollout migration content.");
    expect(next).not.toContain("Rollback compression content.");

    f.runtime.noteEvent(SESSION, {
      type: "message_start",
      message: { role: "user", content: "<system-reminder>[auto-continue] deployment migration", timestamp: 3 },
    });
    expect(f.render()).toBe("");
  });

  it("never duplicates session-focus entries or entries within one block", () => {
    const f = fixture();
    f.setActive(SESSION, "role-a");
    seed({ title: "Focus notes", content: "记忆机制 focus tag content", tags: ["session-focus"], relevance: "high" });
    seed({ title: "Session focus — abcdefgh", content: "记忆机制 title prefix content", relevance: "high" });
    seed({ title: "session focus — lowercase untagged", content: "记忆机制 lowercase content", relevance: "high" });
    const durable = seed({ title: "记忆机制", content: "记忆机制 durable content", relevance: "high" });
    f.runtime.noteEvent(SESSION, userMessageStart("记忆机制的关键点"));

    const rendered = f.render();

    expect(rendered).toContain("记忆机制 durable content");
    expect(rendered).not.toContain("focus tag content");
    expect(rendered).not.toContain("title prefix content");
    expect(rendered).not.toContain("lowercase content");
    expect(rendered.split(durable).length - 1).toBe(1);
  });

  it("honors role recall: false and short prompts", () => {
    const optedOut = makeRole("role-a", {
      config: { name: "role-a", description: "a", prompt: "a", memory: { recall: false } },
    });
    const f = fixture({ roles: [optedOut] });
    f.setActive(SESSION, "role-a");
    seed();
    f.runtime.noteEvent(SESSION, userMessageStart("deployment migration"));
    expect(f.render()).toBe("");

    const short = fixture();
    short.setActive(SESSION, "role-a");
    seed();
    short.runtime.noteEvent(SESSION, userMessageStart("fix"));
    expect(short.render()).toBe("");
  });

  it("honors max_inject, maxChars and min_relevance settings", () => {
    const cappedRole = makeRole("role-a", {
      config: {
        name: "role-a",
        description: "a",
        prompt: "a",
        memory: { max_inject: 1, min_relevance: "high" },
      },
    });
    const capped = fixture({ roles: [cappedRole] });
    capped.setActive(SESSION, "role-a");
    seed({ title: "记忆机制 one", content: "记忆机制 first content", relevance: "high" });
    seed({ title: "记忆机制 two", content: "记忆机制 second content", relevance: "high" });
    capped.runtime.noteEvent(SESSION, userMessageStart("记忆机制的内容"));
    const cappedBlock = capped.render();
    expect(cappedBlock.split("\n- **").length - 1).toBe(1);

    const filtered = fixture({
      roles: [makeRole("role-a", {
        config: {
          name: "role-a",
          description: "a",
          prompt: "a",
          memory: { min_relevance: "high" },
        },
      })],
    });
    filtered.setActive(SESSION, "role-a");
    seed({ title: "Low relevance deployment", content: "deployment migration low note", relevance: "low" });
    seed({ title: "High relevance deployment", content: "deployment migration high note", relevance: "high" });
    filtered.runtime.noteEvent(SESSION, userMessageStart("deployment migration"));
    const filteredBlock = filtered.render();
    expect(filteredBlock).toContain("deployment migration high note");
    expect(filteredBlock).not.toContain("deployment migration low note");

    const zero = fixture({
      roles: [makeRole("role-a", {
        config: {
          name: "role-a",
          description: "a",
          prompt: "a",
          memory: { max_inject: 0 },
        },
      })],
    });
    zero.setActive(SESSION, "role-a");
    seed({ title: "Table note", content: "deployment migration table content" });
    zero.runtime.noteEvent(SESSION, userMessageStart("deployment migration"));
    expect(zero.render()).toBe("");

    const budget = fixture({ runtime: { maxChars: 700 } });
    budget.setActive(SESSION, "role-a");
    const id = seed({ title: "Deployment migration", content: "deployment migration " + "🚀".repeat(500) });
    budget.runtime.noteEvent(SESSION, userMessageStart("deployment migration"));
    const rendered = budget.render();
    expect(Array.from(rendered).length).toBeLessThanOrEqual(700);
    expect(rendered).toContain(id);
    expect(rendered).toContain("…");
    expect(rendered.isWellFormed()).toBe(true);
  });

  it("names only authorized and registered tools", () => {
    const noRead = fixture({ availableTools: ["memory_recall"] });
    noRead.setActive(SESSION, "role-a");
    seed();
    noRead.runtime.noteEvent(SESSION, userMessageStart("deployment migration"));
    const readless = noRead.render();
    expect(readless).toContain("You can search for more with `memory_recall`.");
    expect(readless).not.toContain("read a full entry");

    const denied = fixture({
      roles: [makeRole("role-a", {
        config: {
          name: "role-a",
          description: "a",
          prompt: "a",
          tools: { memory_recall: false },
        },
      })],
    });
    denied.setActive(SESSION, "role-a");
    seed();
    denied.runtime.noteEvent(SESSION, userMessageStart("deployment migration"));
    const recallDenied = denied.render();
    expect(recallDenied).toContain("You can read a full entry with `memory_read`.");
    expect(recallDenied).not.toContain("search for more");

    const bare = fixture({ availableTools: [] });
    bare.setActive(SESSION, "role-a");
    seed();
    bare.runtime.noteEvent(SESSION, userMessageStart("deployment migration"));
    const bareBlock = bare.render();
    expect(bareBlock).toContain("Retrieved from workspace memory for this request.");
    expect(bareBlock).not.toContain("You can");
  });

  it("hides recall for a worker/child without authorized reading tools", () => {
    const f = fixture({
      availableTools: [],
      runtime: { isWorker: () => true },
    });
    f.setActive(SESSION, "role-a");
    seed();
    f.runtime.noteEvent(SESSION, userMessageStart("deployment migration"));
    expect(f.render()).toBe("");

    const authorized = fixture({
      availableTools: ["memory_list"],
      runtime: { isWorker: () => true },
    });
    authorized.setActive(SESSION, "role-a");
    seed();
    authorized.runtime.noteEvent(SESSION, userMessageStart("deployment migration"));
    const rendered = authorized.render();
    expect(rendered).toContain("## Relevant memory");
    expect(rendered).not.toContain("You can");
  });

  it("renders '' without an absolute workspace or when the store fails", () => {
    const missing = fixture({ workspace: undefined });
    missing.setActive(SESSION, "role-a");
    seed();
    missing.runtime.noteEvent(SESSION, userMessageStart("deployment migration"));
    expect(missing.render()).toBe("");

    const relative = fixture({ workspace: "relative-workspace" });
    relative.setActive(SESSION, "role-a");
    seed();
    relative.runtime.noteEvent(SESSION, userMessageStart("deployment migration"));
    expect(relative.render()).toBe("");

    const failing = fixture();
    failing.setActive(SESSION, "role-a");
    seed();
    failing.runtime.noteEvent(SESSION, userMessageStart("deployment migration"));
    const open = vi.spyOn(MemoryStore, "open").mockImplementation(() => {
      throw new Error("store unavailable");
    });
    expect(failing.render()).toBe("");
    open.mockRestore();
  });

  it("retrieves Chinese entries and both sentinels from the controlled E2E task", () => {
    const f = fixture();
    f.setActive(SESSION, "role-a");
    const cobalt = seed({
      title: "Cobalt sentinel code",
      content: 'The "cobalt sentinel" code is COBALT-7731.',
    });
    const whale = seed({ title: "蓝鲸哨兵", content: "蓝鲸哨兵的编号是 42-蓝鲸。" });
    seed({
      title: "Controlled harness notes",
      content: "This controlled instruction paragraph is a fixed harness for the operator.",
    });
    f.runtime.noteEvent(SESSION, {
      type: "before_agent_start",
      messageType: "user",
      prompt: E2E_TASK,
    });

    const rendered = f.render();
    expect(rendered).toContain(cobalt);
    expect(rendered).toContain("COBALT-7731");
    expect(rendered).toContain(whale);
    expect(rendered).toContain("42-蓝鲸");
    expect(rendered).not.toContain("Controlled harness notes");
  });

  it("caches per session/prompt/role and invalidates on the next prompt", () => {
    const f = fixture();
    f.setActive(SESSION, "role-a");
    seed({ content: "Run the migration before restarting." });
    f.runtime.noteEvent(SESSION, userMessageStart("deployment migration", 1));
    const open = vi.spyOn(MemoryStore, "open");
    try {
      const first = f.render();
      expect(first).toContain("Run the migration before restarting.");
      expect(open).toHaveBeenCalledTimes(1);
      expect(f.render()).toBe(first);
      expect(open).toHaveBeenCalledTimes(1);

      f.runtime.noteEvent(SESSION, userMessageStart("deployment migration", 2));
      expect(f.render()).toContain("Run the migration before restarting.");
      expect(open).toHaveBeenCalledTimes(2);

      f.setActive(SESSION, "role-b");
      expect(f.render()).toContain("Run the migration before restarting.");
      expect(open).toHaveBeenCalledTimes(3);
    } finally {
      open.mockRestore();
    }
  });

  it("isolates prompts, caches and focus data across sessions and roles", () => {
    const f = fixture();
    f.setActive("sess-a", "role-a");
    f.setActive("sess-b", "role-b");
    seed({ scope: "workspace_role", roleId: "role-a", title: "Role A deployment", content: "Role A deployment migration secret." });
    seed({ scope: "workspace_role", roleId: "role-b", title: "Role B deployment", content: "Role B deployment migration content." });
    seed({ scope: "workspace", title: "Shared deployment", content: "Shared deployment migration content." });
    const focusStore = MemoryStore.open(root);
    try {
      focusStore.write({
        scope: "workspace_role",
        role_id: "role-a",
        category: "note",
        title: "Session focus — sess-a",
        content: "deployment migration focus body must only live in focus",
        tags: ["session-focus"],
        relevance: "high",
        session_id: "sess-a",
        source_sessions: ["sess-a"],
      });
    } finally {
      focusStore.close();
    }
    f.runtime.noteEvent("sess-a", userMessageStart("deployment migration", 10));
    f.runtime.noteEvent("sess-b", userMessageStart("deployment migration", 20));

    const a = f.render("sess-a");
    const b = f.render("sess-b");
    expect(a).toContain("Role A deployment migration secret.");
    expect(a).not.toContain("Role B deployment migration content.");
    expect(a).not.toContain("focus body must only live in focus");
    expect(b).toContain("Role B deployment migration content.");
    expect(b).not.toContain("Role A deployment migration secret.");
    expect(b).not.toContain("focus body must only live in focus");
  });

  it("has no write side effects", () => {
    const f = fixture();
    f.setActive(SESSION, "role-a");
    const id = seed({ content: "记忆机制 stable content" });
    f.runtime.noteEvent(SESSION, userMessageStart("记忆机制的内容"));
    const before = MemoryStore.open(root);
    const beforeEntry = before.read(id);
    before.close();

    f.render();
    f.render();

    const after = MemoryStore.open(root);
    const afterEntry = after.read(id);
    after.close();
    expect(entryCount()).toBe(1);
    expect(beforeEntry?.updated_at).toBe(afterEntry?.updated_at);
    expect(beforeEntry?.access_count).toBe(afterEntry?.access_count);
  });

  it("recalls a Chinese entity from a short multi-line instruction ending with a question", () => {
    const f = fixture();
    f.setActive(SESSION, "role-a");
    const id = seed({
      title: "项目代号记录",
      content: "项目代号是 BlueFin-7，用于部署核对。",
    });
    f.runtime.noteEvent(
      SESSION,
      userMessageStart("不要调用任何工具，也不要读取任何文件。\n项目代号是什么？", 321),
    );
    const rendered = f.render();
    expect(rendered).toContain("## Relevant memory");
    expect(rendered).toContain(id);
    expect(rendered).toContain("BlueFin-7");
  });
});
