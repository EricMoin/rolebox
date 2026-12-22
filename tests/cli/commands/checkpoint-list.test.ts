/**
 * Tests for checkpoint-list CLI command.
 *
 * Tests cover: directory-not-found, empty directory, valid table output,
 * --task filtering, corrupt JSON files, formatExpiresIn boundaries
 * (expired, seconds, minutes, hours, days), and created_at sort order.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { stripAnsi } from "../../../src/utils/text-format.ts";

// ── Shared setup ───────────────────────────────────────────────────

let tmpDir: string;
let origCwd: () => string;
let origDateNow: () => number;

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), "checkpoint-list-"));
  origCwd = process.cwd;
  process.cwd = () => tmpDir;
  origDateNow = Date.now;
});

afterEach(() => {
  process.cwd = origCwd;
  Date.now = origDateNow;
  rmSync(tmpDir, { recursive: true, force: true });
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

function captureLogs(
  fn: () => Promise<void>,
): { logs: string[]; run: () => Promise<void> } {
  const logs: string[] = [];
  const origLog = console.log;
  console.log = (...args: any[]) => {
    logs.push(args.join(" "));
  };
  return {
    logs,
    run: async () => {
      try {
        await fn();
      } finally {
        console.log = origLog;
      }
    },
  };
}

/** Call checkpoint-list's run() with citty-compatible args. */
async function runList(args: { task?: string; json?: boolean }): Promise<void> {
  const mod = await import(
    "../../../src/cli/commands/checkpoint/checkpoint-list.ts"
  );
  await (mod.listCommand.run as any)({ args: { ...args, _: [] } });
}

// ── Tests ──────────────────────────────────────────────────────────

describe("checkpoint-list", () => {
  it('shows "No checkpoint directory found" when .rolebox dir does not exist', async () => {
    const { logs, run } = captureLogs(() => runList({}));
    await run();
    expect(
      logs.some((l) => l.includes("No checkpoint directory found")),
    ).toBe(true);
  });

  it('shows "No checkpoints found" when directory is empty (no files)', async () => {
    mkdirSync(checkpointsDir(), { recursive: true });

    const { logs, run } = captureLogs(() => runList({}));
    await run();
    expect(logs.some((l) => l.includes("No checkpoints found"))).toBe(true);
  });

  it('shows "No checkpoints found" when directory exists but has no .json files', async () => {
    mkdirSync(checkpointsDir(), { recursive: true });
    await writeFile(
      join(checkpointsDir(), "README.txt"),
      "not a checkpoint",
      "utf-8",
    );

    const { logs, run } = captureLogs(() => runList({}));
    await run();
    expect(logs.some((l) => l.includes("No checkpoints found"))).toBe(true);
  });

  it("displays table with column headers for valid checkpoint entries", async () => {
    await createCheckpointFile("task-1", [
      {
        task_id: "task-1",
        checkpoint_id: "cp-001",
        phase: "research",
        completed_items: ["step-a", "step-b"],
        remaining_items: ["step-c"],
        created_at: "2026-07-15T10:00:00.000Z",
      },
    ]);

    const { logs, run } = captureLogs(() => runList({}));
    await run();

    const allOutput = logs.join("\n");
    // Column headers (plain text within ANSI codes)
    expect(allOutput).toContain("Task ID");
    expect(allOutput).toContain("CP ID");
    expect(allOutput).toContain("Phase");
    expect(allOutput).toContain("Done");
    expect(allOutput).toContain("Rem");
    expect(allOutput).toContain("Created");
    expect(allOutput).toContain("Expires");
    // Data values present
    expect(allOutput).toContain("task-1");
    expect(allOutput).toContain("cp-001");
    expect(allOutput).toContain("research");
    // Counts
    expect(allOutput).toContain("2"); // completed_items length
    expect(allOutput).toContain("1"); // remaining_items length
    // Timestamp
    expect(allOutput).toContain("2026-07-15 10:00:00");
  });

  it("sorts entries by created_at descending (most recent first)", async () => {
    await createCheckpointFile("task-1", [
      {
        task_id: "task-1",
        checkpoint_id: "cp-old",
        phase: "phase-a",
        completed_items: [],
        remaining_items: [],
        created_at: "2026-01-01T00:00:00.000Z",
      },
    ]);
    await createCheckpointFile("task-2", [
      {
        task_id: "task-2",
        checkpoint_id: "cp-new",
        phase: "phase-b",
        completed_items: [],
        remaining_items: [],
        created_at: "2026-07-15T00:00:00.000Z",
      },
    ]);

    const { logs, run } = captureLogs(() => runList({}));
    await run();

    const allOutput = logs.join("\n");
    // Most recent first: task-2 (July) should appear before task-1 (Jan)
    const task1Index = allOutput.indexOf("task-1");
    const task2Index = allOutput.indexOf("task-2");
    expect(task2Index).toBeLessThan(task1Index);
  });

  it("--task filter only shows matching task ID", async () => {
    await createCheckpointFile("task-alpha", [
      {
        task_id: "task-alpha",
        checkpoint_id: "cp-alpha",
        phase: "impl",
        completed_items: ["a"],
        remaining_items: ["b"],
        created_at: "2026-07-15T12:00:00.000Z",
      },
    ]);
    await createCheckpointFile("task-beta", [
      {
        task_id: "task-beta",
        checkpoint_id: "cp-beta",
        phase: "review",
        completed_items: [],
        remaining_items: ["x"],
        created_at: "2026-07-15T13:00:00.000Z",
      },
    ]);

    const { logs, run } = captureLogs(() => runList({ task: "task-alpha" }));
    await run();

    const allOutput = logs.join("\n");
    expect(allOutput).toContain("task-alpha");
    expect(allOutput).toContain("cp-alpha");
    expect(allOutput).not.toContain("task-beta");
    expect(allOutput).not.toContain("cp-beta");
  });

  it("handles corrupt JSON files gracefully (skips them)", async () => {
    await createCheckpointFile("good-task", [
      {
        task_id: "good-task",
        checkpoint_id: "cp-good",
        phase: "ok",
        completed_items: [],
        remaining_items: [],
        created_at: "2026-07-15T12:00:00.000Z",
      },
    ]);

    // Write corrupt JSON
    const dir = checkpointsDir();
    await writeFile(join(dir, "bad-task.json"), "{invalid json!", "utf-8");

    const { logs, run } = captureLogs(() => runList({}));
    await run();

    const allOutput = logs.join("\n");
    // Good task's data should be present
    expect(allOutput).toContain("good-task");
    expect(allOutput).toContain("cp-good");
    // Should NOT crash or show "bad-task"
    expect(allOutput).not.toContain("bad-task");
  });

  it('shows "No checkpoints found" when all files are corrupt', async () => {
    const dir = checkpointsDir();
    mkdirSync(dir, { recursive: true });
    await writeFile(join(dir, "corrupt-1.json"), "not json at all", "utf-8");
    await writeFile(join(dir, "corrupt-2.json"), "{truncated", "utf-8");

    const { logs, run } = captureLogs(() => runList({}));
    await run();
    expect(logs.some((l) => l.includes("No checkpoints found"))).toBe(true);
  });

  // ── formatExpiresIn boundary tests (tested indirectly via command output) ──

  it('formatExpiresIn: shows "expired" when remaining <= 0', async () => {
    Date.now = () => 1_700_000_000_000;

    await createCheckpointFile("task-exp", [
      {
        task_id: "task-exp",
        checkpoint_id: "cp-exp",
        phase: "done",
        completed_items: [],
        remaining_items: [],
        // 100s before frozen-now, TTL only 50s → remaining = -50s → expired
        created_at: new Date(1_700_000_000_000 - 100_000).toISOString(),
        ttl_ms: 50_000,
      },
    ]);

    const { logs, run } = captureLogs(() => runList({}));
    await run();

    const allOutput = logs.join("\n");
    expect(allOutput).toContain("expired");
  });

  it('formatExpiresIn: shows seconds when remaining < 60s', async () => {
    Date.now = () => 1_700_000_000_000;

    await createCheckpointFile("task-sec", [
      {
        task_id: "task-sec",
        checkpoint_id: "cp-sec",
        phase: "fast",
        completed_items: [],
        remaining_items: [],
        // 5s before frozen-now, TTL 60s → remaining = 55s → "55s"
        created_at: new Date(1_700_000_000_000 - 5_000).toISOString(),
        ttl_ms: 60_000,
      },
    ]);

    const { logs, run } = captureLogs(() => runList({}));
    await run();

    const allOutput = logs.join("\n");
    expect(allOutput).toMatch(/\d+s/);
  });

  it('formatExpiresIn: shows minutes when remaining < 60m', async () => {
    Date.now = () => 1_700_000_000_000;

    await createCheckpointFile("task-min", [
      {
        task_id: "task-min",
        checkpoint_id: "cp-min",
        phase: "medium",
        completed_items: [],
        remaining_items: [],
        // 60s before frozen-now, TTL 1h → remaining = 3540s = 59m → "59m"
        created_at: new Date(1_700_000_000_000 - 60_000).toISOString(),
        ttl_ms: 3_600_000,
      },
    ]);

    const { logs, run } = captureLogs(() => runList({}));
    await run();

    const allOutput = logs.join("\n");
    expect(allOutput).toMatch(/\d+m/);
  });

  it('formatExpiresIn: shows hours when remaining < 24h', async () => {
    Date.now = () => 1_700_000_000_000;

    await createCheckpointFile("task-hr", [
      {
        task_id: "task-hr",
        checkpoint_id: "cp-hr",
        phase: "long",
        completed_items: [],
        remaining_items: [],
        // 1h before frozen-now, TTL 24h → remaining = 23h → "23h"
        created_at: new Date(1_700_000_000_000 - 3_600_000).toISOString(),
        ttl_ms: 86_400_000,
      },
    ]);

    const { logs, run } = captureLogs(() => runList({}));
    await run();

    const allOutput = logs.join("\n");
    expect(allOutput).toMatch(/\d+h/);
  });

  it('formatExpiresIn: shows days when remaining >= 24h', async () => {
    Date.now = () => 1_700_000_000_000;

    await createCheckpointFile("task-day", [
      {
        task_id: "task-day",
        checkpoint_id: "cp-day",
        phase: "longhaul",
        completed_items: [],
        remaining_items: [],
        // now (same as frozen), TTL 48h → remaining = 48h → "2d"
        created_at: new Date(1_700_000_000_000).toISOString(),
        ttl_ms: 172_800_000,
      },
    ]);

    const { logs, run } = captureLogs(() => runList({}));
    await run();

    const allOutput = logs.join("\n");
    expect(allOutput).toMatch(/\d+d/);
  });

  it('formatExpiresIn: all five boundaries in a single table', async () => {
    Date.now = () => 1_700_000_000_000;

    await createCheckpointFile("boundary-test", [
      {
        task_id: "boundary-test",
        checkpoint_id: "cp-exp",
        phase: "expired",
        completed_items: [],
        remaining_items: [],
        created_at: new Date(1_700_000_000_000 - 100_000).toISOString(),
        ttl_ms: 50_000,
      },
      {
        task_id: "boundary-test",
        checkpoint_id: "cp-sec",
        phase: "seconds",
        completed_items: [],
        remaining_items: [],
        created_at: new Date(1_700_000_000_000 - 5_000).toISOString(),
        ttl_ms: 60_000,
      },
      {
        task_id: "boundary-test",
        checkpoint_id: "cp-min",
        phase: "minutes",
        completed_items: [],
        remaining_items: [],
        created_at: new Date(1_700_000_000_000 - 60_000).toISOString(),
        ttl_ms: 3_600_000,
      },
      {
        task_id: "boundary-test",
        checkpoint_id: "cp-hr",
        phase: "hours",
        completed_items: [],
        remaining_items: [],
        created_at: new Date(1_700_000_000_000 - 3_600_000).toISOString(),
        ttl_ms: 86_400_000,
      },
      {
        task_id: "boundary-test",
        checkpoint_id: "cp-day",
        phase: "days",
        completed_items: [],
        remaining_items: [],
        created_at: new Date(1_700_000_000_000).toISOString(),
        ttl_ms: 172_800_000,
      },
    ]);

    const { logs, run } = captureLogs(() => runList({}));
    await run();

    const allOutput = logs.join("\n");
    expect(allOutput).toContain("expired");
    expect(allOutput).toMatch(/\d+s/);
    expect(allOutput).toMatch(/\d+m/);
    expect(allOutput).toMatch(/\d+h/);
    expect(allOutput).toMatch(/\d+d/);
  });

  it("uses DEFAULT_CHECKPOINT_TTL_MS when ttl_ms is absent from entry", async () => {
    Date.now = () => 1_700_000_000_000;

    await createCheckpointFile("task-default-ttl", [
      {
        task_id: "task-default-ttl",
        checkpoint_id: "cp-default",
        phase: "test",
        completed_items: [],
        remaining_items: [],
        // No ttl_ms → uses default 86_400_000 (24h)
        // 1h before frozen-now → remaining = 23h → "23h"
        created_at: new Date(1_700_000_000_000 - 3_600_000).toISOString(),
        // ttl_ms intentionally omitted
      },
    ]);

    const { logs, run } = captureLogs(() => runList({}));
    await run();

    const allOutput = logs.join("\n");
    expect(allOutput).toMatch(/\d+h/);
    expect(allOutput).toContain("task-default-ttl");
  });

  it("handles entries with empty completed_items and remaining_items", async () => {
    await createCheckpointFile("empty-lists", [
      {
        task_id: "empty-lists",
        checkpoint_id: "cp-empty",
        phase: "started",
        completed_items: [],
        remaining_items: [],
        created_at: "2026-07-15T10:00:00.000Z",
      },
    ]);

    const { logs, run } = captureLogs(() => runList({}));
    await run();

    const allOutput = logs.join("\n");
    expect(allOutput).toContain("empty-lists");
    expect(allOutput).toContain("cp-empty");
    expect(allOutput).toContain("started");
    // Zero counts should be visible
    expect(allOutput).toContain(" 0 ");
  });

  it("handles missing completed_items / remaining_items fields gracefully", async () => {
    await createCheckpointFile("missing-fields", [
      {
        task_id: "missing-fields",
        checkpoint_id: "cp-missing",
        phase: "progress",
        // Neither completed_items nor remaining_items provided
        created_at: "2026-07-16T00:00:00.000Z",
      } as any,
    ]);

    const { logs, run } = captureLogs(() => runList({}));
    await run();

    const allOutput = logs.join("\n");
    expect(allOutput).toContain("missing-fields");
    expect(allOutput).toContain("cp-missing");
    // Should show 0 for both missing arrays
    expect(allOutput).toContain(" 0 ");
  });

  it("shows multiple checkpoints within a single task file", async () => {
    await createCheckpointFile("multi-cp-task", [
      {
        task_id: "multi-cp-task",
        checkpoint_id: "cp-001",
        phase: "research",
        completed_items: ["a"],
        remaining_items: ["b", "c"],
        created_at: "2026-07-15T10:00:00.000Z",
      },
      {
        task_id: "multi-cp-task",
        checkpoint_id: "cp-002",
        phase: "implementation",
        completed_items: ["d", "e"],
        remaining_items: ["f"],
        created_at: "2026-07-15T11:00:00.000Z",
      },
    ]);

    const { logs, run } = captureLogs(() => runList({}));
    await run();

    const allOutput = logs.join("\n");
    expect(allOutput).toContain("cp-001");
    expect(allOutput).toContain("cp-002");
    expect(allOutput).toContain("research");
    expect(allOutput).toContain("implementation");
    // cp-002 (later) should appear first (descending sort)
    const cp001Idx = allOutput.indexOf("cp-001");
    const cp002Idx = allOutput.indexOf("cp-002");
    expect(cp002Idx).toBeLessThan(cp001Idx);
  });

  it("handles --task filter that matches no entries gracefully", async () => {
    await createCheckpointFile("task-xyz", [
      {
        task_id: "task-xyz",
        checkpoint_id: "cp-xyz",
        phase: "test",
        completed_items: [],
        remaining_items: [],
        created_at: "2026-07-15T10:00:00.000Z",
      },
    ]);

    const { logs, run } = captureLogs(() =>
      runList({ task: "nonexistent-task" }),
    );
    await run();

    expect(logs.some((l) => l.includes("No checkpoints found"))).toBe(true);
  });

  // ── Malformed created_at (copied unvalidated from JSON) ─────────────

  it("renders a malformed created_at as unknown instead of throwing", async () => {
    const dir = checkpointsDir();
    mkdirSync(dir, { recursive: true });
    await writeFile(
      join(dir, "bad-dates.json"),
      JSON.stringify([
        {
          task_id: "bad-dates",
          checkpoint_id: "cp-non-iso",
          phase: "impl",
          completed_items: [],
          remaining_items: [],
          created_at: "not-a-date",
          ttl_ms: 86_400_000,
        },
        {
          task_id: "bad-dates",
          checkpoint_id: "cp-missing",
          phase: "impl",
          completed_items: [],
          remaining_items: [],
          // created_at intentionally omitted
          ttl_ms: 86_400_000,
        },
      ]),
      "utf-8",
    );

    const { logs, run } = captureLogs(() => runList({}));
    await run();

    const allOutput = logs.join("\n");
    expect(allOutput).toContain("cp-non-iso");
    expect(allOutput).toContain("cp-missing");
    // Both rows degrade in both the Created and the Expires column.
    expect(allOutput.split("unknown").length - 1).toBeGreaterThanOrEqual(4);
    expect(allOutput).not.toContain("Invalid Date");
    expect(allOutput).not.toContain("NaN");
  });

  it("sorts an unparseable created_at last instead of producing NaN order", async () => {
    await createCheckpointFile("task-order", [
      {
        task_id: "task-order",
        checkpoint_id: "cp-mid",
        phase: "p",
        completed_items: [],
        remaining_items: [],
        created_at: "2026-07-10T00:00:00.000Z",
      },
      {
        task_id: "task-order",
        checkpoint_id: "cp-bad",
        phase: "p",
        completed_items: [],
        remaining_items: [],
        created_at: "nope",
      },
      {
        task_id: "task-order",
        checkpoint_id: "cp-new",
        phase: "p",
        completed_items: [],
        remaining_items: [],
        created_at: "2026-07-15T00:00:00.000Z",
      },
    ]);

    const { logs, run } = captureLogs(() => runList({}));
    await run();

    const allOutput = logs.join("\n");
    expect(allOutput.indexOf("cp-new")).toBeLessThan(allOutput.indexOf("cp-mid"));
    expect(allOutput.indexOf("cp-mid")).toBeLessThan(allOutput.indexOf("cp-bad"));
  });

  // ── Malformed entry fields (copied unvalidated from JSON) ───────────

  it("renders placeholders for a malformed entry and still lists later entries", async () => {
    const dir = checkpointsDir();
    mkdirSync(dir, { recursive: true });
    await writeFile(
      join(dir, "task-malformed.json"),
      JSON.stringify([
        {
          task_id: 42,
          // checkpoint_id and phase intentionally omitted
          completed_items: { done: 3 },
          remaining_items: "not-an-array",
          created_at: "2026-07-15T10:00:00.000Z",
          ttl_ms: 86_400_000,
        },
        {
          task_id: "task-malformed",
          checkpoint_id: "cp-valid",
          phase: "ok",
          completed_items: ["a"],
          remaining_items: [],
          created_at: "2026-07-15T09:00:00.000Z",
          ttl_ms: 86_400_000,
        },
      ]),
      "utf-8",
    );

    const { logs, run } = captureLogs(() => runList({}));
    await run();

    const lines = logs.map(stripAnsi);
    const rows = lines.filter(
      (l) => l.startsWith("  ") && l.includes("task-malformed"),
    );
    expect(rows.length).toBe(2);

    // Malformed entry: the non-string task_id falls back to the file name, the
    // missing checkpoint_id / phase render as "-" and the non-array counts as 0.
    const expectedMalformed =
      "  " +
      "task-malformed".padEnd(20) +
      " " +
      "-".padEnd(22) +
      " " +
      "-".padEnd(16) +
      " " +
      "0".padEnd(6) +
      " " +
      "0".padEnd(6) +
      " " +
      "2026-07-15 10:00:00";
    expect(rows[0]).toContain(expectedMalformed);

    // The valid entry that follows still renders — one malformed entry no
    // longer aborts the whole command.
    expect(rows[1]).toContain("cp-valid");

    const allOutput = lines.join("\n");
    expect(allOutput).not.toContain("undefined");
    expect(allOutput).not.toContain("NaN");
  });
});

describe("checkpoint-list display safety", () => {
  it("escapes control characters from checkpoint fields", async () => {
    await createCheckpointFile("hostile-task", [
      {
        task_id: "t\u001b[31m",
        checkpoint_id: "c\u0007",
        phase: "p\u2028",
        completed_items: [],
        remaining_items: [],
        created_at: "2026-07-15T10:00:00.000Z",
      },
    ]);

    const { logs, run } = captureLogs(() => runList({}));
    await run();
    const output = logs.join("\n");

    expect(output).not.toContain("t\u001b[31m");
    expect(output).not.toContain("\u0007");
    expect(output).not.toContain("\u2028");
    expect(stripAnsi(output)).not.toContain("\u001b");
    expect(output).toContain("t\\x1B[31m");
    expect(output).toContain("c\\x07");
    expect(output).toContain("p\\x2028");
  });
});

describe("checkpoint-list --json", () => {
  it("emits directoryExists:false and an empty list when no directory exists", async () => {
    const { logs, run } = captureLogs(() => runList({ json: true }));
    await run();

    expect(logs).toHaveLength(1);
    expect(JSON.parse(logs[0]!)).toEqual({
      directoryExists: false,
      checkpoints: [],
    });
  });

  it("emits camelCase checkpoint fields sorted newest first", async () => {
    await createCheckpointFile("older-task", [{
      task_id: "older-task",
      checkpoint_id: "cp-old",
      phase: "planning",
      completed_items: ["a"],
      remaining_items: ["b", "c"],
      created_at: "2024-01-01T00:00:00.000Z",
      ttl_ms: 3_600_000,
    }]);
    await createCheckpointFile("newer-task", [{
      task_id: "newer-task",
      checkpoint_id: "cp-new",
      phase: "executing",
      completed_items: [],
      remaining_items: [],
      created_at: "2024-01-02T00:00:00.000Z",
    }]);

    const { logs, run } = captureLogs(() => runList({ json: true }));
    await run();

    expect(logs).toHaveLength(1);
    const parsed = JSON.parse(logs[0]!);
    expect(parsed).toEqual({
      directoryExists: true,
      checkpoints: [
        {
          taskId: "newer-task",
          checkpointId: "cp-new",
          phase: "executing",
          completed: 0,
          remaining: 0,
          createdAt: "2024-01-02T00:00:00.000Z",
          ttlMs: 86_400_000,
        },
        {
          taskId: "older-task",
          checkpointId: "cp-old",
          phase: "planning",
          completed: 1,
          remaining: 2,
          createdAt: "2024-01-01T00:00:00.000Z",
          ttlMs: 3_600_000,
        },
      ],
    });
  });

  it("applies --task filtering in JSON mode", async () => {
    await createCheckpointFile("task-a", [{
      task_id: "task-a",
      checkpoint_id: "cp-a",
      phase: "p",
      completed_items: [],
      remaining_items: [],
      created_at: "2024-01-01T00:00:00.000Z",
    }]);
    await createCheckpointFile("task-b", [{
      task_id: "task-b",
      checkpoint_id: "cp-b",
      phase: "p",
      completed_items: [],
      remaining_items: [],
      created_at: "2024-01-02T00:00:00.000Z",
    }]);

    const { logs, run } = captureLogs(() => runList({ json: true, task: "task-b" }));
    await run();

    const parsed = JSON.parse(logs.join("\n"));
    expect(parsed.checkpoints).toHaveLength(1);
    expect(parsed.checkpoints[0].taskId).toBe("task-b");
  });
});
