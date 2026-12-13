import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { createContextAssembleTool } from "../../../src/dispatch/query/context-assemble.ts";
import { MemoryStore } from "../../../src/memory/store.ts";
import type { DispatchManager } from "../../../src/dispatch/core/manager.ts";
import type { ISessionClient } from "../../../src/platform/ports/session-client.ts";
import type { CanonicalToolContext } from "../../../src/platform/types.ts";

describe("context_assemble memory visibility", () => {
  let root: string;
  let directory: string;
  let otherDirectory: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "rolebox-context-memory-"));
    directory = join(root, "current");
    otherDirectory = join(root, "other");
    for (const [workspace, prefix] of [[directory, "Current"], [otherDirectory, "Other"]]) {
      const store = MemoryStore.open(workspace);
      try {
        for (const roleId of ["role-a", "role-b", "shared"]) {
          store.write({
            scope: roleId === "shared" ? "workspace" : "workspace_role", role_id: roleId,
            title: `${prefix} ${roleId} cache`, content: `${prefix} ${roleId} evidence`,
            category: "decision", tags: [], relevance: "medium", session_id: "source", source_sessions: ["source"],
          });
        }
        if (workspace === otherDirectory) store.write({
          scope: "role", role_id: "role-a", title: "Cross-project cache rule", content: "Role-wide evidence",
          category: "lesson", tags: [], relevance: "medium", session_id: "source", source_sessions: ["source"],
        });
      } finally { store.close(); }
    }
  });

  afterEach(() => { rmSync(root, { recursive: true, force: true }); });

  function context(agent?: string, workspace = directory): CanonicalToolContext {
    const caller: CanonicalToolContext = { agent: agent ?? "", directory: workspace, worktree: workspace, sessionID: "session", messageID: "message",
      abort: new AbortController().signal, metadata: () => {}, ask: async () => {} };
    if (agent === undefined) Reflect.deleteProperty(caller, "agent");
    return caller;
  }

  function tool() {
    return createContextAssembleTool({
      dispatchManager: {} as DispatchManager, sessionClient: {} as ISessionClient,
      resolvedRoles: [], directory: otherDirectory,
    });
  }

  it("includes cross-project role lessons and visible memories from the current workspace", async () => {
    const assemble = tool();
    const result = await assemble.execute(z.object(assemble.args).parse({ topic: "cache", sources: ["memory"] }), context("role-a"));
    expect(result).toContain("Current role-a evidence");
    expect(result).toContain("Current shared evidence");
    expect(result).toContain("Role-wide evidence");
    expect(result).not.toContain("Current role-b evidence");
    expect(result).not.toContain("Other");
  });

  it("limits an unidentified caller to workspace memories", async () => {
    const assemble = tool();
    const result = await assemble.execute(z.object(assemble.args).parse({ topic: "cache", sources: ["memory"] }), context());
    expect(result).toContain("Current shared evidence");
    expect(result).not.toContain("role-a evidence");
    expect(result).not.toContain("role-b evidence");
    expect(result).not.toContain("Role-wide evidence");
    expect(result).not.toContain("Other");
  });

  it("never falls back to the configured or process workspace when the call has no absolute workspace", async () => {
    const assemble = tool();
    const open = vi.spyOn(MemoryStore, "create");
    try {
      for (const workspace of ["", "relative-workspace"]) {
        const result = await assemble.execute(z.object(assemble.args).parse({ topic: "cache", sources: ["memory"] }), context("role-a", workspace));
        expect(result).not.toContain("evidence");
      }
      expect(open).not.toHaveBeenCalled();
    } finally { open.mockRestore(); }
  });

  it("reports at most one summary match per session when multiple messages match", async () => {
    const sessionClient = {
      list: async () => [{ id: "sess-1", title: "Unrelated", directory }],
      messages: async () => [
        { info: { id: "m1", sessionID: "sess-1", role: "user", time: { created: 1 } }, parts: [{ type: "text", text: "First cache note" }] },
        { info: { id: "m2", sessionID: "sess-1", role: "assistant", time: { created: 2 } }, parts: [{ type: "text", text: "Second cache note" }] },
      ],
    } as unknown as ISessionClient;
    const assemble = createContextAssembleTool({
      dispatchManager: {} as DispatchManager,
      sessionClient,
      resolvedRoles: [],
      directory,
    });

    const result = String(await assemble.execute(
      z.object(assemble.args).parse({ topic: "cache", sources: ["session"] }),
      context(),
    ));
    const sessionLines = result.split("\n").filter((line) => line.startsWith("- Session:"));
    expect(sessionLines).toHaveLength(1);
    expect(result).toContain("First cache note");
    expect(result).not.toContain("Second cache note");
  });
});
