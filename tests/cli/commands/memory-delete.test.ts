import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { PassThrough } from "node:stream";
import { MemoryStore } from "../../../src/memory/store.ts";
import {
  isolatedCliEnv,
  runRoleboxCli,
  runRoleboxCliWithStdinTty,
} from "../../helpers/cli-process.ts";

// ── Per-suite setup ───────────────────────────────────────────────────────

let tmpDir: string;
let origCwd: typeof process.cwd;
let origExitCode: typeof process.exitCode;

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), "memory-delete-"));
  mkdirSync(join(tmpDir, ".rolebox"), { recursive: true });
  origCwd = process.cwd;
  process.cwd = (() => tmpDir) as typeof process.cwd;
  origExitCode = process.exitCode;
});

afterEach(() => {
  process.cwd = origCwd;
  process.exitCode = origExitCode ?? 0;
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

async function importDelete() {
  return await import("../../../src/cli/commands/memory/memory-delete.ts");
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
      title: "Delete Me",
      content: "Content to be deleted.",
      relevance: "high",
      tags: [],
      session_id: null,
      source_sessions: [],
      ...overrides,
    });
  } finally {
    store.close();
  }
}

// ── Tests ─────────────────────────────────────────────────────────────────

describe("memory delete", () => {
  it("--yes deletes an existing entry and removes it from the store", async () => {
    const entryId = await insertEntry();

    // Verify entry exists before delete
    const storeBefore = await MemoryStore.create(tmpDir);
    try {
      expect(storeBefore.read(entryId)).not.toBeNull();
    } finally {
      storeBefore.close();
    }

    const { deleteCommand } = await importDelete();
    const { stdout } = await captureLogs(() =>
        invoke(deleteCommand, { id: entryId, yes: true, _: [entryId] }),
    );

    expect(stdout.some((l) => l.includes(`Deleted: ${entryId}`))).toBe(true);

    // Verify entry is actually removed from store
    const storeAfter = await MemoryStore.create(tmpDir);
    try {
      expect(storeAfter.read(entryId)).toBeNull();
    } finally {
      storeAfter.close();
    }
  });

  it("--yes on non-existent entry prints 'Memory not found' on stderr and sets exit code 1", async () => {
    const { deleteCommand } = await importDelete();
    const { stdout, stderr } = await captureLogs(() =>
        invoke(deleteCommand, { id: "nonexistent-id", yes: true, _: ["nonexistent-id"] }),
    );

    expect(process.exitCode).toBe(1);
    expect(stderr.some((l) => l.includes("Memory not found: nonexistent-id"))).toBe(true);
    // Should NOT say Deleted
    expect(stdout.some((l) => l.includes("Deleted"))).toBe(false);
  });

  it("does not call process.exit on a missing entry (finally cleanup can run)", async () => {
    const originalExit = process.exit;
    const exitCalls: unknown[] = [];
    process.exit = ((code?: number) => {
      exitCalls.push(code);
      throw new Error(`process.exit(${code})`);
    }) as typeof process.exit;
    try {
      const { runDeleteCommand } = await importDelete();
      const { stderr } = await captureLogs(() =>
        runDeleteCommand(
          { id: "missing-cleanup", yes: true },
          { projectDir: tmpDir },
        ),
      );
      expect(exitCalls).toEqual([]);
      expect(process.exitCode).toBe(1);
      expect(stderr.some((l) => l.includes("Memory not found: missing-cleanup"))).toBe(true);
    } finally {
      process.exit = originalExit;
    }
  });

  it("escapes control characters and redacts credentials in confirmation and not-found messages", async () => {
    const hostileId = "evil\u001b[31m https://u:p@e.co";
    const { runDeleteCommand } = await importDelete();
    const promptCapture = await captureLogs(() =>
      runDeleteCommand(
        { id: hostileId, yes: false },
        { projectDir: tmpDir, isInteractive: () => true, prompt: async () => "n" },
      ),
    );
    const promptOutput = promptCapture.stdout.join("\n");
    expect(promptOutput).not.toContain("\u001b");
    expect(promptOutput).not.toContain("u:p@e.co");
    expect(promptOutput).toContain("evil\\x1B[31m");
    expect(promptOutput).toContain("***@e.co");

    process.exitCode = 0;
    const notFound = await captureLogs(() =>
      runDeleteCommand(
        { id: hostileId, yes: true },
        { projectDir: tmpDir },
      ),
    );
    const errOutput = notFound.stderr.join("\n");
    expect(process.exitCode).toBe(1);
    expect(errOutput).not.toContain("\u001b");
    expect(errOutput).not.toContain("u:p@e.co");
    expect(errOutput).toContain("Memory not found: evil\\x1B[31m");
    expect(errOutput).toContain("***@e.co");
  });

  it("without --yes shows confirmation prompt text and cancels on an empty answer", async () => {
    const entryId = await insertEntry();

    const { runDeleteCommand } = await importDelete();
    const { stdout } = await captureLogs(() =>
      runDeleteCommand(
        { id: entryId, yes: false },
        { projectDir: tmpDir, isInteractive: () => true, prompt: async () => "" },
      ),
    );

    // The prompt message is printed before reading the answer
    expect(stdout.some((l) => l.includes(`Delete memory ${entryId}? (y/N)`))).toBe(true);
    expect(stdout.some((l) => l.includes("Cancelled."))).toBe(true);
    expect(stdout.some((l) => l.includes("Deleted"))).toBe(false);

    const store = await MemoryStore.create(tmpDir);
    try {
      expect(store.read(entryId)).not.toBeNull();
    } finally {
      store.close();
    }
  });

  it("without --yes with a 'y' answer deletes the entry", async () => {
    const entryId = await insertEntry();

    const { runDeleteCommand } = await importDelete();
    const { stdout } = await captureLogs(() =>
      runDeleteCommand(
        { id: entryId, yes: false },
        { projectDir: tmpDir, isInteractive: () => true, prompt: async () => "y" },
      ),
    );

    expect(stdout.some((l) => l.includes(`Delete memory ${entryId}? (y/N)`))).toBe(true);
    expect(stdout.some((l) => l.includes(`Deleted: ${entryId}`))).toBe(true);
    expect(stdout.some((l) => l.includes("Cancelled."))).toBe(false);

    const store = await MemoryStore.create(tmpDir);
    try {
      expect(store.read(entryId)).toBeNull();
    } finally {
      store.close();
    }
  });

  it("accepts a full 'yes' answer (trimmed and case-insensitive)", async () => {
    const entryId = await insertEntry();

    const { runDeleteCommand } = await importDelete();
    await captureLogs(() =>
      runDeleteCommand(
        { id: entryId, yes: false },
        { projectDir: tmpDir, isInteractive: () => true, prompt: async () => " YES \n" },
      ),
    );

    const store = await MemoryStore.create(tmpDir);
    try {
      expect(store.read(entryId)).toBeNull();
    } finally {
      store.close();
    }
  });

  it("refuses to prompt on a non-TTY stdin", async () => {
    const entryId = await insertEntry();
    process.exitCode = 0;
    const { runDeleteCommand } = await importDelete();
    let caught: unknown;
    try {
      await captureLogs(() =>
        runDeleteCommand(
          { id: entryId, yes: false },
          { projectDir: tmpDir, isInteractive: () => false, prompt: async () => { throw new Error("must not prompt"); } },
        ),
      );
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).name).toBe("TtyRequiredError");
    expect((caught as Error).message).toContain("interactive terminal");
    expect((caught as Error).message).toContain("--yes");
    expect(process.exitCode).toBe(0);

    const store = await MemoryStore.create(tmpDir);
    try {
      expect(store.read(entryId)).not.toBeNull();
    } finally {
      store.close();
    }
  });

  it("real readlinePrompt reads a line from injected streams without global prompt", async () => {
    const { readlinePrompt } = await importDelete();
    const input = new PassThrough();
    const output = new PassThrough();
    const pending = readlinePrompt("confirm: ", { input, output });
    input.end("y\n");
    await expect(pending).resolves.toBe("y");
    expect(output.read()?.toString() ?? "").toContain("confirm: ");
  });
});

describe("memory delete through the real CLI process", () => {
  it("requires --yes on non-TTY stdin and mutates nothing", async () => {
    const entryId = await insertEntry({ title: "CLI Guard Entry" });
    const result = runRoleboxCli(["memory", "delete", entryId], {
      cwd: tmpDir,
      env: isolatedCliEnv(tmpDir),
    });

    expect(result.exitCode).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("--yes");
    expect(result.stderr).toContain("interactive terminal");

    const store = await MemoryStore.create(tmpDir);
    try {
      expect(store.read(entryId)).not.toBeNull();
    } finally {
      store.close();
    }
  });

  it("--yes deletes an existing entry and fails cleanly for a missing one", async () => {
    const entryId = await insertEntry({ title: "CLI Delete Entry" });
    const env = isolatedCliEnv(tmpDir);

    const deleted = runRoleboxCli(["memory", "delete", entryId, "--yes"], {
      cwd: tmpDir,
      env,
    });
    expect(deleted.exitCode, deleted.stderr).toBe(0);
    expect(deleted.stdout).toContain(`Deleted: ${entryId}`);
    expect(deleted.stderr).toBe("");

    const store = await MemoryStore.create(tmpDir);
    try {
      expect(store.read(entryId)).toBeNull();
    } finally {
      store.close();
    }

    const missing = runRoleboxCli(["memory", "delete", entryId, "--yes"], {
      cwd: tmpDir,
      env,
    });
    expect(missing.exitCode).toBe(1);
    expect(missing.stdout).toBe("");
    expect(missing.stderr).toContain(`Memory not found: ${entryId}`);
    expect(missing.stderr).not.toMatch(/\n\s+at /);
    expect(missing.stderr).not.toContain("[cause]");
  });

  it("supports the -y alias", async () => {
    const entryId = await insertEntry({ title: "CLI Alias Entry" });
    const result = runRoleboxCli(["memory", "delete", entryId, "-y"], {
      cwd: tmpDir,
      env: isolatedCliEnv(tmpDir),
    });
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stdout).toContain(`Deleted: ${entryId}`);
  });

  it("declines the interactive confirmation on a TTY and keeps the entry", async () => {
    const entryId = await insertEntry({ title: "CLI Interactive Cancel" });
    const result = await runRoleboxCliWithStdinTty(["memory", "delete", entryId], {
      cwd: tmpDir,
      env: isolatedCliEnv(tmpDir),
      input: "n\n",
    });

    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stdout).toContain(`Delete memory ${entryId}? (y/N)`);
    expect(result.stdout).toContain("Cancelled.");
    expect(result.stdout).not.toContain(`Deleted: ${entryId}`);
    expect(result.stderr).toBe("");

    const store = await MemoryStore.create(tmpDir);
    try {
      expect(store.read(entryId)).not.toBeNull();
    } finally {
      store.close();
    }
  });

  it("accepts the interactive confirmation on a TTY and deletes the entry", async () => {
    const entryId = await insertEntry({ title: "CLI Interactive Confirm" });
    const result = await runRoleboxCliWithStdinTty(["memory", "delete", entryId], {
      cwd: tmpDir,
      env: isolatedCliEnv(tmpDir),
      input: "y\n",
    });

    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stdout).toContain(`Delete memory ${entryId}? (y/N)`);
    expect(result.stdout).not.toContain("Cancelled.");
    expect(result.stdout).toContain(`Deleted: ${entryId}`);
    expect(result.stderr).toBe("");

    const store = await MemoryStore.create(tmpDir);
    try {
      expect(store.read(entryId)).toBeNull();
    } finally {
      store.close();
    }
  });
});
