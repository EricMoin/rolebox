import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { chmodSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { MemoryStore } from "../../src/memory/store.ts";
import { createDatabaseSync, type DatabaseDriver } from "../../src/memory/db-driver.ts";
import { MemoryStoreError } from "../../src/memory/errors.ts";
import { searchMemories } from "../../src/memory/search.ts";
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

    // Auto-generated timestamps are valid ISO-8601 strings
    expect(Number.isFinite(Date.parse(entry!.created_at))).toBe(true);
    expect(Number.isFinite(Date.parse(entry!.updated_at))).toBe(true);
    expect(new Date(entry!.created_at).toISOString()).toBe(entry!.created_at);
    expect(new Date(entry!.updated_at).toISOString()).toBe(entry!.updated_at);
    expect(entry!.accessed_at).toBeNull();
    expect(entry!.access_count).toBe(0);
  });

  // ── update modifies entry fields ──────────────────────────────────────

  it("update modifies entry fields and advances updated_at", () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
      const id = store.write(makeEntry({ title: "Original title", content: "Original content" }));
      const before = store.read(id)!;

      vi.setSystemTime(new Date("2026-01-01T00:00:05.000Z"));
      expect(store.update(id, { title: "Updated title", content: "Updated content" })).toBe(true);

      const after = store.read(id)!;
      expect(after.title).toBe("Updated title");
      expect(after.content).toBe("Updated content");
      expect(after.created_at).toBe("2026-01-01T00:00:00.000Z");
      expect(after.updated_at).toBe("2026-01-01T00:00:05.000Z");
      expect(Date.parse(after.updated_at)).toBeGreaterThan(Date.parse(before.updated_at));
      expect(after.scope).toBe("role");
      expect(after.role_id).toBe("test-role");
      expect(after.category).toBe("note");
    } finally {
      vi.useRealTimers();
    }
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

  it("list sort by recent returns entries in descending updated_at order", () => {
    vi.useFakeTimers();
    try {
      for (const [title, iso] of [
        ["First", "2026-01-01T00:00:00.000Z"],
        ["Second", "2026-01-01T00:00:01.000Z"],
        ["Third", "2026-01-01T00:00:02.000Z"],
      ] as const) {
        vi.setSystemTime(new Date(iso));
        store.write(makeEntry({ title }));
      }
    } finally {
      vi.useRealTimers();
    }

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
    expect(Number.isFinite(Date.parse(afterFirst.accessed_at!))).toBe(true);
    expect(new Date(afterFirst.accessed_at!).toISOString()).toBe(afterFirst.accessed_at);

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

  it("duplicate write generates distinct IDs", () => {
    const entry = makeEntry({ title: "Duplicate test" });

    const id1 = store.write(entry);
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

  // ── update/delete of non-existent IDs are no-ops ──────────────────────

  it("update and delete of non-existent IDs are no-ops", () => {
    expect(store.update("nonexistent-id-12345", { title: "Nope" })).toBe(false);
    expect(() => store.delete("nonexistent-id-12345")).not.toThrow();
    expect(store.read("nonexistent-id-12345")).toBeNull();
    expect(store.list()).toEqual([]);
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

  it("list with sort=accessed returns entries ordered by accessed_at", () => {
    vi.useFakeTimers();
    let id1: string;
    let id3: string;
    try {
      vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
      id1 = store.write(makeEntry({ title: "First" }));
      vi.setSystemTime(new Date("2026-01-01T00:00:01.000Z"));
      store.write(makeEntry({ title: "Second" }));
      vi.setSystemTime(new Date("2026-01-01T00:00:02.000Z"));
      id3 = store.write(makeEntry({ title: "Third" }));
      vi.setSystemTime(new Date("2026-01-01T00:00:03.000Z"));
      store.touch(id3);
      vi.setSystemTime(new Date("2026-01-01T00:00:04.000Z"));
      store.touch(id1);
    } finally {
      vi.useRealTimers();
    }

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

// ── Failure semantics and read-only checkouts ────────────────────────────────

describe("MemoryStore failure semantics", () => {
  it("throws structured closed errors from read/list/search/stats instead of empty results", async () => {
    const dir = makeTempDir();
    const store = await MemoryStore.create(dir);
    try {
      store.close();
      const operations: Array<() => unknown> = [
        () => store.read("missing"),
        () => store.list(),
        () => store.search({ query: "missing" }),
        () => store.stats(),
        () => store.touch("missing"),
        () => store.update("missing", { title: "changed" }),
        () => store.delete("missing"),
      ];
      for (const operation of operations) {
        let caught: unknown;
        try {
          operation();
        } catch (error) {
          caught = error;
        }
        expect(caught).toBeInstanceOf(MemoryStoreError);
        expect((caught as MemoryStoreError).code).toBe("closed");
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps independent store connections isolated and close idempotent", async () => {
    const dir = makeTempDir();
    const first = MemoryStore.open(dir);
    const second = MemoryStore.open(dir);
    try {
      const id = first.write(makeEntry({ scope: "workspace", role_id: "shared", title: "Shared record" }));
      expect(second.read(id, "")?.title).toBe("Shared record");
      first.write(makeEntry({ scope: "workspace", role_id: "shared", title: "Second record" }));
      expect(second.list({ roleId: "" })).toHaveLength(2);

      first.close();
      expect(() => first.close()).not.toThrow();
      let caught: unknown;
      try {
        first.list();
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(MemoryStoreError);
      expect((caught as MemoryStoreError).code).toBe("closed");

      expect(second.list({ roleId: "" })).toHaveLength(2);
      second.close();
      expect(() => second.close()).not.toThrow();
    } finally {
      first.close();
      second.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects invalid list and search arguments instead of swallowing query failures", async () => {
    const dir = makeTempDir();
    const store = await MemoryStore.create(dir);
    try {
      for (const operation of [
        () => store.list({ minRelevance: "urgent" }),
        () => store.list({ limit: -1 }),
        () => store.list({ offset: -1 }),
        () => store.search({ query: "term", limit: -1 }),
      ]) {
        let caught: unknown;
        try {
          operation();
        } catch (error) {
          caught = error;
        }
        expect(caught).toBeInstanceOf(MemoryStoreError);
        expect((caught as MemoryStoreError).code).toBe("invalid-argument");
      }
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("validates list arguments before touching a closed connection", async () => {
    const dir = makeTempDir();
    const store = MemoryStore.open(dir);
    try {
      store.close();
      let invalidArg: unknown;
      try {
        // @ts-expect-error — invalid sort value must still be rejected at runtime.
        store.list({ sort: "unknown" });
      } catch (error) {
        invalidArg = error;
      }
      expect(invalidArg).toBeInstanceOf(MemoryStoreError);
      expect((invalidArg as MemoryStoreError).code).toBe("invalid-argument");

      let closed: unknown;
      try {
        store.list({ sort: "recent" });
      } catch (error) {
        closed = error;
      }
      expect(closed).toBeInstanceOf(MemoryStoreError);
      expect((closed as MemoryStoreError).code).toBe("closed");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("wraps non-syntax search failures as query-failed instead of returning no matches", () => {
    const failingDriver: DatabaseDriver = {
      exec() {},
      run() {},
      query() {
        return {
          get() {
            return undefined;
          },
          all() {
            throw new Error("disk I/O error");
          },
          run() {},
        };
      },
      transaction(fn) {
        return fn;
      },
      close() {},
    };
    let caught: unknown;
    try {
      searchMemories(
        failingDriver,
        [{ schema: "project", scopes: "('workspace','workspace_role')" }],
        { query: "term" },
      );
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(MemoryStoreError);
    expect((caught as MemoryStoreError).code).toBe("query-failed");
  });

  it("cleans stale project memories while preserving role entries", async () => {
    const dir = makeTempDir();
    const oldIso = new Date(Date.now() - 200 * 86_400_000).toISOString();
    const recentIso = new Date(Date.now() - 86_400_000).toISOString();
    const cutoffIso = oldIso;
    const writer = MemoryStore.open(dir);
    let staleLow: string;
    let staleHigh: string;
    let fresh: string;
    let touched: string;
    let boundary: string;
    let roleEntry: string;
    try {
      staleLow = writer.write(makeEntry({
        scope: "workspace",
        role_id: "shared",
        title: "Stale low",
        relevance: "low",
      }));
      staleHigh = writer.write(makeEntry({
        scope: "workspace_role",
        role_id: "test-role",
        title: "Stale high",
        relevance: "high",
      }));
      fresh = writer.write(makeEntry({
        scope: "workspace",
        role_id: "shared",
        title: "Fresh",
        relevance: "low",
      }));
      touched = writer.write(makeEntry({
        scope: "workspace",
        role_id: "shared",
        title: "Touched",
        relevance: "low",
      }));
      boundary = writer.write(makeEntry({
        scope: "workspace",
        role_id: "shared",
        title: "At cutoff",
        relevance: "low",
      }));
      roleEntry = writer.write(makeEntry({
        scope: "role",
        title: "Role memory",
        relevance: "low",
      }));
    } finally {
      writer.close();
    }

    const raw = createDatabaseSync(memoryDbPath(dir));
    try {
      raw.run("UPDATE memories SET accessed_at = ?, access_count = 0 WHERE id = ?", recentIso, fresh);
      raw.run("UPDATE memories SET accessed_at = ?, access_count = 3 WHERE id = ?", oldIso, touched);
      raw.run("UPDATE memories SET accessed_at = ?, access_count = 0 WHERE id = ?", cutoffIso, boundary);
    } finally {
      raw.close();
    }

    const store = MemoryStore.open(dir);
    try {
      const preview = store.cleanupStaleMemories({ cutoffIso, minRelevance: "low", dryRun: true });
      expect(preview.deleted).toBe(0);
      expect(preview.candidates.map((entry) => entry.id).sort()).toEqual([staleHigh, staleLow].sort());
      expect(store.read(staleLow, "")).not.toBeNull();
      expect(store.read(staleHigh, "test-role")).not.toBeNull();

      const highOnly = store.cleanupStaleMemories({ cutoffIso, minRelevance: "high", dryRun: true });
      expect(highOnly.candidates.map((entry) => entry.id)).toEqual([staleHigh]);
      expect(highOnly.candidates[0]).toMatchObject({
        id: staleHigh,
        title: "Stale high",
        relevance: "high",
        accessed_at: null,
      });

      const deletedHigh = store.cleanupStaleMemories({ cutoffIso, minRelevance: "high" });
      expect(deletedHigh.deleted).toBe(1);
      expect(store.read(staleHigh, "test-role")).toBeNull();
      expect(store.read(staleLow, "")).not.toBeNull();

      const deletedLow = store.cleanupStaleMemories({ cutoffIso, minRelevance: "low" });
      expect(deletedLow.candidates.map((entry) => entry.id)).toEqual([staleLow]);
      expect(deletedLow.deleted).toBe(1);
      expect(store.read(staleLow, "")).toBeNull();
      expect(store.read(fresh, "")).not.toBeNull();
      expect(store.read(touched, "")).not.toBeNull();
      expect(store.read(boundary, "")).not.toBeNull();
      expect(store.read(roleEntry)).not.toBeNull();
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects an unknown minimum relevance without deleting anything", () => {
    const dir = makeTempDir();
    const store = MemoryStore.open(dir);
    try {
      const id = store.write(makeEntry({
        scope: "workspace",
        role_id: "shared",
        title: "Keep me",
        relevance: "low",
      }));
      let caught: unknown;
      try {
        store.cleanupStaleMemories({
          cutoffIso: new Date(Date.now() + 86_400_000).toISOString(),
          minRelevance: "urgent",
        });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(MemoryStoreError);
      expect((caught as MemoryStoreError).code).toBe("invalid-argument");
      expect(store.read(id, "")).not.toBeNull();
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "reads from a read-only checkout without attempting schema or WAL writes",
    async () => {
      const dir = makeTempDir();
      const dbPath = memoryDbPath(dir);
      const dbDir = dirname(dbPath);
      let changedFile = false;
      let changedDir = false;
      try {
        const writer = await MemoryStore.create(dir);
        let id: string;
        try {
          id = writer.write(makeEntry({
            scope: "workspace",
            role_id: "shared",
            title: "Readonly contract",
            content: "Preserve on read",
          }));
        } finally {
          writer.close();
        }

        chmodSync(dbPath, 0o444);
        changedFile = true;
        chmodSync(dbDir, 0o555);
        changedDir = true;

        const reader = MemoryStore.open(dir);
        try {
          expect(reader.list({ roleId: "" }).map(row => row.id)).toContain(id);
          expect(reader.read(id, "")?.content).toBe("Preserve on read");
          expect(reader.search({ query: "Readonly", roleId: "" }).map(row => row.id)).toContain(id);
          reader.touch(id, "");
          expect(reader.read(id, "")?.access_count).toBe(0);

          let caught: unknown;
          try {
            reader.write(makeEntry({ scope: "workspace", role_id: "shared", title: "Nope" }));
          } catch (error) {
            caught = error;
          }
          expect(caught).toBeInstanceOf(MemoryStoreError);
          expect((caught as MemoryStoreError).code).toBe("readonly");
        } finally {
          reader.close();
        }
      } finally {
        if (changedDir) chmodSync(dbDir, 0o700);
        if (changedFile) chmodSync(dbPath, 0o644);
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});

describe("MemoryStore administrative writes", () => {
  it("refuses to change immutable scope or role identity during update", () => {
    const dir = makeTempDir();
    const store = MemoryStore.open(dir);
    try {
      const id = store.write(makeEntry({
        scope: "workspace_role",
        role_id: "reviewer",
        title: "Immutable identity",
      }));
      const before = store.read(id);
      expect(store.update(id, { scope: "workspace" })).toBe(false);
      expect(store.update(id, { role_id: "other-role" })).toBe(false);
      expect(store.update(id, { scope: "role", role_id: "other-role", title: "Changed" })).toBe(false);
      expect(store.read(id)).toEqual(before);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("restores full exported metadata on import and rejects duplicates and invalid identities", () => {
    const dir = makeTempDir();
    const store = MemoryStore.open(dir);
    const entry: MemoryEntry = {
      id: "imported-entry",
      scope: "workspace_role",
      role_id: "reviewer",
      category: "decision",
      title: "Imported title",
      content: "Imported searchable body",
      tags: ["alpha", "beta"],
      relevance: "high",
      created_at: "2024-01-01T00:00:00.000Z",
      updated_at: "2024-02-01T00:00:00.000Z",
      accessed_at: "2024-03-01T00:00:00.000Z",
      access_count: 7,
      session_id: "sess-imported",
      source_sessions: ["src-1", "src-2"],
    };
    try {
      store.importEntry(entry);
      expect(store.read(entry.id)).toEqual(entry);
      expect(store.search({ query: "Imported" }).map((item) => item.id)).toContain(entry.id);

      let duplicate: unknown;
      try {
        store.importEntry({ ...entry, title: "Different title", content: "Different content" });
      } catch (error) {
        duplicate = error;
      }
      expect(duplicate).toBeInstanceOf(MemoryStoreError);
      expect((duplicate as MemoryStoreError).code).toBe("invalid-argument");
      expect(store.read(entry.id)).toEqual(entry);

      expect(() => store.importEntry({ ...entry, id: "bad-scope", scope: "global" })).toThrow("Unknown memory scope");
      expect(() => store.importEntry({ ...entry, id: "" })).toThrow("requires a non-empty id");
      expect(store.list().map((item) => item.id)).toEqual([entry.id]);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("normalizes imported offset timestamps to canonical UTC and orders by instant", () => {
    const dir = makeTempDir();
    const store = MemoryStore.open(dir);
    const earlier: MemoryEntry = {
      id: "import-earlier",
      scope: "workspace",
      role_id: "shared",
      category: "note",
      title: "Earlier instant",
      content: "Earlier content",
      tags: [],
      relevance: "medium",
      created_at: "2026-03-05T01:00:00+02:00",
      updated_at: "2026-03-05T01:00:00+02:00",
      accessed_at: "2026-03-05T13:00:00+14:00",
      access_count: 0,
      session_id: null,
      source_sessions: [],
    };
    const later: MemoryEntry = {
      ...earlier,
      id: "import-later",
      title: "Later instant",
      content: "Later content",
      created_at: "2026-03-05T00:30:00Z",
      updated_at: "2026-03-05T00:30:00Z",
      accessed_at: "2026-03-05T00:30:00Z",
    };
    try {
      store.importEntry(earlier);
      store.importEntry(later);

      expect(store.read(earlier.id)).toEqual({
        ...earlier,
        created_at: "2026-03-04T23:00:00.000Z",
        updated_at: "2026-03-04T23:00:00.000Z",
        accessed_at: "2026-03-04T23:00:00.000Z",
      });
      expect(store.read(later.id)).toEqual({
        ...later,
        created_at: "2026-03-05T00:30:00.000Z",
        updated_at: "2026-03-05T00:30:00.000Z",
        accessed_at: "2026-03-05T00:30:00.000Z",
      });
      expect(store.list().map((item) => item.id)).toEqual([later.id, earlier.id]);
      expect(store.list({ sort: "accessed" }).map((item) => item.id)).toEqual([later.id, earlier.id]);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
