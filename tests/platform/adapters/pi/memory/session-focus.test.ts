/**
 * Pi session-focus tests — the agent-curated `## Session focus` block
 * (`src/platform/adapters/pi/memory/memory-runtime.ts` + `session-focus.ts`)
 * exercised against a real MemoryStore in a temporary workspace.
 *
 * Covers create/update guidance, compaction refresh without leaking summary
 * text, role opt-outs, workspace/role isolation, unauthorized workers,
 * clearing/updating entries, truncation and fail-soft store failures.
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

const SESSION = "abcdefgh-session";
const COMPACTED_AT = "2026-01-02T03:04:05.000Z";
const COMPACTED_MS = Date.parse(COMPACTED_AT);
const SUMMARY_BODY = "SECRET SUMMARY BODY that must never reach the block";
const MEMORY_TOOLS = [
  "memory_read",
  "memory_recall",
  "memory_list",
  "memory_write",
  "memory_update",
];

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

describe("Pi session focus", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "rolebox-pi-session-focus-"));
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
      activeRoles,
      setActive(sessionId: string, roleId: string | null) {
        if (roleId === null) activeRoles.delete(sessionId);
        else activeRoles.set(sessionId, roleId);
      },
      render(sessionId = SESSION, ctx?: Record<string, unknown>) {
        return runtime.renderFocus({ sessionId, ctx });
      },
    };
  }

  function seedFocus(overrides: {
    sessionId?: string;
    roleId?: string;
    scope?: "workspace_role" | "workspace";
    content?: string;
    title?: string;
    tags?: string[];
  } = {}): string {
    const scope = overrides.scope ?? "workspace_role";
    const store = MemoryStore.open(root);
    try {
      return store.write({
        scope,
        role_id: overrides.roleId ?? (scope === "workspace" ? "shared" : "role-a"),
        category: "note",
        title: overrides.title ?? `Session focus — ${SESSION.slice(0, 8)}`,
        content: overrides.content ?? "Goal: ship Pi session focus.",
        tags: overrides.tags ?? ["session-focus"],
        relevance: "high",
        session_id: overrides.sessionId ?? SESSION,
        source_sessions: [overrides.sessionId ?? SESSION],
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

  it("renders the create recipe with memory_write, title, tags and workspace_role scope", () => {
    const f = fixture();
    f.setActive(SESSION, "role-a");

    const rendered = f.render();

    expect(rendered).toContain("## Session focus");
    expect(rendered).toContain("memory_write");
    expect(rendered).toContain('scope "workspace_role"');
    expect(rendered).toContain(`Session focus — ${SESSION.slice(0, 8)}`);
    expect(rendered).toContain('tags ["session-focus"]');
    expect(rendered).toContain('category "note"');
    expect(rendered).toContain('relevance "high"');
    expect(rendered).toContain("When this task has a goal");
    expect(rendered).not.toContain("Earlier history was compacted");
    expect(entryCount()).toBe(0);
  });

  it("uses workspace scope when no role is active", () => {
    const f = fixture();
    const rendered = f.render();
    expect(rendered).toContain('scope "workspace"');
    expect(rendered).not.toContain('scope "workspace_role"');
  });

  it("uses the session UUID prefix rather than the literal session- prefix", () => {
    const dshStyle = "session-4b8851fa-2c7d-4e11-9a3f-8b6c5d4e3f21";
    const f = fixture();
    f.setActive(dshStyle, "role-a");
    const rendered = f.render(dshStyle);
    expect(rendered).toContain("Session focus — 4b8851fa");
    expect(rendered).not.toContain("Session focus — session-");
  });

  it("renders the urgent create recipe after a Pi compaction without reading its summary", () => {
    const f = fixture();
    f.setActive(SESSION, "role-a");
    const ctx = {
      sessionManager: {
        getEntries: () => [{
          type: "compaction",
          id: "cmp-1",
          parentId: "e1",
          timestamp: COMPACTED_AT,
          summary: SUMMARY_BODY,
        }],
      },
    };

    const rendered = f.render(SESSION, ctx);

    expect(rendered).toContain("## Session focus");
    expect(rendered).toContain(`Earlier history was compacted at ${COMPACTED_AT}`);
    expect(rendered).toContain("before continuing");
    expect(rendered).toContain("memory_write");
    expect(rendered).not.toContain(SUMMARY_BODY);
  });

  it("renders an existing entry with its content, id and update instruction", () => {
    const f = fixture();
    f.setActive(SESSION, "role-a");
    const id = seedFocus({ content: "Goal: ship focus. Decision: never store the summary." });

    const rendered = f.render();

    expect(rendered).toContain("Goal: ship focus. Decision: never store the summary.");
    expect(rendered).toContain(`memory_update(id=${id})`);
    expect(rendered).not.toContain("refresh this entry");
    expect(rendered).not.toContain("Earlier history was compacted");
    expect(entryCount()).toBe(1);
  });

  it("asks for a refresh when a Pi compaction is newer than the entry", () => {
    const f = fixture();
    f.setActive(SESSION, "role-a");
    const id = seedFocus({ content: "Goal: older focus." });
    const compactedAt = Date.now() + 60_000;
    const ctx = {
      sessionManager: {
        getEntries: () => [{
          type: "compaction",
          id: "cmp-2",
          parentId: "e1",
          timestamp: new Date(compactedAt).toISOString(),
          summary: SUMMARY_BODY,
        }],
      },
    };

    const rendered = f.render(SESSION, ctx);

    expect(rendered).toContain(`Earlier history was compacted at ${new Date(compactedAt).toISOString()}`);
    expect(rendered).toContain(`refresh this entry with memory_update(id=${id})`);
    expect(rendered).toContain("keep what is still true");
    expect(rendered).toContain("never paste the summary or transcript");
    expect(rendered).toContain("Goal: older focus.");
    expect(rendered).not.toContain(SUMMARY_BODY);
  });

  it("uses a session_compact timestamp marker when session entries are unavailable", () => {
    const f = fixture();
    f.setActive(SESSION, "role-a");
    const id = seedFocus({ content: "Goal: marked focus." });
    const compactedAt = Date.now() + 60_000;

    f.runtime.observeCompactionEvent(SESSION, {
      type: "session_compact",
      compactionEntry: {
        type: "compaction",
        id: "cmp-3",
        timestamp: new Date(compactedAt).toISOString(),
        summary: SUMMARY_BODY,
      },
    });
    const rendered = f.render(SESSION, {});

    expect(rendered).toContain(`refresh this entry with memory_update(id=${id})`);
    expect(rendered).not.toContain(SUMMARY_BODY);
  });

  it("treats an empty entry as one to fill without creating a duplicate", () => {
    const f = fixture();
    f.setActive(SESSION, "role-a");
    const id = seedFocus({ content: "   " });

    const rendered = f.render();

    expect(rendered).toContain(`The session-focus entry \`${id}\` is empty`);
    expect(rendered).toContain(`memory_update(id=${id})`);
    expect(rendered).not.toContain("write the single session-focus memory entry");
  });

  it("returns to the create recipe after the focus entry is cleared", () => {
    const f = fixture();
    f.setActive(SESSION, "role-a");
    const id = seedFocus();
    expect(f.render()).toContain(`memory_update(id=${id})`);

    const store = MemoryStore.open(root);
    try {
      store.delete(id, "role-a");
    } finally {
      store.close();
    }

    const rendered = f.render();
    expect(rendered).toContain("write the single session-focus memory entry");
    expect(rendered).not.toContain(id);
  });

  it("truncates content by code point at max focus chars with a marker", () => {
    const f = fixture({ runtime: { maxFocusChars: 12 } });
    f.setActive(SESSION, "role-a");
    seedFocus({ content: "0123456789ABCDEFGHIJ" });

    const rendered = f.render();

    expect(rendered).toContain("0123456789AB");
    expect(rendered).not.toContain("CDEFGHIJ");
    expect(rendered).toContain("… (truncated)");
  });

  it("isolates sessions and roles", () => {
    const f = fixture();
    f.setActive(SESSION, "role-a");
    f.setActive("other-session", "role-a");
    f.setActive("role-b-session", "role-b");
    seedFocus({ content: "ROLE-A FOCUS CONTENT" });

    expect(f.render("other-session")).not.toContain("ROLE-A FOCUS CONTENT");
    expect(f.render("other-session")).toContain("## Session focus");

    const renderedB = f.render("role-b-session");
    expect(renderedB).not.toContain("ROLE-A FOCUS CONTENT");
    expect(renderedB).toContain("write the single session-focus memory entry");
  });

  it("shows a workspace-scoped focus entry to any role", () => {
    const f = fixture();
    f.setActive("role-b-session", "role-b");
    const id = seedFocus({
      sessionId: "role-b-session",
      scope: "workspace",
      roleId: "shared",
      content: "SHARED WORKSPACE FOCUS",
    });
    const rendered = f.render("role-b-session");
    expect(rendered).toContain("SHARED WORKSPACE FOCUS");
    expect(rendered).toContain(`memory_update(id=${id})`);
  });

  it("renders '' when the role opts out with session_focus: false", () => {
    const optedOut = makeRole("role-a", {
      config: { name: "role-a", description: "a", prompt: "a", memory: { session_focus: false } },
    });
    const f = fixture({ roles: [optedOut] });
    f.setActive(SESSION, "role-a");
    seedFocus();
    expect(f.render()).toBe("");
  });

  it("renders '' without an absolute workspace", () => {
    const missing = fixture({ workspace: undefined });
    missing.setActive(SESSION, "role-a");
    expect(missing.render()).toBe("");

    const relative = fixture({ workspace: "relative-workspace" });
    relative.setActive(SESSION, "role-a");
    expect(relative.render()).toBe("");
  });

  it("hides the block for a worker without authorized memory tools", () => {
    const f = fixture({
      availableTools: [],
      runtime: { isWorker: () => true },
    });
    f.setActive(SESSION, "role-a");
    expect(f.render()).toBe("");
    seedFocus();
    expect(f.render()).toBe("");
  });

  it("allows an authorized worker to use session focus", () => {
    const f = fixture({
      availableTools: ["memory_write", "memory_update", "memory_read"],
      runtime: { isWorker: () => true },
    });
    f.setActive(SESSION, "role-a");
    expect(f.render()).toContain("## Session focus");
    seedFocus({ content: "AUTHORIZED WORKER FOCUS" });
    expect(f.render()).toContain("AUTHORIZED WORKER FOCUS");
  });

  it("honors role tool denials for create and update guidance", () => {
    const noWrite = makeRole("role-a", {
      config: {
        name: "role-a",
        description: "a",
        prompt: "a",
        tools: { memory_write: false, memory_update: false },
      },
    });
    const noWriteFixture = fixture({ roles: [noWrite] });
    noWriteFixture.setActive(SESSION, "role-a");
    expect(noWriteFixture.render()).toBe("");

    const id = seedFocus({ content: "Visible focus without write tools." });
    const rendered = noWriteFixture.render();
    expect(rendered).toContain("Visible focus without write tools.");
    expect(rendered).not.toContain("memory_write");
    expect(rendered).not.toContain("memory_update");

    const noUpdate = makeRole("role-a", {
      config: {
        name: "role-a",
        description: "a",
        prompt: "a",
        tools: { memory_update: false },
      },
    });
    const noUpdateFixture = fixture({ roles: [noUpdate] });
    const noUpdateSession = "no-update-session";
    noUpdateFixture.setActive(noUpdateSession, "role-a");
    const id2 = seedFocus({ sessionId: noUpdateSession, content: "Content without update." });
    expect(id2).not.toBe("");
    const noUpdateRendered = noUpdateFixture.render(noUpdateSession);
    expect(noUpdateRendered).toContain("Content without update.");
    expect(noUpdateRendered).not.toContain("memory_update");
    expect(id).not.toBe("");
  });

  it("renders '' and never throws when the store cannot be opened", () => {
    const f = fixture();
    f.setActive(SESSION, "role-a");
    const open = vi.spyOn(MemoryStore, "open").mockImplementation(() => {
      throw new Error("store unavailable");
    });
    expect(() => f.render()).not.toThrow();
    expect(f.render()).toBe("");
    open.mockRestore();
  });

  it("has no write side effects and reuses the pipeline store provider", () => {
    const store = MemoryStore.open(root);
    const f = fixture({
      runtime: { memoryStoreProvider: () => store },
    });
    f.setActive(SESSION, "role-a");
    const id = seedFocus({ content: "Stable focus." });
    const open = vi.spyOn(MemoryStore, "open");
    try {
      f.render();
      f.render();
      expect(open).not.toHaveBeenCalled();
    } finally {
      open.mockRestore();
      store.close();
    }
    const read = MemoryStore.open(root);
    try {
      expect(read.list().length).toBe(1);
      expect(read.read(id)?.content).toBe("Stable focus.");
    } finally {
      read.close();
    }
  });
});
