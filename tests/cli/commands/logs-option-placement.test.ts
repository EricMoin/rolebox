/**
 * `rolebox logs` option placement and unknown-option rejection through the real
 * CLI process.
 *
 * The options of `logs files` and `logs prune` must work before the subcommand
 * token (`logs --dry-run prune`, `logs --log-dir DIR files`, `logs --days 1
 * prune`) just as they do after it, and an option the selected command does
 * not accept must be rejected with its usage line and exit code 1 rather than
 * silently ignored or treated as a subcommand operand.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import {
  isolatedCliEnv,
  runRoleboxCli,
  runRoleboxCliWithStdinTty,
} from "../../helpers/cli-process.ts";

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const FILES_USAGE = "rolebox logs files [--log-dir <path>] [--log-file <path>] [--json]";
const PRUNE_USAGE =
  "rolebox logs prune [--days <n>] [--keep <n>] [--max-total-bytes <n>] [--dry-run] [--log-dir <path>] [--log-file <path>] [--yes] [--json]";
const QUERY_USAGE = "rolebox logs [options]";

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "rolebox-logs-options-"));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function logDir(): string {
  return join(root, "logs");
}

function body(marker: string, times = 4): string {
  const line = JSON.stringify({
    time: 1,
    level: "info",
    channel: "graph:host",
    message: marker,
    fields: {},
    scope: {},
    process: { pid: 1, role: "host" },
  });
  return (line + "\n").repeat(times);
}

function writeLogFile(path: string, marker: string, times = 4): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, body(marker, times), "utf8");
  return path;
}

function rotatedFile(
  dir: string,
  fileName: string,
  rotation: number,
  ageMs: number,
  marker = `rotation ${rotation}`,
): string {
  const path = writeLogFile(join(dir, `${fileName}.${rotation}`), marker);
  const seconds = (Date.now() - ageMs) / 1000;
  utimesSync(path, seconds, seconds);
  return path;
}

describe("rolebox logs option placement", () => {
  it("`logs --dry-run prune` reports candidates and deletes nothing", () => {
    const dir = logDir();
    mkdirSync(dir, { recursive: true });
    const active = writeLogFile(join(dir, "graph-host.log"), "active");
    const rotations = [1, 2, 3, 4, 5].map((rotation) =>
      rotatedFile(dir, "graph-host.log", rotation, rotation * 2 * DAY_MS),
    );

    const run = runRoleboxCli(["logs", "--dry-run", "prune"], {
      env: isolatedCliEnv(root, { ROLEBOX_LOG_DIR: dir }),
    });

    expect(run.exitCode, run.stderr).toBe(0);
    expect(run.stdout).toContain("Dry run: would remove 2 rotated file(s)");
    expect(run.stdout).toContain("Active files are not touched");
    // The parent default query must not also answer when a subcommand is selected.
    expect(run.stdout).not.toContain("[info]");
    expect(run.stderr).toBe("");
    expect(existsSync(active)).toBe(true);
    for (const path of rotations) expect(existsSync(path)).toBe(true);
    expect(readFileSync(active, "utf8")).toBe(body("active", 4));
  });

  it("`logs --log-dir DIR files` lists DIR, not ROLEBOX_LOG_FILE", () => {
    const requested = join(root, "requested");
    const legacyDir = join(root, "legacy");
    writeLogFile(join(requested, "other.log"), "requested active");
    writeLogFile(join(requested, "other.log.1"), "requested rotation");
    const legacyActive = writeLogFile(join(legacyDir, "mine.log"), "legacy active");

    const run = runRoleboxCli(["logs", "--log-dir", requested, "files"], {
      env: isolatedCliEnv(root, { ROLEBOX_LOG_FILE: legacyActive }),
    });

    expect(run.exitCode, run.stderr).toBe(0);
    expect(run.stdout).toContain(`2 log file(s) in ${requested}`);
    expect(run.stdout).toContain("other");
    expect(run.stdout).not.toContain("mine");
    expect(run.stdout).not.toContain("[info]");
    expect(run.stderr).toBe("");
  });

  it("`logs --log-file FILE files` lists FILE and its rotations only", () => {
    const dir = logDir();
    mkdirSync(dir, { recursive: true });
    const file = writeLogFile(join(dir, "mine.log"), "active");
    writeLogFile(join(dir, "mine.log.1"), "rotation");
    writeLogFile(join(dir, "other.log"), "sibling");

    const run = runRoleboxCli(["logs", "--log-file", file, "files"], {
      env: isolatedCliEnv(root),
    });

    expect(run.exitCode, run.stderr).toBe(0);
    expect(run.stdout).toContain(`2 log file(s) for the legacy single file ${file}`);
    expect(run.stdout).toContain("mine");
    expect(run.stdout).not.toContain("other");
    expect(run.stdout).not.toContain("[info]");
    expect(run.stderr).toBe("");
  });

  it("`logs --log-file FILE --dry-run prune` previews only FILE's rotations", () => {
    const dir = logDir();
    mkdirSync(dir, { recursive: true });
    const active = writeLogFile(join(dir, "mine.log"), "active");
    const rotations = [1, 2, 3, 4].map((rotation) =>
      rotatedFile(dir, "mine.log", rotation, rotation * DAY_MS),
    );

    const run = runRoleboxCli(["logs", "--log-file", active, "--dry-run", "prune"], {
      env: isolatedCliEnv(root),
    });

    expect(run.exitCode, run.stderr).toBe(0);
    expect(run.stdout).toContain(`Source: the legacy single file ${active}`);
    expect(run.stdout).toContain("Dry run: would remove 1 rotated file(s)");
    expect(run.stdout).not.toContain("[info]");
    expect(run.stderr).toBe("");
    expect(existsSync(active)).toBe(true);
    for (const path of rotations) expect(existsSync(path)).toBe(true);
  });

  it("`logs --log-dir DIR prune` acts inside DIR and leaves other sources untouched", () => {
    const requested = join(root, "requested");
    const legacyDir = join(root, "legacy");
    const requestedActive = writeLogFile(join(requested, "other.log"), "requested active");
    const requestedRotations = [1, 2, 3, 4].map((rotation) =>
      rotatedFile(requested, "other.log", rotation, HOUR_MS, `requested rotation ${rotation}`),
    );
    const legacyActive = writeLogFile(join(legacyDir, "mine.log"), "legacy active");
    const legacyRotations = [1, 2, 3, 4].map((rotation) =>
      rotatedFile(legacyDir, "mine.log", rotation, HOUR_MS, `legacy rotation ${rotation}`),
    );
    const legacyRotationsBefore = legacyRotations.map((path) => readFileSync(path, "utf8"));

    const run = runRoleboxCli(["logs", "--log-dir", requested, "prune", "--yes"], {
      env: isolatedCliEnv(root, { ROLEBOX_LOG_FILE: legacyActive }),
    });

    expect(run.exitCode, run.stderr).toBe(0);
    expect(run.stdout).toContain(`Source: the log directory ${requested}`);
    expect(run.stdout).toContain("Removed 1 rotated file(s)");
    expect(run.stdout).toContain(requestedRotations[3]);
    expect(run.stdout).not.toContain("mine.log");
    expect(run.stdout).not.toContain("[info]");
    expect(existsSync(requestedRotations[3] ?? "")).toBe(false);
    for (const path of requestedRotations.slice(0, 3)) expect(existsSync(path)).toBe(true);
    expect(existsSync(requestedActive)).toBe(true);
    expect(existsSync(legacyActive)).toBe(true);
    legacyRotations.forEach((path, index) => {
      expect(existsSync(path)).toBe(true);
      expect(readFileSync(path, "utf8")).toBe(legacyRotationsBefore[index]);
    });
  });

  it("`logs --days 1 prune` keeps a candidate younger than one day and removes an older one", () => {
    const dir = logDir();
    mkdirSync(dir, { recursive: true });
    const active = writeLogFile(join(dir, "cli.log"), "active");
    const keptInWindow = [1, 2, 3].map((rotation) =>
      rotatedFile(dir, "cli.log", rotation, HOUR_MS, `recent ${rotation}`),
    );
    const youngCandidate = rotatedFile(dir, "cli.log", 4, 12 * HOUR_MS, "young candidate");
    const oldCandidate = rotatedFile(dir, "cli.log", 5, 2 * DAY_MS, "old candidate");

    const run = runRoleboxCli(["logs", "--yes", "--days", "1", "prune"], {
      env: isolatedCliEnv(root, { ROLEBOX_LOG_DIR: dir }),
    });

    expect(run.exitCode, run.stderr).toBe(0);
    expect(run.stdout).toContain("Removed 1 rotated file(s)");
    expect(run.stdout).toContain(oldCandidate);
    expect(run.stdout).not.toContain(youngCandidate);
    expect(run.stdout).not.toContain("[info]");
    expect(existsSync(active)).toBe(true);
    for (const path of [...keptInWindow, youngCandidate]) expect(existsSync(path)).toBe(true);
    expect(existsSync(oldCandidate)).toBe(false);
  });
});

describe("rolebox logs prune non-TTY confirmation", () => {
  it("requires --yes or --dry-run when stdin is not a terminal and deletes nothing", () => {
    const dir = logDir();
    mkdirSync(dir, { recursive: true });
    const active = writeLogFile(join(dir, "cli.log"), "active");
    const rotations = [1, 2, 3, 4].map((rotation) =>
      rotatedFile(dir, "cli.log", rotation, 2 * DAY_MS),
    );
    const before = rotations.map((path) => readFileSync(path, "utf8"));

    const run = runRoleboxCli(["logs", "prune"], {
      env: isolatedCliEnv(root, { ROLEBOX_LOG_DIR: dir }),
    });

    expect(run.exitCode).toBe(1);
    expect(run.stdout).toBe("");
    expect(run.stderr.trim()).toBe(
      "Error: logs prune requires an interactive terminal for confirmation. Re-run with --yes to remove rotated log files or --dry-run to preview.",
    );
    expect(run.stderr).not.toContain("[cause]");
    expect(run.stderr).not.toMatch(/\n\s+at /);
    expect(existsSync(active)).toBe(true);
    rotations.forEach((path, index) => {
      expect(existsSync(path)).toBe(true);
      expect(readFileSync(path, "utf8")).toBe(before[index]);
    });
  });

  it("--dry-run previews without --yes and removes nothing", () => {
    const dir = logDir();
    mkdirSync(dir, { recursive: true });
    const active = writeLogFile(join(dir, "cli.log"), "active");
    const rotations = [1, 2, 3, 4].map((rotation) =>
      rotatedFile(dir, "cli.log", rotation, 2 * DAY_MS),
    );

    const run = runRoleboxCli(["logs", "prune", "--dry-run"], {
      env: isolatedCliEnv(root, { ROLEBOX_LOG_DIR: dir }),
    });

    expect(run.exitCode, run.stderr).toBe(0);
    expect(run.stdout).toContain("Dry run: would remove 1 rotated file(s)");
    expect(run.stderr).toBe("");
    expect(existsSync(active)).toBe(true);
    for (const path of rotations) expect(existsSync(path)).toBe(true);
  });

  it("`logs prune -y` confirms deletion on non-TTY stdin and exits 0", () => {
    const dir = logDir();
    mkdirSync(dir, { recursive: true });
    const active = writeLogFile(join(dir, "cli.log"), "active");
    const rotations = [1, 2, 3, 4].map((rotation) =>
      rotatedFile(dir, "cli.log", rotation, 2 * DAY_MS),
    );

    const run = runRoleboxCli(["logs", "prune", "-y"], {
      env: isolatedCliEnv(root, { ROLEBOX_LOG_DIR: dir }),
    });

    expect(run.exitCode, run.stderr).toBe(0);
    expect(run.stdout).toContain("Removed 1 rotated file(s)");
    expect(run.stdout).toContain(rotations[3]!);
    expect(run.stderr).toBe("");
    expect(existsSync(active)).toBe(true);
    expect(readFileSync(active, "utf8")).toBe(body("active", 4));
    for (const path of rotations.slice(0, 3)) expect(existsSync(path)).toBe(true);
    expect(existsSync(rotations[3]!)).toBe(false);
  });

  it("declines the interactive TTY confirmation and removes nothing", async () => {
    const dir = logDir();
    mkdirSync(dir, { recursive: true });
    const active = writeLogFile(join(dir, "cli.log"), "active");
    const rotations = [1, 2, 3, 4].map((rotation) =>
      rotatedFile(dir, "cli.log", rotation, 2 * DAY_MS),
    );
    const before = rotations.map((path) => readFileSync(path, "utf8"));

    const run = await runRoleboxCliWithStdinTty(["logs", "prune"], {
      cwd: root,
      env: isolatedCliEnv(root, { ROLEBOX_LOG_DIR: dir }),
      input: "n\n",
    });

    expect(run.exitCode, run.stderr).toBe(0);
    expect(run.stdout).toContain("Prune rotated log files? (y/N)");
    expect(run.stdout).toContain("Cancelled.");
    expect(run.stdout).not.toContain("Removed");
    expect(run.stderr).toBe("");
    expect(existsSync(active)).toBe(true);
    rotations.forEach((path, index) => {
      expect(existsSync(path)).toBe(true);
      expect(readFileSync(path, "utf8")).toBe(before[index]);
    });
  });

  it("accepts the interactive TTY confirmation and prunes rotated files", async () => {
    const dir = logDir();
    mkdirSync(dir, { recursive: true });
    const active = writeLogFile(join(dir, "cli.log"), "active");
    const rotations = [1, 2, 3, 4].map((rotation) =>
      rotatedFile(dir, "cli.log", rotation, 2 * DAY_MS),
    );

    const run = await runRoleboxCliWithStdinTty(["logs", "prune"], {
      cwd: root,
      env: isolatedCliEnv(root, { ROLEBOX_LOG_DIR: dir }),
      input: "y\n",
    });

    expect(run.exitCode, run.stderr).toBe(0);
    expect(run.stdout).toContain("Prune rotated log files? (y/N)");
    expect(run.stdout).not.toContain("Cancelled.");
    expect(run.stdout).toContain("Removed 1 rotated file(s)");
    expect(run.stderr).toBe("");
    expect(existsSync(active)).toBe(true);
    for (const path of rotations.slice(0, 3)) expect(existsSync(path)).toBe(true);
    expect(existsSync(rotations[3]!)).toBe(false);
  });
});

describe("rolebox logs unknown options", () => {
  const cases: ReadonlyArray<{
    readonly name: string;
    readonly args: (dir: string) => string[];
    readonly option: string;
    readonly usage: string;
  }> = [
    {
      name: "an unknown flag before the files subcommand",
      args: () => ["logs", "--unknown-option", "files"],
      option: "--unknown-option",
      usage: FILES_USAGE,
    },
    {
      name: "an unknown flag after the files subcommand",
      args: () => ["logs", "files", "--unknown-option"],
      option: "--unknown-option",
      usage: FILES_USAGE,
    },
    {
      name: "a query option on prune before the subcommand",
      args: () => ["logs", "--level", "warn", "prune"],
      option: "--level",
      usage: PRUNE_USAGE,
    },
    {
      name: "an unknown flag after the prune subcommand",
      args: () => ["logs", "prune", "--unknown-option"],
      option: "--unknown-option",
      usage: PRUNE_USAGE,
    },
    {
      name: "a prune option on files after the subcommand",
      args: () => ["logs", "files", "--dry-run"],
      option: "--dry-run",
      usage: FILES_USAGE,
    },
    {
      name: "an unknown flag on the default query",
      args: (dir) => ["logs", "--unknown-option", "--log-dir", dir],
      option: "--unknown-option",
      usage: QUERY_USAGE,
    },
  ];

  it.each(cases)("rejects $name with exit 1, usage and no mutation", ({ args, option, usage }) => {
    const dir = logDir();
    mkdirSync(dir, { recursive: true });
    const active = writeLogFile(join(dir, "cli.log"), "active");
    const rotations = [1, 2, 3, 4].map((rotation) =>
      rotatedFile(dir, "cli.log", rotation, 2 * DAY_MS),
    );

    const run = runRoleboxCli(args(dir), {
      env: isolatedCliEnv(root, { ROLEBOX_LOG_DIR: dir }),
    });

    expect(run.exitCode).toBe(1);
    expect(run.stdout).toBe("");
    expect(run.stderr).toContain(`Error: Unknown option ${option}`);
    expect(run.stderr).toContain(`Usage: ${usage}`);
    expect(existsSync(active)).toBe(true);
    for (const path of rotations) expect(existsSync(path)).toBe(true);
  });
});
