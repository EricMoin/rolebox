import { spawnProcess } from "../../scripts/node-process.ts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { BenchmarkStore } from "../../src/benchmark/store.ts";
import { runRecord, trial } from "./fixtures/records.ts";

const repository = fileURLToPath(new URL("../../", import.meta.url));
const entry = process.env.ROLEBOX_BENCH_TEST_ENTRY ? resolve(process.env.ROLEBOX_BENCH_TEST_ENTRY) : join(repository, "src", "cli", "main.ts");
const packageVersion = (JSON.parse(await readFile(join(repository, "package.json"), "utf8")) as { version: string }).version;
let root: string;
let env: Record<string, string>;
let cacheContents: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "rolebox-benchmark-json-cli-"));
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
  try { expect(await readFile(join(env.ROLEBOX_DATA_DIR!, "cache", "version-check.json"), "utf8")).toBe(cacheContents); }
  finally { await rm(root, { recursive: true, force: true }); }
});

async function cli(...args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const child = spawnProcess([process.execPath, entry, "bench", ...args], { cwd: root, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  let timedOut = false;
  const deadline = setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, 20_000);
  try {
    const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    if (timedOut) throw new Error("Benchmark JSON CLI fixture exceeded its deadline.");
    return { code, stdout, stderr };
  } finally { clearTimeout(deadline); }
}

async function savedRun(name: string, passes: boolean): Promise<string> {
  const record = runRecord([trial("case", 0, passes)], {
    id: name,
    suiteId: "offline-suite",
    caseIds: ["case"],
    repetitions: 1,
    plannedTrials: 1,
    startedAt: "2026-01-01T00:00:00.000Z",
    completedAt: "2026-01-01T00:00:01.000Z",
  });
  const directory = join(root, name);
  const store = new BenchmarkStore(directory);
  try {
    store.create({ ...record, status: "running", trials: [] });
    for (const item of record.trials) store.recordTrial(record.id, item);
    store.finish(record);
  } finally { store.close(); }
  return directory;
}

describe("bench data commands accept --json consistently", () => {
  it("init --json returns the directory and selected template, and validate accepts --json", async () => {
    const suiteDirectory = join(root, "json-suite");
    const initialized = await cli("init", suiteDirectory, "--template", "code-fix", "--json");
    expect(initialized.code, initialized.stderr).toBe(0);
    expect(initialized.stdout).not.toContain("Created benchmark:");
    expect(JSON.parse(initialized.stdout)).toEqual({
      directory: resolve(suiteDirectory),
      template: "code-fix",
    });

    const validation = await cli("validate", suiteDirectory, "--json");
    expect(validation.code, validation.stderr).toBe(0);
    expect(JSON.parse(validation.stdout)).toMatchObject({
      valid: true,
      suite: "json-suite",
      cases: 1,
      trials: 1,
    });

    const doctor = await cli("doctor", suiteDirectory, "--json");
    expect(doctor.code).toBe(2);
    expect(JSON.parse(doctor.stdout)).toMatchObject({
      liveExecutionVerified: false,
      pluginsConfigured: false,
    });
  });

  it("report --json selects report.json while the default report stays HTML, and rejects conflicting formats", async () => {
    const runDirectory = await savedRun("report-run", true);

    const html = await cli("report", runDirectory);
    expect(html.code, html.stderr).toBe(0);
    expect(html.stdout).toContain(`Report: ${join(runDirectory, "report.html")}`);
    expect(await readFile(join(runDirectory, "report.html"), "utf8")).toContain("<!doctype html>");

    const json = await cli("report", runDirectory, "--json");
    expect(json.code, json.stderr).toBe(0);
    expect(json.stdout).toContain(`Report: ${join(runDirectory, "report.json")}`);
    const saved = JSON.parse(await readFile(join(runDirectory, "report.json"), "utf8")) as {
      run: { id: string };
      summary: { plannedTrials: number; passedTrials: number };
      judgeScores: { trials: unknown[] };
    };
    expect(saved.run.id).toBe("report-run");
    expect(saved.summary).toMatchObject({ plannedTrials: 1, passedTrials: 1 });
    expect(saved.judgeScores.trials).toHaveLength(1);

    const conflict = await cli("report", runDirectory, "--json", "--format", "html");
    expect(conflict.code).toBe(1);
    expect(conflict.stdout).toBe("");
    expect(conflict.stderr).toContain("--json cannot be combined with --format html");
  });

  it("compare --json selects JSON and rejects conflicting formats", async () => {
    const baseline = await savedRun("json-baseline", false);
    const candidate = await savedRun("json-candidate", true);

    const compared = await cli("compare", candidate, "--against", baseline, "--json");
    expect(compared.code, compared.stderr).toBe(0);
    expect(JSON.parse(compared.stdout)).toMatchObject({
      comparable: true,
      complete: true,
      successRateDelta: 1,
    });

    const conflict = await cli("compare", candidate, "--against", baseline, "--json", "--format", "html");
    expect(conflict.code).toBe(1);
    expect(conflict.stdout).toBe("");
    expect(conflict.stderr).toContain("--json cannot be combined with --format html");
  });

  it("test-graders rejects --json with --format text and preserves exit status 2 for missing suites", async () => {
    const conflict = await cli("test-graders", join(root, "missing-suite"), "--json", "--format", "text");
    expect(conflict.code).toBe(1);
    expect(conflict.stdout).toBe("");
    expect(conflict.stderr).toContain("--json cannot be combined with --format text");

    const missing = await cli("test-graders", join(root, "missing-suite"), "--json");
    expect(missing.code).toBe(2);
    expect(missing.stdout).toBe("");
  });

  it("roles check keeps its exit 2 contract when --json is supplied", async () => {
    const missing = await cli("roles", "check", join(root, "missing-suite"), "--json");
    expect(missing.code).toBe(2);
    expect(missing.stdout).toBe("");
    expect(missing.stderr).toContain("Benchmark suite does not exist");
  });
});
