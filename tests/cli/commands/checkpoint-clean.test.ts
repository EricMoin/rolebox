/**
 * Tests for checkpoint-clean CLI command.
 *
 * Tests cover: --all non-TTY guard, no checkpoint directory, no expired
 * checkpoints, expired-only cleanup, corrupt files skipped, and
 * empty-directory edge case.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { runCommand } from "citty";
import checkpointCommand from "../../../src/cli/commands/checkpoint.ts";
import { DEFAULT_CHECKPOINT_TTL_MS } from "../../../src/dispatch/config.ts";
import { isolatedCliEnv, runRoleboxCli } from "../../helpers/cli-process.ts";

// ── Shared setup ───────────────────────────────────────────────────

let tmpDir: string;
let origCwd: () => string;
let origDateNow: () => number;
let origStdinIsTTY: any;

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), "checkpoint-clean-"));
  origCwd = process.cwd;
  process.cwd = () => tmpDir;
  origDateNow = Date.now;
  process.exitCode = 0;
  origStdinIsTTY = (process.stdin as any).isTTY;
  Object.defineProperty(process.stdin, "isTTY", {
    value: false,
    configurable: true,
  });
});

afterEach(() => {
  process.cwd = origCwd;
  Date.now = origDateNow;
  process.exitCode = 0;
  rmSync(tmpDir, { recursive: true, force: true });
  Object.defineProperty(process.stdin, "isTTY", {
    value: origStdinIsTTY,
    configurable: true,
  });
});

// ── Helpers ────────────────────────────────────────────────────────

function checkpointsDir(): string {
  return join(tmpDir, ".rolebox", "state", "checkpoints");
}

interface CheckpointEntry {
  task_id: string;
  checkpoint_id: string;
  phase: string;
  completed_items?: string[];
  remaining_items?: string[];
  created_at: string;
  ttl_ms?: number;
}

async function createCheckpointFile(
  taskId: string,
  entries: CheckpointEntry[],
): Promise<void> {
  const dir = checkpointsDir();
  mkdirSync(dir, { recursive: true });
  await writeFile(
    join(dir, `${taskId}.json`),
    JSON.stringify(entries),
    "utf-8",
  );
}

function captureOutput(
  fn: () => Promise<void>,
): { stdout: string[]; stderr: string[]; run: () => Promise<void> } {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const origStdoutWrite = process.stdout.write.bind(process.stdout);
  const origConsoleError = console.error;

  // @ts-ignore - clack writes via process.stdout.write
  process.stdout.write = (chunk: any) => {
    stdout.push(String(chunk));
    return true;
  };
  // @ts-ignore
  console.error = (...args: any[]) => {
    stderr.push(args.join(" "));
  };

  return {
    stdout,
    stderr,
    run: async () => {
      try {
        await fn();
      } finally {
        process.stdout.write = origStdoutWrite;
        console.error = origConsoleError;
      }
    },
  };
}

/** Call checkpoint-clean's run() with citty-compatible args. */
async function runClean(args: {
  all?: boolean;
  yes?: boolean;
  "dry-run"?: boolean;
}): Promise<void> {
  const mod = await import(
    "../../../src/cli/commands/checkpoint/checkpoint-clean.ts"
  );
  await (mod.cleanCommand.run as any)({ args: { ...args, _: [] } });
}

/** Run `rolebox checkpoint <rawArgs>` through citty without spawning a process. */
async function runCheckpointCli(rawArgs: string[]): Promise<void> {
  await runCommand(checkpointCommand, { rawArgs });
}

function checkpointEntry(
  taskId: string,
  checkpointId: string,
  createdAt: string,
): CheckpointEntry {
  return {
    task_id: taskId,
    checkpoint_id: checkpointId,
    phase: "active",
    completed_items: [],
    remaining_items: [],
    created_at: createdAt,
    ttl_ms: 1_000,
  };
}

/**
 * Three task files around `now`:
 * - partial-task: 2 expired entries + 1 fresh entry (rewritten, 2 removed)
 * - stale-task: 2 expired entries (file deleted, 2 removed)
 * - fresh-task: 1 fresh entry (untouched)
 */
async function writeMixedExpiryFixture(now: number): Promise<{
  partialPath: string;
  stalePath: string;
  freshPath: string;
}> {
  const expiredAt = new Date(now - 2 * DEFAULT_CHECKPOINT_TTL_MS).toISOString();
  // Older than the entry's own ttl_ms (1s) but well inside the global 24h TTL:
  // the global TTL is the one cleanup must consult.
  const freshAt = new Date(now - 60_000).toISOString();
  await createCheckpointFile("partial-task", [
    checkpointEntry("partial-task", "cp-partial-old-1", expiredAt),
    checkpointEntry("partial-task", "cp-partial-old-2", expiredAt),
    checkpointEntry("partial-task", "cp-partial-fresh", freshAt),
  ]);
  await createCheckpointFile("stale-task", [
    checkpointEntry("stale-task", "cp-stale-1", expiredAt),
    checkpointEntry("stale-task", "cp-stale-2", expiredAt),
  ]);
  await createCheckpointFile("fresh-task", [
    checkpointEntry("fresh-task", "cp-fresh-only", freshAt),
  ]);
  return {
    partialPath: join(checkpointsDir(), "partial-task.json"),
    stalePath: join(checkpointsDir(), "stale-task.json"),
    freshPath: join(checkpointsDir(), "fresh-task.json"),
  };
}

// ── Tests ──────────────────────────────────────────────────────────

describe("checkpoint-clean", () => {
  it("--all with non-TTY stdin rejects with a TtyRequiredError and removes nothing", async () => {
    Date.now = () => 1_700_000_000_000;
    await createCheckpointFile("fresh-task", [
      checkpointEntry("fresh-task", "cp-fresh", new Date(1_700_000_000_000).toISOString()),
    ]);
    const path = join(checkpointsDir(), "fresh-task.json");
    const before = readFileSync(path, "utf-8");

    // In the test runner stdin is piped (isTTY is falsy), so the guard
    // naturally triggers without explicit mocking. Direct command callers see
    // the rejected TtyRequiredError; the CLI entry renders it as one Error line.
    const cap = captureOutput(() => runClean({ all: true }));
    let caught: unknown;
    try {
      await cap.run();
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).name).toBe("TtyRequiredError");
    expect((caught as Error).message).toContain("--all requires an interactive terminal");
    expect((caught as Error).message).toContain("--yes");
    expect((caught as Error).message).toContain("--dry-run");

    expect(process.exitCode).toBe(0);
    expect(cap.stdout).toEqual([]);
    expect(cap.stderr).toEqual([]);
    expect(existsSync(path)).toBe(true);
    expect(readFileSync(path, "utf-8")).toBe(before);
  });

  it("expired cleanup with non-TTY stdin rejects with TtyRequiredError naming --yes/--dry-run and removes nothing", async () => {
    const now = 1_700_000_000_000;
    Date.now = () => now;
    await createCheckpointFile("stale-task", [
      checkpointEntry(
        "stale-task",
        "cp-stale",
        new Date(now - 2 * DEFAULT_CHECKPOINT_TTL_MS).toISOString(),
      ),
    ]);
    const path = join(checkpointsDir(), "stale-task.json");
    const before = readFileSync(path, "utf-8");

    const cap = captureOutput(() => runClean({}));
    let caught: unknown;
    try {
      await cap.run();
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).name).toBe("TtyRequiredError");
    expect((caught as Error).message).toContain("interactive terminal");
    expect((caught as Error).message).toContain("--yes");
    expect((caught as Error).message).toContain("--dry-run");

    expect(process.exitCode).toBe(0);
    expect(cap.stdout).toEqual([]);
    expect(cap.stderr).toEqual([]);
    expect(existsSync(path)).toBe(true);
    expect(readFileSync(path, "utf-8")).toBe(before);
  });

  it('shows "No checkpoint directory found" when .rolebox dir does not exist', async () => {
    const cap = captureOutput(() => runClean({ yes: true }));
    await cap.run();

    const output = cap.stdout.join("");
    expect(output).toContain("No checkpoint directory found");
  });

  it('shows "No expired checkpoints found" when no entries are expired', async () => {
    Date.now = () => 1_700_000_000_000;

    await createCheckpointFile("fresh-task", [
      {
        task_id: "fresh-task",
        checkpoint_id: "cp-fresh",
        phase: "active",
        completed_items: [],
        remaining_items: [],
        // created just now, TTL 1h → far from expired
        created_at: new Date(1_700_000_000_000).toISOString(),
        ttl_ms: 3_600_000,
      },
    ]);

    const freshPath = join(checkpointsDir(), "fresh-task.json");
    expect(existsSync(freshPath)).toBe(true);

    const cap = captureOutput(() => runClean({ yes: true }));
    await cap.run();

    const output = cap.stdout.join("");
    expect(output).toContain("No expired checkpoints found");

    // File must still exist (no cleanup was performed)
    expect(existsSync(freshPath)).toBe(true);
  });

  it("cleans only expired checkpoint files and preserves fresh ones", async () => {
    Date.now = () => 1_700_000_000_000;

    // File A: all entries expired (48h old — well beyond 24h default TTL).
    // cleanupExpired() uses the global DEFAULT_CHECKPOINT_TTL_MS, not per-entry
    // ttl_ms, so entries must be older than 24h to actually be deleted.
    const twoDaysMs = 2 * DEFAULT_CHECKPOINT_TTL_MS;
    await createCheckpointFile("stale-task", [
      {
        task_id: "stale-task",
        checkpoint_id: "cp-stale",
        phase: "old",
        completed_items: ["a"],
        remaining_items: ["b"],
        created_at: new Date(1_700_000_000_000 - twoDaysMs).toISOString(),
        ttl_ms: 100_000,
      },
    ]);

    // File B: all entries fresh (now, TTL 1h)
    await createCheckpointFile("fresh-task", [
      {
        task_id: "fresh-task",
        checkpoint_id: "cp-fresh",
        phase: "current",
        completed_items: [],
        remaining_items: [],
        created_at: new Date(1_700_000_000_000).toISOString(),
        ttl_ms: 3_600_000,
      },
    ]);

    const stalePath = join(checkpointsDir(), "stale-task.json");
    const freshPath = join(checkpointsDir(), "fresh-task.json");

    expect(existsSync(stalePath)).toBe(true);
    expect(existsSync(freshPath)).toBe(true);

    const cap = captureOutput(() => runClean({ yes: true }));
    await cap.run();

    // Stale file must be deleted; fresh file must survive
    expect(existsSync(stalePath)).toBe(false);
    expect(existsSync(freshPath)).toBe(true);

    const output = cap.stdout.join("");
    expect(output).toContain("Found");
    expect(output).toContain("Removed");
  });

  it("skips corrupt checkpoint files gracefully during cleanup", async () => {
    Date.now = () => 1_700_000_000_000;

    // Valid expired file (>24h old, >24h is required for cleanupExpired)
    await createCheckpointFile("good-stale", [
      {
        task_id: "good-stale",
        checkpoint_id: "cp-good",
        phase: "expired",
        completed_items: [],
        remaining_items: [],
        created_at: new Date(
          1_700_000_000_000 - 2 * DEFAULT_CHECKPOINT_TTL_MS,
        ).toISOString(),
        ttl_ms: 100_000,
      },
    ]);

    // Corrupt file (invalid JSON)
    const dir = checkpointsDir();
    await writeFile(join(dir, "corrupt.json"), "{not valid json}", "utf-8");

    const corruptPath = join(dir, "corrupt.json");
    const goodStalePath = join(dir, "good-stale.json");

    expect(existsSync(corruptPath)).toBe(true);
    expect(existsSync(goodStalePath)).toBe(true);

    const cap = captureOutput(() => runClean({ yes: true }));
    await cap.run();

    // Valid expired file should be cleaned; corrupt file must remain
    expect(existsSync(goodStalePath)).toBe(false);
    expect(existsSync(corruptPath)).toBe(true);
  });

  it('shows "No checkpoints found" when directory exists but has no .json files', async () => {
    mkdirSync(checkpointsDir(), { recursive: true });
    await writeFile(
      join(checkpointsDir(), "readme.txt"),
      "not a checkpoint",
      "utf-8",
    );

    const cap = captureOutput(() => runClean({ yes: true }));
    await cap.run();

    const output = cap.stdout.join("");
    expect(output).toContain("No checkpoints found");
  });

  it("--dry-run reports the expired entry count without changing files", async () => {
    const now = 1_700_000_000_000;
    Date.now = () => now;
    const fixture = await writeMixedExpiryFixture(now);
    const corruptPath = join(checkpointsDir(), "corrupt.json");
    writeFileSync(corruptPath, "{not valid json", "utf-8");
    const notesPath = join(checkpointsDir(), "notes.txt");
    writeFileSync(notesPath, "keep", "utf-8");
    const paths = [
      fixture.partialPath,
      fixture.stalePath,
      fixture.freshPath,
      corruptPath,
      notesPath,
    ];
    const before = new Map(paths.map((path) => [path, readFileSync(path, "utf-8")]));
    const listingBefore = readdirSync(checkpointsDir()).sort();

    const cap = captureOutput(() => runCheckpointCli(["clean", "--dry-run"]));
    await cap.run();

    expect(process.exitCode).toBe(0);
    const output = cap.stdout.join("");
    expect(output).toContain("Dry run: would remove 4 expired checkpoint(s).");
    expect(output).not.toContain("Found 4 expired checkpoint(s).");
    expect(cap.stderr).toEqual([]);
    for (const path of paths) {
      expect(existsSync(path)).toBe(true);
      expect(readFileSync(path, "utf-8")).toBe(before.get(path));
    }
    expect(readdirSync(checkpointsDir()).sort()).toEqual(listingBefore);
  });

  it("reports Found/Removed entry counts that match the store's removals", async () => {
    const now = 1_700_000_000_000;
    Date.now = () => now;
    const fixture = await writeMixedExpiryFixture(now);
    const freshBefore = readFileSync(fixture.freshPath, "utf-8");

    const cap = captureOutput(() => runCheckpointCli(["clean", "--yes"]));
    await cap.run();

    expect(process.exitCode).toBe(0);
    const output = cap.stdout.join("");
    expect(output).toContain("Found 4 expired checkpoint(s).");
    expect(output).toContain("Removed 4 expired checkpoint(s).");
    expect(cap.stderr).toEqual([]);

    // Partial file was rewritten with only the fresh entry left.
    const remaining = JSON.parse(
      readFileSync(fixture.partialPath, "utf-8"),
    ) as Array<{ checkpoint_id: string }>;
    expect(remaining.map((entry) => entry.checkpoint_id)).toEqual(["cp-partial-fresh"]);
    expect(existsSync(fixture.stalePath)).toBe(false);
    expect(readFileSync(fixture.freshPath, "utf-8")).toBe(freshBefore);
  });

  it("--all --dry-run previews every checkpoint file without deleting in non-TTY", async () => {
    const now = 1_700_000_000_000;
    Date.now = () => now;
    await createCheckpointFile("fresh-all", [
      checkpointEntry("fresh-all", "cp-fresh-all", new Date(now).toISOString()),
    ]);
    await createCheckpointFile("stale-all", [
      checkpointEntry("stale-all", "cp-stale-all", new Date(now - 2 * DEFAULT_CHECKPOINT_TTL_MS).toISOString()),
    ]);
    writeFileSync(join(checkpointsDir(), "corrupt.json"), "{not valid json", "utf-8");
    writeFileSync(join(checkpointsDir(), "notes.txt"), "keep", "utf-8");
    const paths = [
      join(checkpointsDir(), "fresh-all.json"),
      join(checkpointsDir(), "stale-all.json"),
      join(checkpointsDir(), "corrupt.json"),
      join(checkpointsDir(), "notes.txt"),
    ];
    const before = new Map(paths.map((path) => [path, readFileSync(path, "utf-8")]));
    const listingBefore = readdirSync(checkpointsDir()).sort();

    const cap = captureOutput(() => runCheckpointCli(["clean", "--all", "--dry-run"]));
    await cap.run();

    expect(process.exitCode).toBe(0);
    expect(cap.stdout.join("")).toContain("Dry run: would remove 3 checkpoint file(s).");
    expect(cap.stderr).toEqual([]);
    for (const path of paths) {
      expect(existsSync(path)).toBe(true);
      expect(readFileSync(path, "utf-8")).toBe(before.get(path));
    }
    expect(readdirSync(checkpointsDir()).sort()).toEqual(listingBefore);
  });

  it.each(["--yes", "-y"])(
    "--all %s removes every .json checkpoint non-interactively",
    async (flag) => {
      const now = 1_700_000_000_000;
      Date.now = () => now;
      await createCheckpointFile("fresh-all", [
        checkpointEntry("fresh-all", "cp-fresh-all", new Date(now).toISOString()),
      ]);
      await createCheckpointFile("stale-all", [
        checkpointEntry("stale-all", "cp-stale-all", new Date(now - 2 * DEFAULT_CHECKPOINT_TTL_MS).toISOString()),
      ]);
      writeFileSync(join(checkpointsDir(), "corrupt.json"), "{not valid json", "utf-8");
      writeFileSync(join(checkpointsDir(), "notes.txt"), "keep", "utf-8");

      const cap = captureOutput(() => runCheckpointCli(["clean", "--all", flag]));
      await cap.run();

      expect(process.exitCode).toBe(0);
      expect(cap.stdout.join("")).toContain("Removed 3 checkpoint file(s).");
      expect(cap.stderr).toEqual([]);
      expect(readdirSync(checkpointsDir())).toEqual(["notes.txt"]);
      expect(readFileSync(join(checkpointsDir(), "notes.txt"), "utf-8")).toBe("keep");
    },
  );
});

describe("checkpoint-clean through the real CLI process", () => {
  it("--dry-run previews expired entries and leaves checkpoint files byte-identical", async () => {
    const now = Date.now();
    const expiredAt = new Date(now - 2 * DEFAULT_CHECKPOINT_TTL_MS).toISOString();
    const freshAt = new Date(now).toISOString();
    await createCheckpointFile("partial-task", [
      checkpointEntry("partial-task", "cp-partial-old", expiredAt),
      checkpointEntry("partial-task", "cp-partial-fresh", freshAt),
    ]);
    await createCheckpointFile("stale-task", [
      checkpointEntry("stale-task", "cp-stale", expiredAt),
    ]);
    const paths = [
      join(checkpointsDir(), "partial-task.json"),
      join(checkpointsDir(), "stale-task.json"),
    ];
    const before = new Map(paths.map((path) => [path, readFileSync(path, "utf-8")]));

    const run = runRoleboxCli(["checkpoint", "clean", "--dry-run"], {
      cwd: tmpDir,
      env: isolatedCliEnv(tmpDir),
    });

    expect(run.exitCode, run.stderr).toBe(0);
    expect(run.stdout).toContain("Dry run: would remove 2 expired checkpoint(s).");
    expect(run.stderr).toBe("");
    for (const path of paths) {
      expect(existsSync(path)).toBe(true);
      expect(readFileSync(path, "utf-8")).toBe(before.get(path));
    }
  });

  it.each([
    {
      label: "expired cleanup",
      args: ["clean"],
      message:
        "checkpoint clean requires an interactive terminal for confirmation. Re-run with --yes to remove expired checkpoints or --dry-run to preview.",
    },
    {
      label: "--all cleanup",
      args: ["clean", "--all"],
      message:
        "--all requires an interactive terminal for confirmation. Re-run with --yes to skip the prompt or --dry-run to preview.",
    },
  ])("non-TTY $label exits 1 with one clean Error line and removes nothing", async ({ args, message }) => {
    const now = Date.now();
    const expiredAt = new Date(now - 2 * DEFAULT_CHECKPOINT_TTL_MS).toISOString();
    const freshAt = new Date(now).toISOString();
    await createCheckpointFile("stale-task", [
      checkpointEntry("stale-task", "cp-stale", expiredAt),
    ]);
    await createCheckpointFile("fresh-task", [
      checkpointEntry("fresh-task", "cp-fresh", freshAt),
    ]);
    const paths = [
      join(checkpointsDir(), "stale-task.json"),
      join(checkpointsDir(), "fresh-task.json"),
    ];
    const before = new Map(paths.map((path) => [path, readFileSync(path, "utf-8")]));

    const run = runRoleboxCli(["checkpoint", ...args], {
      cwd: tmpDir,
      env: isolatedCliEnv(tmpDir),
    });

    expect(run.exitCode).toBe(1);
    expect(run.stdout).toBe("");
    expect(run.stderr.trim()).toBe(`Error: ${message}`);
    expect(run.stderr).not.toContain("[cause]");
    expect(run.stderr).not.toMatch(/\n\s+at /);
    for (const path of paths) {
      expect(existsSync(path)).toBe(true);
      expect(readFileSync(path, "utf-8")).toBe(before.get(path));
    }
  });

  it("expired cleanup --yes removes expired entries non-interactively", async () => {
    const now = Date.now();
    const expiredAt = new Date(now - 2 * DEFAULT_CHECKPOINT_TTL_MS).toISOString();
    const freshAt = new Date(now).toISOString();
    await createCheckpointFile("partial-task", [
      checkpointEntry("partial-task", "cp-partial-old", expiredAt),
      checkpointEntry("partial-task", "cp-partial-fresh", freshAt),
    ]);
    await createCheckpointFile("stale-task", [
      checkpointEntry("stale-task", "cp-stale", expiredAt),
    ]);
    const freshPath = join(checkpointsDir(), "partial-task.json");
    const stalePath = join(checkpointsDir(), "stale-task.json");

    const run = runRoleboxCli(["checkpoint", "clean", "--yes"], {
      cwd: tmpDir,
      env: isolatedCliEnv(tmpDir),
    });

    expect(run.exitCode, run.stderr).toBe(0);
    expect(run.stdout).toContain("Found 2 expired checkpoint(s).");
    expect(run.stdout).toContain("Removed 2 expired checkpoint(s).");
    expect(run.stderr).toBe("");
    expect(existsSync(stalePath)).toBe(false);
    const remaining = JSON.parse(readFileSync(freshPath, "utf-8")) as Array<{ checkpoint_id: string }>;
    expect(remaining.map((entry) => entry.checkpoint_id)).toEqual(["cp-partial-fresh"]);
  });

  it("--all --yes removes every .json checkpoint without prompting in a non-TTY", async () => {
    const now = Date.now();
    await createCheckpointFile("fresh-task", [
      checkpointEntry("fresh-task", "cp-fresh", new Date(now).toISOString()),
    ]);
    writeFileSync(join(checkpointsDir(), "corrupt.json"), "{not valid json", "utf-8");
    writeFileSync(join(checkpointsDir(), "notes.txt"), "keep", "utf-8");

    const run = runRoleboxCli(["checkpoint", "clean", "--all", "--yes"], {
      cwd: tmpDir,
      env: isolatedCliEnv(tmpDir),
    });

    expect(run.exitCode, run.stderr).toBe(0);
    expect(run.stdout).toContain("Removed 2 checkpoint file(s).");
    expect(run.stderr).toBe("");
    expect(existsSync(join(checkpointsDir(), "fresh-task.json"))).toBe(false);
    expect(existsSync(join(checkpointsDir(), "corrupt.json"))).toBe(false);
    expect(existsSync(join(checkpointsDir(), "notes.txt"))).toBe(true);
    expect(readFileSync(join(checkpointsDir(), "notes.txt"), "utf-8")).toBe("keep");
  });
});

describe("checkpoint-clean help text", () => {
  it("documents --yes for non-interactive or expired cleanup, not only --all", () => {
    const run = runRoleboxCli(["checkpoint", "clean", "--help"], {
      cwd: tmpDir,
      env: isolatedCliEnv(tmpDir),
    });

    expect(run.exitCode, run.stderr).toBe(0);
    expect(run.stderr).toBe("");
    const yesLine = run.stdout
      .split("\n")
      .find((line) => /(^|\s)-y,\s+--yes(\s|$)/.test(line));
    expect(yesLine).toBeDefined();
    const description = yesLine!.replace(/^\s*-y,\s*--yes\s*/, "");
    expect(description).toContain("confirmation");
    const mentionsNonInteractive = /\bstdin\b|\bTTY\b|non-interactive/i.test(description);
    const mentionsBothModes = /expired/i.test(description) && /--all/i.test(description);
    expect(
      mentionsNonInteractive || mentionsBothModes,
      `--yes help should cover expired-only and --all cleanup: ${description}`,
    ).toBe(true);
  });
});

describe("checkpoint-clean TTY confirmation", () => {
  const cancelSymbol = Symbol("clack.cancel");
  let confirmResult: unknown;
  let calls: {
    intro: string[];
    outro: string[];
    confirm: string[];
    info: string[];
    success: string[];
    cancel: string[];
  };

  beforeEach(() => {
    vi.resetModules();
    Object.defineProperty(process.stdin, "isTTY", {
      value: true,
      configurable: true,
    });
    confirmResult = false;
    calls = { intro: [], outro: [], confirm: [], info: [], success: [], cancel: [] };
    vi.doMock("@clack/prompts", () => ({
      intro: (message: string) => calls.intro.push(message),
      outro: (message: string) => calls.outro.push(message),
      note: () => {},
      log: {
        info: (message: string) => calls.info.push(message),
        success: (message: string) => calls.success.push(message),
        warn: () => {},
        error: () => {},
      },
      confirm: async (options: { message?: string }) => {
        calls.confirm.push(options.message ?? "");
        return confirmResult;
      },
      isCancel: (value: unknown) => value === cancelSymbol,
      cancel: (message?: string) => calls.cancel.push(message ?? ""),
    }));
  });

  afterEach(() => {
    vi.doUnmock("@clack/prompts");
    vi.resetModules();
  });

  async function seedAllFiles(now: number): Promise<{
    jsonPaths: string[];
    notesPath: string;
    before: Map<string, string>;
  }> {
    await createCheckpointFile("fresh-all", [
      checkpointEntry("fresh-all", "cp-fresh-all", new Date(now).toISOString()),
    ]);
    await createCheckpointFile("stale-all", [
      checkpointEntry(
        "stale-all",
        "cp-stale-all",
        new Date(now - 2 * DEFAULT_CHECKPOINT_TTL_MS).toISOString(),
      ),
    ]);
    const corruptPath = join(checkpointsDir(), "corrupt.json");
    writeFileSync(corruptPath, "{not valid json", "utf-8");
    const notesPath = join(checkpointsDir(), "notes.txt");
    writeFileSync(notesPath, "keep", "utf-8");
    const jsonPaths = [
      join(checkpointsDir(), "fresh-all.json"),
      join(checkpointsDir(), "stale-all.json"),
      corruptPath,
    ];
    const allPaths = [...jsonPaths, notesPath];
    return {
      jsonPaths,
      notesPath,
      before: new Map(allPaths.map((path) => [path, readFileSync(path, "utf-8")])),
    };
  }

  async function seedExpiredFixture(now: number): Promise<{
    partialPath: string;
    stalePath: string;
    freshPath: string;
    allPaths: string[];
    before: Map<string, string>;
    listingBefore: string[];
  }> {
    const fixture = await writeMixedExpiryFixture(now);
    const allPaths = [fixture.partialPath, fixture.stalePath, fixture.freshPath];
    return {
      ...fixture,
      allPaths,
      before: new Map(allPaths.map((path) => [path, readFileSync(path, "utf-8")])),
      listingBefore: readdirSync(checkpointsDir()).sort(),
    };
  }

  async function runFreshClean(rawArgs: string[]): Promise<void> {
    const { default: freshCheckpointCommand } = await import(
      "../../../src/cli/commands/checkpoint.ts"
    );
    await runCommand(freshCheckpointCommand, { rawArgs });
  }

  it.each([
    { label: "declined", result: false },
    { label: "cancelled", result: cancelSymbol },
  ])(
    "leaves every checkpoint file byte-identical when confirmation is $label",
    async ({ result }) => {
      const now = 1_700_000_000_000;
      Date.now = () => now;
      const fixture = await seedAllFiles(now);
      const listingBefore = readdirSync(checkpointsDir()).sort();
      confirmResult = result;

      await runFreshClean(["clean", "--all"]);

      expect(process.exitCode).toBe(0);
      expect(calls.intro).toEqual(["checkpoint clean"]);
      expect(calls.confirm).toEqual(["Remove ALL checkpoints? This cannot be undone."]);
      expect(calls.cancel).toEqual(["Operation cancelled."]);
      expect(calls.success).toEqual([]);
      for (const [path, content] of fixture.before) {
        expect(existsSync(path)).toBe(true);
        expect(readFileSync(path, "utf-8")).toBe(content);
      }
      expect(readdirSync(checkpointsDir()).sort()).toEqual(listingBefore);
    },
  );

  it("removes every .json checkpoint including corrupt files when confirmation is accepted", async () => {
    const now = 1_700_000_000_000;
    Date.now = () => now;
    const fixture = await seedAllFiles(now);
    confirmResult = true;

    await runFreshClean(["clean", "--all"]);

    expect(process.exitCode).toBe(0);
    expect(calls.intro).toEqual(["checkpoint clean"]);
    expect(calls.confirm).toEqual(["Remove ALL checkpoints? This cannot be undone."]);
    expect(calls.cancel).toEqual([]);
    expect(calls.success).toEqual(["Removed 3 checkpoint file(s)."]);
    for (const path of fixture.jsonPaths) expect(existsSync(path)).toBe(false);
    expect(existsSync(fixture.notesPath)).toBe(true);
    expect(readFileSync(fixture.notesPath, "utf-8")).toBe("keep");
    expect(readdirSync(checkpointsDir())).toEqual(["notes.txt"]);
  });

  it("does not prompt when --all --yes is passed on a TTY", async () => {
    const now = 1_700_000_000_000;
    Date.now = () => now;
    const fixture = await seedAllFiles(now);
    confirmResult = true;

    await runFreshClean(["clean", "--all", "--yes"]);

    expect(process.exitCode).toBe(0);
    expect(calls.confirm).toEqual([]);
    expect(calls.success).toEqual(["Removed 3 checkpoint file(s)."]);
    for (const path of fixture.jsonPaths) expect(existsSync(path)).toBe(false);
    expect(readdirSync(checkpointsDir())).toEqual(["notes.txt"]);
  });

  it("previews --all --dry-run on a TTY without prompting or mutating", async () => {
    const now = 1_700_000_000_000;
    Date.now = () => now;
    const fixture = await seedAllFiles(now);

    await runFreshClean(["clean", "--all", "--dry-run"]);

    expect(process.exitCode).toBe(0);
    expect(calls.confirm).toEqual([]);
    expect(calls.info).toContain("Dry run: would remove 3 checkpoint file(s).");
    expect(calls.success).toEqual([]);
    for (const [path, content] of fixture.before) {
      expect(existsSync(path)).toBe(true);
      expect(readFileSync(path, "utf-8")).toBe(content);
    }
  });

  it.each([
    { label: "declined", result: false },
    { label: "cancelled", result: cancelSymbol },
  ])(
    "leaves expired-only fixtures byte-identical when expired confirmation is $label",
    async ({ result }) => {
      const now = 1_700_000_000_000;
      Date.now = () => now;
      const fixture = await seedExpiredFixture(now);
      confirmResult = result;

      await runFreshClean(["clean"]);

      expect(process.exitCode).toBe(0);
      expect(calls.intro).toEqual(["checkpoint clean"]);
      expect(calls.confirm).toEqual(["Remove expired checkpoints? This cannot be undone."]);
      expect(calls.cancel).toEqual(["Operation cancelled."]);
      expect(calls.success).toEqual([]);
      for (const [path, content] of fixture.before) {
        expect(existsSync(path)).toBe(true);
        expect(readFileSync(path, "utf-8")).toBe(content);
      }
      expect(readdirSync(checkpointsDir()).sort()).toEqual(fixture.listingBefore);
    },
  );

  it("removes and rewrites only expired entries when expired confirmation is accepted", async () => {
    const now = 1_700_000_000_000;
    Date.now = () => now;
    const fixture = await seedExpiredFixture(now);
    confirmResult = true;

    await runFreshClean(["clean"]);

    expect(process.exitCode).toBe(0);
    expect(calls.intro).toEqual(["checkpoint clean"]);
    expect(calls.confirm).toEqual(["Remove expired checkpoints? This cannot be undone."]);
    expect(calls.cancel).toEqual([]);
    expect(calls.info).toEqual(["Found 4 expired checkpoint(s)."]);
    expect(calls.success).toEqual(["Removed 4 expired checkpoint(s)."]);
    const remaining = JSON.parse(
      readFileSync(fixture.partialPath, "utf-8"),
    ) as Array<{ checkpoint_id: string }>;
    expect(remaining.map((entry) => entry.checkpoint_id)).toEqual(["cp-partial-fresh"]);
    expect(existsSync(fixture.stalePath)).toBe(false);
    expect(readFileSync(fixture.freshPath, "utf-8")).toBe(fixture.before.get(fixture.freshPath));
    expect(readdirSync(checkpointsDir()).sort()).toEqual(["fresh-task.json", "partial-task.json"]);
  });

  it.each([
    { flag: "--yes", mutates: true },
    { flag: "--dry-run", mutates: false },
  ])("expired clean with $flag skips the prompt on a TTY", async ({ flag, mutates }) => {
    const now = 1_700_000_000_000;
    Date.now = () => now;
    const fixture = await seedExpiredFixture(now);
    confirmResult = true;

    await runFreshClean(["clean", flag]);

    expect(process.exitCode).toBe(0);
    expect(calls.confirm).toEqual([]);
    expect(calls.cancel).toEqual([]);
    if (mutates) {
      expect(calls.info).toEqual(["Found 4 expired checkpoint(s)."]);
      expect(calls.success).toEqual(["Removed 4 expired checkpoint(s)."]);
      const remaining = JSON.parse(
        readFileSync(fixture.partialPath, "utf-8"),
      ) as Array<{ checkpoint_id: string }>;
      expect(remaining.map((entry) => entry.checkpoint_id)).toEqual(["cp-partial-fresh"]);
      expect(existsSync(fixture.stalePath)).toBe(false);
    } else {
      expect(calls.info).toContain("Dry run: would remove 4 expired checkpoint(s).");
      expect(calls.success).toEqual([]);
      for (const [path, content] of fixture.before) {
        expect(existsSync(path)).toBe(true);
        expect(readFileSync(path, "utf-8")).toBe(content);
      }
      expect(readdirSync(checkpointsDir()).sort()).toEqual(fixture.listingBefore);
    }
  });
});

describe("checkpoint-clean --json through the real CLI", () => {
  function setupRoot() {
    const root = mkdtempSync(join(tmpdir(), "checkpoint-clean-json-"));
    const env = isolatedCliEnv(root);
    const dir = join(root, ".rolebox", "state", "checkpoints");
    mkdirSync(dir, { recursive: true });
    return { root, env, dir };
  }

  function writeEntries(dir: string, taskId: string, entries: unknown[]): string {
    const path = join(dir, `${taskId}.json`);
    writeFileSync(path, JSON.stringify(entries), "utf-8");
    return path;
  }

  function validEntry(taskId: string, checkpointId: string, createdAt: string): Record<string, unknown> {
    return {
      task_id: taskId,
      checkpoint_id: checkpointId,
      phase: "executing",
      completed_items: [],
      remaining_items: [],
      created_at: createdAt,
      ttl_ms: DEFAULT_CHECKPOINT_TTL_MS,
    };
  }

  it("previews expired cleanup as JSON with exit 0 and no mutation", () => {
    const { root, env, dir } = setupRoot();
    try {
      const now = Date.now();
      const stalePath = writeEntries(dir, "stale-task", [{
        ...validEntry("stale-task", "cp-stale", new Date(now - 2 * DEFAULT_CHECKPOINT_TTL_MS).toISOString()),
        completed_items: ["done"],
        remaining_items: ["todo"],
      }]);
      const freshPath = writeEntries(dir, "fresh-task", [
        validEntry("fresh-task", "cp-fresh", new Date(now).toISOString()),
      ]);
      const beforeStale = readFileSync(stalePath, "utf-8");
      const beforeFresh = readFileSync(freshPath, "utf-8");

      const result = runRoleboxCli(["checkpoint", "clean", "--dry-run", "--json"], {
        cwd: root,
        env,
      });
      expect(result.exitCode, result.stderr).toBe(0);
      expect(result.stderr).toBe("");
      expect(JSON.parse(result.stdout)).toEqual({
        mode: "expired",
        dryRun: true,
        directoryExists: true,
        filesScanned: 2,
        matchedEntries: 1,
        removedEntries: 1,
        removedFiles: 1,
        rewrittenFiles: 0,
      });
      expect(readFileSync(stalePath, "utf-8")).toBe(beforeStale);
      expect(readFileSync(freshPath, "utf-8")).toBe(beforeFresh);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("removes every checkpoint with --all --yes --json and reports counts", () => {
    const { root, env, dir } = setupRoot();
    try {
      const now = new Date().toISOString();
      const first = writeEntries(dir, "task-a", [validEntry("task-a", "cp-a", now)]);
      const second = writeEntries(dir, "task-b", [validEntry("task-b", "cp-b", now)]);

      const result = runRoleboxCli(["checkpoint", "clean", "--all", "--yes", "--json"], {
        cwd: root,
        env,
      });
      expect(result.exitCode, result.stderr).toBe(0);
      expect(result.stderr).toBe("");
      expect(JSON.parse(result.stdout)).toEqual({
        mode: "all",
        dryRun: false,
        directoryExists: true,
        filesScanned: 2,
        matchedEntries: 2,
        removedEntries: 2,
        removedFiles: 2,
        rewrittenFiles: 0,
      });
      expect(existsSync(first)).toBe(false);
      expect(existsSync(second)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("requires --yes for --json on non-TTY stdin without mutating files", () => {
    const { root, env, dir } = setupRoot();
    try {
      const now = Date.now();
      const stalePath = writeEntries(dir, "stale-task", [
        validEntry("stale-task", "cp-stale", new Date(now - 2 * DEFAULT_CHECKPOINT_TTL_MS).toISOString()),
      ]);
      const before = readFileSync(stalePath, "utf-8");

      const result = runRoleboxCli(["checkpoint", "clean", "--json"], { cwd: root, env });
      expect(result.exitCode).toBe(1);
      expect(result.stdout).toBe("");
      expect(result.stderr.trim()).toBe(
        "Error: `checkpoint clean --json` is non-interactive; re-run with --yes to remove checkpoints or --dry-run to preview.",
      );
      expect(readFileSync(stalePath, "utf-8")).toBe(before);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("reports no directory and zero counts in JSON preview mode", () => {
    const root = mkdtempSync(join(tmpdir(), "checkpoint-clean-json-empty-"));
    try {
      const result = runRoleboxCli(["checkpoint", "clean", "--dry-run", "--json"], {
        cwd: root,
        env: isolatedCliEnv(root),
      });
      expect(result.exitCode, result.stderr).toBe(0);
      expect(result.stderr).toBe("");
      expect(JSON.parse(result.stdout)).toEqual({
        mode: "expired",
        dryRun: true,
        directoryExists: false,
        filesScanned: 0,
        matchedEntries: 0,
        removedEntries: 0,
        removedFiles: 0,
        rewrittenFiles: 0,
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
