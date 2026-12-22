import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { MemoryStore } from "../../../src/memory/store.ts";
import { isolatedCliEnv, runRoleboxCli } from "../../helpers/cli-process.ts";

// ── Per-suite setup ───────────────────────────────────────────────────────

let tmpDir: string;
let env: NodeJS.ProcessEnv;

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), "memory-update-"));
  mkdirSync(join(tmpDir, ".rolebox"), { recursive: true });
  env = isolatedCliEnv(tmpDir, { ROLEBOX_ROLE_MEMORY_DIR: join(tmpDir, "role-memory") });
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

interface SeedOverrides {
  title?: string;
  content?: string;
  category?: string;
  relevance?: string;
  tags?: string[];
  session_id?: string | null;
  source_sessions?: string[];
}

async function seedEntry(overrides: SeedOverrides = {}): Promise<{ id: string; entry: Record<string, unknown> }> {
  const store = await MemoryStore.create(tmpDir);
  try {
    const id = store.write({
      scope: "workspace_role",
      role_id: "reviewer",
      category: "note",
      title: "Original title",
      content: "Original content",
      relevance: "low",
      tags: ["a", "b"],
      session_id: "sess-old",
      source_sessions: ["s1", "s2"],
      ...overrides,
    });
    const entry = store.read(id);
    if (entry === null) throw new Error("Seeded entry could not be read");
    return { id, entry: entry as unknown as Record<string, unknown> };
  } finally {
    store.close();
  }
}

// ── Tests ─────────────────────────────────────────────────────────────────

describe("memory update", () => {
  it("changes only supplied fields, merges source sessions and returns JSON", async () => {
    const { id, entry: before } = await seedEntry();

    const updated = runMemory([
      "update",
      id,
      "--title",
      "Updated title",
      "--content",
      "Updated content",
      "--category",
      "fact",
      "--relevance",
      "high",
      "--tags",
      "x, y, x",
      "--session-id",
      "sess-new",
      "--source-sessions",
      "s2, s3",
      "--json",
    ]);
    expect(updated.exitCode, updated.stderr).toBe(0);
    expect(updated.stderr).toBe("");
    const entry = JSON.parse(updated.stdout) as Record<string, unknown>;
    expect(Object.keys(entry).sort()).toEqual(ENTRY_KEYS);
    expect(entry).toMatchObject({
      id,
      scope: before.scope,
      role_id: before.role_id,
      title: "Updated title",
      content: "Updated content",
      category: "fact",
      relevance: "high",
      tags: ["x", "y"],
      session_id: "sess-new",
      source_sessions: ["s1", "s2", "s3"],
      created_at: before.created_at,
      accessed_at: null,
      access_count: 0,
    });
    expect(Date.parse(String(entry.updated_at))).toBeGreaterThanOrEqual(
      Date.parse(String(before.updated_at)),
    );

    const shown = runMemory(["show", id, "--json"]);
    expect(shown.exitCode, shown.stderr).toBe(0);
    expect(JSON.parse(shown.stdout)).toEqual(entry);

    const searched = runMemory(["search", "Updated content", "--json"]);
    expect(searched.exitCode, searched.stderr).toBe(0);
    expect((JSON.parse(searched.stdout) as Array<{ id: string }>).map((item) => item.id)).toEqual([id]);
  });

  it("updates a role-scope entry from the cross-project store without changing project entries", () => {
    const workspaceCreated = runMemory([
      "add",
      "Project workspace title",
      "--content",
      "Project workspace content",
      "--json",
    ]);
    expect(workspaceCreated.exitCode, workspaceCreated.stderr).toBe(0);
    const workspaceEntry = JSON.parse(workspaceCreated.stdout) as Record<string, unknown>;

    const projectRoleCreated = runMemory([
      "add",
      "Project role title",
      "--content",
      "Project role content",
      "--scope",
      "workspace_role",
      "--role-id",
      "reviewer",
      "--json",
    ]);
    expect(projectRoleCreated.exitCode, projectRoleCreated.stderr).toBe(0);
    const projectRoleEntry = JSON.parse(projectRoleCreated.stdout) as Record<string, unknown>;

    const roleCreated = runMemory([
      "add",
      "Global role title",
      "--content",
      "Global role content",
      "--scope",
      "role",
      "--role-id",
      "reviewer",
      "--tags",
      "keep",
      "--source-sessions",
      "s1",
      "--json",
    ]);
    expect(roleCreated.exitCode, roleCreated.stderr).toBe(0);
    const roleEntry = JSON.parse(roleCreated.stdout) as Record<string, unknown>;
    expect(roleEntry).toMatchObject({ scope: "role", role_id: "reviewer" });

    const updated = runMemory([
      "update",
      String(roleEntry.id),
      "--title",
      "Updated role title",
      "--content",
      "Updated role content",
      "--relevance",
      "high",
      "--tags",
      "alpha,beta",
      "--source-sessions",
      "s2",
      "--json",
    ]);
    expect(updated.exitCode, updated.stderr).toBe(0);
    expect(updated.stderr).toBe("");
    const updatedEntry = JSON.parse(updated.stdout) as Record<string, unknown>;
    expect(updatedEntry).toMatchObject({
      id: roleEntry.id,
      scope: "role",
      role_id: "reviewer",
      category: "note",
      title: "Updated role title",
      content: "Updated role content",
      relevance: "high",
      tags: ["alpha", "beta"],
      source_sessions: ["s1", "s2"],
      created_at: roleEntry.created_at,
      accessed_at: null,
      access_count: 0,
    });
    expect(Date.parse(String(updatedEntry.updated_at))).toBeGreaterThanOrEqual(
      Date.parse(String(roleEntry.updated_at)),
    );

    const shown = runMemory(["show", String(roleEntry.id), "--json"]);
    expect(shown.exitCode, shown.stderr).toBe(0);
    expect(JSON.parse(shown.stdout)).toEqual(updatedEntry);

    const roleExport = runMemory(["export", "--scope", "role", "--json"]);
    expect(roleExport.exitCode, roleExport.stderr).toBe(0);
    expect(JSON.parse(roleExport.stdout)).toEqual([updatedEntry]);

    const workspaceExport = runMemory(["export", "--scope", "workspace", "--json"]);
    expect(workspaceExport.exitCode, workspaceExport.stderr).toBe(0);
    expect(JSON.parse(workspaceExport.stdout)).toEqual([workspaceEntry]);

    const projectRoleExport = runMemory(["export", "--scope", "workspace_role", "--json"]);
    expect(projectRoleExport.exitCode, projectRoleExport.stderr).toBe(0);
    expect(JSON.parse(projectRoleExport.stdout)).toEqual([projectRoleEntry]);
  });

  it("clears tags and session_id with empty strings while preserving other fields", async () => {
    const { id, entry: before } = await seedEntry({ session_id: "sess-clear", tags: ["keep", "clear"] });

    const updated = runMemory(["update", id, "--tags", "", "--session-id", "", "--json"]);
    expect(updated.exitCode, updated.stderr).toBe(0);
    const entry = JSON.parse(updated.stdout) as Record<string, unknown>;
    expect(entry).toMatchObject({
      id,
      scope: before.scope,
      role_id: before.role_id,
      title: before.title,
      content: before.content,
      category: before.category,
      relevance: before.relevance,
      tags: [],
      session_id: null,
      source_sessions: before.source_sessions,
      created_at: before.created_at,
    });
  });

  it("prints Updated: <id> in human mode and persists the change", async () => {
    const { id } = await seedEntry();
    const result = runMemory(["update", id, "--title", "Human update"]);
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stdout).toBe(`Updated: ${id}\n`);
    expect(result.stderr).toBe("");

    const shown = runMemory(["show", id, "--json"]);
    expect(shown.exitCode, shown.stderr).toBe(0);
    expect(JSON.parse(shown.stdout)).toMatchObject({ id, title: "Human update" });
  });

  it("fails with exit status 1 for a missing entry", () => {
    const result = runMemory(["update", "missing-id", "--title", "Nope", "--json"]);
    expect(result.exitCode).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("Memory not found: missing-id");
    expect(result.stderr).not.toMatch(/\n\s+at /);

    const human = runMemory(["update", "missing-id", "--title", "Nope"]);
    expect(human.exitCode).toBe(1);
    expect(human.stdout).toBe("");
    expect(human.stderr).toContain("Memory not found: missing-id");
  });

  it("fails with exit status 1 when no fields are supplied", async () => {
    const { id, entry: before } = await seedEntry();
    const result = runMemory(["update", id]);
    expect(result.exitCode).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("Specify at least one field to update.");

    const shown = runMemory(["show", id, "--json"]);
    expect(JSON.parse(shown.stdout)).toEqual(before);
  });

  it.each([
    {
      name: "whitespace title",
      flags: ["--title", "   "],
      error: "Memory title must be a non-empty string",
    },
    {
      name: "overlong title",
      flags: ["--title", "x".repeat(201)],
      error: "Memory title must be at most 200 characters",
    },
    {
      name: "whitespace content",
      flags: ["--content", "   "],
      error: "Memory content must be a non-empty string",
    },
    {
      name: "unknown category",
      flags: ["--category", "bogus"],
      error: "--category must be one of: decision, preference, fact, lesson, note",
    },
    {
      name: "unknown relevance",
      flags: ["--relevance", "urgent"],
      error: "--relevance must be one of: high, medium, low",
    },
    {
      name: "empty source sessions",
      flags: ["--source-sessions", ""],
      error: "--source-sessions requires at least one session ID",
    },
    {
      name: "immutable scope option",
      flags: ["--scope", "role"],
      error: "Unknown option --scope",
    },
    {
      name: "immutable role option",
      flags: ["--role-id", "other"],
      error: "Unknown option --role-id",
    },
  ])("rejects $name without mutating the entry", async ({ flags, error }) => {
    const { id, entry: before } = await seedEntry();
    const result = runMemory(["update", id, ...flags, "--json"]);
    expect(result.exitCode).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain(error);

    const shown = runMemory(["show", id, "--json"]);
    expect(JSON.parse(shown.stdout)).toEqual(before);
  });

  it("emits valid redacted JSON for hostile updated fields", async () => {
    const { id } = await seedEntry();

    const updated = runMemory([
      "update",
      id,
      "--title",
      "Bad\u001b[31m https://EXAMPLE_USER:EXAMPLE_SECRET@example.com/title",
      "--content",
      "body\u0007 https://EXAMPLE_USER:EXAMPLE_SECRET@example.com/content",
      "--tags",
      "https://EXAMPLE_USER:EXAMPLE_SECRET@example.com/tag",
      "--json",
    ]);
    expect(updated.exitCode, updated.stderr).toBe(0);
    expect(updated.rawStdout).not.toContain("EXAMPLE_USER");
    expect(updated.rawStdout).not.toContain("EXAMPLE_SECRET");
    expect(updated.rawStdout).not.toContain("\u001b");
    expect(updated.rawStdout).not.toContain("\u0007");
    const entry = JSON.parse(updated.stdout) as { title: string; content: string; tags: string[] };
    expect(entry.title).toBe("Bad\u001b[31m https://***@example.com/title");
    expect(entry.content).toBe("body\u0007 https://***@example.com/content");
    expect(entry.tags).toEqual(["https://***@example.com/tag"]);
  });
});
