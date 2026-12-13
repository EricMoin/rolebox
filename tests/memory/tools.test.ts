import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { MemoryStore } from "../../src/memory/store.ts";
import { MemoryStoreError } from "../../src/memory/errors.ts";
import {
  createMemoryWriteTool,
  createMemoryRecallTool,
  createMemoryReadTool,
  createMemoryListTool,
  createMemoryUpdateTool,
} from "../../src/memory/tools.ts";
import type { ToolContext } from "@opencode-ai/plugin";
import type { ToolResult } from "../../src/platform/types.ts";
import { z } from "zod";

// ── Helpers ──────────────────────────────────────────────────────────────

function makeContext(
  dir: string,
  agent = "test-agent",
  sessionID = "test-session",
): ToolContext {
  return {
    sessionID,
    messageID: "msg-001",
    agent,
    directory: dir,
    worktree: dir,
    abort: new AbortController().signal,
    metadata: () => {},
    ask: async () => {},
  };
}

/**
 * ToolResult is a union (src/platform/types.ts:42-49): the memory tools return
 * the plain-string branch, but a caller must handle the `{ output }` branch too.
 */
function resultText(result: ToolResult): string {
  return typeof result === "string" ? result : result.output;
}

// Try to extract a memory ID from a tool return string like "Memory written. ID: abc123"
function extractId(result: ToolResult): string {
  const text = resultText(result);
  const match = text.match(/ID:\s*(\S+)/);
  if (!match) throw new Error(`Could not extract ID from: ${text}`);
  return match[1];
}

// ── Suite ────────────────────────────────────────────────────────────────

describe("memory tools", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "rolebox-memory-tools-test-"));
  });

  afterEach(() => {
    try {
      rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // already removed
    }
  });

  // ── memory_write ──────────────────────────────────────────────────────

  describe("createMemoryWriteTool", () => {
    it("closes the store even when the tool operation fails", async () => {
      const notADirectory = join(tempDir, "not-a-directory");
      writeFileSync(notADirectory, "file");
      const closeSpy = vi.spyOn(MemoryStore.prototype, "close");
      try {
        const tool = createMemoryWriteTool();
        const args = z.object(tool.args).parse({ title: "Fail", content: "Body" });
        await expect(tool.execute(args, makeContext(notADirectory))).rejects.toBeInstanceOf(MemoryStoreError);
        expect(closeSpy).toHaveBeenCalledTimes(1);
      } finally {
        closeSpy.mockRestore();
      }
    });

    it("T12.1: writes a memory with minimal fields and returns an ID", async () => {
      const tool = createMemoryWriteTool();
      // The host parses raw args through the tool schema before execute() sees
      // them, applying the category/relevance/scope defaults.
      const args = z.object(tool.args).parse({ title: "Test Memory", content: "Hello world" });
      const result = await tool.execute(args, makeContext(tempDir));

      expect(result).toContain("Memory written");
      expect(result).toContain("ID:");
      const id = extractId(result);
      const store = await MemoryStore.create(tempDir);
      try {
        const entry = store.read(id);
        expect(entry).not.toBeNull();
        expect(entry!.category).toBe("note");
        expect(entry!.relevance).toBe("medium");
        expect(entry!.scope).toBe("workspace_role");
        expect(entry!.role_id).toBe("test-agent");
      } finally {
        store.close();
      }
    });

    it("T12.2: writes with all fields and persists them correctly", async () => {
      const ctx = makeContext(tempDir);
      const tool = createMemoryWriteTool();

      const result = await tool.execute(
        {
          title: "Full Memory",
          content: "Detailed decision content",
          category: "decision",
          scope: "workspace",
          tags: ["auth", "api"],
          relevance: "high",
        },
        ctx,
      );

      const id = extractId(result);

      // Read back via MemoryStore directly
      const store = await MemoryStore.create(tempDir);
      try {
        const entry = store.read(id);
        expect(entry).not.toBeNull();
        expect(entry!.title).toBe("Full Memory");
        expect(entry!.content).toBe("Detailed decision content");
        expect(entry!.category).toBe("decision");
        expect(entry!.scope).toBe("workspace");
        expect(entry!.tags).toEqual(["auth", "api"]);
        expect(entry!.relevance).toBe("high");
        expect(entry!.session_id).toBe("test-session");
        // role_id should be "shared" because scope === "workspace"
        expect(entry!.role_id).toBe("shared");
      } finally {
        store.close();
      }
    });
  });

  // ── memory_recall ─────────────────────────────────────────────────────

  describe("createMemoryRecallTool", () => {
    it("T12.3: recalls memories matching the query", async () => {
      const ctx = makeContext(tempDir);
      const writeTool = createMemoryWriteTool();

      await writeTool.execute(
        { title: "Fox Memory", content: "The quick brown fox jumps over the lazy dog", category: "note", relevance: "medium", scope: "role" },
        ctx,
      );
      await writeTool.execute(
        { title: "Cat Memory", content: "The cat sat on the mat quietly", category: "note", relevance: "medium", scope: "role" },
        ctx,
      );

      const recallTool = createMemoryRecallTool();
      const result = await recallTool.execute(
        { query: "fox", format: "markdown", scope: "both", limit: 10 },
        ctx,
      );

      expect(result).toContain("Fox Memory");
      expect(result).not.toContain("Cat Memory");
    });

    it("T12.4: returns 'No memories found' for a non-matching query", async () => {
      const ctx = makeContext(tempDir);
      const recallTool = createMemoryRecallTool();
      const result = await recallTool.execute(
        { query: "nonexistent", format: "markdown", scope: "both", limit: 10 },
        ctx,
      );

      expect(result).toContain('No memories found matching');
      expect(result).toContain('nonexistent');
    });
  });

  // ── memory_list ───────────────────────────────────────────────────────

  describe("createMemoryListTool", () => {
    it("T12.5: lists all written entries", async () => {
      const ctx = makeContext(tempDir);
      const writeTool = createMemoryWriteTool();

      await writeTool.execute({ title: "Alpha", content: "First memory", category: "note", relevance: "medium", scope: "role" }, ctx);
      await writeTool.execute({ title: "Beta", content: "Second memory", category: "note", relevance: "medium", scope: "role" }, ctx);
      await writeTool.execute({ title: "Gamma", content: "Third memory", category: "note", relevance: "medium", scope: "role" }, ctx);

      const listTool = createMemoryListTool();
      const result = await listTool.execute({ scope: "both", limit: 20, sort: "recent" }, ctx);

      expect(result).toContain("Alpha");
      expect(result).toContain("Beta");
      expect(result).toContain("Gamma");

      const lines = resultText(result).split("\n").filter((l) => l.trim().length > 0);
      expect(lines.length).toBe(3);
    });

    it("T12.6: returns 'No memories found.' when store is empty", async () => {
      const ctx = makeContext(tempDir);
      const listTool = createMemoryListTool();
      const result = await listTool.execute({ scope: "both", limit: 20, sort: "recent" }, ctx);

      expect(result).toBe("No memories found.");
    });
  });

  // ── memory_update ─────────────────────────────────────────────────────

  describe("createMemoryUpdateTool", () => {
    it("T12.7: partially updates a memory — only provided fields change", async () => {
      const ctx = makeContext(tempDir);
      const writeTool = createMemoryWriteTool();

      const writeResult = await writeTool.execute(
        {
          title: "Original Title",
          content: "Original content",
          category: "note",
          relevance: "medium",
          scope: "role",
        },
        ctx,
      );
      const id = extractId(writeResult);

      const updateTool = createMemoryUpdateTool();
      await updateTool.execute({ id, title: "Updated Title" }, ctx);

      // Verify via MemoryStore directly
      const store = await MemoryStore.create(tempDir);
      try {
        const entry = store.read(id);
        expect(entry).not.toBeNull();
        expect(entry!.title).toBe("Updated Title");
        expect(entry!.content).toBe("Original content");
        expect(entry!.category).toBe("note");
        expect(entry!.relevance).toBe("medium");
      } finally {
        store.close();
      }
    });

    it("T12.8: update with a non-existent ID returns an error message", async () => {
      const ctx = makeContext(tempDir);
      const writeTool = createMemoryWriteTool();

      // Write a real entry so the store is not empty
      await writeTool.execute(
        { title: "Real Entry", content: "Real content", category: "note", relevance: "medium", scope: "role" },
        ctx,
      );

      // Try updating a different, nonexistent ID
      const updateTool = createMemoryUpdateTool();
      const result = await updateTool.execute(
        { id: "nonexistent-id-12345", title: "Ghost" },
        ctx,
      );

      expect(result).toContain("not found — nothing updated");
      expect(result).toContain("nonexistent-id-12345");
      expect(result).not.toContain("updated.");
    });

    it.each([
      { field: "category", invalid: "invalid-category", valid: "lesson" },
      { field: "relevance", invalid: "urgent", valid: "high" },
    ])("T12.9/T12.10: update schema accepts only valid $field enum values", ({ field, invalid, valid }) => {
      // execute() receives the parsed shape; the host rejects out-of-enum
      // values at the tool schema boundary before calling execute().
      const updateSchema = z.object(createMemoryUpdateTool().args);
      expect(updateSchema.safeParse({ id: "mem-1", [field]: invalid }).success).toBe(false);
      // Positive control: the enum still admits its real members.
      expect(updateSchema.safeParse({ id: "mem-1", [field]: valid }).success).toBe(true);
    });
  });
});

describe("memory tools failure and read-only behavior", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "rolebox-memory-tools-failure-"));
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it("surfaces a database failure as an error instead of a not-found result", async () => {
    mkdirSync(join(tempDir, ".rolebox"), { recursive: true });
    writeFileSync(join(tempDir, ".rolebox", "memory.db"), "not a sqlite database");
    const read = createMemoryReadTool();
    await expect(read.execute({ id: "missing" }, makeContext(tempDir)))
      .rejects.toBeInstanceOf(MemoryStoreError);
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "serves read, recall and list from a read-only workspace without write failures",
    async () => {
      const writer = await MemoryStore.create(tempDir);
      let id: string;
      try {
        id = writer.write({
          title: "Readonly tool memory",
          content: "Reads must still work in a read-only checkout.",
          category: "note",
          scope: "workspace",
          role_id: "shared",
          tags: [],
          relevance: "medium",
          session_id: "sess-readonly",
          source_sessions: ["sess-readonly"],
        });
      } finally {
        writer.close();
      }
      const dbPath = join(tempDir, ".rolebox", "memory.db");
      const dbDir = dirname(dbPath);
      chmodSync(dbPath, 0o444);
      chmodSync(dbDir, 0o555);
      try {
        const ctx = makeContext(tempDir);
        const readResult = await createMemoryReadTool().execute({ id }, ctx);
        expect(resultText(readResult)).toContain("Readonly tool memory");

        const recallResult = await createMemoryRecallTool().execute(
          { query: "Readonly", format: "json", scope: "both", limit: 10 },
          ctx,
        );
        const recalled = JSON.parse(resultText(recallResult)) as Array<{ id: string; access_count: number }>;
        expect(recalled).toHaveLength(1);
        expect(recalled[0]).toMatchObject({ id, access_count: 0 });

        const listResult = await createMemoryListTool().execute(
          { scope: "both", limit: 20, sort: "recent" },
          ctx,
        );
        expect(resultText(listResult)).toContain(id);
      } finally {
        chmodSync(dbDir, 0o700);
        chmodSync(dbPath, 0o644);
      }
    },
  );
});
