import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { MemoryStore } from "../../../src/memory/store.ts";
import { createDatabaseSync, type DatabaseDriver } from "../../../src/memory/db-driver.ts";
import { ensureMemorySchema } from "../../../src/memory/schema.ts";
import { memoryDbPath } from "../../../src/utils/state-paths.ts";
import { isolatedCliEnv, runRoleboxCli } from "../../helpers/cli-process.ts";

// ── Per-suite setup ───────────────────────────────────────────────────────

let tmpDir: string;
let origCwd: typeof process.cwd;
let origExit: typeof process.exit;

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), "memory-export-"));
  mkdirSync(join(tmpDir, ".rolebox"), { recursive: true });
  origCwd = process.cwd;
  process.cwd = (() => tmpDir) as typeof process.cwd;
  origExit = process.exit;
});

afterEach(() => {
  process.cwd = origCwd;
  process.exit = origExit;
  process.exitCode = 0;
  rmSync(tmpDir, { recursive: true, force: true });
});

// ── Helpers ───────────────────────────────────────────────────────────────

async function captureLogs(fn: () => Promise<void> | void): Promise<{ stdout: string[]; stderr: string[] }> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const origLog = console.log;
  const origErr = console.error;
  console.log = (...args: any[]) => { stdout.push(args.join(" ")); };
  console.error = (...args: any[]) => { stderr.push(args.join(" ")); };
  try {
    await fn();
  } finally {
    console.log = origLog;
    console.error = origErr;
  }
  return { stdout, stderr };
}

async function importExport() {
  return await import("../../../src/cli/commands/memory/memory-export.ts");
}

function invoke(cmd: { run?: unknown }, args: Record<string, unknown>): Promise<void> {
  const run = cmd.run as (ctx: Record<string, unknown>) => Promise<void>;
  return run({ rawArgs: [] as string[], args: { _: [] as string[], ...args }, cmd });
}

async function insertEntry(
  overrides: Partial<{
    scope: string;
    role_id: string;
    category: string;
    title: string;
    content: string;
    relevance: string;
    tags: string[];
    session_id: string | null;
    source_sessions: string[];
  }> = {},
): Promise<string> {
  const store = await MemoryStore.create(tmpDir);
  try {
    return store.write({
      scope: "workspace",
      role_id: "test-role",
      category: "note",
      title: "Exported Entry",
      content: "This is the export test content.",
      relevance: "high",
      tags: ["tag-a", "tag-b"],
      session_id: null,
      source_sessions: [],
      ...overrides,
    });
  } finally {
    store.close();
  }
}

// ── Tests ─────────────────────────────────────────────────────────────────

describe("memory export", () => {
  it("exports both project scopes by default and includes global role memories on request", async () => {
    const shared = await insertEntry({ scope: "workspace" });
    const privateProject = await insertEntry({ scope: "workspace_role" });
    const global = await insertEntry({ scope: "role" });
    const { exportCommand } = await importExport();
    for (const [scope, expected] of [[undefined, [shared, privateProject]], ["role", [global]], ["both", [shared, privateProject, global]]] as const) {
      const { stdout } = await captureLogs(() => invoke(exportCommand, { format: "json", scope }));
      const entries: Array<{ id: string }> = JSON.parse(stdout.join("\n"));
      expect(entries.map(entry => entry.id).sort()).toEqual([...expected].sort());
    }
  });

  it("exports markdown to stdout with header and entry structure", async () => {
    await insertEntry({
      title: "My Markdown Entry",
      content: "Markdown body text.",
      tags: ["alpha", "beta"],
    });

    const { exportCommand } = await importExport();
    const { stdout } = await captureLogs(() =>
      invoke(exportCommand, { format: "markdown" }),
    );

    const output = stdout.join("\n");

    // Header
    expect(output).toContain("# Memory Export");

    // Entry rendered as markdown heading
    expect(output).toContain("## My Markdown Entry");

    // Fields
    expect(output).toContain("**ID:**");
    expect(output).toContain("**Scope:** workspace");
    expect(output).toContain("**Role:** test-role");
    expect(output).toContain("**Category:** note");
    expect(output).toContain("**Relevance:** high");
    expect(output).toContain("**Tags:** alpha, beta");

    // Content body
    expect(output).toContain("Markdown body text.");
  });

  it("exports json to stdout as valid JSON array", async () => {
    const entryId = await insertEntry({
      title: "JSON Entry",
      content: "JSON body.",
    });

    const { exportCommand } = await importExport();
    const { stdout } = await captureLogs(() =>
      invoke(exportCommand, { format: "json" }),
    );

    const raw = stdout.join("\n");
    let parsed: unknown;
    expect(() => {
      parsed = JSON.parse(raw);
    }).not.toThrow();

    expect(Array.isArray(parsed)).toBe(true);
    const arr = parsed as Array<Record<string, unknown>>;
    expect(arr.length).toBe(1);
    expect(arr[0].title).toBe("JSON Entry");
    expect(arr[0].content).toBe("JSON body.");
    expect(arr[0].id).toBe(entryId);
  });

  it("--output writes markdown to a file instead of stdout", async () => {
    await insertEntry({ title: "File Export Entry" });

    const outPath = join(tmpDir, "exported.md");
    const { exportCommand } = await importExport();
    const { stdout } = await captureLogs(() =>
      invoke(exportCommand, { format: "markdown", output: outPath }),
    );

    // stdout should have the success message, not the full export
    expect(stdout.some((l) => l.includes(`Exported to ${outPath}`))).toBe(true);

    // File should exist and contain the entry
    expect(existsSync(outPath)).toBe(true);
    const content = readFileSync(outPath, "utf-8");
    expect(content).toContain("# Memory Export");
    expect(content).toContain("## File Export Entry");
  });

  it("--output writes json to a file instead of stdout", async () => {
    await insertEntry({ title: "JSON File Entry", content: "JSON file body" });

    const outPath = join(tmpDir, "exported.json");
    const { exportCommand } = await importExport();
    const { stdout } = await captureLogs(() =>
      invoke(exportCommand, { format: "json", output: outPath }),
    );

    expect(stdout.some((l) => l.includes(`Exported to ${outPath}`))).toBe(true);

    const content = readFileSync(outPath, "utf-8");
    const parsed = JSON.parse(content);
    expect(Array.isArray(parsed)).toBe(true);
    expect(parsed[0].title).toBe("JSON File Entry");
  });

  it("prints 'No memory entries to export' when store is empty", async () => {
    const { exportCommand } = await importExport();
    const { stdout } = await captureLogs(() =>
      invoke(exportCommand, { format: "markdown" }),
    );

    expect(stdout.some((l) => l.includes("No memory entries to export"))).toBe(true);
  });

  it("sets exit code 1 for unknown format without calling process.exit", async () => {
    await insertEntry();
    const originalExit = process.exit;
    const exitCalls: unknown[] = [];
    process.exit = ((code?: number) => {
      exitCalls.push(code);
      throw new Error(`process.exit(${code})`);
    }) as typeof process.exit;

    try {
      const { exportCommand } = await importExport();
      const { stderr } = await captureLogs(async () => {
        await invoke(exportCommand, { format: "xml" });
      });

      expect(exitCalls).toEqual([]);
      expect(process.exitCode).toBe(1);
      expect(stderr.some((l) => l.includes('Unknown format "xml"'))).toBe(true);
    } finally {
      process.exit = originalExit;
    }
  });

  it("escapes control characters in the unknown-format error", async () => {
    await insertEntry();
    const { exportCommand } = await importExport();
    const { stderr } = await captureLogs(async () => {
      await invoke(exportCommand, { format: "x\u001b[31m" });
    });
    const output = stderr.join("\n");
    expect(process.exitCode).toBe(1);
    expect(output).not.toContain("\u001b");
    expect(output).toContain("Unknown format \"x\\x1B[31m\"");
  });

  it("escapes control characters and redacts credentials in markdown output", async () => {
    await insertEntry({
      title: "Markdown\u001b[31mTitle",
      content:
        "first line\nsecond\u001b[2J https://EXAMPLE_USER:EXAMPLE_SECRET@example.com/x",
      tags: ["tag\u0007one", "https://EXAMPLE_USER:EXAMPLE_SECRET@example.com/t"],
      category: "cat\u001b[0m",
    });

    const { exportCommand } = await importExport();
    const { stdout } = await captureLogs(() =>
      invoke(exportCommand, { format: "markdown" }),
    );
    const output = stdout.join("\n");

    expect(output).not.toContain("EXAMPLE_USER");
    expect(output).not.toContain("EXAMPLE_SECRET");
    expect(output).not.toContain("Markdown\u001b[31mTitle");
    expect(output).not.toContain("\u0007");
    expect(output).toContain("## Markdown\\x1B[31mTitle");
    expect(output).toContain("**Category:** cat\\x1B[0m");
    expect(output).toContain("**Tags:** tag\\x07one, https://***@example.com/t");
    expect(output).toContain("first line");
    expect(output).toContain("second\\x1B[2J https://***@example.com/x");
  });

  it("keeps JSON export parseable with control characters and redacted credentials", async () => {
    await insertEntry({
      title: "Json\u001b[31mTitle",
      content: "body\u0007 https://EXAMPLE_USER:EXAMPLE_SECRET@example.com/x",
      tags: ["tag\u001b"],
    });

    const { exportCommand } = await importExport();
    const { stdout } = await captureLogs(() =>
      invoke(exportCommand, { format: "json" }),
    );
    const raw = stdout.join("\n");

    expect(raw).not.toContain("EXAMPLE_USER");
    expect(raw).not.toContain("EXAMPLE_SECRET");
    expect(raw).not.toContain("\u001b");
    expect(raw).not.toContain("\u0007");
    const parsed = JSON.parse(raw) as Array<Record<string, unknown>>;
    expect(parsed).toHaveLength(1);
    expect(parsed[0]!.title).toBe("Json\u001b[31mTitle");
    expect(parsed[0]!.content).toBe("body\u0007 https://***@example.com/x");
    expect(parsed[0]!.tags).toEqual(["tag\u001b"]);
  });
});

// ── Pagination, unbounded export and real CLI behavior ─────────────────────

function exportEnv(): NodeJS.ProcessEnv {
  return isolatedCliEnv(tmpDir, { ROLEBOX_ROLE_MEMORY_DIR: join(tmpDir, "role-memory") });
}

function runExport(args: string[], env = exportEnv()) {
  return runRoleboxCli(["memory", "export", ...args], { cwd: tmpDir, env });
}

function openExportDb(path = memoryDbPath(tmpDir)): DatabaseDriver {
  const db = createDatabaseSync(path);
  db.exec("PRAGMA foreign_keys = ON");
  ensureMemorySchema(db);
  return db;
}

interface ExportRowOptions {
  id?: string;
  scope?: string;
  role_id?: string;
  title?: string;
  content?: string;
  tags?: string[];
  session_id?: string | null;
  source_sessions?: string[];
  updated_at: string;
}

function insertExportRow(db: DatabaseDriver, index: number, options: ExportRowOptions): void {
  const id = options.id ?? `entry-${String(index).padStart(4, "0")}`;
  const title = options.title ?? `Entry ${index}`;
  db.run(
    `INSERT INTO memories
       (id, scope, role_id, category, title, content, tags, relevance,
        created_at, updated_at, accessed_at, access_count, session_id, source_sessions, search_text)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    id,
    options.scope ?? (index % 2 === 0 ? "workspace" : "workspace_role"),
    options.role_id ?? "shared",
    "note",
    title,
    options.content ?? `Content ${index}`,
    JSON.stringify(options.tags ?? []),
    "medium",
    options.updated_at,
    options.updated_at,
    null,
    0,
    options.session_id ?? null,
    JSON.stringify(options.source_sessions ?? []),
    title,
  );
}

describe("memory export pagination and unbounded controls", () => {
  it("preserves the default 1,000-entry cap and paginates the merged project ordering", () => {
    const base = Date.UTC(2026, 0, 1);
    const db = openExportDb();
    try {
      db.transaction(() => {
        for (let index = 0; index <= 1000; index++) {
          insertExportRow(db, index, {
            updated_at: new Date(base + index * 1000).toISOString(),
          });
        }
      })();
    } finally {
      db.close();
    }

    const markdown = runExport([]);
    expect(markdown.exitCode, markdown.stderr).toBe(0);
    expect(markdown.stderr).toBe("");
    const headings = markdown.stdout.split("\n").filter((line) => line.startsWith("## "));
    expect(headings).toHaveLength(1000);
    expect(headings[0]).toBe("## Entry 1000");
    expect(headings.at(-1)).toBe("## Entry 1");

    const all = runExport(["--all", "--json"]);
    expect(all.exitCode, all.stderr).toBe(0);
    const allEntries = JSON.parse(all.stdout) as Array<{ id: string }>;
    expect(allEntries).toHaveLength(1001);
    expect(allEntries[0]!.id).toBe("entry-1000");
    expect(allEntries.at(-1)!.id).toBe("entry-0000");

    const page = runExport(["--limit", "2", "--offset", "3", "--json"]);
    expect(page.exitCode, page.stderr).toBe(0);
    expect((JSON.parse(page.stdout) as Array<{ id: string }>).map((entry) => entry.id)).toEqual([
      "entry-0997",
      "entry-0996",
    ]);

    const workspacePage = runExport(["--scope", "workspace", "--limit", "2", "--offset", "1", "--json"]);
    expect(workspacePage.exitCode, workspacePage.stderr).toBe(0);
    expect((JSON.parse(workspacePage.stdout) as Array<{ id: string }>).map((entry) => entry.id)).toEqual([
      "entry-0998",
      "entry-0996",
    ]);

    const bothPage = runExport(["--scope", "both", "--limit", "2", "--offset", "1", "--json"]);
    expect(bothPage.exitCode, bothPage.stderr).toBe(0);
    expect((JSON.parse(bothPage.stdout) as Array<{ id: string }>).map((entry) => entry.id)).toEqual([
      "entry-0999",
      "entry-0998",
    ]);
  });

  it("uses one deterministic tie-break order for --all and every --limit/--offset page across project scopes", () => {
    const tiedAt = "2026-06-01T12:00:00.000Z";
    const db = openExportDb();
    try {
      db.transaction(() => {
        insertExportRow(db, 0, {
          id: "older",
          scope: "workspace_role",
          updated_at: "2026-05-31T12:00:00.000Z",
        });
        insertExportRow(db, 1, {
          id: "A1",
          scope: "workspace",
          updated_at: tiedAt,
        });
        insertExportRow(db, 2, {
          id: "a-1",
          scope: "workspace",
          updated_at: tiedAt,
        });
        insertExportRow(db, 3, {
          id: "a1",
          scope: "workspace_role",
          updated_at: tiedAt,
        });
        insertExportRow(db, 4, {
          id: "newer",
          scope: "workspace",
          updated_at: "2026-06-02T12:00:00.000Z",
        });
      })();
    } finally {
      db.close();
    }

    const expectedOrder = ["newer", "a-1", "a1", "A1", "older"];
    const unbounded = runExport(["--all", "--json"]);
    expect(unbounded.exitCode, unbounded.stderr).toBe(0);
    expect(unbounded.stderr).toBe("");
    expect((JSON.parse(unbounded.stdout) as Array<{ id: string }>).map((entry) => entry.id)).toEqual(expectedOrder);

    for (let limit = 0; limit <= expectedOrder.length; limit++) {
      const result = runExport(["--limit", String(limit), "--json"]);
      expect(result.exitCode, result.stderr).toBe(0);
      expect(result.stderr).toBe("");
      expect((JSON.parse(result.stdout) as Array<{ id: string }>).map((entry) => entry.id)).toEqual(
        expectedOrder.slice(0, limit),
      );
    }

    for (let offset = 0; offset <= expectedOrder.length; offset++) {
      const result = runExport(["--limit", "2", "--offset", String(offset), "--json"]);
      expect(result.exitCode, result.stderr).toBe(0);
      expect(result.stderr).toBe("");
      expect((JSON.parse(result.stdout) as Array<{ id: string }>).map((entry) => entry.id)).toEqual(
        expectedOrder.slice(offset, offset + 2),
      );
    }

    const pages = [0, 2, 4].flatMap((offset) => {
      const result = runExport(["--limit", "2", "--offset", String(offset), "--json"]);
      expect(result.exitCode, result.stderr).toBe(0);
      expect(result.stderr).toBe("");
      return (JSON.parse(result.stdout) as Array<{ id: string }>).map((entry) => entry.id);
    });
    expect(pages).toEqual(expectedOrder);
    expect(new Set(pages).size).toBe(expectedOrder.length);
  });

  it("paginates a single project scope beyond one page for --all while the default cap stays at 1,000", () => {
    const base = Date.UTC(2026, 2, 1);
    const db = openExportDb();
    try {
      db.transaction(() => {
        for (let index = 0; index < 1005; index++) {
          insertExportRow(db, index, {
            scope: "workspace",
            updated_at: new Date(base + index * 1000).toISOString(),
          });
        }
      })();
    } finally {
      db.close();
    }

    const capped = runExport(["--scope", "workspace", "--json"]);
    expect(capped.exitCode, capped.stderr).toBe(0);
    expect(capped.stderr).toBe("");
    const cappedEntries = JSON.parse(capped.stdout) as Array<{ id: string }>;
    expect(cappedEntries).toHaveLength(1000);
    expect(cappedEntries[0]!.id).toBe("entry-1004");
    expect(cappedEntries.at(-1)!.id).toBe("entry-0005");

    const all = runExport(["--all", "--scope", "workspace", "--json"]);
    expect(all.exitCode, all.stderr).toBe(0);
    expect(all.stderr).toBe("");
    const allEntries = JSON.parse(all.stdout) as Array<{ id: string }>;
    expect(allEntries.map((entry) => entry.id)).toEqual(
      Array.from({ length: 1005 }, (_, offset) => `entry-${String(1004 - offset).padStart(4, "0")}`),
    );

    const markdown = runExport(["--scope", "workspace"]);
    expect(markdown.exitCode, markdown.stderr).toBe(0);
    const headings = markdown.stdout.split("\n").filter((line) => line.startsWith("## "));
    expect(headings).toHaveLength(1000);
    expect(headings[0]).toBe("## Entry 1004");
    expect(headings.at(-1)).toBe("## Entry 5");
  });

  it("paginates role-scope entries from ROLEBOX_ROLE_MEMORY_DIR beyond one page for --all", () => {
    const roleDir = join(tmpDir, "role-memory");
    mkdirSync(roleDir, { recursive: true });
    const base = Date.UTC(2026, 3, 1);
    const db = openExportDb(join(roleDir, "memory.db"));
    try {
      db.transaction(() => {
        for (let index = 0; index < 1005; index++) {
          insertExportRow(db, index, {
            scope: "role",
            role_id: "reviewer",
            updated_at: new Date(base + index * 1000).toISOString(),
          });
        }
      })();
    } finally {
      db.close();
    }

    const capped = runExport(["--scope", "role", "--json"]);
    expect(capped.exitCode, capped.stderr).toBe(0);
    const cappedEntries = JSON.parse(capped.stdout) as Array<{ id: string; scope: string }>;
    expect(cappedEntries).toHaveLength(1000);
    expect(cappedEntries[0]).toMatchObject({ id: "entry-1004", scope: "role" });

    const all = runExport(["--all", "--scope", "role", "--json"]);
    expect(all.exitCode, all.stderr).toBe(0);
    expect(all.stderr).toBe("");
    const allEntries = JSON.parse(all.stdout) as Array<{ id: string; scope: string }>;
    expect(allEntries).toHaveLength(1005);
    expect(allEntries[0]!.id).toBe("entry-1004");
    expect(allEntries.at(-1)!.id).toBe("entry-0000");
    expect(new Set(allEntries.map((entry) => entry.id)).size).toBe(1005);
    expect(allEntries.every((entry) => entry.scope === "role")).toBe(true);

    const workspaceExport = runExport(["--scope", "workspace", "--json"]);
    expect(workspaceExport.exitCode, workspaceExport.stderr).toBe(0);
    expect(JSON.parse(workspaceExport.stdout)).toEqual([]);
  });

  it("paginates all three scopes together for --all --scope both while the default project export stays capped", () => {
    const base = Date.UTC(2026, 4, 1);
    const roleDir = join(tmpDir, "role-memory");
    mkdirSync(roleDir, { recursive: true });
    const projectDb = openExportDb();
    const roleDb = openExportDb(join(roleDir, "memory.db"));
    try {
      projectDb.transaction(() => {
        for (let index = 0; index < 600; index++) {
          insertExportRow(projectDb, index, {
            id: `ws-${String(index).padStart(4, "0")}`,
            scope: "workspace",
            updated_at: new Date(base + index * 1000).toISOString(),
          });
          insertExportRow(projectDb, index, {
            id: `wr-${String(index).padStart(4, "0")}`,
            scope: "workspace_role",
            updated_at: new Date(base + (600 + index) * 1000).toISOString(),
          });
        }
      })();
      roleDb.transaction(() => {
        for (let index = 0; index < 50; index++) {
          insertExportRow(roleDb, index, {
            id: `role-${String(index).padStart(4, "0")}`,
            scope: "role",
            role_id: "reviewer",
            updated_at: new Date(base + (1200 + index) * 1000).toISOString(),
          });
        }
      })();
    } finally {
      projectDb.close();
      roleDb.close();
    }

    const env = exportEnv();
    const projectDefault = runExport(["--json"], env);
    expect(projectDefault.exitCode, projectDefault.stderr).toBe(0);
    const projectEntries = JSON.parse(projectDefault.stdout) as Array<{ id: string }>;
    expect(projectEntries).toHaveLength(1000);
    expect(projectEntries[0]!.id).toBe("wr-0599");
    expect(projectEntries.at(-1)!.id).toBe("ws-0200");

    const all = runExport(["--all", "--scope", "both", "--json"], env);
    expect(all.exitCode, all.stderr).toBe(0);
    expect(all.stderr).toBe("");
    const entries = JSON.parse(all.stdout) as Array<{ id: string; scope: string }>;
    expect(entries).toHaveLength(1250);
    expect(entries[0]).toMatchObject({ id: "role-0049", scope: "role" });
    expect(entries.at(-1)).toMatchObject({ id: "ws-0000", scope: "workspace" });
    expect(new Set(entries.map((entry) => entry.id)).size).toBe(1250);
    expect(entries.filter((entry) => entry.scope === "workspace")).toHaveLength(600);
    expect(entries.filter((entry) => entry.scope === "workspace_role")).toHaveLength(600);
    expect(entries.filter((entry) => entry.scope === "role")).toHaveLength(50);
  });

  it("rejects an unknown --scope on export without writing output and keeps valid both", () => {
    const env = exportEnv();
    const db = openExportDb();
    try {
      insertExportRow(db, 0, {
        scope: "workspace",
        updated_at: "2026-02-01T00:00:00.000Z",
      });
    } finally {
      db.close();
    }

    for (const args of [["--scope", "bogus", "--json"], ["--scope", "bogus"]]) {
      const result = runExport(args, env);
      expect(result.exitCode).toBe(1);
      expect(result.stdout).toBe("");
      expect(result.stderr).toBe("Error: --scope must be one of: workspace, workspace_role, role, both\n");
    }

    const validBoth = runExport(["--scope", "both", "--json"], env);
    expect(validBoth.exitCode, validBoth.stderr).toBe(0);
    expect(JSON.parse(validBoth.stdout)).toEqual([expect.objectContaining({ id: "entry-0000" })]);
  });

  it("keeps default output, JSON shorthand, output summaries and empty-store behavior", () => {
    const env = exportEnv();

    const emptyJson = runExport(["--json"], env);
    expect(emptyJson.exitCode, emptyJson.stderr).toBe(0);
    expect(emptyJson.stdout).toBe("[]\n");

    const emptyFormatJson = runExport(["--format", "json"], env);
    expect(emptyFormatJson.exitCode, emptyFormatJson.stderr).toBe(0);
    expect(emptyFormatJson.stdout).toBe("[]\n");
    expect(emptyFormatJson.stderr).toBe("");

    const emptyJsonFormatJson = runExport(["--json", "--format", "json"], env);
    expect(emptyJsonFormatJson.exitCode, emptyJsonFormatJson.stderr).toBe(0);
    expect(emptyJsonFormatJson.stdout).toBe("[]\n");
    expect(emptyJsonFormatJson.stderr).toBe("");

    const emptyRoleFormatJson = runExport(["--format", "json", "--scope", "role"], env);
    expect(emptyRoleFormatJson.exitCode, emptyRoleFormatJson.stderr).toBe(0);
    expect(emptyRoleFormatJson.stdout).toBe("[]\n");
    expect(emptyRoleFormatJson.stderr).toBe("");

    const emptyMarkdown = runExport([], env);
    expect(emptyMarkdown.exitCode, emptyMarkdown.stderr).toBe(0);
    expect(emptyMarkdown.stdout).toBe("No memory entries to export.\n");

    const emptyOutput = join(tmpDir, "empty-export.json");
    const emptyOutputJson = runExport(["--json", "--output", emptyOutput], env);
    expect(emptyOutputJson.exitCode, emptyOutputJson.stderr).toBe(0);
    expect(emptyOutputJson.stderr).toBe("");
    expect(JSON.parse(emptyOutputJson.stdout)).toEqual({ exported: 0, output: emptyOutput });
    expect(readFileSync(emptyOutput, "utf8")).toBe("[]\n");

    const emptyFormatOutput = join(tmpDir, "empty-format-export.json");
    const emptyFormatOutputJson = runExport(["--format", "json", "--output", emptyFormatOutput], env);
    expect(emptyFormatOutputJson.exitCode, emptyFormatOutputJson.stderr).toBe(0);
    expect(emptyFormatOutputJson.stdout).toBe(`Exported to ${emptyFormatOutput}\n`);
    expect(emptyFormatOutputJson.stderr).toBe("");
    expect(readFileSync(emptyFormatOutput, "utf8")).toBe("[]\n");

    const db = openExportDb();
    try {
      insertExportRow(db, 0, {
        id: "hostile-entry",
        scope: "workspace",
        title: "Bad\u001b[31m https://EXAMPLE_USER:EXAMPLE_SECRET@example.com/title",
        content: "body\u0007 https://EXAMPLE_USER:EXAMPLE_SECRET@example.com/content",
        tags: ["https://EXAMPLE_USER:EXAMPLE_SECRET@example.com/tag"],
        session_id: "sess\u001b",
        source_sessions: ["src\u001b"],
        updated_at: "2026-02-01T00:00:00.000Z",
      });
    } finally {
      db.close();
    }

    const jsonOutputPath = join(tmpDir, "export.json");
    const jsonOutput = runExport(["--json", "--output", jsonOutputPath], env);
    expect(jsonOutput.exitCode, jsonOutput.stderr).toBe(0);
    expect(jsonOutput.stderr).toBe("");
    expect(JSON.parse(jsonOutput.stdout)).toEqual({ exported: 1, output: jsonOutputPath });
    const rawFile = readFileSync(jsonOutputPath, "utf8");
    expect(rawFile).not.toContain("EXAMPLE_USER");
    expect(rawFile).not.toContain("EXAMPLE_SECRET");
    expect(rawFile).not.toContain("\u001b");
    expect(rawFile).not.toContain("\u0007");
    const fileEntries = JSON.parse(rawFile) as Array<Record<string, unknown>>;
    expect(fileEntries).toHaveLength(1);
    expect(fileEntries[0]).toMatchObject({
      id: "hostile-entry",
      title: "Bad\u001b[31m https://***@example.com/title",
      content: "body\u0007 https://***@example.com/content",
      tags: ["https://***@example.com/tag"],
      session_id: "sess\u001b",
      source_sessions: ["src\u001b"],
    });

    const jsonStdout = runExport(["--json"], env);
    expect(jsonStdout.exitCode, jsonStdout.stderr).toBe(0);
    expect(jsonStdout.rawStdout).not.toContain("EXAMPLE_USER");
    expect(jsonStdout.rawStdout).not.toContain("EXAMPLE_SECRET");
    expect(jsonStdout.rawStdout).not.toContain("\u001b");
    expect(JSON.parse(jsonStdout.stdout)).toEqual(fileEntries);

    const formatJsonOutputPath = join(tmpDir, "export-human.json");
    const formatJsonOutput = runExport(["--format", "json", "--output", formatJsonOutputPath], env);
    expect(formatJsonOutput.exitCode, formatJsonOutput.stderr).toBe(0);
    expect(formatJsonOutput.stdout).toBe(`Exported to ${formatJsonOutputPath}\n`);
    expect(JSON.parse(readFileSync(formatJsonOutputPath, "utf8"))).toEqual(fileEntries);

    const markdown = runExport([], env);
    expect(markdown.exitCode, markdown.stderr).toBe(0);
    expect(markdown.stdout).toContain("# Memory Export");
    expect(markdown.stdout).toContain("## Bad\\x1B[31m https://***@example.com/title");
    expect(markdown.stdout).toContain("body\\x07 https://***@example.com/content");

    const zeroLimit = runExport(["--limit", "0", "--json"], env);
    expect(zeroLimit.exitCode, zeroLimit.stderr).toBe(0);
    expect(JSON.parse(zeroLimit.stdout)).toEqual([]);
  });

  it.each([
    {
      name: "--json combined with --format markdown",
      args: ["--json", "--format", "markdown"],
      error: "--json cannot be combined with --format markdown",
    },
    {
      name: "--json combined with an unknown format",
      args: ["--json", "--format", "xml"],
      error: 'Unknown format "xml". Use "markdown" or "json".',
    },
    {
      name: "--all combined with --limit",
      args: ["--all", "--limit", "1"],
      error: "--all cannot be combined with --limit or --offset",
    },
    {
      name: "--all combined with --offset",
      args: ["--all", "--offset", "0"],
      error: "--all cannot be combined with --limit or --offset",
    },
    {
      name: "negative --limit",
      args: ["--limit", "-1"],
      error: "--limit must be a non-negative number",
    },
    {
      name: "non-numeric --limit",
      args: ["--limit", "abc"],
      error: "--limit must be a non-negative number",
    },
    {
      name: "fractional --limit",
      args: ["--limit", "1.5"],
      error: "--limit must be a non-negative number",
    },
    {
      name: "negative --offset",
      args: ["--offset", "-1"],
      error: "--offset must be a non-negative number",
    },
    {
      name: "non-numeric --offset",
      args: ["--offset", "abc"],
      error: "--offset must be a non-negative number",
    },
  ])("rejects $name with exit status 1", ({ args, error }) => {
    const result = runExport(args);
    expect(result.exitCode).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain(error);
  });
});
