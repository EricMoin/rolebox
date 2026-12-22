import { spawnProcess } from "../../scripts/node-process.ts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { chmod, lstat, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { BenchmarkStore } from "../../src/benchmark/store.ts";
import { runRecord, trial } from "./fixtures/records.ts";
import { runRoleboxCliWithStdinTty } from "../helpers/cli-process.ts";

const repository = fileURLToPath(new URL("../../", import.meta.url));
const entry = process.env.ROLEBOX_BENCH_TEST_ENTRY ? resolve(process.env.ROLEBOX_BENCH_TEST_ENTRY) : join(repository, "src", "cli", "main.ts");
const packageVersion = (JSON.parse(await readFile(join(repository, "package.json"), "utf8")) as { version: string }).version;
const posix = process.platform !== "win32";
const canRestrict = posix && (typeof process.getuid !== "function" || process.getuid() !== 0);

let root: string;
let env: Record<string, string>;
let cacheContents: string;
const restoreModes: string[] = [];

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "rolebox-benchmark-runs-cli-"));
  env = {
    PATH: process.env.PATH ?? "", HOME: join(root, "home"), DSH_HOME: join(root, "dsh"),
    XDG_CONFIG_HOME: join(root, "xdg-config"), XDG_DATA_HOME: join(root, "xdg-data"),
    XDG_CACHE_HOME: join(root, "xdg-cache"), ROLEBOX_CONFIG_DIR: join(root, "config"),
    ROLEBOX_DATA_DIR: join(root, "data"), TMPDIR: join(root, "tmp"),
    ROLEBOX_ENGINE_RECOVERY: "off", ROLEBOX_HOT_RELOAD: "false", NO_COLOR: "1",
  };
  for (const name of ["HOME", "DSH_HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "ROLEBOX_CONFIG_DIR", "ROLEBOX_DATA_DIR", "TMPDIR"]) {
    await mkdir(env[name]!, { recursive: true, mode: 0o700 });
  }
  await mkdir(join(env.ROLEBOX_DATA_DIR!, "cache"), { mode: 0o700 });
  cacheContents = JSON.stringify({ latestVersion: packageVersion, checkedAt: new Date().toISOString() });
  await writeFile(join(env.ROLEBOX_DATA_DIR!, "cache", "version-check.json"), cacheContents, { mode: 0o600 });
});

afterEach(async () => {
  for (const path of restoreModes.splice(0)) {
    try { await chmod(path, 0o700); } catch { /* the path may already be gone */ }
  }
  try { expect(await readFile(join(env.ROLEBOX_DATA_DIR!, "cache", "version-check.json"), "utf8")).toBe(cacheContents); }
  finally { await rm(root, { recursive: true, force: true }); }
});

async function cli(...args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const child = spawnProcess([process.execPath, entry, "bench", ...args], { cwd: root, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  let timedOut = false;
  const deadline = setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, 20_000);
  try {
    const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    if (timedOut) throw new Error("Benchmark runs CLI fixture exceeded its deadline.");
    return { code, stdout, stderr };
  } finally { clearTimeout(deadline); }
}

async function cliTty(args: string[], input: string): Promise<{ code: number; stdout: string; stderr: string }> {
  const result = await runRoleboxCliWithStdinTty(["bench", ...args], { cwd: root, env, input });
  return { code: result.exitCode, stdout: result.stdout, stderr: result.stderr };
}

async function exists(path: string): Promise<boolean> {
  try { await lstat(path); return true; } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

async function savedRun(
  outputRoot: string,
  name: string,
  options: { startedAt?: string; passes?: boolean } = {},
): Promise<string> {
  const startedAt = options.startedAt ?? "2026-01-01T00:00:00.000Z";
  const record = runRecord(
    [trial("case", 0, options.passes ?? true)],
    {
      id: name,
      suiteId: "offline-suite",
      caseIds: ["case"],
      repetitions: 1,
      plannedTrials: 1,
      startedAt,
      completedAt: new Date(Date.parse(startedAt) + 1000).toISOString(),
    },
  );
  const directory = join(outputRoot, name);
  const store = new BenchmarkStore(directory);
  try {
    store.create({ ...record, status: "running", trials: [] });
    for (const item of record.trials) store.recordTrial(record.id, item);
    store.finish(record);
  } finally { store.close(); }
  return directory;
}

describe("benchmark runs list and clean CLI", () => {
  it("lists only immediate real run directories and keeps unrelated entries out of both modes", async () => {
    const outputRoot = join(root, "outputs");
    const runNew = await savedRun(outputRoot, "run-new", { startedAt: "2026-01-02T00:00:00.000Z" });
    const runOld = await savedRun(outputRoot, "run-old", { startedAt: "2026-01-01T00:00:00.000Z" });
    await mkdir(join(outputRoot, "baselines"), { recursive: true });
    await writeFile(join(outputRoot, "baselines", "baselines.sqlite"), "baseline catalog", "utf8");
    await writeFile(join(outputRoot, "baselines", "benchmark.sqlite"), "not a run", "utf8");
    await mkdir(join(outputRoot, ".hidden-run"), { recursive: true });
    await writeFile(join(outputRoot, ".hidden-run", "benchmark.sqlite"), "hidden", "utf8");
    await mkdir(join(outputRoot, "unrelated"), { recursive: true });
    await writeFile(join(outputRoot, "unrelated", "notes.txt"), "notes", "utf8");
    await mkdir(join(outputRoot, "unrelated", "nested-run"), { recursive: true });
    await writeFile(join(outputRoot, "unrelated", "nested-run", "benchmark.sqlite"), "nested", "utf8");
    await mkdir(join(outputRoot, "empty-dir"), { recursive: true });
    await writeFile(join(outputRoot, "loose.txt"), "loose", "utf8");
    await mkdir(join(outputRoot, "dir-marker-run", "benchmark.sqlite"), { recursive: true });
    const corruptDir = join(outputRoot, "corrupt-run");
    await mkdir(corruptDir, { recursive: true });
    await writeFile(join(corruptDir, "benchmark.sqlite"), "not sqlite", "utf8");
    let externalRun: string | undefined;
    if (posix) {
      externalRun = await savedRun(join(root, "external"), "external-run");
      await symlink(externalRun, join(outputRoot, "linked-run"), "dir");
      await mkdir(join(outputRoot, "symlink-marker-run"), { recursive: true });
      await symlink(join(externalRun, "benchmark.sqlite"), join(outputRoot, "symlink-marker-run", "benchmark.sqlite"));
    }

    const listed = await cli("runs", "list", "--output", outputRoot, "--json");
    expect(listed.code, listed.stderr).toBe(0);
    expect(listed.stderr).toBe("");
    const runs = JSON.parse(listed.stdout) as Array<Record<string, unknown>>;
    expect(runs.map((run) => run.id)).toEqual(["run-new", "run-old", "corrupt-run"]);

    const newest = runs[0]!;
    expect(Object.keys(newest).sort()).toEqual([
      "completedAt",
      "directory",
      "id",
      "plannedTrials",
      "readable",
      "recordedTrials",
      "startedAt",
      "status",
      "suiteId",
      "summary",
    ]);
    expect(newest).toMatchObject({
      id: "run-new",
      directory: resolve(runNew),
      readable: true,
      status: "completed",
      suiteId: "offline-suite",
      startedAt: "2026-01-02T00:00:00.000Z",
      completedAt: "2026-01-02T00:00:01.000Z",
      plannedTrials: 1,
      recordedTrials: 1,
      summary: {
        plannedTrials: 1,
        recordedTrials: 1,
        passedTrials: 1,
        failedTrials: 0,
        successRate: 1,
      },
    });
    expect(runs[1]).toMatchObject({ id: "run-old", directory: resolve(runOld), readable: true });

    const unreadable = runs[2]!;
    expect(Object.keys(unreadable).sort()).toEqual(["directory", "error", "id", "readable", "status"]);
    expect(unreadable).toMatchObject({
      id: "corrupt-run",
      directory: resolve(corruptDir),
      readable: false,
      status: "unreadable",
    });
    expect(typeof unreadable.error).toBe("string");
    expect(unreadable.error).not.toBe("");

    const human = await cli("runs", "list", "--output", outputRoot);
    expect(human.code, human.stderr).toBe(0);
    expect(human.stdout).toContain("ID");
    expect(human.stdout).toContain("Status");
    expect(human.stdout).toContain("Trials");
    expect(human.stdout).toContain("run-new");
    expect(human.stdout).toContain("1/1");
    expect(human.stdout).toContain("unreadable");
    for (const excluded of ["baselines", ".hidden-run", "unrelated", "nested-run", "linked-run", "dir-marker-run", "symlink-marker-run"]) {
      expect(human.stdout).not.toContain(excluded);
    }
    if (externalRun !== undefined) {
      expect(await exists(join(externalRun, "benchmark.sqlite"))).toBe(true);
    }
  });

  it("treats a missing output directory as empty and rejects a non-directory output path", async () => {
    const missing = join(root, "does-not-exist");
    const json = await cli("runs", "list", "--output", missing, "--json");
    expect(json.code, json.stderr).toBe(0);
    expect(JSON.parse(json.stdout)).toEqual([]);

    const human = await cli("runs", "list", "--output", missing);
    expect(human.code, human.stderr).toBe(0);
    expect(human.stdout).toBe("No saved benchmark runs found.\n");

    const cleanJson = await cli("runs", "clean", "--output", missing, "--yes", "--json");
    expect(cleanJson.code, cleanJson.stderr).toBe(0);
    expect(JSON.parse(cleanJson.stdout)).toEqual({
      dryRun: false,
      directory: resolve(missing),
      matched: 0,
      removed: 0,
      failed: [],
      candidates: [],
    });

    const cleanHuman = await cli("runs", "clean", "--output", missing, "--yes");
    expect(cleanHuman.code, cleanHuman.stderr).toBe(0);
    expect(cleanHuman.stdout).toBe("No saved benchmark runs to clean.\n");

    const filePath = join(root, "not-a-directory.txt");
    await writeFile(filePath, "file", "utf8");
    for (const args of [
      ["runs", "list", "--output", filePath],
      ["runs", "clean", "--output", filePath, "--dry-run", "--json"],
    ]) {
      const result = await cli(...args);
      expect(result.code).toBe(1);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain("Benchmark output path is not a directory");
    }
  });

  it("previews with --dry-run, guards non-interactive mutation, and removes only recognized run trees", async () => {
    const outputRoot = join(root, "clean-outputs");
    const runA = await savedRun(outputRoot, "run-a", { startedAt: "2026-01-04T00:00:00.000Z" });
    const runB = await savedRun(outputRoot, "run-b", { startedAt: "2026-01-03T00:00:00.000Z" });
    const runReadonly = await savedRun(outputRoot, "run-readonly", { startedAt: "2026-01-02T00:00:00.000Z" });
    const lockedDeep = join(runReadonly, "locked", "deep");
    await mkdir(lockedDeep, { recursive: true });
    await writeFile(join(lockedDeep, "readonly.txt"), "read only", "utf8");
    if (canRestrict) {
      await chmod(join(lockedDeep, "readonly.txt"), 0o400);
      await chmod(lockedDeep, 0o500);
      restoreModes.push(lockedDeep);
    }
    const corruptDir = join(outputRoot, "corrupt-run");
    await mkdir(corruptDir, { recursive: true });
    await writeFile(join(corruptDir, "benchmark.sqlite"), "not sqlite", "utf8");
    await mkdir(join(outputRoot, "baselines"), { recursive: true });
    await writeFile(join(outputRoot, "baselines", "baselines.sqlite"), "baseline catalog", "utf8");
    await writeFile(join(outputRoot, "baselines", "benchmark.sqlite"), "not a run", "utf8");
    await mkdir(join(outputRoot, ".hidden-run"), { recursive: true });
    await writeFile(join(outputRoot, ".hidden-run", "benchmark.sqlite"), "hidden", "utf8");
    await mkdir(join(outputRoot, "unrelated"), { recursive: true });
    await writeFile(join(outputRoot, "unrelated", "notes.txt"), "notes", "utf8");
    await mkdir(join(outputRoot, "unrelated", "nested-run"), { recursive: true });
    await writeFile(join(outputRoot, "unrelated", "nested-run", "benchmark.sqlite"), "nested", "utf8");
    await writeFile(join(outputRoot, "loose.txt"), "loose", "utf8");
    let externalRun: string | undefined;
    if (posix) {
      externalRun = await savedRun(join(root, "clean-external"), "external-run");
      await symlink(externalRun, join(outputRoot, "linked-run"), "dir");
    }
    const expectedIds = ["run-a", "run-b", "run-readonly", "corrupt-run"];

    const dryRun = await cli("runs", "clean", "--output", outputRoot, "--dry-run", "--json");
    expect(dryRun.code, dryRun.stderr).toBe(0);
    expect(dryRun.stderr).toBe("");
    const preview = JSON.parse(dryRun.stdout) as {
      dryRun: boolean;
      directory: string;
      matched: number;
      removed: number;
      failed: unknown[];
      candidates: Array<{ id: string; directory: string }>;
    };
    expect(Object.keys(preview).sort()).toEqual([
      "candidates",
      "directory",
      "dryRun",
      "failed",
      "matched",
      "removed",
    ]);
    expect(preview).toMatchObject({
      dryRun: true,
      directory: resolve(outputRoot),
      matched: 4,
      removed: 0,
      failed: [],
    });
    expect(preview.candidates.map((candidate) => candidate.id)).toEqual(expectedIds);
    expect(preview.candidates).toEqual([
      { id: "run-a", directory: resolve(runA) },
      { id: "run-b", directory: resolve(runB) },
      { id: "run-readonly", directory: resolve(runReadonly) },
      { id: "corrupt-run", directory: resolve(corruptDir) },
    ]);

    const dryRunHuman = await cli("runs", "clean", "--output", outputRoot, "--dry-run");
    expect(dryRunHuman.code, dryRunHuman.stderr).toBe(0);
    expect(dryRunHuman.stdout).toContain("Dry run: would remove 4 saved benchmark runs:");
    for (const id of expectedIds) expect(dryRunHuman.stdout).toContain(id);
    expect(await exists(runA)).toBe(true);
    expect(await exists(runReadonly)).toBe(true);

    const dryRunTty = await cliTty(["runs", "clean", "--output", outputRoot, "--dry-run"], "");
    expect(dryRunTty.code, dryRunTty.stderr).toBe(0);
    expect(dryRunTty.stdout).toContain("Dry run: would remove 4 saved benchmark runs:");
    expect(dryRunTty.stdout).not.toContain("(y/N)");
    expect(await exists(runA)).toBe(true);

    const dryRunWithYes = await cli("runs", "clean", "--output", outputRoot, "--dry-run", "--yes", "--json");
    expect(dryRunWithYes.code, dryRunWithYes.stderr).toBe(0);
    expect(JSON.parse(dryRunWithYes.stdout)).toMatchObject({
      dryRun: true,
      matched: 4,
      removed: 0,
      failed: [],
    });
    expect(await exists(runA)).toBe(true);
    expect(await exists(runReadonly)).toBe(true);

    const guarded = await cli("runs", "clean", "--output", outputRoot);
    expect(guarded.code).toBe(1);
    expect(guarded.stdout).toBe("");
    expect(guarded.stderr).toContain("interactive terminal");
    expect(guarded.stderr).toContain("--yes");
    expect(guarded.stderr).toContain("--dry-run");

    const jsonGuarded = await cli("runs", "clean", "--output", outputRoot, "--json");
    expect(jsonGuarded.code).toBe(1);
    expect(jsonGuarded.stdout).toBe("");
    expect(jsonGuarded.stderr).toContain("bench runs clean --json");
    expect(jsonGuarded.stderr).toContain("--yes");
    expect(jsonGuarded.stderr).toContain("--dry-run");

    const cancelled = await cliTty(["runs", "clean", "--output", outputRoot], "n\n");
    expect(cancelled.code, cancelled.stderr).toBe(0);
    expect(cancelled.stdout).toContain(`Remove 4 saved benchmark runs from ${resolve(outputRoot)}? (y/N)`);
    expect(cancelled.stdout).toContain("Cancelled.");
    expect(await exists(runA)).toBe(true);
    expect(await exists(runReadonly)).toBe(true);

    const cleaned = await cli("runs", "clean", "--output", outputRoot, "--yes", "--json");
    expect(cleaned.code, cleaned.stderr).toBe(0);
    expect(cleaned.stderr).toBe("");
    const result = JSON.parse(cleaned.stdout) as {
      dryRun: boolean;
      directory: string;
      matched: number;
      removed: number;
      failed: unknown[];
      candidates: Array<{ id: string; directory: string }>;
    };
    expect(result).toMatchObject({
      dryRun: false,
      directory: resolve(outputRoot),
      matched: 4,
      removed: 4,
      failed: [],
    });
    expect(result.candidates.map((candidate) => candidate.id)).toEqual(expectedIds);

    for (const path of [runA, runB, runReadonly, corruptDir]) {
      expect(await exists(path)).toBe(false);
    }
    expect(await exists(join(outputRoot, "baselines", "baselines.sqlite"))).toBe(true);
    expect(await exists(join(outputRoot, "baselines", "benchmark.sqlite"))).toBe(true);
    expect(await exists(join(outputRoot, ".hidden-run", "benchmark.sqlite"))).toBe(true);
    expect(await exists(join(outputRoot, "unrelated", "notes.txt"))).toBe(true);
    expect(await exists(join(outputRoot, "unrelated", "nested-run", "benchmark.sqlite"))).toBe(true);
    expect(await exists(join(outputRoot, "loose.txt"))).toBe(true);
    if (externalRun !== undefined) {
      expect(await exists(join(outputRoot, "linked-run"))).toBe(true);
      expect(await exists(join(externalRun, "benchmark.sqlite"))).toBe(true);
    }

    const again = await cli("runs", "clean", "--output", outputRoot, "--yes", "--json");
    expect(again.code, again.stderr).toBe(0);
    expect(JSON.parse(again.stdout)).toEqual({
      dryRun: false,
      directory: resolve(outputRoot),
      matched: 0,
      removed: 0,
      failed: [],
      candidates: [],
    });
  });

  it("rejects --json cleaning on a TTY without --yes and succeeds with --yes", async () => {
    const outputRoot = join(root, "tty-json-outputs");
    const runDirectory = await savedRun(outputRoot, "run-a");

    const guarded = await cliTty(["runs", "clean", "--output", outputRoot, "--json"], "y\n");
    expect(guarded.code).toBe(1);
    expect(guarded.stdout).toBe("");
    expect(guarded.stderr).toContain("bench runs clean --json");
    expect(guarded.stderr).toContain("--yes");
    expect(await exists(runDirectory)).toBe(true);

    const listed = await cli("runs", "list", "--output", outputRoot, "--json");
    expect(listed.code, listed.stderr).toBe(0);
    expect((JSON.parse(listed.stdout) as Array<{ id: string }>).map((run) => run.id)).toEqual(["run-a"]);

    const cleaned = await cli("runs", "clean", "--output", outputRoot, "--yes", "--json");
    expect(cleaned.code, cleaned.stderr).toBe(0);
    expect(JSON.parse(cleaned.stdout)).toEqual({
      dryRun: false,
      directory: resolve(outputRoot),
      matched: 1,
      removed: 1,
      failed: [],
      candidates: [{ id: "run-a", directory: resolve(runDirectory) }],
    });
    expect(await exists(runDirectory)).toBe(false);
  });

  it.skipIf(!posix)("lists and cleans runs through a symlinked output root while excluding symlinked children", async () => {
    const realRoot = join(root, "real-outputs");
    const linkRoot = join(root, "link-outputs");
    const runDirectory = await savedRun(realRoot, "real-run", { startedAt: "2026-01-02T00:00:00.000Z" });
    await mkdir(join(realRoot, "baselines"), { recursive: true });
    await writeFile(join(realRoot, "baselines", "baselines.sqlite"), "catalog", "utf8");
    await mkdir(join(realRoot, ".hidden-run"), { recursive: true });
    await writeFile(join(realRoot, ".hidden-run", "benchmark.sqlite"), "hidden", "utf8");
    await mkdir(join(realRoot, "unrelated"), { recursive: true });
    await writeFile(join(realRoot, "unrelated", "notes.txt"), "notes", "utf8");
    const externalRun = await savedRun(join(root, "external-runs"), "external-run");
    await symlink(externalRun, join(realRoot, "linked-run"), "dir");
    await symlink(realRoot, linkRoot, "dir");

    const listed = await cli("runs", "list", "--output", linkRoot, "--json");
    expect(listed.code, listed.stderr).toBe(0);
    expect(listed.stderr).toBe("");
    const runs = JSON.parse(listed.stdout) as Array<{ id: string; directory: string; readable: boolean }>;
    expect(runs.map((run) => run.id)).toEqual(["real-run"]);
    expect(runs[0]).toMatchObject({ id: "real-run", readable: true });
    expect(await realpath(runs[0]!.directory)).toBe(await realpath(runDirectory));

    const human = await cli("runs", "list", "--output", linkRoot);
    expect(human.code, human.stderr).toBe(0);
    expect(human.stdout).toContain("real-run");
    expect(human.stdout).not.toContain("linked-run");
    expect(human.stdout).not.toContain("hidden-run");

    const preview = await cli("runs", "clean", "--output", linkRoot, "--dry-run", "--json");
    expect(preview.code, preview.stderr).toBe(0);
    const previewJson = JSON.parse(preview.stdout) as {
      dryRun: boolean;
      matched: number;
      removed: number;
      failed: unknown[];
      candidates: Array<{ id: string; directory: string }>;
    };
    expect(previewJson).toMatchObject({ dryRun: true, matched: 1, removed: 0, failed: [] });
    expect(previewJson.candidates.map((candidate) => candidate.id)).toEqual(["real-run"]);
    expect(await realpath(previewJson.candidates[0]!.directory)).toBe(await realpath(runDirectory));

    const cleaned = await cli("runs", "clean", "--output", linkRoot, "--yes", "--json");
    expect(cleaned.code, cleaned.stderr).toBe(0);
    expect(JSON.parse(cleaned.stdout)).toMatchObject({
      dryRun: false,
      matched: 1,
      removed: 1,
      failed: [],
    });
    expect(await exists(runDirectory)).toBe(false);
    expect(await exists(join(realRoot, "baselines", "baselines.sqlite"))).toBe(true);
    expect(await exists(join(realRoot, ".hidden-run", "benchmark.sqlite"))).toBe(true);
    expect(await exists(join(realRoot, "unrelated", "notes.txt"))).toBe(true);
    expect(await exists(join(realRoot, "linked-run"))).toBe(true);
    expect(await exists(join(externalRun, "benchmark.sqlite"))).toBe(true);

    const danglingRoot = join(root, "dangling-outputs");
    await symlink(join(root, "missing-output-dir"), danglingRoot, "dir");
    for (const args of [
      ["runs", "list", "--output", danglingRoot, "--json"],
      ["runs", "clean", "--output", danglingRoot, "--dry-run", "--json"],
    ]) {
      const result = await cli(...args);
      expect(result.code).toBe(1);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain("Benchmark output path is not a directory");
    }
  });

  it("supports the -y alias for cleaning saved runs", async () => {
    const outputRoot = join(root, "alias-outputs");
    const runDirectory = await savedRun(outputRoot, "alias-run");

    const cleaned = await cli("runs", "clean", "--output", outputRoot, "-y", "--json");
    expect(cleaned.code, cleaned.stderr).toBe(0);
    expect(JSON.parse(cleaned.stdout)).toEqual({
      dryRun: false,
      directory: resolve(outputRoot),
      matched: 1,
      removed: 1,
      failed: [],
      candidates: [{ id: "alias-run", directory: resolve(runDirectory) }],
    });
    expect(await exists(runDirectory)).toBe(false);
  });

  it("confirms on a TTY and deletes when the answer is accepted", async () => {
    const outputRoot = join(root, "tty-outputs");
    const runA = await savedRun(outputRoot, "run-a");
    const runB = await savedRun(outputRoot, "run-b");
    await mkdir(join(outputRoot, "baselines"), { recursive: true });
    await writeFile(join(outputRoot, "baselines", "baselines.sqlite"), "catalog", "utf8");

    const accepted = await cliTty(["runs", "clean", "--output", outputRoot], "y\n");
    expect(accepted.code, accepted.stderr).toBe(0);
    expect(accepted.stdout).toContain(`Remove 2 saved benchmark runs from ${resolve(outputRoot)}? (y/N)`);
    expect(accepted.stdout).toContain("Removed 2 saved benchmark runs.");
    expect(await exists(runA)).toBe(false);
    expect(await exists(runB)).toBe(false);
    expect(await exists(join(outputRoot, "baselines", "baselines.sqlite"))).toBe(true);
  });

  it("uses the default benchmark root while leaving named baselines intact", async () => {
    const defaultRoot = join(env.ROLEBOX_DATA_DIR!, "benchmarks");
    const runDirectory = await savedRun(defaultRoot, "default-run", { startedAt: "2026-01-05T00:00:00.000Z" });
    const set = await cli("baseline", "set", "stable", runDirectory);
    expect(set.code, set.stderr).toBe(0);

    const listed = await cli("runs", "list", "--json");
    expect(listed.code, listed.stderr).toBe(0);
    expect(JSON.parse(listed.stdout)).toEqual([
      expect.objectContaining({
        id: "default-run",
        directory: resolve(runDirectory),
        readable: true,
      }),
    ]);

    const cleaned = await cli("runs", "clean", "--yes", "--json");
    expect(cleaned.code, cleaned.stderr).toBe(0);
    expect(JSON.parse(cleaned.stdout)).toMatchObject({
      dryRun: false,
      directory: resolve(defaultRoot),
      matched: 1,
      removed: 1,
      failed: [],
    });
    expect(await exists(runDirectory)).toBe(false);
    expect(await exists(join(defaultRoot, "baselines", "baselines.sqlite"))).toBe(true);

    const baseline = await cli("baseline", "show", "stable");
    expect(baseline.code, baseline.stderr).toBe(0);
    expect(JSON.parse(baseline.stdout)).toMatchObject({
      name: "stable",
      revision: 1,
      runId: "default-run",
    });
  });

  it.skipIf(!canRestrict)("reports a failed removal with exit status 1 in JSON and human output", async () => {
    const jsonRoot = join(root, "locked-outputs-json");
    const jsonRun = await savedRun(jsonRoot, "locked-run");
    await chmod(jsonRoot, 0o500);
    restoreModes.push(jsonRoot);
    try {
      const result = await cli("runs", "clean", "--output", jsonRoot, "--yes", "--json");
      expect(result.code).toBe(1);
      const parsed = JSON.parse(result.stdout) as {
        dryRun: boolean;
        directory: string;
        matched: number;
        removed: number;
        failed: Array<{ id: string; directory: string; error: string }>;
        candidates: Array<{ id: string; directory: string }>;
      };
      expect(parsed).toMatchObject({
        dryRun: false,
        directory: resolve(jsonRoot),
        matched: 1,
        removed: 0,
      });
      expect(parsed.candidates).toEqual([{ id: "locked-run", directory: resolve(jsonRun) }]);
      expect(parsed.failed).toHaveLength(1);
      expect(parsed.failed[0]).toMatchObject({
        id: "locked-run",
        directory: resolve(jsonRun),
      });
      expect(typeof parsed.failed[0]!.error).toBe("string");
      expect(parsed.failed[0]!.error.length).toBeGreaterThan(0);
    } finally {
      await chmod(jsonRoot, 0o700);
      const index = restoreModes.indexOf(jsonRoot);
      if (index !== -1) restoreModes.splice(index, 1);
    }

    const humanRoot = join(root, "locked-outputs-human");
    await savedRun(humanRoot, "locked-human-run");
    await chmod(humanRoot, 0o500);
    restoreModes.push(humanRoot);
    try {
      const human = await cli("runs", "clean", "--output", humanRoot, "--yes");
      expect(human.code).toBe(1);
      expect(human.stdout).toBe("Removed 0 saved benchmark runs.\n");
      expect(human.stderr).toContain("Failed to remove 1 saved benchmark run.");
      expect(human.stderr).toContain("locked-human-run");
    } finally {
      await chmod(humanRoot, 0o700);
      const index = restoreModes.indexOf(humanRoot);
      if (index !== -1) restoreModes.splice(index, 1);
    }
  });
});
