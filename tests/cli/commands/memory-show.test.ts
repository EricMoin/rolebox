import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { MemoryStore } from "../../../src/memory/store.ts";

// ── Per-suite setup ───────────────────────────────────────────────────────

let tmpDir: string;
let origCwd: typeof process.cwd;
let origExit: typeof process.exit;

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), "memory-show-"));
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

async function importShow() {
  return await import("../../../src/cli/commands/memory/memory-show.ts");
}

function invoke(cmd: { run?: unknown }, args: Record<string, unknown>): Promise<void> {
  const run = cmd.run as (ctx: Record<string, unknown>) => Promise<void>;
  return run({ rawArgs: [] as string[], args: { _: [] as string[], ...args }, cmd });
}

async function insertDefaultEntry(): Promise<string> {
  const store = await MemoryStore.create(tmpDir);
  try {
    return store.write({
      scope: "workspace",
      role_id: "test-role",
      category: "note",
      title: "Test Memory Title",
      content: "This is the memory content body.",
      relevance: "high",
      tags: ["alpha", "beta"],
      session_id: "sess-001",
      source_sessions: ["sess-001", "sess-002"],
    });
  } finally {
    store.close();
  }
}

// ── Tests ─────────────────────────────────────────────────────────────────

describe("memory show", () => {
  it("renders all fields for an existing entry", async () => {
    const entryId = await insertDefaultEntry();

    const { showCommand } = await importShow();
    const { stdout } = await captureLogs(() =>
      invoke(showCommand, { id: entryId, _: [entryId] }),
    );

    const output = stdout.join("\n");

    // Title rendered bold-style (just the text check)
    expect(output).toContain("Test Memory Title");

    // ID
    expect(output).toContain(entryId);

    // Scope
    expect(output).toContain("workspace");

    // Role
    expect(output).toContain("test-role");

    // Category
    expect(output).toContain("note");

    // Relevance
    expect(output).toContain("high");

    // Content
    expect(output).toContain("This is the memory content body.");

    // Tags
    expect(output).toContain("alpha");
    expect(output).toContain("beta");

    // Session
    expect(output).toContain("sess-001");

    // Source sessions
    expect(output).toContain("sess-002");

    // Timestamps rendered (ISO date pattern)
    // accessed_at appears with lines like "  Accessed:      ..." or "  Access count: ..."
    expect(output).toContain("Access count");
  });

  it("shows 'Memory not found' on stderr and sets exit code 1 for unknown ID", async () => {
    const { showCommand } = await importShow();
    const { stdout, stderr } = await captureLogs(async () => {
      await invoke(showCommand, { id: "nonexistent-id", _: ["nonexistent-id"] });
    });

    expect(process.exitCode).toBe(1);
    expect(stderr.some((l) => l.includes("Memory not found: nonexistent-id"))).toBe(true);
    expect(stdout.length).toBe(0);
  });

  it("does not call process.exit for a missing entry", async () => {
    const originalExit = process.exit;
    const exitCalls: unknown[] = [];
    process.exit = ((code?: number) => {
      exitCalls.push(code);
      throw new Error(`process.exit(${code})`);
    }) as typeof process.exit;

    try {
      const { showCommand } = await importShow();
      const { stderr } = await captureLogs(async () => {
        await invoke(showCommand, { id: "nonexistent-id", _: ["nonexistent-id"] });
      });
      expect(exitCalls).toEqual([]);
      expect(process.exitCode).toBe(1);
      expect(stderr.some((l) => l.includes("Memory not found: nonexistent-id"))).toBe(true);
    } finally {
      process.exit = originalExit;
    }
  });

  it("sets exit code 1 when store is empty and any ID is queried", async () => {
    const { showCommand } = await importShow();
    const { stderr } = await captureLogs(async () => {
      await invoke(showCommand, { id: "any-id", _: ["any-id"] });
    });

    expect(process.exitCode).toBe(1);
    expect(stderr.some((l) => l.includes("Memory not found: any-id"))).toBe(true);
  });

  it("escapes control characters, preserves line structure and redacts credentials", async () => {
    const store = await MemoryStore.create(tmpDir);
    let entryId: string;
    try {
      entryId = store.write({
        scope: "workspace",
        role_id: "role\u0007id",
        category: "cat\u001b[31m",
        title: "Bad\u001b[31mTitle",
        content:
          "first line\nsecond\u001b[2J line https://EXAMPLE_USER:EXAMPLE_SECRET@example.com/x",
        relevance: "high",
        tags: ["tag\u0007one", "https://EXAMPLE_USER:EXAMPLE_SECRET@example.com/t"],
        session_id: "sess\u2028id",
        source_sessions: ["s1\u2029x"],
      });
    } finally {
      store.close();
    }

    const { showCommand } = await importShow();
    const { stdout, stderr } = await captureLogs(() =>
      invoke(showCommand, { id: entryId, _: [entryId] }),
    );
    const output = stdout.join("\n");

    expect(stderr).toEqual([]);
    expect(output).not.toContain("EXAMPLE_USER");
    expect(output).not.toContain("EXAMPLE_SECRET");
    expect(output).not.toContain("\u001b[31mTitle");
    expect(output).not.toContain("\u0007");
    expect(output).not.toContain("\u2028");
    expect(output).not.toContain("\u2029");
    expect(output).toContain("Bad\\x1B[31mTitle");
    expect(output).toContain("cat\\x1B[31m");
    expect(output).toContain("tag\\x07one");
    expect(output).toContain("role\\x07id");
    expect(output).toContain("sess\\x2028id");
    expect(output).toContain("s1\\x2029x");
    // Multiline content keeps its line structure while escaping per line.
    expect(output).toContain("first line");
    expect(output).toContain("second\\x1B[2J line https://***@example.com/x");
    expect(output).toContain("***@example.com/t");
  });
});
