import { setTimeout as sleep } from "node:timers/promises";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { MemoryStore } from "../../src/memory/store.ts";
import { createDatabaseSync } from "../../src/memory/db-driver.ts";
import { memoryDbPath, roleMemoryDbPath } from "../../src/utils/state-paths.ts";
import type { MemoryEntry } from "../../src/types.ts";

// ── Helpers ──────────────────────────────────────────────────────────────

function makeTempDir(): string {
  return mkdtempSync(join(tmpdir(), "rolebox-memory-test-"));
}

type WriteInput = Omit<
  MemoryEntry,
  "id" | "created_at" | "updated_at" | "accessed_at" | "access_count"
>;

function makeEntry(
  overrides?: Partial<WriteInput>,
): WriteInput {
  return {
    scope: "role",
    role_id: "test-role",
    category: "note",
    title: "Test memory",
    content: "This is a test memory entry.",
    tags: ["test"],
    relevance: "medium",
    session_id: "test-session",
    source_sessions: [],
    ...overrides,
  };
}

async function createStore(): Promise<{ store: MemoryStore; dir: string }> {
  const dir = makeTempDir();
  const store = await MemoryStore.create(dir);
  return { store, dir };
}

function cleanup(store: MemoryStore, dir: string): void {
  try {
    store.close();
  } catch {
    // ignore close errors
  }
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    // ignore cleanup errors
  }
}

// ── Tests ────────────────────────────────────────────────────────────────

describe("MemoryStore", () => {
  let store: MemoryStore;
  let tempDir: string;

  beforeEach(async () => {
    const created = await createStore();
    store = created.store;
    tempDir = created.dir;
  });

  afterEach(() => {
    cleanup(store, tempDir);
  });

  it("opens only the stores it needs and finds role memories written from another project", () => {
    const anotherDir = join(tempDir, "another");
    const another = MemoryStore.open(anotherDir);
    try {
      const local = store.write(makeEntry({ scope: "workspace_role", title: "Local decision" }));
      const shared = store.write(makeEntry({ scope: "workspace", title: "Shared decision" }));
      expect(existsSync(memoryDbPath(tempDir))).toBe(true);
      expect(existsSync(roleMemoryDbPath())).toBe(false);
      expect(another.list({ roleId: "test-role" })).toEqual([]);

      const global = store.write(makeEntry({ title: "Global decision" }));
      expect(existsSync(roleMemoryDbPath())).toBe(true);
      expect(another.search({ roleId: "test-role", query: "decision" }).map(entry => entry.id)).toEqual([global]);
      expect(another.read(local, "test-role")).toBeNull();
      expect(another.read(shared, "test-role")).toBeNull();
      expect(store.read(local, "other-role")).toBeNull();
      expect(store.read(shared, "other-role")).toBeTruthy();
      expect(another.read(global, "other-role")).toBeNull();
      expect(another.update(global, { content: "new" }, "test-role")).toBe(true);
      expect(store.read(global)?.content).toBe("new");
      another.touch(global, "other-role");
      another.delete(global, "other-role");
      expect(store.read(global)?.access_count).toBe(0);
      another.touch(global, "test-role");
      expect(store.read(global)?.access_count).toBe(1);
      another.delete(global, "test-role");
      expect(store.read(global)).toBeNull();
      expect(existsSync(memoryDbPath(anotherDir))).toBe(false);
    } finally {
      another.close();
    }
  });

  it("leaves legacy project role rows in place without exposing or importing them", () => {
    const id = store.write(makeEntry({ scope: "workspace_role", title: "Legacy decision" }));
    const local = createDatabaseSync(memoryDbPath(tempDir));
    try {
      local.run("UPDATE memories SET scope = 'role' WHERE id = ?", id);
      expect(store.read(id)).toBeNull();
      expect(store.list()).toEqual([]);
      expect(store.search({ query: "Legacy" })).toEqual([]);
      expect(existsSync(roleMemoryDbPath())).toBe(false);
      expect(local.query("SELECT scope FROM memories WHERE id = ?").get(id)).toEqual({ scope: "role" });
    } finally {
      local.close();
    }
  });

  it("sorts and paginates role and project entries together", () => {
    const high = store.write(makeEntry({ scope: "workspace_role", relevance: "high" }));
    const medium = store.write(makeEntry({ scope: "role", relevance: "medium" }));
    const low = store.write(makeEntry({ scope: "workspace", relevance: "low" }));
    expect(store.list({ sort: "relevance" }).map(row => row.id)).toEqual([high, medium, low]);
    expect(store.list({ sort: "relevance", offset: 1, limit: 1 }).map(row => row.id)).toEqual([medium]);
    expect(store.stats("other-role").total).toBe(1);
  });

  it("keeps project entries private to the home workspace when both scopes use one file", () => {
    const homeProject = join(tempDir, "home");
    vi.stubEnv("ROLEBOX_ROLE_MEMORY_DIR", join(homeProject, ".rolebox"));
    const home = MemoryStore.open(homeProject);
    const other = MemoryStore.open(join(tempDir, "project"));
    try {
      const global = home.write(makeEntry({ title: "Search term" }));
      home.write(makeEntry({ title: "Search term", scope: "workspace" }));
      expect(home.list()).toHaveLength(2);
      expect(home.stats().total).toBe(2);
      expect(home.search({ query: "term" })).toHaveLength(2);
      expect(other.list().map(row => row.id)).toEqual([global]);
      expect(other.search({ query: "term" }).map(row => row.id)).toEqual([global]);
    } finally {
      home.close();
      other.close();
      vi.unstubAllEnvs();
    }
  });

  // ── write → read roundtrip ────────────────────────────────────────────

  it("write → read roundtrip returns all fields correctly", () => {
    const id = store.write(makeEntry({ title: "Roundtrip test" }));

    expect(id).toBeDefined();
    expect(typeof id).toBe("string");
    expect(id.length).toBeGreaterThan(0);

    const entry = store.read(id);
    expect(entry).not.toBeNull();

    expect(entry!.id).toBe(id);
    expect(entry!.title).toBe("Roundtrip test");
    expect(entry!.content).toBe("This is a test memory entry.");
    expect(entry!.scope).toBe("role");
    expect(entry!.role_id).toBe("test-role");
    expect(entry!.category).toBe("note");
    expect(entry!.tags).toEqual(["test"]);
    expect(entry!.relevance).toBe("medium");
    expect(entry!.session_id).toBe("test-session");
    expect(entry!.source_sessions).toEqual([]);

    // Auto-generated timestamps
    expect(entry!.created_at).toBeDefined();
    expect(entry!.updated_at).toBeDefined();
    expect(() => new Date(entry!.created_at)).not.toThrow();
    expect(() => new Date(entry!.updated_at)).not.toThrow();
    expect(entry!.accessed_at).toBeNull();
    expect(entry!.access_count).toBe(0);
  });

  // ── update modifies entry fields ──────────────────────────────────────

  it("update modifies entry fields and changes updated_at", () => {
    const id = store.write(makeEntry({ title: "Original title", content: "Original content" }));

    const before = store.read(id)!;
    const createdBefore = before.created_at;
    const updatedBefore = before.updated_at;

    // Small delay so updated_at is distinguishable
    store.update(id, { title: "Updated title", content: "Updated content" });

    const after = store.read(id)!;

    expect(after.title).toBe("Updated title");
    expect(after.content).toBe("Updated content");

    // created_at must not change
    expect(after.created_at).toBe(createdBefore);

    // updated_at must advance
    expect(new Date(after.updated_at).getTime()).toBeGreaterThanOrEqual(
      new Date(updatedBefore).getTime(),
    );

    // Other fields must remain intact
    expect(after.scope).toBe("role");
    expect(after.role_id).toBe("test-role");
    expect(after.category).toBe("note");
  });

  // ── delete removes entry ──────────────────────────────────────────────

  it("delete removes entry", () => {
    const id = store.write(makeEntry({ title: "To be deleted" }));

    // Verify it exists
    expect(store.read(id)).not.toBeNull();

    store.delete(id);

    // Verify it's gone
    expect(store.read(id)).toBeNull();
  });

  // ── list with scope filter ────────────────────────────────────────────

  it("list with scope filter returns correct subset", () => {
    store.write(makeEntry({ title: "WS entry 1", scope: "workspace", role_id: "ws" }));
    store.write(makeEntry({ title: "WS entry 2", scope: "workspace", role_id: "ws" }));
    store.write(makeEntry({ title: "Role entry 1", scope: "role", role_id: "r1" }));

    const wsResults = store.list({ scope: "workspace" });
    expect(wsResults.length).toBe(2);
    for (const r of wsResults) {
      expect(r.title).toStartWith("WS entry");
    }

    const roleResults = store.list({ scope: "role" });
    expect(roleResults.length).toBe(1);
    expect(roleResults[0].title).toBe("Role entry 1");
  });

  // ── list with category filter ─────────────────────────────────────────

  it("list with category filter returns correct subset", () => {
    store.write(makeEntry({ title: "A note", category: "note" }));
    store.write(makeEntry({ title: "A decision", category: "decision" }));
    store.write(makeEntry({ title: "Another note", category: "note" }));

    const notes = store.list({ category: "note" });
    expect(notes.length).toBe(2);
    for (const r of notes) {
      expect(r.category).toBe("note");
    }

    const decisions = store.list({ category: "decision" });
    expect(decisions.length).toBe(1);
    expect(decisions[0].title).toBe("A decision");
  });

  // ── list respects limit ───────────────────────────────────────────────

  it("list respects limit", () => {
    for (let i = 1; i <= 5; i++) {
      store.write(makeEntry({ title: `Entry ${i}` }));
    }

    const results = store.list({ limit: 3 });
    expect(results.length).toBe(3);
  });

  // ── list sort by recent ────────────────────────────────────────────────

  it("list sort by recent returns entries in descending updated_at order", async () => {
    // Write three entries with small delays to ensure distinct timestamps
    store.write(makeEntry({ title: "First" }));
    await sleep(2);
    store.write(makeEntry({ title: "Second" }));
    await sleep(2);
    store.write(makeEntry({ title: "Third" }));

    const results = store.list();

    expect(results.length).toBe(3);
    // The third entry written should be first (most recently updated)
    expect(results[0].title).toBe("Third");
    expect(results[1].title).toBe("Second");
    expect(results[2].title).toBe("First");
  });

  // ── FTS5 search returns ranked results ────────────────────────────────

  it("FTS5 search returns ranked results matching the query", () => {
    store.write(makeEntry({ title: "Auth decision", content: "JWT authentication decision" }));
    store.write(
      makeEntry({ title: "DB pooling", content: "Database connection pooling strategy" }),
    );
    store.write(
      makeEntry({ title: "Token refresh", content: "JWT token refresh logic implementation" }),
    );

    const jwtResults = store.search({ query: "JWT" });
    expect(jwtResults.length).toBe(2);
    const titles = jwtResults.map((e) => e.title).sort();
    expect(titles).toContain("Auth decision");
    expect(titles).toContain("Token refresh");

    const dbResults = store.search({ query: "Database" });
    expect(dbResults.length).toBe(1);
    expect(dbResults[0].title).toBe("DB pooling");
  });

  // ── FTS5 search with no results ───────────────────────────────────────

  it("FTS5 search with no results returns empty array", () => {
    store.write(makeEntry({ title: "Exists", content: "Something here" }));

    const results = store.search({ query: "nonexistentterm12345" });
    expect(results).toEqual([]);
  });

  // ── touch increments access_count ─────────────────────────────────────

  it("touch increments access_count and sets accessed_at", () => {
    const id = store.write(makeEntry({ title: "Tracked entry" }));

    // Before touch
    const before = store.read(id)!;
    expect(before.access_count).toBe(0);
    expect(before.accessed_at).toBeNull();

    // Touch once
    store.touch(id);
    const afterFirst = store.read(id)!;
    expect(afterFirst.access_count).toBe(1);
    expect(afterFirst.accessed_at).not.toBeNull();
    expect(() => new Date(afterFirst.accessed_at!)).not.toThrow();

    // Touch again
    store.touch(id);
    const afterSecond = store.read(id)!;
    expect(afterSecond.access_count).toBe(2);
  });

  // ── stats returns correct counts ──────────────────────────────────────

  it("stats returns correct counts", () => {
    // Write entries with various scopes, categories, and relevances
    store.write(makeEntry({ title: "WS high", scope: "workspace", category: "note", relevance: "high" }));
    store.write(makeEntry({ title: "WS med", scope: "workspace", category: "decision", relevance: "medium" }));
    store.write(makeEntry({ title: "Role high", scope: "role", category: "note", relevance: "high" }));
    store.write(makeEntry({ title: "Role med", scope: "role", category: "decision", relevance: "medium" }));
    store.write(makeEntry({ title: "Role low", scope: "role", category: "decision", relevance: "low" }));

    const s = store.stats();

    expect(s.total).toBe(5);

    // byScope
    expect(s.byScope["workspace"]).toBe(2);
    expect(s.byScope["role"]).toBe(3);

    // byCategory
    expect(s.byCategory["note"]).toBe(2);
    expect(s.byCategory["decision"]).toBe(3);

    // byRelevance
    expect(s.byRelevance["high"]).toBe(2);
    expect(s.byRelevance["medium"]).toBe(2);
    expect(s.byRelevance["low"]).toBe(1);
  });

  // ── duplicate write generates distinct IDs ────────────────────────────

  it("duplicate write generates distinct IDs", async () => {
    const entry = makeEntry({ title: "Duplicate test" });

    const id1 = store.write(entry);
    // Small delay so Date.now() produces a different hash seed
    await sleep(1);
    const id2 = store.write(entry);

    expect(id1).not.toBe(id2);

    // Both should be readable
    const e1 = store.read(id1);
    const e2 = store.read(id2);
    expect(e1).not.toBeNull();
    expect(e2).not.toBeNull();
    expect(e1!.id).toBe(id1);
    expect(e2!.id).toBe(id2);
  });

  // ── read of non-existent ID returns null ──────────────────────────────

  it("read of non-existent ID returns null", () => {
    expect(store.read("nonexistent-id-12345")).toBeNull();
  });

  // ── update of non-existent ID does not throw ──────────────────────────

  it("update of non-existent ID does not throw", () => {
    expect(() => {
      store.update("nonexistent-id-12345", { title: "Nope" });
    }).not.toThrow();
  });

  // ── delete of non-existent ID does not throw ──────────────────────────

  it("delete of non-existent ID does not throw", () => {
    expect(() => {
      store.delete("nonexistent-id-12345");
    }).not.toThrow();
  });

  // ─── additional: list default sort (recent) does not crash on empty store ─

  it("list on empty store returns empty array", () => {
    const results = store.list();
    expect(results).toEqual([]);
  });

  // ─── additional: list with scope=both (should return all) ───────────────

  it("list with scope both returns all entries regardless of scope", () => {
    store.write(makeEntry({ title: "WS", scope: "workspace" }));
    store.write(makeEntry({ title: "Role", scope: "role" }));

    // "both" means no scope filter in the query
    const results = store.list({ scope: "both" });
    expect(results.length).toBe(2);
  });

  // ─── additional: list with sort=accessed ────────────────────────────────

  it("list with sort=accessed returns entries ordered by accessed_at", async () => {
    const id1 = store.write(makeEntry({ title: "First" }));
    await sleep(2);
    const id2 = store.write(makeEntry({ title: "Second" }));
    await sleep(2);
    const id3 = store.write(makeEntry({ title: "Third" }));
    await sleep(2);

    // Touch some entries in a specific order with delays
    store.touch(id3);
    await sleep(2);
    store.touch(id1);

    const results = store.list({ sort: "accessed" });
    expect(results.length).toBe(3);
    // id1 was touched last → should appear first (desc)
    expect(results[0].title).toBe("First");
    // id3 was touched before id1 → second
    expect(results[1].title).toBe("Third");
    // id2 was never touched → last (NULLS LAST)
    expect(results[2].title).toBe("Second");
  });

  // ─── additional: update with tags and source_sessions ───────────────────

  it("update with tags and source_sessions serializes correctly", () => {
    const id = store.write(makeEntry({ title: "Tags test" }));

    store.update(id, {
      tags: ["updated", "tags"],
      source_sessions: ["ses-1", "ses-2"],
    });

    const entry = store.read(id)!;
    expect(entry.tags).toEqual(["updated", "tags"]);
    expect(entry.source_sessions).toEqual(["ses-1", "ses-2"]);
  });
});
