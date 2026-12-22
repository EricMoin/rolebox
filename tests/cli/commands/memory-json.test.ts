import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { MemoryStore } from "../../../src/memory/store.ts";
import { createDatabaseSync } from "../../../src/memory/db-driver.ts";
import { memoryDbPath } from "../../../src/utils/state-paths.ts";
import { isolatedCliEnv, runRoleboxCli, runRoleboxCliWithStdinTty } from "../../helpers/cli-process.ts";

// ── Per-suite setup ───────────────────────────────────────────────────────

const OLD_ISO = new Date(Date.now() - 200 * 86_400_000).toISOString();
const RECENT_ISO = new Date(Date.now() - 86_400_000).toISOString();
const REDACTED_TITLE = "Hostile\u001b[31m Title https://***@example.com/title";
const REDACTED_CONTENT = "matchme jsonsearch \u001b[2J https://***@example.com/content";
const REDACTED_CATEGORY = "cat https://***@example.com/category";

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
const SUMMARY_KEYS = [
  "category",
  "id",
  "relevance",
  "role_id",
  "scope",
  "source_sessions",
  "title",
  "updated_at",
];
const CANDIDATE_KEYS = ["accessed_at", "category", "id", "relevance", "title"];

let tmpDir: string;
let env: NodeJS.ProcessEnv;

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), "memory-json-"));
  mkdirSync(join(tmpDir, ".rolebox"), { recursive: true });
  env = isolatedCliEnv(tmpDir, { ROLEBOX_ROLE_MEMORY_DIR: join(tmpDir, "role-memory") });
});

afterEach(() => {
  rmSync(tmpDir, { recursive: true, force: true });
});

function runMemory(args: string[]) {
  return runRoleboxCli(["memory", ...args], { cwd: tmpDir, env });
}

async function seed(): Promise<{ hostileId: string; freshId: string }> {
  const store = await MemoryStore.create(tmpDir);
  let hostileId: string;
  let freshId: string;
  try {
    hostileId = store.write({
      scope: "workspace",
      role_id: "shared",
      category: "cat https://EXAMPLE_USER:EXAMPLE_SECRET@example.com/category",
      title: "Hostile\u001b[31m Title https://EXAMPLE_USER:EXAMPLE_SECRET@example.com/title",
      content: "matchme jsonsearch \u001b[2J https://EXAMPLE_USER:EXAMPLE_SECRET@example.com/content",
      relevance: "low",
      tags: ["https://EXAMPLE_USER:EXAMPLE_SECRET@example.com/tag", "tag\u001b"],
      session_id: "sess\u001b",
      source_sessions: ["src\u001b"],
    });
    freshId = store.write({
      scope: "workspace",
      role_id: "shared",
      category: "note",
      title: "Fresh Entry",
      content: "fresh content",
      relevance: "medium",
      tags: [],
      session_id: null,
      source_sessions: [],
    });
  } finally {
    store.close();
  }
  const db = createDatabaseSync(memoryDbPath(tmpDir));
  try {
    db.run(
      "UPDATE memories SET accessed_at = ?, access_count = 0 WHERE id = ?",
      OLD_ISO,
      hostileId,
    );
    db.run(
      "UPDATE memories SET accessed_at = ?, access_count = 0 WHERE id = ?",
      RECENT_ISO,
      freshId,
    );
  } finally {
    db.close();
  }
  return { hostileId, freshId };
}

function expectNoCredentialLeak(text: string): void {
  expect(text).not.toContain("EXAMPLE_USER");
  expect(text).not.toContain("EXAMPLE_SECRET");
  expect(text).not.toContain("\u001b");
}

// ── Tests ─────────────────────────────────────────────────────────────────

describe("memory --json on every existing subcommand", () => {
  it("list --json emits a valid redacted summary array with a stable shape", async () => {
    const { hostileId } = await seed();
    const result = runMemory(["list", "--json"]);
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stderr).toBe("");
    expectNoCredentialLeak(result.rawStdout);

    const entries = JSON.parse(result.stdout) as Array<Record<string, unknown>>;
    expect(entries).toHaveLength(2);
    for (const entry of entries) {
      expect(Object.keys(entry).sort()).toEqual(SUMMARY_KEYS);
    }
    const hostile = entries.find((entry) => entry.id === hostileId)!;
    expect(hostile).toMatchObject({
      title: REDACTED_TITLE,
      category: REDACTED_CATEGORY,
      scope: "workspace",
      role_id: "shared",
      relevance: "low",
      source_sessions: ["src\u001b"],
    });
    expect(hostile).not.toHaveProperty("content");
  });

  it("show --json emits the full redacted entry and keeps missing-ID failures", async () => {
    const { hostileId } = await seed();
    const result = runMemory(["show", hostileId, "--json"]);
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stderr).toBe("");
    expectNoCredentialLeak(result.rawStdout);

    const entry = JSON.parse(result.stdout) as Record<string, unknown>;
    expect(Object.keys(entry).sort()).toEqual(ENTRY_KEYS);
    expect(entry).toMatchObject({
      id: hostileId,
      title: REDACTED_TITLE,
      content: REDACTED_CONTENT,
      category: REDACTED_CATEGORY,
      tags: ["https://***@example.com/tag", "tag\u001b"],
      session_id: "sess\u001b",
      source_sessions: ["src\u001b"],
      accessed_at: OLD_ISO,
      access_count: 0,
    });

    const missing = runMemory(["show", "ghost", "--json"]);
    expect(missing.exitCode).toBe(1);
    expect(missing.stdout).toBe("");
    expect(missing.stderr).toContain("Memory not found: ghost");
  });

  it("search --json emits full redacted matches and an empty array for no results", async () => {
    const { hostileId } = await seed();
    const found = runMemory(["search", "matchme", "--json"]);
    expect(found.exitCode, found.stderr).toBe(0);
    expect(found.stderr).toBe("");
    expectNoCredentialLeak(found.rawStdout);

    const entries = JSON.parse(found.stdout) as Array<Record<string, unknown>>;
    expect(entries).toHaveLength(1);
    expect(Object.keys(entries[0]!).sort()).toEqual(ENTRY_KEYS);
    expect(entries[0]).toMatchObject({
      id: hostileId,
      title: REDACTED_TITLE,
      content: REDACTED_CONTENT,
      category: REDACTED_CATEGORY,
    });

    const none = runMemory(["search", "nonexistent-term-xyz", "--json"]);
    expect(none.exitCode, none.stderr).toBe(0);
    expect(none.stdout).toBe("[]\n");
    expect(none.stderr).toBe("");
    expect(none.stdout).not.toContain("No results");
  });

  it("stats --json emits totals with redacted keys", async () => {
    await seed();
    const result = runMemory(["stats", "--json"]);
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stderr).toBe("");
    expectNoCredentialLeak(result.rawStdout);

    const stats = JSON.parse(result.stdout) as Record<string, unknown>;
    expect(Object.keys(stats).sort()).toEqual(["byCategory", "byRelevance", "byScope", "total"]);
    expect(stats).toMatchObject({
      total: 2,
      byScope: { workspace: 2 },
      byRelevance: { low: 1, medium: 1 },
      byCategory: { [REDACTED_CATEGORY]: 1, note: 1 },
    });
  });

  it("clean --json previews by default and reports deletion with the stable shape", async () => {
    const { hostileId, freshId } = await seed();

    const preview = runMemory(["clean", "--json"]);
    expect(preview.exitCode, preview.stderr).toBe(0);
    expect(preview.stderr).toBe("");
    expectNoCredentialLeak(preview.rawStdout);
    const previewJson = JSON.parse(preview.stdout) as {
      dryRun: boolean;
      deleted: number;
      candidates: Array<Record<string, unknown>>;
      cutoff: string;
      minRelevance: string;
    };
    expect(Object.keys(previewJson).sort()).toEqual([
      "candidates",
      "cutoff",
      "deleted",
      "dryRun",
      "minRelevance",
    ]);
    expect(previewJson).toMatchObject({ dryRun: true, deleted: 0, minRelevance: "low" });
    expect(Number.isFinite(Date.parse(previewJson.cutoff))).toBe(true);
    expect(previewJson.candidates).toHaveLength(1);
    expect(Object.keys(previewJson.candidates[0]!).sort()).toEqual(CANDIDATE_KEYS);
    expect(previewJson.candidates[0]).toMatchObject({
      id: hostileId,
      title: REDACTED_TITLE,
      category: REDACTED_CATEGORY,
      accessed_at: OLD_ISO,
    });

    const storeBefore = await MemoryStore.create(tmpDir);
    try {
      expect(storeBefore.read(hostileId)).not.toBeNull();
    } finally {
      storeBefore.close();
    }

    const cleaned = runMemory(["clean", "--yes", "--json"]);
    expect(cleaned.exitCode, cleaned.stderr).toBe(0);
    expectNoCredentialLeak(cleaned.rawStdout);
    const cleanedJson = JSON.parse(cleaned.stdout) as {
      dryRun: boolean;
      deleted: number;
      candidates: Array<Record<string, unknown>>;
    };
    expect(cleanedJson).toMatchObject({ dryRun: false, deleted: 1 });
    expect(cleanedJson.candidates).toHaveLength(1);
    expect(cleanedJson.candidates[0]).toMatchObject({
      id: hostileId,
      title: REDACTED_TITLE,
    });

    const storeAfter = await MemoryStore.create(tmpDir);
    try {
      expect(storeAfter.read(hostileId)).toBeNull();
      expect(storeAfter.read(freshId)).not.toBeNull();
    } finally {
      storeAfter.close();
    }
  });

  it("delete --json requires --yes, deletes with --yes, and keeps missing-ID failures", async () => {
    const { freshId } = await seed();

    const guarded = runMemory(["delete", freshId, "--json"]);
    expect(guarded.exitCode).toBe(1);
    expect(guarded.stdout).toBe("");
    expect(guarded.stderr).toContain("memory delete --json");
    expect(guarded.stderr).toContain("--yes");

    const ttyGuarded = await runRoleboxCliWithStdinTty(["memory", "delete", freshId, "--json"], {
      cwd: tmpDir,
      env,
      input: "y\n",
    });
    expect(ttyGuarded.exitCode).toBe(1);
    expect(ttyGuarded.stdout).toBe("");
    expect(ttyGuarded.stderr).toContain("memory delete --json");
    expect(ttyGuarded.stderr).toContain("--yes");

    const storeBefore = await MemoryStore.create(tmpDir);
    try {
      expect(storeBefore.read(freshId)).not.toBeNull();
    } finally {
      storeBefore.close();
    }

    const deleted = runMemory(["delete", freshId, "--yes", "--json"]);
    expect(deleted.exitCode, deleted.stderr).toBe(0);
    expect(deleted.stderr).toBe("");
    expect(JSON.parse(deleted.stdout)).toEqual({ status: "deleted", id: freshId });

    const storeAfter = await MemoryStore.create(tmpDir);
    try {
      expect(storeAfter.read(freshId)).toBeNull();
    } finally {
      storeAfter.close();
    }

    const missing = runMemory(["delete", freshId, "--yes", "--json"]);
    expect(missing.exitCode).toBe(1);
    expect(missing.stdout).toBe("");
    expect(missing.stderr).toContain(`Memory not found: ${freshId}`);
  });

  it("delete --json redacts a credential-shaped entry id", async () => {
    const hostileId = "https://EXAMPLE_USER:EXAMPLE_SECRET@example.com/id";
    const store = await MemoryStore.create(tmpDir);
    try {
      store.importEntry({
        id: hostileId,
        scope: "workspace",
        role_id: "shared",
        category: "note",
        title: "Credential id entry",
        content: "body",
        tags: [],
        relevance: "medium",
        created_at: "2026-01-01T00:00:00.000Z",
        updated_at: "2026-01-01T00:00:00.000Z",
        accessed_at: null,
        access_count: 0,
        session_id: null,
        source_sessions: [],
      });
    } finally {
      store.close();
    }

    const result = runMemory(["delete", hostileId, "--yes", "--json"]);
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.rawStdout).not.toContain("EXAMPLE_USER");
    expect(result.rawStdout).not.toContain("EXAMPLE_SECRET");
    expect(JSON.parse(result.stdout)).toEqual({
      status: "deleted",
      id: "https://***@example.com/id",
    });
  });
});
