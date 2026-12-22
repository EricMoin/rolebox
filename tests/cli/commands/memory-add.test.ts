import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { MemoryStore } from "../../../src/memory/store.ts";
import { memoryDbPath } from "../../../src/utils/state-paths.ts";
import { isolatedCliEnv, runRoleboxCli } from "../../helpers/cli-process.ts";

// ── Per-suite setup ───────────────────────────────────────────────────────

let tmpDir: string;
let env: NodeJS.ProcessEnv;
let roleMemoryDir: string;

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), "memory-add-"));
  mkdirSync(join(tmpDir, ".rolebox"), { recursive: true });
  roleMemoryDir = join(tmpDir, "role-memory");
  env = isolatedCliEnv(tmpDir, { ROLEBOX_ROLE_MEMORY_DIR: roleMemoryDir });
});

afterEach(() => {
  rmSync(tmpDir, { recursive: true, force: true });
});

// ── Helpers ───────────────────────────────────────────────────────────────

const ENTRY_KEYS = [
  "access_count",
  "accessed_at",
  "category",
  "content",
  "created_at",
  "id",
  "relevance",
  "role_id",
  "scope",
  "session_id",
  "source_sessions",
  "tags",
  "title",
  "updated_at",
];

function runMemory(args: string[]) {
  return runRoleboxCli(["memory", ...args], { cwd: tmpDir, env });
}

// ── Tests ─────────────────────────────────────────────────────────────────

describe("memory add", () => {
  it("creates a workspace entry with default category, relevance and shared role", () => {
    const created = runMemory(["add", "Default Entry", "--content", "Default content"]);
    expect(created.exitCode, created.stderr).toBe(0);
    expect(created.stderr).toBe("");
    const match = created.stdout.match(/^Created: ([0-9a-f-]+)\n?$/);
    expect(match, created.stdout).not.toBeNull();
    const id = match![1]!;

    const shown = runMemory(["show", id, "--json"]);
    expect(shown.exitCode, shown.stderr).toBe(0);
    const entry = JSON.parse(shown.stdout) as Record<string, unknown>;
    expect(Object.keys(entry).sort()).toEqual(ENTRY_KEYS);
    expect(entry).toMatchObject({
      id,
      scope: "workspace",
      role_id: "shared",
      category: "note",
      title: "Default Entry",
      content: "Default content",
      tags: [],
      relevance: "medium",
      accessed_at: null,
      access_count: 0,
      session_id: null,
      source_sessions: [],
    });
    expect(entry.updated_at).toBe(entry.created_at);
    expect(Number.isFinite(Date.parse(String(entry.created_at)))).toBe(true);
    expect(existsSync(memoryDbPath(tmpDir))).toBe(true);
    expect(existsSync(join(roleMemoryDir, "memory.db"))).toBe(false);
  });

  it("persists non-default scoped fields and prints the created entry with --json", () => {
    const created = runMemory([
      "add",
      "Review note",
      "--content",
      "Check transaction rollback.",
      "--scope",
      "workspace_role",
      "--role-id",
      "reviewer",
      "--category",
      "preference",
      "--relevance",
      "high",
      "--tags",
      "git, style,git,, ",
      "--session-id",
      "sess-1",
      "--source-sessions",
      "s1, s2,s1",
      "--json",
    ]);
    expect(created.exitCode, created.stderr).toBe(0);
    expect(created.stderr).toBe("");
    const entry = JSON.parse(created.stdout) as Record<string, unknown>;
    expect(Object.keys(entry).sort()).toEqual(ENTRY_KEYS);
    expect(entry).toMatchObject({
      scope: "workspace_role",
      role_id: "reviewer",
      category: "preference",
      relevance: "high",
      title: "Review note",
      content: "Check transaction rollback.",
      tags: ["git", "style"],
      session_id: "sess-1",
      source_sessions: ["s1", "s2"],
      accessed_at: null,
      access_count: 0,
    });
    const id = String(entry.id);

    const listed = runMemory(["list", "--scope", "workspace_role", "--json"]);
    expect(listed.exitCode, listed.stderr).toBe(0);
    expect(JSON.parse(listed.stdout)).toEqual([
      expect.objectContaining({
        id,
        title: "Review note",
        category: "preference",
        relevance: "high",
        scope: "workspace_role",
        role_id: "reviewer",
        source_sessions: ["s1", "s2"],
      }),
    ]);

    const shown = runMemory(["show", id, "--json"]);
    expect(shown.exitCode, shown.stderr).toBe(0);
    expect(JSON.parse(shown.stdout)).toEqual(entry);
  });

  it("routes role scope entries to the cross-project role database", () => {
    const created = runMemory([
      "add",
      "Global rule",
      "--content",
      "Cross-project guidance.",
      "--scope",
      "role",
      "--role-id",
      "reviewer",
      "--json",
    ]);
    expect(created.exitCode, created.stderr).toBe(0);
    expect(created.stderr).toBe("");
    const entry = JSON.parse(created.stdout) as Record<string, unknown>;
    expect(entry).toMatchObject({ scope: "role", role_id: "reviewer" });
    expect(existsSync(join(roleMemoryDir, "memory.db"))).toBe(true);
    expect(existsSync(memoryDbPath(tmpDir))).toBe(false);

    const shown = runMemory(["show", String(entry.id), "--json"]);
    expect(shown.exitCode, shown.stderr).toBe(0);
    expect(JSON.parse(shown.stdout)).toEqual(entry);

    const roleExport = runMemory(["export", "--scope", "role", "--json"]);
    expect(roleExport.exitCode, roleExport.stderr).toBe(0);
    expect(JSON.parse(roleExport.stdout)).toEqual([entry]);

    const workspaceExport = runMemory(["export", "--scope", "workspace", "--json"]);
    expect(workspaceExport.exitCode, workspaceExport.stderr).toBe(0);
    expect(JSON.parse(workspaceExport.stdout)).toEqual([]);
  });

  it("accepts a 200-character title", () => {
    const title = "x".repeat(200);
    const created = runMemory(["add", title, "--content", "Boundary content", "--json"]);
    expect(created.exitCode, created.stderr).toBe(0);
    const entry = JSON.parse(created.stdout) as { title: string };
    expect(entry.title).toBe(title);
  });

  it.each([
    {
      name: "missing --content",
      args: ["add", "Title"],
      error: "Missing required argument: --content",
    },
    {
      name: "whitespace-only title",
      args: ["add", "   ", "--content", "Body"],
      error: "Memory title must be a non-empty string",
    },
    {
      name: "title longer than 200 characters",
      args: ["add", "x".repeat(201), "--content", "Body"],
      error: "Memory title must be at most 200 characters",
    },
    {
      name: "whitespace-only content",
      args: ["add", "Title", "--content", "   "],
      error: "Memory content must be a non-empty string",
    },
    {
      name: "unknown scope",
      args: ["add", "Title", "--content", "Body", "--scope", "global"],
      error: "--scope must be one of: workspace, workspace_role, role",
    },
    {
      name: "non-workspace scope without --role-id",
      args: ["add", "Title", "--content", "Body", "--scope", "workspace_role"],
      error: "--role-id is required when --scope is workspace_role or role",
    },
    {
      name: "blank --role-id for non-workspace scope",
      args: ["add", "Title", "--content", "Body", "--scope", "role", "--role-id", "   "],
      error: "--role-id is required when --scope is workspace_role or role",
    },
    {
      name: "--role-id with workspace scope",
      args: ["add", "Title", "--content", "Body", "--role-id", "reviewer"],
      error: "--role-id is only valid with --scope workspace_role or --scope role",
    },
    {
      name: "unknown category",
      args: ["add", "Title", "--content", "Body", "--category", "bogus"],
      error: "--category must be one of: decision, preference, fact, lesson, note",
    },
    {
      name: "unknown relevance",
      args: ["add", "Title", "--content", "Body", "--relevance", "urgent"],
      error: "--relevance must be one of: high, medium, low",
    },
  ])("rejects $name without creating an entry", ({ args, error }) => {
    const result = runMemory(args);
    expect(result.exitCode).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain(error);
    expect(existsSync(memoryDbPath(tmpDir))).toBe(false);
    expect(existsSync(join(roleMemoryDir, "memory.db"))).toBe(false);
  });

  it("keeps stdout empty and exits 1 for validation failures with --json", () => {
    const result = runMemory(["add", "Title", "--content", "Body", "--scope", "global", "--json"]);
    expect(result.exitCode).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("--scope must be one of: workspace, workspace_role, role");
    expect(existsSync(memoryDbPath(tmpDir))).toBe(false);
  });

  it("emits valid redacted JSON preserving field semantics", () => {
    const title = "Bad\u001b[31m https://EXAMPLE_USER:EXAMPLE_SECRET@example.com/title";
    const content = "body\u0007 https://EXAMPLE_USER:EXAMPLE_SECRET@example.com/content";
    const created = runMemory([
      "add",
      title,
      "--content",
      content,
      "--tags",
      "https://EXAMPLE_USER:EXAMPLE_SECRET@example.com/tag",
      "--json",
    ]);
    expect(created.exitCode, created.stderr).toBe(0);
    expect(created.stderr).toBe("");
    expect(created.rawStdout).not.toContain("EXAMPLE_USER");
    expect(created.rawStdout).not.toContain("EXAMPLE_SECRET");
    expect(created.rawStdout).not.toContain("\u001b");
    expect(created.rawStdout).not.toContain("\u0007");
    const entry = JSON.parse(created.stdout) as { title: string; content: string; tags: string[] };
    expect(entry.title).toBe("Bad\u001b[31m https://***@example.com/title");
    expect(entry.content).toBe("body\u0007 https://***@example.com/content");
    expect(entry.tags).toEqual(["https://***@example.com/tag"]);

    const store = MemoryStore.open(tmpDir);
    try {
      const stored = store.read((entry as unknown as { id: string }).id);
      expect(stored?.title).toBe(title);
      expect(stored?.content).toBe(content);
    } finally {
      store.close();
    }
  });
});
