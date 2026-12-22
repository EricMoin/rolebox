/**
 * Subcommand option-placement normalization, unknown-option validation and
 * declared `--no-*` option handling.
 *
 * Covered through a small synthetic command tree so the shared dispatch helper
 * is checked independently of any single CLI command's business logic, plus
 * real-process checks for documented flags and a non-logs wrapped command tree.
 */

import { describe, expect, it, beforeEach, afterEach } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineCommand, runCommand } from "citty";
import {
  normalizeSubcommandArgs,
  withSubcommandDispatch,
} from "../../src/cli/command-dispatch.ts";
import { isolatedCliEnv, runRoleboxCli } from "../helpers/cli-process.ts";

interface RunObservation {
  readonly target: unknown;
  readonly dryRun: unknown;
  readonly noCache: unknown;
  readonly noProgress: unknown;
  readonly noMetrics: unknown;
  readonly noStatus: unknown;
}

function observation(overrides: Partial<RunObservation> = {}): RunObservation {
  return {
    target: undefined,
    dryRun: undefined,
    noCache: undefined,
    noProgress: undefined,
    noMetrics: undefined,
    noStatus: undefined,
    ...overrides,
  };
}

function buildTree(seen: RunObservation[] = []) {
  const leaf = defineCommand({
    meta: { name: "beta" },
    args: {
      "dry-run": { type: "boolean" },
      target: { type: "string" },
      noCache: { type: "boolean", alias: ["no-cache"] },
      noProgress: { type: "boolean", alias: ["no-progress"] },
      "no-metrics": { type: "boolean" },
      "no-status": { type: "boolean" },
    },
    run({ args }) {
      seen.push({
        target: args.target,
        dryRun: args["dry-run"],
        noCache: args.noCache,
        noProgress: args.noProgress,
        noMetrics: args["no-metrics"],
        noStatus: args["no-status"],
      });
    },
  });
  const group = withSubcommandDispatch(defineCommand({
    meta: { name: "alpha" },
    args: {
      mode: { type: "string" },
    },
    subCommands: { beta: leaf },
  }));
  const root = withSubcommandDispatch(defineCommand({
    meta: { name: "root" },
    subCommands: { alpha: group },
  }));
  return { root, seen };
}

describe("normalizeSubcommandArgs", () => {
  it("moves a nested subcommand path ahead of options placed before it", async () => {
    const { root } = buildTree();

    const normalized = await normalizeSubcommandArgs(root, [
      "--target",
      "out",
      "alpha",
      "beta",
      "--dry-run",
    ]);

    expect(normalized).toEqual(["alpha", "beta", "--target", "out", "--dry-run"]);
  });

  it("leaves argv unchanged when no subcommand token is present", async () => {
    const { root } = buildTree();

    const normalized = await normalizeSubcommandArgs(root, ["--target", "out"]);

    expect(normalized).toEqual(["--target", "out"]);
  });
});

describe("withSubcommandDispatch", () => {
  it("delivers options placed before the subcommand to the selected command", async () => {
    const { root, seen } = buildTree();

    await runCommand(root, {
      rawArgs: ["--target", "out", "alpha", "beta", "--dry-run"],
    });

    expect(seen).toEqual([observation({ target: "out", dryRun: true })]);
  });

  it("rejects an unknown option for the selected command", async () => {
    const { root, seen } = buildTree();

    await expect(
      runCommand(root, {
        rawArgs: ["alpha", "beta", "--target", "out", "--bogus"],
      }),
    ).rejects.toThrow("Unknown option --bogus");
    expect(seen).toEqual([]);
  });

  it("rejects an option declared only by an ancestor command", async () => {
    const { root, seen } = buildTree();

    await expect(
      runCommand(root, {
        rawArgs: ["--mode", "fast", "alpha", "beta"],
      }),
    ).rejects.toThrow("Unknown option --mode");
    expect(seen).toEqual([]);
  });
});

describe("withSubcommandDispatch declared no-* options", () => {
  const acceptedCases: ReadonlyArray<{
    readonly name: string;
    readonly rawArgs: readonly string[];
    readonly expected: Partial<RunObservation>;
  }> = [
    {
      name: "--no-cache alias before the subcommand",
      rawArgs: ["--no-cache", "alpha", "beta"],
      expected: { noCache: true },
    },
    {
      name: "--no-cache alias after the subcommand",
      rawArgs: ["alpha", "beta", "--no-cache"],
      expected: { noCache: true },
    },
    {
      name: "camel-case --noCache after the subcommand",
      rawArgs: ["alpha", "beta", "--noCache"],
      expected: { noCache: true },
    },
    {
      name: "--no-progress alongside other options",
      rawArgs: ["--target", "out", "--no-progress", "alpha", "beta", "--dry-run"],
      expected: { target: "out", dryRun: true, noProgress: true },
    },
    {
      name: "--no-metrics before the subcommand",
      rawArgs: ["--no-metrics", "alpha", "beta"],
      expected: { noMetrics: true },
    },
    {
      name: "--no-status after the subcommand",
      rawArgs: ["alpha", "beta", "--no-status"],
      expected: { noStatus: true },
    },
  ];

  it.each(acceptedCases)("accepts a declared no-prefixed boolean: $name", async ({
    rawArgs,
    expected,
  }) => {
    const { root, seen } = buildTree();

    await runCommand(root, { rawArgs: [...rawArgs] });

    expect(seen).toEqual([observation(expected)]);
  });

  const negationCases: ReadonlyArray<{
    readonly name: string;
    readonly rawArgs: readonly string[];
  }> = [
    {
      name: "--no-dry-run before the subcommand",
      rawArgs: ["--no-dry-run", "alpha", "beta"],
    },
    {
      name: "--no-dry-run after the subcommand",
      rawArgs: ["alpha", "beta", "--no-dry-run"],
    },
    {
      name: "--dry-run followed by --no-dry-run",
      rawArgs: ["--dry-run", "--no-dry-run", "alpha", "beta"],
    },
  ];

  it.each(negationCases)("keeps negation semantics for $name", async ({ rawArgs }) => {
    const { root, seen } = buildTree();

    await runCommand(root, { rawArgs: [...rawArgs] });

    expect(seen).toEqual([observation({ dryRun: false })]);
  });

  const rejectedCases: ReadonlyArray<{
    readonly name: string;
    readonly rawArgs: readonly string[];
    readonly option: string;
  }> = [
    {
      name: "unknown --no-unknown after the subcommand",
      rawArgs: ["alpha", "beta", "--no-unknown"],
      option: "--no-unknown",
    },
    {
      name: "unknown --no-unknown before the subcommand",
      rawArgs: ["--no-unknown", "alpha", "beta"],
      option: "--no-unknown",
    },
    {
      name: "negation of a non-boolean option",
      rawArgs: ["alpha", "beta", "--no-target"],
      option: "--no-target",
    },
  ];

  it.each(rejectedCases)("rejects $name", async ({ rawArgs, option }) => {
    const { root, seen } = buildTree();

    await expect(
      runCommand(root, { rawArgs: [...rawArgs] }),
    ).rejects.toThrow(`Unknown option ${option}`);
    expect(seen).toEqual([]);
  });
});

describe("subcommand dispatch through the real CLI", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "rolebox-dispatch-cli-"));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function writeCheckpoint(taskId: string, checkpointId: string): void {
    const dir = join(root, ".rolebox", "state", "checkpoints");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, `${taskId}.json`),
      JSON.stringify([{
        task_id: taskId,
        checkpoint_id: checkpointId,
        phase: "impl",
        completed_items: [],
        remaining_items: [],
        created_at: "2026-12-21T00:00:00.000Z",
        ttl_ms: 86_400_000,
      }]),
      "utf8",
    );
  }

  it("monitor accepts documented --no-status and --no-metrics and applies --no-status", () => {
    const env = isolatedCliEnv(root);

    const control = runRoleboxCli(["monitor"], { cwd: root, env });
    expect(control.exitCode, control.stderr).toBe(0);
    expect(control.stdout).toContain("System Pulse");

    const noStatus = runRoleboxCli(["monitor", "--no-status"], { cwd: root, env });
    expect(noStatus.exitCode, noStatus.stderr).toBe(0);
    expect(noStatus.stdout).toContain("Tasks");
    expect(noStatus.stdout).not.toContain("System Pulse");
    expect(noStatus.stderr).toBe("");

    const noMetrics = runRoleboxCli(["monitor", "--no-metrics"], { cwd: root, env });
    expect(noMetrics.exitCode, noMetrics.stderr).toBe(0);
    expect(noMetrics.stderr).toBe("");
  });

  it("update accepts documented --no-cache and --no-progress without unknown-option errors", () => {
    const run = runRoleboxCli(["update", "--no-cache", "--no-progress"], {
      cwd: root,
      env: isolatedCliEnv(root),
    });

    expect(run.exitCode, run.stderr).toBe(0);
    expect(run.stdout).toContain("No roles installed. Nothing to update.");
    expect(run.stderr).toBe("");
  });

  const placements: ReadonlyArray<{
    readonly placement: string;
    readonly args: readonly string[];
  }> = [
    { placement: "before", args: ["checkpoint", "--task", "task-alpha", "list"] },
    { placement: "after", args: ["checkpoint", "list", "--task", "task-alpha"] },
  ];

  it.each(placements)(
    "checkpoint accepts --task $placement the list subcommand and filters rows",
    ({ args }) => {
      writeCheckpoint("task-alpha", "cp-alpha");
      writeCheckpoint("task-beta", "cp-beta");

      const run = runRoleboxCli(args, { cwd: root, env: isolatedCliEnv(root) });

      expect(run.exitCode, run.stderr).toBe(0);
      expect(run.stdout).toContain("cp-alpha");
      expect(run.stdout).not.toContain("cp-beta");
      expect(run.stderr).toBe("");
    },
  );

  const rejectionCases: ReadonlyArray<{
    readonly placement: string;
    readonly args: readonly string[];
    readonly option: string;
  }> = [
    {
      placement: "before the subcommand",
      args: ["checkpoint", "--bogus", "list"],
      option: "--bogus",
    },
    {
      placement: "after the subcommand",
      args: ["checkpoint", "list", "--bogus"],
      option: "--bogus",
    },
    {
      placement: "declared only by the sibling list subcommand",
      args: ["checkpoint", "--task", "task-alpha", "clean", "--dry-run"],
      option: "--task",
    },
  ];

  it.each(rejectionCases)(
    "rejects an option $placement without mutating checkpoints",
    ({ args, option }) => {
      writeCheckpoint("task-alpha", "cp-alpha");
      const checkpointPath = join(root, ".rolebox", "state", "checkpoints", "task-alpha.json");
      const before = readFileSync(checkpointPath, "utf8");

      const run = runRoleboxCli(args, { cwd: root, env: isolatedCliEnv(root) });

      expect(run.exitCode).toBe(1);
      expect(run.stdout).toBe("");
      expect(run.stderr).toContain(`Unknown option ${option}`);
      expect(readFileSync(checkpointPath, "utf8")).toBe(before);
    },
  );
});
