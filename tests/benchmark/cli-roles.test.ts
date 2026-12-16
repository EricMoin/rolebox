import { spawnProcess } from "../../scripts/node-process.ts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { doctorDshRuntime } from "../../src/benchmark/hosts/dsh.ts";
import { SUITE_LOCK_FILE } from "../../src/benchmark/role-source.ts";
import {
  createGitRoleRepo,
  gitAvailable,
  writeGitRoleSuite,
  writeSuiteFile,
  type GitRoleRepo,
} from "./fixtures/git-roles.ts";

const repository = fileURLToPath(new URL("../../", import.meta.url));
const entry = process.env.ROLEBOX_BENCH_TEST_ENTRY ? resolve(process.env.ROLEBOX_BENCH_TEST_ENTRY) : join(repository, "src", "cli", "main.ts");
const packageVersion = (JSON.parse(await readFile(join(repository, "package.json"), "utf8")) as { version: string }).version;
const runtimeAvailable = doctorDshRuntime().available;

let root: string;
let suiteDirectory: string;
let cacheRoot: string;
let repo: GitRoleRepo;
let env: Record<string, string>;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "rolebox-cli-roles-"));
  repo = await createGitRoleRepo(root);
  suiteDirectory = join(root, "suite");
  cacheRoot = join(root, "git-role-cache");
  env = {
    PATH: process.env.PATH ?? "", HOME: join(root, "home"), DSH_HOME: join(root, "dsh"),
    XDG_CONFIG_HOME: join(root, "xdg-config"), XDG_DATA_HOME: join(root, "xdg-data"),
    XDG_CACHE_HOME: join(root, "xdg-cache"), ROLEBOX_CONFIG_DIR: join(root, "config"),
    ROLEBOX_DATA_DIR: join(root, "data"), ROLEBOX_BENCH_GIT_CACHE: cacheRoot,
    TMPDIR: join(root, "tmp"), ROLEBOX_ENGINE_RECOVERY: "off", ROLEBOX_HOT_RELOAD: "false", NO_COLOR: "1",
  };
  for (const name of ["HOME", "DSH_HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "ROLEBOX_CONFIG_DIR", "ROLEBOX_DATA_DIR", "TMPDIR"]) {
    await mkdir(env[name]!, { recursive: true, mode: 0o700 });
  }
  await mkdir(join(env.ROLEBOX_DATA_DIR!, "cache"), { mode: 0o700 });
  await writeFile(
    join(env.ROLEBOX_DATA_DIR!, "cache", "version-check.json"),
    JSON.stringify({ latestVersion: packageVersion, checkedAt: new Date().toISOString() }),
    { mode: 0o600 },
  );
});

afterEach(async () => { await rm(root, { recursive: true, force: true }); });

async function cli(args: string[], extraEnv: Record<string, string> = {}): Promise<{ code: number; stdout: string; stderr: string }> {
  const child = spawnProcess([process.execPath, entry, "bench", ...args], {
    cwd: root, env: { ...env, ...extraEnv }, stdin: "ignore", stdout: "pipe", stderr: "pipe",
  });
  let timedOut = false;
  let forced: ReturnType<typeof setTimeout> | undefined;
  const deadline = setTimeout(() => {
    timedOut = true;
    child.kill("SIGTERM");
    forced = setTimeout(() => child.kill("SIGKILL"), 5_000);
  }, 25_000);
  try {
    const [code, stdout, stderr] = await Promise.all([
      child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
    ]);
    if (timedOut) throw new Error("Benchmark CLI roles fixture exceeded its deadline.");
    return { code, stdout, stderr };
  } finally { clearTimeout(deadline); clearTimeout(forced); }
}

function jsonOutput<T = Record<string, any>>(output: string): T {
  return JSON.parse(output.slice(output.indexOf("{")));
}

function roleFixture(name: string) {
  return {
    "role.yaml": `name: ${name}\ndescription: Fixture.\nmodel: source-provider/source-model\nprompt: Work carefully.\n`,
    "PROMPT.md": `${name} prompt.\n`,
    "scripts/run.sh": { content: "#!/bin/sh\nexit 0\n", executable: true },
  };
}

async function writeProvider(directory: string): Promise<void> {
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, "provider.mjs"), "export default {};\n");
}

async function lockAll(extraArgs: string[] = []): Promise<{ code: number; stdout: string; stderr: string }> {
  return cli(["roles", "lock", suiteDirectory, ...extraArgs]);
}

async function hashTree(directory: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  const walk = async (relative: string): Promise<void> => {
    let entries;
    try { entries = await readdir(join(directory, relative), { withFileTypes: true }); }
    catch (error) {
      if (relative === "" && (error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    for (const item of entries.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0))) {
      const next = relative ? `${relative}/${item.name}` : item.name;
      const info = await stat(join(directory, ...next.split("/")));
      if (info.isDirectory()) await walk(next);
      else out[next] = createHash("sha256").update(await readFile(join(directory, ...next.split("/")))).digest("hex");
    }
  };
  await walk("");
  return out;
}

describe.skipIf(!gitAvailable)("bench roles CLI", () => {
  it("locks a minimal reference, validates, checks offline and reports roleSources from validate/doctor", async () => {
    const commit = await repo.commitRoles({ alpha: roleFixture("Alpha") }, "alpha");
    await writeGitRoleSuite(suiteDirectory, { source: "../role-source", roleId: "alpha" });
    await writeProvider(suiteDirectory);
    const suiteYaml = await readFile(join(suiteDirectory, "suite.yaml"), "utf8");
    await writeSuiteFile(suiteDirectory, {
      schemaVersion: 2,
      id: "git-role-fixture",
      target: {
        host: "dsh",
        role: { source: "../role-source", roleId: "alpha" },
        teammates: [],
        provider: "example-provider",
        model: "model-name",
      },
      host: { plugins: [{ module: "./provider.mjs", config: {} }], env: [] },
      dataset: "cases.jsonl",
      run: { repetitions: 1, concurrency: 1, timeoutMs: 120_000 },
    });
    expect(suiteYaml).toContain("roleId: alpha");

    const unlocked = await cli(["validate", suiteDirectory]);
    expect(unlocked.code).not.toBe(0);
    expect(unlocked.stderr).toContain('Git role "alpha" is not locked; run rolebox bench roles lock <suite>');

    const locked = await lockAll();
    expect(locked.code, locked.stderr).toBe(0);
    const lockOutput = jsonOutput<{ suite: string; lock: string; roles: Array<Record<string, unknown>> }>(locked.stdout);
    expect(lockOutput.suite).toBe("git-role-fixture");
    expect(lockOutput.lock).toBe("roles.lock.json");
    expect(lockOutput.roles[0]).toMatchObject({
      roleId: "alpha",
      source: "../role-source",
      ref: null,
      commit,
    });
    expect(lockOutput.roles[0]!.sourceDigest).toMatch(/^[a-f0-9]{64}$/);
    const lockFile = JSON.parse(await readFile(join(suiteDirectory, SUITE_LOCK_FILE), "utf8")) as {
      schemaVersion: number; roles: Array<{ commit: string; sourceDigest: string }>;
    };
    expect(lockFile.schemaVersion).toBe(1);
    expect(lockFile.roles[0]!.commit).toBe(commit);

    const validated = await cli(["validate", suiteDirectory]);
    expect(validated.code, validated.stderr).toBe(0);
    const validation = jsonOutput<{ valid: boolean; roleSources: Array<Record<string, any>> }>(validated.stdout);
    expect(validation.valid).toBe(true);
    expect(validation.roleSources).toHaveLength(1);
    expect(validation.roleSources[0]).toMatchObject({
      roleId: "alpha",
      source: "../role-source",
      ref: null,
      commit,
      sourceDigest: lockOutput.roles[0]!.sourceDigest,
      modelRewrites: { route: "example-provider/model-name", files: 1, lines: 1 },
    });
    expect(validation.roleSources[0]!.digest).toMatch(/^[a-f0-9]{64}$/);

    const doctor = await cli(["doctor", suiteDirectory]);
    expect(doctor.code, doctor.stderr).toBe(runtimeAvailable ? 0 : 2);
    const doctorOutput = jsonOutput<{ roleSources?: Array<Record<string, any>> }>(doctor.stdout);
    expect(doctorOutput.roleSources).toEqual(validation.roleSources);

    // roles check is fully offline: it never spawns git and never writes the cache.
    const effectiveRoots = await readdir(join(cacheRoot, "effective"));
    await rm(join(cacheRoot, "effective", effectiveRoots[0]!), { recursive: true, force: true });
    const cacheBefore = await hashTree(cacheRoot);
    const checked = await cli(["roles", "check", suiteDirectory], {
      ROLEBOX_BENCH_GIT: join(root, "missing-git"),
      ROLEBOX_OFFLINE: "1",
      no_proxy: "*",
    });
    expect(checked.code, checked.stderr).toBe(0);
    const checkOutput = jsonOutput<{ valid: boolean; suite: string; roleSources: Array<Record<string, any>> }>(checked.stdout);
    expect(checkOutput.valid).toBe(true);
    expect(checkOutput.suite).toBe("git-role-fixture");
    expect(checkOutput.roleSources).toEqual(validation.roleSources);
    expect(await hashTree(cacheRoot)).toEqual(cacheBefore);
    expect(await readdir(join(cacheRoot, "effective"))).toEqual([]);
  });

  it("reports validation and usage failures with stable exit codes", async () => {
    await repo.commitRoles({ alpha: roleFixture("Alpha") }, "alpha");
    await writeGitRoleSuite(suiteDirectory, { ref: "main" });
    await writeProvider(suiteDirectory);

    const missingLockCheck = await cli(["roles", "check", suiteDirectory]);
    expect(missingLockCheck.code).toBe(1);
    expect(missingLockCheck.stderr).toContain('Git role "alpha" is not locked; run rolebox bench roles lock <suite>');

    const missingArgument = await cli(["roles", "check"]);
    expect(missingArgument.code).toBe(2);
    expect(missingArgument.stderr).toContain("usage: rolebox bench roles check <suite>");
    const missingSuite = await cli(["roles", "check", join(root, "does-not-exist")]);
    expect(missingSuite.code).toBe(2);
    expect(missingSuite.stderr).toContain("Benchmark suite does not exist");

    const unknownRole = await lockAll(["--role", "nope"]);
    expect(unknownRole.code).toBe(2);
    expect(unknownRole.stderr).toContain('Unknown role "nope"; known git roles: alpha');

    const offlineMovable = await lockAll(["--offline"]);
    expect(offlineMovable.code).toBe(2);
    expect(offlineMovable.stderr.trim()).toBe('Offline: cannot resolve ref "main" for role "alpha"');
  });

  it("updates only the requested role with --role and keeps other lock entries pinned", async () => {
    await repo.commitRoles({ alpha: roleFixture("Alpha"), beta: roleFixture("Beta") }, "both roles");
    await writeProvider(suiteDirectory);
    await writeSuiteFile(suiteDirectory, {
      schemaVersion: 2,
      id: "two-roles",
      target: {
        host: "dsh",
        role: { source: "../role-source", roleId: "alpha", ref: "main" },
        teammates: [],
        provider: "example-provider",
        model: "model-name",
      },
      judge: {
        provider: "example-provider",
        model: "model-name",
        role: { source: "../role-source", roleId: "beta", ref: "main" },
      },
      host: { plugins: [{ module: "./provider.mjs", config: {} }], env: [] },
      dataset: "cases.jsonl",
      run: { repetitions: 1, concurrency: 1, timeoutMs: 120_000 },
    });
    const firstLock = await lockAll();
    expect(firstLock.code, firstLock.stderr).toBe(0);
    const first = JSON.parse(await readFile(join(suiteDirectory, SUITE_LOCK_FILE), "utf8")) as {
      roles: Array<{ roleId: string; commit: string }>;
    };
    const betaBefore = first.roles.find((role) => role.roleId === "beta")!.commit;
    const alphaBefore = first.roles.find((role) => role.roleId === "alpha")!.commit;
    const firstValidate = await cli(["validate", suiteDirectory]);
    expect(firstValidate.code, firstValidate.stderr).toBe(0);

    await repo.patchRole("alpha", { "PROMPT.md": "changed.\n" });
    const secondCommit = repo.commit("alpha changed");
    expect(secondCommit).not.toBe(alphaBefore);

    const scoped = await lockAll(["--role", "alpha"]);
    expect(scoped.code, scoped.stderr).toBe(0);
    const second = JSON.parse(await readFile(join(suiteDirectory, SUITE_LOCK_FILE), "utf8")) as {
      roles: Array<{ roleId: string; commit: string }>;
    };
    expect(second.roles.find((role) => role.roleId === "alpha")!.commit).toBe(secondCommit);
    expect(second.roles.find((role) => role.roleId === "beta")!.commit).toBe(betaBefore);

    const afterValidate = await cli(["validate", suiteDirectory]);
    expect(afterValidate.code, afterValidate.stderr).toBe(0);
    const afterCheck = await cli(["roles", "check", suiteDirectory]);
    expect(afterCheck.code, afterCheck.stderr).toBe(0);

    // Without --role, an explicit lock refreshes every entry to the branch head.
    const refreshed = await lockAll();
    expect(refreshed.code, refreshed.stderr).toBe(0);
    const third = JSON.parse(await readFile(join(suiteDirectory, SUITE_LOCK_FILE), "utf8")) as {
      roles: Array<{ roleId: string; commit: string }>;
    };
    expect(third.roles.every((role) => role.commit === secondCommit)).toBe(true);
  });

  it("locks an exact commit offline from cache and rejects an uncached exact commit offline", async () => {
    const commit = await repo.commitRoles({ alpha: roleFixture("Alpha") }, "alpha");
    await writeGitRoleSuite(suiteDirectory, { commit });
    const online = await lockAll();
    expect(online.code, online.stderr).toBe(0);
    const offlineCached = await lockAll(["--offline"]);
    expect(offlineCached.code, offlineCached.stderr).toBe(0);
    expect(jsonOutput<{ roles: Array<{ commit: string }> }>(offlineCached.stdout).roles[0]!.commit).toBe(commit);

    const freshSuite = join(root, "fresh-suite");
    await writeGitRoleSuite(freshSuite, { commit });
    await rm(cacheRoot, { recursive: true, force: true });
    const offlineMissing = await cli(["roles", "lock", freshSuite, "--offline"]);
    expect(offlineMissing.code).toBe(2);
    expect(offlineMissing.stderr).toContain(`Offline: role "alpha" is not cached at commit ${commit}`);
    await expect(stat(join(freshSuite, SUITE_LOCK_FILE))).rejects.toThrow();
  });

  it("classifies roles check configuration, schema, IO and infrastructure failures as exit 2", async () => {
    const commit = await repo.commitRoles({ alpha: roleFixture("Alpha") }, "alpha");

    const malformedYamlSuite = join(root, "suite-malformed-yaml");
    await mkdir(malformedYamlSuite, { recursive: true });
    await writeFile(join(malformedYamlSuite, "suite.yaml"), "schemaVersion: 2\nid: [\n");
    const malformedYaml = await cli(["roles", "check", malformedYamlSuite]);
    expect(malformedYaml.code).toBe(2);
    expect(malformedYaml.stderr).toContain("Suite configuration is not valid YAML");

    const badSchemaSuite = join(root, "suite-bad-schema");
    await writeSuiteFile(badSchemaSuite, { schemaVersion: 2, id: "not-a-suite" });
    const badSchema = await cli(["roles", "check", badSchemaSuite]);
    expect(badSchema.code).toBe(2);
    expect(badSchema.stderr).toContain("Suite configuration must declare exactly one of target or candidates");

    const malformedLockSuite = join(root, "suite-malformed-lock");
    await writeGitRoleSuite(malformedLockSuite, { ref: "main" });
    await writeFile(join(malformedLockSuite, SUITE_LOCK_FILE), "{");
    const malformedLock = await cli(["roles", "check", malformedLockSuite]);
    expect(malformedLock.code).toBe(2);
    expect(malformedLock.stderr).toContain("roles.lock.json is invalid: not valid JSON");

    const missingFieldsSuite = join(root, "suite-lock-missing-fields");
    await writeGitRoleSuite(missingFieldsSuite, { ref: "main" });
    await writeFile(join(missingFieldsSuite, SUITE_LOCK_FILE), JSON.stringify({
      schemaVersion: 1,
      roles: [{ roleId: "alpha" }],
    }));
    const missingFields = await cli(["roles", "check", missingFieldsSuite]);
    expect(missingFields.code).toBe(2);
    expect(missingFields.stderr).toContain("roles.lock.json is invalid:");
    expect(missingFields.stderr).toContain("roles.0.source");

    const invalidCommitSuite = join(root, "suite-lock-invalid-commit");
    await writeGitRoleSuite(invalidCommitSuite, { ref: "main" });
    await writeFile(join(invalidCommitSuite, SUITE_LOCK_FILE), JSON.stringify({
      schemaVersion: 1,
      roles: [{
        roleId: "alpha",
        source: "../role-source",
        ref: "main",
        commit: "abc",
        sourceDigest: "b".repeat(64),
        files: 1,
        bytes: 1,
      }],
    }));
    const invalidCommit = await cli(["roles", "check", invalidCommitSuite]);
    expect(invalidCommit.code).toBe(2);
    expect(invalidCommit.stderr).toContain("roles.lock.json is invalid: invalid commit");

    const offlineMissSuite = join(root, "suite-offline-miss");
    await writeGitRoleSuite(offlineMissSuite, { commit });
    const offlineMiss = await cli(["roles", "check", offlineMissSuite], {
      ROLEBOX_OFFLINE: "1",
      ROLEBOX_BENCH_GIT_CACHE: join(root, "empty-offline-cache"),
    });
    expect(offlineMiss.code).toBe(2);
    expect(offlineMiss.stderr).toContain('Role "alpha" is not cached and ROLEBOX_OFFLINE is set');

    const corruptSuite = join(root, "suite-corrupt-cache");
    await writeGitRoleSuite(corruptSuite, { ref: "main" });
    const corruptCache = join(root, "corrupt-cache");
    const warm = await cli(["roles", "lock", corruptSuite], { ROLEBOX_BENCH_GIT_CACHE: corruptCache });
    expect(warm.code, warm.stderr).toBe(0);
    const rawTrees = await readdir(join(corruptCache, "trees"));
    expect(rawTrees).toHaveLength(1);
    await writeFile(join(corruptCache, "trees", rawTrees[0]!, "role.yaml"), "corrupted\n");
    const corrupt = await cli(["roles", "check", corruptSuite], {
      ROLEBOX_OFFLINE: "1",
      ROLEBOX_BENCH_GIT_CACHE: corruptCache,
    });
    expect(corrupt.code).toBe(2);
    expect(corrupt.stderr).toContain('Cached role tree for "alpha" is corrupt and cannot be repaired offline');
  });

  it("classifies roles check lock, drift, content and digest verification failures as exit 1", async () => {
    const commit = await repo.commitRoles({ alpha: roleFixture("Alpha") }, "alpha");

    const unlockedSuite = join(root, "suite-unlocked");
    await writeGitRoleSuite(unlockedSuite, { ref: "main" });
    const missingLock = await cli(["roles", "check", unlockedSuite]);
    expect(missingLock.code).toBe(1);
    expect(missingLock.stderr).toContain('Git role "alpha" is not locked; run rolebox bench roles lock <suite>');

    const lockedSuite = join(root, "suite-locked");
    await writeGitRoleSuite(lockedSuite, { ref: "main" });
    const locked = await cli(["roles", "lock", lockedSuite]);
    expect(locked.code, locked.stderr).toBe(0);
    const baseLock = JSON.parse(await readFile(join(lockedSuite, SUITE_LOCK_FILE), "utf8")) as {
      schemaVersion: number;
      roles: Array<Record<string, unknown>>;
    };
    const baseEntry = baseLock.roles[0]!;

    const staleRefSuite = join(root, "suite-stale-ref");
    await writeGitRoleSuite(staleRefSuite, { ref: "main" });
    await writeFile(join(staleRefSuite, SUITE_LOCK_FILE), JSON.stringify({
      schemaVersion: 1,
      roles: [{ ...baseEntry, ref: "other" }],
    }));
    const staleRef = await cli(["roles", "check", staleRefSuite]);
    expect(staleRef.code).toBe(1);
    expect(staleRef.stderr).toContain('roles.lock.json is stale (role "alpha" ref differs); run rolebox bench roles lock <suite>');

    const extraEntrySuite = join(root, "suite-extra-entry");
    await writeGitRoleSuite(extraEntrySuite, { ref: "main" });
    await writeFile(join(extraEntrySuite, SUITE_LOCK_FILE), JSON.stringify({
      schemaVersion: 1,
      roles: [baseEntry, { ...baseEntry, roleId: "beta", sourceDigest: "c".repeat(64) }],
    }));
    const extraEntry = await cli(["roles", "check", extraEntrySuite]);
    expect(extraEntry.code).toBe(1);
    expect(extraEntry.stderr).toContain("roles.lock.json is stale (unexpected entries for beta)");

    const commitMismatchSuite = join(root, "suite-commit-mismatch");
    await writeGitRoleSuite(commitMismatchSuite, { commit });
    await writeFile(join(commitMismatchSuite, SUITE_LOCK_FILE), JSON.stringify({
      schemaVersion: 1,
      roles: [{ ...baseEntry, ref: null, commit: "a".repeat(40) }],
    }));
    const commitMismatch = await cli(["roles", "check", commitMismatchSuite]);
    expect(commitMismatch.code).toBe(1);
    expect(commitMismatch.stderr).toContain('roles.lock.json is stale (role "alpha" commit differs); run rolebox bench roles lock <suite>');

    const digestMismatchSuite = join(root, "suite-digest-mismatch");
    await writeGitRoleSuite(digestMismatchSuite, { ref: "main" });
    await writeFile(join(digestMismatchSuite, SUITE_LOCK_FILE), JSON.stringify({
      schemaVersion: 1,
      roles: [{ ...baseEntry, sourceDigest: "0".repeat(64) }],
    }));
    const digestMismatch = await cli(["roles", "check", digestMismatchSuite]);
    expect(digestMismatch.code).toBe(1);
    expect(digestMismatch.stderr).toContain('Role "alpha" content digest does not match roles.lock.json; run rolebox bench roles lock <suite>');

    const flowCommit = await repo.commitRoles({
      flow: { "role.yaml": "{name: Flow, prompt: Work carefully., model: source-provider/source-model}\n" },
    }, "flow role");
    const flowSuite = join(root, "suite-flow");
    await writeGitRoleSuite(flowSuite, { roleId: "flow", commit: flowCommit });
    const flowLock = await cli(["roles", "lock", flowSuite]);
    expect(flowLock.code, flowLock.stderr).toBe(0);
    const flowCheck = await cli(["roles", "check", flowSuite]);
    expect(flowCheck.code).toBe(1);
    expect(flowCheck.stderr).toContain('Role "flow" declares a model that cannot be rewritten');

    const incompleteCommit = await repo.commitRoles({
      incomplete: { "role.yaml": "name: Incomplete\ndescription: Missing prompt.\nmodel: source-provider/source-model\n" },
    }, "incomplete role");
    const incompleteSuite = join(root, "suite-incomplete");
    await writeGitRoleSuite(incompleteSuite, { roleId: "incomplete", commit: incompleteCommit });
    const incompleteLock = await cli(["roles", "lock", incompleteSuite]);
    expect(incompleteLock.code, incompleteLock.stderr).toBe(0);
    const incompleteCheck = await cli(["roles", "check", incompleteSuite]);
    expect(incompleteCheck.code).toBe(1);
    expect(incompleteCheck.stderr).toContain("Benchmark roles and subagents require a name and a prompt or prompt_file");
  });

  it("rejects canonical sources longer than 4096 characters on roles lock and check without writing a lock", async () => {
    const unicodeSource = `https://example.invalid/${"中".repeat(1_000)}`;
    const suiteDirectory = join(root, "suite-unicode-source");
    await writeGitRoleSuite(suiteDirectory, { source: unicodeSource, ref: "main" });
    for (const command of ["lock", "check"]) {
      const result = await cli(["roles", command, suiteDirectory]);
      expect(result.code, command).toBe(2);
      expect(result.stderr.trim(), command).toBe("Role reference source exceeds 4096 characters after normalization");
      expect(result.stderr, command).not.toContain("example.invalid");
      expect(result.stderr, command).not.toContain("中");
      await expect(stat(join(suiteDirectory, SUITE_LOCK_FILE)), command).rejects.toThrow();
    }

    const lockSuite = join(root, "suite-unicode-lock");
    await writeGitRoleSuite(lockSuite, { ref: "main" });
    await writeFile(join(lockSuite, SUITE_LOCK_FILE), JSON.stringify({
      schemaVersion: 1,
      roles: [{
        roleId: "alpha",
        source: unicodeSource,
        ref: "main",
        commit: "a".repeat(40),
        sourceDigest: "b".repeat(64),
        files: 1,
        bytes: 1,
      }],
    }));
    const invalidLock = await cli(["roles", "check", lockSuite]);
    expect(invalidLock.code).toBe(2);
    expect(invalidLock.stderr.trim()).toBe("roles.lock.json is invalid: source is not a supported git source");
    expect(invalidLock.stderr).not.toContain("example.invalid");
    expect(invalidLock.stderr).not.toContain("中");
  });
});
