import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { MemoryStore } from "../../../src/memory/store.ts";
import { spawnProcess } from "../../../scripts/node-process.ts";
import { isolatedCliEnv, runRoleboxCli } from "../../helpers/cli-process.ts";

const CLI_ENTRY = fileURLToPath(new URL("../../../src/cli/main.ts", import.meta.url));

// ── Per-suite setup ───────────────────────────────────────────────────────

let tmpDir: string;
let env: NodeJS.ProcessEnv;
let roleMemoryDir: string;

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), "memory-import-"));
  mkdirSync(join(tmpDir, ".rolebox"), { recursive: true });
  roleMemoryDir = join(tmpDir, "role-memory");
  env = isolatedCliEnv(tmpDir, { ROLEBOX_ROLE_MEMORY_DIR: roleMemoryDir });
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(tmpDir, { recursive: true, force: true });
});

// ── Helpers ───────────────────────────────────────────────────────────────

function runMemory(args: string[], overrides: { cwd?: string; env?: NodeJS.ProcessEnv } = {}) {
  return runRoleboxCli(["memory", ...args], {
    cwd: overrides.cwd ?? tmpDir,
    env: overrides.env ?? env,
  });
}

async function runMemoryWithInput(args: string[], input: string) {
  const child = spawnProcess([process.execPath, CLI_ENTRY, "memory", ...args], {
    cwd: tmpDir,
    env,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  child.stdin.write(input);
  child.stdin.end();
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { exitCode, stdout, stderr };
}

function writeJsonFile(name: string, value: unknown): string {
  const path = join(tmpDir, name);
  writeFileSync(path, JSON.stringify(value), "utf8");
  return path;
}

function exportedEntry(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "entry-1",
    scope: "workspace",
    role_id: "shared",
    category: "note",
    title: "Imported entry",
    content: "Imported content",
    tags: ["a", "b"],
    relevance: "medium",
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-02T00:00:00.000Z",
    accessed_at: null,
    access_count: 0,
    session_id: "sess-1",
    source_sessions: ["s1", "s2"],
    ...overrides,
  };
}

function isoWithOffset(epochMs: number, offsetHours: number): string {
  const local = new Date(epochMs + offsetHours * 3_600_000).toISOString();
  const sign = offsetHours < 0 ? "-" : "+";
  const hours = String(Math.abs(offsetHours)).padStart(2, "0");
  return `${local.slice(0, -1)}${sign}${hours}:00`;
}

// ── Tests ─────────────────────────────────────────────────────────────────

describe("memory import", () => {
  it("round-trips export JSON across all scopes preserving identity, timestamps, access metadata and provenance", async () => {
    const sourceDir = join(tmpDir, "source");
    const targetDir = join(tmpDir, "target");
    const sourceRoleDir = join(tmpDir, "source-roles");
    const targetRoleDir = join(tmpDir, "target-roles");
    mkdirSync(join(sourceDir, ".rolebox"), { recursive: true });
    mkdirSync(join(targetDir, ".rolebox"), { recursive: true });

    const projectStore = await MemoryStore.create(sourceDir);
    try {
      const workspaceId = projectStore.write({
        scope: "workspace",
        role_id: "shared",
        category: "decision",
        title: "Workspace memory",
        content: "Workspace content",
        relevance: "high",
        tags: ["team", "work"],
        session_id: "sess-ws",
        source_sessions: ["src-1", "src-2"],
      });
      projectStore.write({
        scope: "workspace_role",
        role_id: "reviewer",
        category: "lesson",
        title: "Workspace role memory",
        content: "Role content",
        relevance: "medium",
        tags: ["review"],
        session_id: null,
        source_sessions: ["src-3"],
      });
      projectStore.touch(workspaceId);
    } finally {
      projectStore.close();
    }

    vi.stubEnv("ROLEBOX_ROLE_MEMORY_DIR", sourceRoleDir);
    const roleStore = await MemoryStore.create(sourceDir);
    try {
      const roleId = roleStore.write({
        scope: "role",
        role_id: "reviewer",
        category: "preference",
        title: "Global memory",
        content: "Global content",
        relevance: "low",
        tags: [],
        session_id: "sess-global",
        source_sessions: ["src-4"],
      });
      roleStore.touch(roleId);
    } finally {
      roleStore.close();
    }
    vi.unstubAllEnvs();

    const sourceEnv = isolatedCliEnv(sourceDir, { ROLEBOX_ROLE_MEMORY_DIR: sourceRoleDir });
    const targetEnv = isolatedCliEnv(targetDir, { ROLEBOX_ROLE_MEMORY_DIR: targetRoleDir });
    const exportPath = join(tmpDir, "memory-export.json");
    const exported = runMemory(
      ["export", "--scope", "both", "--format", "json", "--output", exportPath],
      { cwd: sourceDir, env: sourceEnv },
    );
    expect(exported.exitCode, exported.stderr).toBe(0);
    const expected = JSON.parse(readFileSync(exportPath, "utf8")) as Array<Record<string, unknown>>;
    expect(expected).toHaveLength(3);
    expect(expected.find((entry) => entry.scope === "workspace")?.access_count).toBe(1);
    expect(expected.find((entry) => entry.scope === "workspace")?.accessed_at).not.toBeNull();
    expect(expected.find((entry) => entry.scope === "role")?.role_id).toBe("reviewer");

    const imported = runMemory(["import", exportPath, "--json"], { cwd: targetDir, env: targetEnv });
    expect(imported.exitCode, imported.stderr).toBe(0);
    expect(imported.stderr).toBe("");
    expect(JSON.parse(imported.stdout)).toEqual({
      imported: 3,
      skipped: 0,
      failed: 0,
      errors: [],
    });

    const targetExport = runMemory(["export", "--scope", "both", "--json"], {
      cwd: targetDir,
      env: targetEnv,
    });
    expect(targetExport.exitCode, targetExport.stderr).toBe(0);
    expect(JSON.parse(targetExport.stdout)).toEqual(expected);
    expect(existsSync(join(targetDir, ".rolebox", "memory.db"))).toBe(true);
    expect(existsSync(join(targetRoleDir, "memory.db"))).toBe(true);

    const repeated = runMemory(["import", exportPath, "--json"], { cwd: targetDir, env: targetEnv });
    expect(repeated.exitCode, repeated.stderr).toBe(0);
    expect(JSON.parse(repeated.stdout)).toEqual({
      imported: 0,
      skipped: 3,
      failed: 0,
      errors: [],
    });
  });

  it("reads export JSON from stdin when the file argument is -", async () => {
    const entry = exportedEntry({ id: "stdin-entry", title: "Stdin entry" });
    const result = await runMemoryWithInput(["import", "-", "--json"], JSON.stringify([entry]));
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stderr).toBe("");
    expect(JSON.parse(result.stdout)).toEqual({
      imported: 1,
      skipped: 0,
      failed: 0,
      errors: [],
    });

    const shown = runMemory(["show", "stdin-entry", "--json"]);
    expect(shown.exitCode, shown.stderr).toBe(0);
    expect(JSON.parse(shown.stdout)).toEqual(entry);
  });

  it("skips identical content ignoring access metadata, reports conflicts, and imports new entries", async () => {
    const store = await MemoryStore.create(tmpDir);
    let sameId: string;
    let conflictId: string;
    try {
      sameId = store.write({
        scope: "workspace",
        role_id: "shared",
        category: "note",
        title: "Same content",
        content: "Same body",
        relevance: "high",
        tags: ["x", "y"],
        session_id: "sess-same",
        source_sessions: ["s1"],
      });
      store.touch(sameId);
      conflictId = store.write({
        scope: "workspace",
        role_id: "shared",
        category: "note",
        title: "Original title",
        content: "Existing body",
        relevance: "medium",
        tags: [],
        session_id: null,
        source_sessions: [],
      });
      store.update(conflictId, { title: "Changed title" });
    } finally {
      store.close();
    }

    const same = exportedEntry({
      id: sameId,
      title: "Same content",
      content: "Same body",
      relevance: "high",
      tags: ["x", "y"],
      session_id: "sess-same",
      source_sessions: ["s1"],
      created_at: "2020-01-01T00:00:00.000Z",
      updated_at: "2020-01-02T00:00:00.000Z",
      accessed_at: null,
      access_count: 0,
    });
    const conflict = exportedEntry({
      id: conflictId,
      title: "Original title",
      content: "Existing body",
      relevance: "medium",
      tags: [],
      session_id: null,
      source_sessions: [],
    });
    const fresh = exportedEntry({
      id: "new-entry",
      title: "New entry",
      content: "New body",
    });
    const input = writeJsonFile("mixed.json", [same, conflict, fresh]);

    const result = runMemory(["import", input, "--json"]);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toBe("");
    expect(result.rawStdout).not.toMatch(/\n\s+at /);
    const parsed = JSON.parse(result.stdout) as {
      imported: number;
      skipped: number;
      failed: number;
      errors: Array<{ index: number; id?: string; error: string }>;
    };
    expect(parsed.imported).toBe(1);
    expect(parsed.skipped).toBe(1);
    expect(parsed.failed).toBe(1);
    expect(parsed.errors).toHaveLength(1);
    expect(parsed.errors[0]).toMatchObject({ index: 1, id: conflictId });
    expect(parsed.errors[0]!.error).toMatch(/conflict|already exists/i);

    const verify = await MemoryStore.create(tmpDir);
    try {
      const keptSame = verify.read(sameId);
      expect(keptSame).toMatchObject({
        title: "Same content",
        content: "Same body",
        tags: ["x", "y"],
        source_sessions: ["s1"],
        access_count: 1,
      });
      expect(keptSame?.accessed_at).not.toBeNull();
      expect(keptSame?.created_at).not.toBe("2020-01-01T00:00:00.000Z");
      expect(verify.read(conflictId)?.title).toBe("Changed title");
      expect(verify.read("new-entry")).toEqual(fresh);
    } finally {
      verify.close();
    }
  });

  it("accepts ISO timestamps with a timezone and rejects parseable non-ISO or impossible dates", () => {
    const valid = exportedEntry({
      id: "iso-valid",
      created_at: "2026-03-04T05:06:07.890Z",
      updated_at: "2026-03-05T06:07:08.901Z",
      accessed_at: null,
    });
    const validOffset = exportedEntry({
      id: "iso-offset",
      created_at: "2026-03-04T05:06:07.890+02:00",
      updated_at: "2026-03-05T06:07:08.901-05:30",
      accessed_at: "2026-03-06T00:00:00Z",
    });
    const invalidCases = [
      {
        id: "bare-year-created",
        value: exportedEntry({
          id: "bare-year-created",
          created_at: "2026",
          updated_at: "2026-03-05T06:07:08.901Z",
        }),
        error: "created_at must be an ISO timestamp string",
      },
      {
        id: "localized-updated",
        value: exportedEntry({
          id: "localized-updated",
          updated_at: "Jan 1 2026",
        }),
        error: "updated_at must be an ISO timestamp string",
      },
      {
        id: "impossible-calendar-updated",
        value: exportedEntry({
          id: "impossible-calendar-updated",
          updated_at: "2026-02-30T00:00:00.000Z",
        }),
        error: "updated_at must be an ISO timestamp string",
      },
      {
        id: "bare-year-accessed",
        value: exportedEntry({
          id: "bare-year-accessed",
          accessed_at: "2026",
        }),
        error: "accessed_at must be an ISO timestamp string or null",
      },
    ];
    const input = writeJsonFile(
      "timestamps.json",
      [valid, validOffset, ...invalidCases.map((item) => item.value)],
    );

    const result = runMemory(["import", input, "--json"]);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toBe("");
    const parsed = JSON.parse(result.stdout) as {
      imported: number;
      skipped: number;
      failed: number;
      errors: Array<{ index: number; id?: string; error: string }>;
    };
    expect(parsed.imported).toBe(2);
    expect(parsed.skipped).toBe(0);
    expect(parsed.failed).toBe(invalidCases.length);
    expect(parsed.errors).toEqual(
      invalidCases.map((item, offset) => ({
        index: offset + 2,
        id: item.id,
        error: expect.stringContaining(item.error),
      })),
    );

    const exported = runMemory(["export", "--scope", "both", "--json"]);
    expect(exported.exitCode, exported.stderr).toBe(0);
    const exportedEntries = JSON.parse(exported.stdout) as Array<Record<string, unknown>>;
    expect(exportedEntries.map((entry) => entry.id).sort()).toEqual(["iso-offset", "iso-valid"]);
    expect(exportedEntries.find((entry) => entry.id === "iso-valid")).toEqual(valid);
    const offsetEntry = exportedEntries.find((entry) => entry.id === "iso-offset")!;
    expect(offsetEntry).toEqual({
      ...validOffset,
      created_at: "2026-03-04T03:06:07.890Z",
      updated_at: "2026-03-05T11:37:08.901Z",
      accessed_at: "2026-03-06T00:00:00.000Z",
    });
  });

  it("orders imported timezone-offset timestamps by instant in memory list and export", () => {
    const earlier = exportedEntry({
      id: "earlier-instant",
      title: "Earlier instant",
      created_at: "2026-03-05T01:00:00+02:00",
      updated_at: "2026-03-05T01:00:00+02:00",
      accessed_at: "2026-03-05T13:00:00+14:00",
    });
    const later = exportedEntry({
      id: "later-instant",
      title: "Later instant",
      created_at: "2026-03-05T00:30:00Z",
      updated_at: "2026-03-05T00:30:00Z",
      accessed_at: "2026-03-05T00:30:00Z",
    });
    const input = writeJsonFile("offset-ordering.json", [earlier, later]);

    const imported = runMemory(["import", input, "--json"]);
    expect(imported.exitCode, imported.stderr).toBe(0);
    expect(JSON.parse(imported.stdout)).toEqual({
      imported: 2,
      skipped: 0,
      failed: 0,
      errors: [],
    });

    const expectedOrder = ["later-instant", "earlier-instant"];
    for (const args of [
      ["list", "--json"],
      ["list", "--sort", "accessed", "--json"],
      ["export", "--json"],
    ]) {
      const result = runMemory(args);
      expect(result.exitCode, result.stderr).toBe(0);
      expect(result.stderr).toBe("");
      expect((JSON.parse(result.stdout) as Array<{ id: string }>).map((entry) => entry.id)).toEqual(expectedOrder);
    }

    const exported = runMemory(["export", "--json"]);
    expect(exported.exitCode, exported.stderr).toBe(0);
    expect(
      (JSON.parse(exported.stdout) as Array<Record<string, unknown>>).map(
        ({ id, updated_at, accessed_at }) => ({ id, updated_at, accessed_at }),
      ),
    ).toEqual([
      {
        id: "later-instant",
        updated_at: "2026-03-05T00:30:00.000Z",
        accessed_at: "2026-03-05T00:30:00.000Z",
      },
      {
        id: "earlier-instant",
        updated_at: "2026-03-04T23:00:00.000Z",
        accessed_at: "2026-03-04T23:00:00.000Z",
      },
    ]);

    const markdown = runMemory(["export"]);
    expect(markdown.exitCode, markdown.stderr).toBe(0);
    expect(markdown.stderr).toBe("");
    expect(markdown.stdout.split("\n").filter((line) => line.startsWith("## "))).toEqual([
      "## Later instant",
      "## Earlier instant",
    ]);
  });

  it("classifies imported offset accessed_at timestamps by instant during memory clean", async () => {
    const cutoffApprox = Date.now() - 86_400_000;
    const freshInstant = cutoffApprox + 6 * 3_600_000;
    const staleInstant = cutoffApprox - 6 * 3_600_000;
    const fresh = exportedEntry({
      id: "fresh-negative-offset",
      title: "Fresh negative offset",
      created_at: new Date(freshInstant).toISOString(),
      updated_at: new Date(freshInstant).toISOString(),
      accessed_at: isoWithOffset(freshInstant, -12),
      access_count: 0,
    });
    const stale = exportedEntry({
      id: "stale-positive-offset",
      title: "Stale positive offset",
      created_at: new Date(staleInstant).toISOString(),
      updated_at: new Date(staleInstant).toISOString(),
      accessed_at: isoWithOffset(staleInstant, 14),
      access_count: 0,
    });
    const input = writeJsonFile("offset-clean.json", [fresh, stale]);

    const imported = runMemory(["import", input, "--json"]);
    expect(imported.exitCode, imported.stderr).toBe(0);
    expect(JSON.parse(imported.stdout)).toEqual({
      imported: 2,
      skipped: 0,
      failed: 0,
      errors: [],
    });

    const cleaned = runMemory(["clean", "--max-age-days", "1", "--yes", "--json"]);
    expect(cleaned.exitCode, cleaned.stderr).toBe(0);
    expect(cleaned.stderr).toBe("");
    const parsed = JSON.parse(cleaned.stdout) as {
      dryRun: boolean;
      deleted: number;
      candidates: Array<{ id: string; accessed_at: string | null }>;
      cutoff: string;
      minRelevance: string;
    };
    expect(parsed).toMatchObject({ dryRun: false, deleted: 1, minRelevance: "low" });
    expect(Number.isFinite(Date.parse(parsed.cutoff))).toBe(true);
    expect(parsed.candidates.map((candidate) => candidate.id)).toEqual(["stale-positive-offset"]);
    expect(parsed.candidates[0]!.accessed_at).toBe(new Date(staleInstant).toISOString());

    const verify = await MemoryStore.create(tmpDir);
    try {
      const freshEntry = verify.read("fresh-negative-offset");
      expect(freshEntry).not.toBeNull();
      expect(freshEntry?.accessed_at).toBe(new Date(freshInstant).toISOString());
      expect(verify.read("stale-positive-offset")).toBeNull();
    } finally {
      verify.close();
    }
  });

  it("validates imported entries individually, imports valid neighbors, and reports every failure", () => {
    const baseline = exportedEntry();
    const invalidCases: Array<{ value: unknown; error: string; id?: string }> = [
      { value: "not-an-object", error: "entry must be an object" },
      { value: { ...baseline, id: "" }, error: "id must be a non-empty string" },
      {
        value: { ...baseline, id: "bad-scope", scope: "global" },
        error: "scope must be one of",
        id: "bad-scope",
      },
      {
        value: { ...baseline, id: "bad-role-type", role_id: 5 },
        error: "role_id must be a string",
        id: "bad-role-type",
      },
      {
        value: { ...baseline, id: "bad-role-empty", scope: "workspace_role", role_id: "   " },
        error: "role_id must be non-empty",
        id: "bad-role-empty",
      },
      {
        value: { ...baseline, id: "bad-category", category: "bogus" },
        error: "category must be one of",
        id: "bad-category",
      },
      {
        value: { ...baseline, id: "empty-title", title: "   " },
        error: "Memory title must be a non-empty string",
        id: "empty-title",
      },
      {
        value: { ...baseline, id: "long-title", title: "x".repeat(201) },
        error: "Memory title must be at most 200 characters",
        id: "long-title",
      },
      {
        value: { ...baseline, id: "empty-content", content: "  " },
        error: "Memory content must be a non-empty string",
        id: "empty-content",
      },
      {
        value: { ...baseline, id: "bad-tags", tags: ["ok", 2] },
        error: "tags must be an array of strings",
        id: "bad-tags",
      },
      {
        value: { ...baseline, id: "bad-relevance", relevance: "urgent" },
        error: "relevance must be one of",
        id: "bad-relevance",
      },
      {
        value: { ...baseline, id: "bad-created", created_at: "not-a-date" },
        error: "created_at must be an ISO timestamp string",
        id: "bad-created",
      },
      {
        value: { ...baseline, id: "bad-updated", updated_at: "" },
        error: "updated_at must be an ISO timestamp string",
        id: "bad-updated",
      },
      {
        value: { ...baseline, id: "bad-accessed", accessed_at: "yesterday" },
        error: "accessed_at must be an ISO timestamp string or null",
        id: "bad-accessed",
      },
      {
        value: { ...baseline, id: "bad-count", access_count: -1 },
        error: "access_count must be a non-negative integer",
        id: "bad-count",
      },
      {
        value: { ...baseline, id: "bad-count-float", access_count: 1.5 },
        error: "access_count must be a non-negative integer",
        id: "bad-count-float",
      },
      {
        value: { ...baseline, id: "bad-session", session_id: 42 },
        error: "session_id must be a string or null",
        id: "bad-session",
      },
      {
        value: { ...baseline, id: "bad-sources", source_sessions: "s1" },
        error: "source_sessions must be an array of strings",
        id: "bad-sources",
      },
      {
        value: {
          ...baseline,
          id: "https://EXAMPLE_USER:EXAMPLE_SECRET@example.com/id",
          category: "bogus",
        },
        error: "category must be one of",
        id: "https://EXAMPLE_USER:EXAMPLE_SECRET@example.com/id",
      },
    ];
    const firstValid = exportedEntry({ id: "valid-first", title: "First valid" });
    const lastValid = exportedEntry({ id: "valid-last", title: "Last valid" });
    const input = writeJsonFile("validation.json", [
      firstValid,
      ...invalidCases.map((item) => item.value),
      lastValid,
    ]);

    const result = runMemory(["import", input, "--json"]);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toBe("");
    expect(result.rawStdout).not.toContain("EXAMPLE_USER");
    expect(result.rawStdout).not.toContain("EXAMPLE_SECRET");
    const parsed = JSON.parse(result.stdout) as {
      imported: number;
      skipped: number;
      failed: number;
      errors: Array<{ index: number; id?: string; error: string }>;
    };
    expect(parsed.imported).toBe(2);
    expect(parsed.skipped).toBe(0);
    expect(parsed.failed).toBe(invalidCases.length);
    expect(parsed.errors).toHaveLength(invalidCases.length);
    for (const [offset, item] of invalidCases.entries()) {
      const error = parsed.errors[offset]!;
      expect(error.index, item.error).toBe(offset + 1);
      expect(error.error, item.error).toContain(item.error);
      if (item.id === undefined) {
        expect(error).not.toHaveProperty("id");
      } else {
        const expectedId = item.id.replace(
          "https://EXAMPLE_USER:EXAMPLE_SECRET@example.com/id",
          "https://***@example.com/id",
        );
        expect(error.id, item.error).toBe(expectedId);
      }
    }

    const exported = runMemory(["export", "--scope", "both", "--json"]);
    expect(exported.exitCode, exported.stderr).toBe(0);
    const ids = (JSON.parse(exported.stdout) as Array<{ id: string }>).map((entry) => entry.id).sort();
    expect(ids).toEqual(["valid-first", "valid-last"]);
  });

  it.each([
    {
      name: "an unreadable file",
      setup: (): string => join(tmpDir, "missing.json"),
      error: "Could not read the memory import file",
    },
    {
      name: "invalid JSON",
      setup: (): string => {
        const path = join(tmpDir, "invalid.json");
        writeFileSync(path, "{", "utf8");
        return path;
      },
      error: "Import input is not valid JSON",
    },
    {
      name: "a non-array JSON value",
      setup: (): string => writeJsonFile("object.json", { id: "not-an-array" }),
      error: "Import input must be a JSON array of memory entries",
    },
  ])("rejects $name with exit status 1", ({ setup, error }) => {
    const result = runMemory(["import", setup(), "--json"]);
    expect(result.exitCode).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain(error);
  });

  it("handles an empty array in JSON and human modes without creating a store", () => {
    const input = writeJsonFile("empty.json", []);

    const json = runMemory(["import", input, "--json"]);
    expect(json.exitCode, json.stderr).toBe(0);
    expect(json.stdout.trim()).toBe(
      JSON.stringify({ imported: 0, skipped: 0, failed: 0, errors: [] }, null, 2),
    );
    expect(existsSync(join(tmpDir, ".rolebox", "memory.db"))).toBe(false);

    const human = runMemory(["import", input]);
    expect(human.exitCode, human.stderr).toBe(0);
    expect(human.stdout).toBe("Imported: 0\nSkipped: 0\nFailed: 0\n");
    expect(human.stderr).toBe("");
    expect(existsSync(join(tmpDir, ".rolebox", "memory.db"))).toBe(false);
  });

  it("preserves human count lines and stderr failure diagnostics", () => {
    const valid = exportedEntry({ id: "human-valid", title: "Human valid" });
    const validInput = writeJsonFile("valid.json", [valid]);
    const validResult = runMemory(["import", validInput]);
    expect(validResult.exitCode, validResult.stderr).toBe(0);
    expect(validResult.stdout).toBe("Imported: 1\nSkipped: 0\nFailed: 0\n");
    expect(validResult.stderr).toBe("");

    const invalidInput = writeJsonFile("invalid-entry.json", [
      { ...valid, id: "human-invalid", scope: "global" },
    ]);
    const invalidResult = runMemory(["import", invalidInput]);
    expect(invalidResult.exitCode).toBe(1);
    expect(invalidResult.stdout).toBe("Imported: 0\nSkipped: 0\nFailed: 1\n");
    expect(invalidResult.stderr).toContain("Entry 0 (human-invalid) failed:");
    expect(invalidResult.stderr).toContain("scope must be one of");
  });
});
