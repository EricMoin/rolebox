/**
 * `rolebox logs --log-file <path>` — the explicit single-file source across the
 * query, `files` and `prune` commands.
 *
 * Every fixture is laid out under the OS temp directory and passed as
 * `--log-file`, so nothing here reads or removes files outside the named file's
 * rotated siblings. The assertions distinguish the named file from sibling
 * channel files, from other directories and from the legacy ROLEBOX_LOG_FILE
 * source: an implementation that ignored the option, fell back to the
 * environment or pruned by channel across the directory cannot pass.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { isolatedCliEnv, runRoleboxCli } from "../../helpers/cli-process.ts";

const DAY_MS = 86_400_000;
const QUERY_USAGE = "rolebox logs [options]";
const FILES_USAGE = "rolebox logs files [--log-dir <path>] [--log-file <path>] [--json]";
const PRUNE_USAGE =
  "rolebox logs prune [--days <n>] [--keep <n>] [--max-total-bytes <n>] [--dry-run] [--log-dir <path>] [--log-file <path>] [--yes] [--json]";

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "rolebox-logs-log-file-"));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function recordLine(time: number, channel: string, message: string): string {
  return JSON.stringify({
    time,
    level: "info",
    channel,
    message,
    fields: {},
    scope: {},
    process: { pid: 1, role: "host" },
  });
}

function body(message: string, time = 1): string {
  return `${recordLine(time, "mine", message)}\n`;
}

function writeLog(path: string, contents: string): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, contents, "utf8");
  return path;
}

function ageFile(path: string, ageMs: number): void {
  const seconds = (Date.now() - ageMs) / 1000;
  utimesSync(path, seconds, seconds);
}

// ── Query ──────────────────────────────────────────────────────────────────

describe("rolebox logs --log-file query", () => {
  it("reads the named file and its rotations only, overriding ROLEBOX_LOG_FILE and ROLEBOX_LOG_DIR", () => {
    const dir = join(root, "logs");
    const active = writeLog(join(dir, "mine.log"), recordLine(2_000, "mine", "active record") + "\n");
    writeLog(join(dir, "mine.log.1"), recordLine(1_000, "mine", "rotation record") + "\n");
    writeLog(join(dir, "other.log"), recordLine(3_000, "other", "sibling record") + "\n");
    const envFile = writeLog(
      join(root, "legacy", "env.log"),
      recordLine(4_000, "env", "environment file record") + "\n",
    );
    const envDir = join(root, "env-dir");
    mkdirSync(envDir, { recursive: true });
    writeLog(join(envDir, "from-dir.log"), recordLine(5_000, "from-dir", "environment directory record") + "\n");

    const run = runRoleboxCli(["logs", "--json", "--log-file", active], {
      cwd: root,
      env: isolatedCliEnv(root, {
        ROLEBOX_LOG_FILE: envFile,
        ROLEBOX_LOG_DIR: envDir,
      }),
    });

    expect(run.exitCode, run.stderr).toBe(0);
    expect(run.stderr).toBe("");
    const records = run.stdout
      .trimEnd()
      .split("\n")
      .map((item) => JSON.parse(item) as { message: string });
    expect(records.map((record) => record.message)).toEqual(["active record", "rotation record"]);
    expect(run.stdout).not.toContain("sibling record");
    expect(run.stdout).not.toContain("environment file record");
    expect(run.stdout).not.toContain("environment directory record");
  });

  it("answers a missing file with exit 0, empty stdout and an explicit-file hint", () => {
    const missing = join(root, "missing", "mine.log");
    const run = runRoleboxCli(["logs", "--log-file", missing], {
      cwd: root,
      env: isolatedCliEnv(root),
    });

    expect(run.exitCode, run.stderr).toBe(0);
    expect(run.stdout).toBe("");
    expect(run.stderr.trimEnd().split("\n")).toEqual([
      `no log file at ${missing} yet`,
      "hint: pass --log-dir <path> to read a directory, or check --log-file <path>",
    ]);
  });

  it("escapes a missing --log-file path in the hint", () => {
    const missing = join(root, "missing\u001b[31m.log");
    const run = runRoleboxCli(["logs", "--log-file", missing], {
      cwd: root,
      env: isolatedCliEnv(root),
    });

    expect(run.exitCode).toBe(0);
    expect(run.stdout).toBe("");
    expect(run.rawStderr).not.toContain("\u001b");
    expect(run.stderr).toContain("missing\\x1B[31m.log");
    expect(run.stderr).toContain("check --log-file <path>");
  });
});

// ── Files ──────────────────────────────────────────────────────────────────

describe("rolebox logs files --log-file", () => {
  it("emits one JSON document naming the file source and its rotations", () => {
    const dir = join(root, "logs");
    const active = writeLog(
      join(dir, "mine.log"),
      body("active record", 2_000) + body("active record 2", 2_100),
    );
    const first = writeLog(join(dir, "mine.log.1"), body("rotation 1", 1_000));
    const second = writeLog(join(dir, "mine.log.2"), body("rotation 2", 900));
    writeLog(join(dir, "other.log"), body("sibling", 500));
    writeLog(join(dir, "notes.txt"), "not a log file\n");
    const envFile = writeLog(join(root, "legacy", "env.log"), body("environment", 400));

    const run = runRoleboxCli(["logs", "files", "--log-file", active, "--json"], {
      cwd: root,
      env: isolatedCliEnv(root, { ROLEBOX_LOG_FILE: envFile }),
    });

    expect(run.exitCode, run.stderr).toBe(0);
    expect(run.stderr).toBe("");
    const sizes = [active, first, second].map((path) => readFileSync(path).byteLength);
    const parsed = JSON.parse(run.stdout) as {
      source: { kind: string; path: string };
      files: Array<{
        path: string;
        channel: string;
        rotation: number;
        active: boolean;
        sizeBytes: number;
        mtimeMs: number;
      }>;
      activeFiles: number;
      rotatedFiles: number;
      totalBytes: number;
    };
    expect(parsed.source).toEqual({ kind: "file", path: active });
    expect(
      parsed.files.map(({ path, channel, rotation, active: isActive, sizeBytes }) => ({
        path,
        channel,
        rotation,
        active: isActive,
        sizeBytes,
      })),
    ).toEqual([
      { path: active, channel: "mine", rotation: 0, active: true, sizeBytes: sizes[0] },
      { path: first, channel: "mine", rotation: 1, active: false, sizeBytes: sizes[1] },
      { path: second, channel: "mine", rotation: 2, active: false, sizeBytes: sizes[2] },
    ]);
    for (const file of parsed.files) expect(typeof file.mtimeMs).toBe("number");
    expect(parsed.activeFiles).toBe(1);
    expect(parsed.rotatedFiles).toBe(2);
    expect(parsed.totalBytes).toBe(sizes[0]! + sizes[1]! + sizes[2]!);
    expect(run.stdout).not.toContain("other.log");
    expect(run.stdout).not.toContain("env.log");
    expect(run.stdout).not.toContain("notes.txt");
  });

  it("names the single file as the source in human output", () => {
    const dir = join(root, "logs");
    const active = writeLog(join(dir, "mine.log"), body("active"));
    writeLog(join(dir, "mine.log.1"), body("rotation"));
    writeLog(join(dir, "other.log"), body("sibling"));

    const run = runRoleboxCli(["logs", "files", "--log-file", active], {
      cwd: root,
      env: isolatedCliEnv(root),
    });

    expect(run.exitCode, run.stderr).toBe(0);
    expect(run.stdout).toContain(`2 log file(s) for the legacy single file ${active}:`);
    expect(run.stdout).toContain("1 active file(s), 1 rotated copy(ies)");
    expect(run.stdout).not.toContain("other");
    expect(run.stderr).toBe("");
  });

  it("emits valid empty JSON and a file hint when the named file is missing", () => {
    const missing = join(root, "missing", "mine.log");
    const run = runRoleboxCli(["logs", "files", "--log-file", missing, "--json"], {
      cwd: root,
      env: isolatedCliEnv(root),
    });

    expect(run.exitCode).toBe(0);
    expect(JSON.parse(run.stdout)).toEqual({
      source: { kind: "file", path: missing },
      files: [],
      activeFiles: 0,
      rotatedFiles: 0,
      totalBytes: 0,
    });
    expect(run.stderr.trimEnd().split("\n")).toEqual([
      `no log file at ${missing} yet`,
      "hint: pass --log-dir <path> to read a directory, or check --log-file <path>",
    ]);
  });
});

// ── Prune ──────────────────────────────────────────────────────────────────

describe("rolebox logs prune --log-file", () => {
  function writePruneSources(): {
    active: string;
    rotations: string[];
    siblingActive: string;
    siblingRotations: string[];
    envActive: string;
    envRotations: string[];
  } {
    const dir = join(root, "logs");
    const active = writeLog(join(dir, "mine.log"), body("active"));
    const rotations = [1, 2, 3, 4].map((rotation) => {
      const path = writeLog(join(dir, `mine.log.${rotation}`), body(`rotation ${rotation}`, rotation * 1_000));
      ageFile(path, rotation * 2 * DAY_MS);
      return path;
    });
    const siblingActive = writeLog(join(dir, "other.log"), body("sibling active"));
    const siblingRotations = [1, 2, 3, 4].map((rotation) => {
      const path = writeLog(join(dir, `other.log.${rotation}`), body(`sibling rotation ${rotation}`));
      ageFile(path, rotation * 2 * DAY_MS);
      return path;
    });
    const envDir = join(root, "legacy");
    const envActive = writeLog(join(envDir, "env.log"), body("env active"));
    const envRotations = [1, 2, 3, 4].map((rotation) => {
      const path = writeLog(join(envDir, `env.log.${rotation}`), body(`env rotation ${rotation}`));
      ageFile(path, rotation * 2 * DAY_MS);
      return path;
    });
    return { active, rotations, siblingActive, siblingRotations, envActive, envRotations };
  }

  it("removes only excess rotations beside the file, never the file, sibling channels or ROLEBOX_LOG_FILE", () => {
    const fixture = writePruneSources();

    const run = runRoleboxCli(["logs", "prune", "--log-file", fixture.active, "--yes"], {
      cwd: root,
      env: isolatedCliEnv(root, { ROLEBOX_LOG_FILE: fixture.envActive }),
    });

    expect(run.exitCode, run.stderr).toBe(0);
    expect(run.stderr).toBe("");
    expect(run.stdout).toContain(
      `Source: the legacy single file ${fixture.active} (only its rotated copies are candidates)`,
    );
    expect(run.stdout).toContain("Removed 1 rotated file(s)");
    expect(run.stdout).toContain(fixture.rotations[3]!);
    expect(run.stdout).not.toContain("other.log");
    expect(run.stdout).not.toContain("env.log");
    expect(existsSync(fixture.active)).toBe(true);
    expect(existsSync(fixture.rotations[3]!)).toBe(false);
    for (const path of fixture.rotations.slice(0, 3)) expect(existsSync(path)).toBe(true);
    expect(existsSync(fixture.siblingActive)).toBe(true);
    for (const path of fixture.siblingRotations) expect(existsSync(path)).toBe(true);
    expect(existsSync(fixture.envActive)).toBe(true);
    for (const path of fixture.envRotations) expect(existsSync(path)).toBe(true);
  });

  it("previews gates as one JSON document with a file source and removes nothing", () => {
    const fixture = writePruneSources();
    const run = runRoleboxCli(
      [
        "logs", "prune",
        "--log-file", fixture.active,
        "--keep", "1",
        "--days", "0",
        "--dry-run",
        "--json",
      ],
      { cwd: root, env: isolatedCliEnv(root) },
    );

    expect(run.exitCode, run.stderr).toBe(0);
    expect(run.stderr).toBe("");
    const removed = fixture.rotations.slice(1).map((path) => ({
      path,
      sizeBytes: readFileSync(path).byteLength,
    }));
    expect(JSON.parse(run.stdout)).toEqual({
      source: { kind: "file", path: fixture.active },
      dryRun: true,
      removed,
      freedBytes: removed.reduce((sum, item) => sum + item.sizeBytes, 0),
      kept: 1,
      activeFiles: [fixture.active],
      keep: 1,
      days: 0,
    });
    for (const path of [fixture.active, ...fixture.rotations]) expect(existsSync(path)).toBe(true);
  });

  it("removes excess rotations with --yes --json, keeping stdout one valid document", () => {
    const fixture = writePruneSources();
    const removed = fixture.rotations[3]!;
    const sizeBytes = readFileSync(removed).byteLength;

    const run = runRoleboxCli(
      ["logs", "prune", "--log-file", fixture.active, "--yes", "--json"],
      { cwd: root, env: isolatedCliEnv(root, { ROLEBOX_LOG_FILE: fixture.envActive }) },
    );

    expect(run.exitCode, run.stderr).toBe(0);
    expect(run.stderr).toBe("");
    expect(JSON.parse(run.stdout)).toEqual({
      source: { kind: "file", path: fixture.active },
      dryRun: false,
      removed: [{ path: removed, sizeBytes }],
      freedBytes: sizeBytes,
      kept: 3,
      activeFiles: [fixture.active],
    });
    expect(existsSync(removed)).toBe(false);
    expect(existsSync(fixture.active)).toBe(true);
    for (const path of fixture.rotations.slice(0, 3)) expect(existsSync(path)).toBe(true);
    expect(existsSync(fixture.siblingActive)).toBe(true);
    for (const path of fixture.siblingRotations) expect(existsSync(path)).toBe(true);
    expect(existsSync(fixture.envActive)).toBe(true);
    for (const path of fixture.envRotations) expect(existsSync(path)).toBe(true);
  });

  it("rejects prune --log-file --json without --yes on non-TTY stdin and removes nothing", () => {
    const fixture = writePruneSources();

    const run = runRoleboxCli(
      ["logs", "prune", "--log-file", fixture.active, "--json"],
      { cwd: root, env: isolatedCliEnv(root) },
    );

    expect(run.exitCode).toBe(1);
    expect(run.stdout).toBe("");
    expect(run.stderr.trim()).toBe(
      "Error: `logs prune --json` is non-interactive; re-run with --yes to remove rotated log files or --dry-run to preview.",
    );
    expect(run.stderr).not.toContain("[cause]");
    expect(run.stderr).not.toMatch(/\n\s+at /);
    for (const path of [fixture.active, ...fixture.rotations]) expect(existsSync(path)).toBe(true);
  });

  it("answers a missing file with exit 0 and the legacy-active sentence", () => {
    const missing = join(root, "missing", "mine.log");
    const run = runRoleboxCli(["logs", "prune", "--log-file", missing, "--yes"], {
      cwd: root,
      env: isolatedCliEnv(root),
    });

    expect(run.exitCode, run.stderr).toBe(0);
    expect(run.stderr).toBe("");
    expect(run.stdout).toContain(
      `Source: the legacy single file ${missing} (only its rotated copies are candidates)`,
    );
    expect(run.stdout).toContain("Nothing to prune");
    expect(run.stdout).toContain(
      "Active files are not touched: the legacy single file is not present right now.",
    );
    expect(existsSync(missing)).toBe(false);
  });

  it("requires --yes on non-TTY stdin before removing the file's rotations", () => {
    const fixture = writePruneSources();
    const before = fixture.rotations.map((path) => readFileSync(path, "utf8"));

    const run = runRoleboxCli(["logs", "prune", "--log-file", fixture.active], {
      cwd: root,
      env: isolatedCliEnv(root),
    });

    expect(run.exitCode).toBe(1);
    expect(run.stdout).toBe("");
    expect(run.stderr.trim()).toBe(
      "Error: logs prune requires an interactive terminal for confirmation. Re-run with --yes to remove rotated log files or --dry-run to preview.",
    );
    expect(run.stderr).not.toContain("[cause]");
    expect(run.stderr).not.toMatch(/\n\s+at /);
    fixture.rotations.forEach((path, index) => {
      expect(existsSync(path)).toBe(true);
      expect(readFileSync(path, "utf8")).toBe(before[index]);
    });
  });
});

// ── Source flags and validation ────────────────────────────────────────────

describe("rolebox logs source flags", () => {
  const mutuallyExclusiveCases: ReadonlyArray<{
    readonly name: string;
    readonly args: (dir: string, file: string) => string[];
    readonly usage: string;
  }> = [
    {
      name: "the default query",
      args: (dir, file) => ["logs", "--log-dir", dir, "--log-file", file],
      usage: QUERY_USAGE,
    },
    {
      name: "files with options after the subcommand",
      args: (dir, file) => ["logs", "files", "--log-dir", dir, "--log-file", file],
      usage: FILES_USAGE,
    },
    {
      name: "files with options before the subcommand",
      args: (dir, file) => ["logs", "--log-dir", dir, "--log-file", file, "files"],
      usage: FILES_USAGE,
    },
    {
      name: "prune with options after the subcommand",
      args: (dir, file) => ["logs", "prune", "--log-dir", dir, "--log-file", file, "--yes"],
      usage: PRUNE_USAGE,
    },
    {
      name: "prune with options before the subcommand",
      args: (dir, file) => ["logs", "--log-dir", dir, "--log-file", file, "--yes", "prune"],
      usage: PRUNE_USAGE,
    },
  ];

  it.each(mutuallyExclusiveCases)(
    "rejects both source flags on $name with exit 1, usage and no deletion",
    ({ args, usage }) => {
      const dir = join(root, "logs");
      mkdirSync(dir, { recursive: true });
      const file = writeLog(join(dir, "mine.log"), body("active"));
      const rotations = [1, 2, 3, 4].map((rotation) => {
        const path = writeLog(join(dir, `mine.log.${rotation}`), body(`rotation ${rotation}`));
        ageFile(path, rotation * 2 * DAY_MS);
        return path;
      });

      const run = runRoleboxCli(args(dir, file), {
        cwd: root,
        env: isolatedCliEnv(root),
      });

      expect(run.exitCode).toBe(1);
      expect(run.stdout).toBe("");
      expect(run.stderr).toContain("Error: --log-dir and --log-file cannot be combined");
      expect(run.stderr).toContain(`Usage: ${usage}`);
      expect(run.stderr).not.toContain("[cause]");
      expect(run.stderr).not.toMatch(/\n\s+at /);
      expect(existsSync(file)).toBe(true);
      for (const path of rotations) expect(existsSync(path)).toBe(true);
    },
  );

  const emptyValueCases: ReadonlyArray<{
    readonly name: string;
    readonly args: readonly string[];
    readonly usage: string;
  }> = [
    { name: "the default query", args: ["logs", "--log-file", ""], usage: QUERY_USAGE },
    { name: "files", args: ["logs", "files", "--log-file", ""], usage: FILES_USAGE },
    { name: "prune", args: ["logs", "prune", "--log-file", ""], usage: PRUNE_USAGE },
  ];

  it.each(emptyValueCases)("rejects an empty --log-file on $name with exit 1 and usage", ({ args, usage }) => {
    const run = runRoleboxCli(args, {
      cwd: root,
      env: isolatedCliEnv(root),
    });

    expect(run.exitCode).toBe(1);
    expect(run.stdout).toBe("");
    expect(run.stderr).toContain("Error: --log-file needs a value");
    expect(run.stderr).toContain(`Usage: ${usage}`);
  });
});
