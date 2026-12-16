import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compareBenchmarkRuns } from "../../src/benchmark/compare.ts";
import { compositeRoleDigest } from "../../src/benchmark/digest.ts";
import { BenchmarkSpecError } from "../../src/benchmark/errors.ts";
import { parseBenchmarkRunRecord } from "../../src/benchmark/report.ts";
import { BenchmarkResumeError, prepareBenchmarkResume } from "../../src/benchmark/resume.ts";
import { deriveBenchmarkRunContract } from "../../src/benchmark/run-contract.ts";
import { lockGitRoleReference, RoleSourceResolver, writeSuiteLock } from "../../src/benchmark/role-source.ts";
import { snapshotBenchmarkRole } from "../../src/benchmark/snapshot.ts";
import { benchmarkSuiteTargets, loadBenchmarkSuite } from "../../src/benchmark/spec.ts";
import type { BenchmarkGitRoleRef, BenchmarkRoleOrigin, BenchmarkRunRecord } from "../../src/benchmark/types.ts";
import { watchBenchmark } from "../../src/benchmark/watch.ts";
import { describeRoleSources, collectRoleDigests } from "../../src/cli/commands/bench-roles-describe.ts";
import {
  createGitRoleRepo,
  gitAvailable,
  readRoleTreeFiles,
  writeGitRoleSuite,
  writeSuiteFile,
  type GitRoleRepo,
  type RawRoleEntry,
} from "./fixtures/git-roles.ts";
import { runRecord, trial } from "./fixtures/records.ts";

const roots: string[] = [];
let root: string;
let cacheRoot: string;
let repo: GitRoleRepo;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "rolebox-git-integration-"));
  roots.push(root);
  cacheRoot = join(root, "cache");
  repo = await createGitRoleRepo(root);
});

afterEach(async () => {
  for (const directory of roots.splice(0)) await rm(directory, { recursive: true, force: true });
});

function roleFixture(name: string, model = "source-provider/source-model", extra: Record<string, string | Buffer | { content: string | Buffer; executable?: boolean }> = {}) {
  return {
    "role.yaml": `name: ${name}\ndescription: Fixture role.\nmodel: ${model}\nprompt: Work carefully.\n`,
    "PROMPT.md": `${name} prompt.\n`,
    "scripts/check.sh": { content: "#!/bin/sh\nexit 0\n", executable: true },
    ...extra,
  };
}

function ref(roleId: string, commit?: string, source = "../role-source"): BenchmarkGitRoleRef {
  return commit === undefined ? { source, roleId } : { source, roleId, commit };
}

async function writeSuite(suiteDirectory: string, suite: Record<string, unknown>): Promise<void> {
  await mkdir(suiteDirectory, { recursive: true });
  await writeFile(join(suiteDirectory, "provider.mjs"), "export default {};\n");
  await writeSuiteFile(suiteDirectory, {
    schemaVersion: 2,
    host: { plugins: [{ module: "./provider.mjs", config: {} }], env: [] },
    dataset: "cases.jsonl",
    run: { repetitions: 1, concurrency: 1, timeoutMs: 120_000 },
    ...suite,
  });
}

async function loadWithNewResolver(suiteDirectory: string, options: { offline?: boolean } = {}) {
  const resolver = new RoleSourceResolver({
    suiteDirectory,
    cacheRoot,
    gitBinary: "git",
    offline: options.offline === true,
  });
  try {
    return await loadBenchmarkSuite(join(suiteDirectory, "suite.yaml"), { roleSourceResolver: resolver });
  } finally {
    await resolver.dispose();
  }
}

let counter = 0;
function nextDirectory(label: string): string {
  counter += 1;
  return join(root, `${label}-${counter}`);
}

describe.skipIf(!gitAvailable)("git roles across all suite positions", () => {
  it("rewrites and validates target, teammate, judge and simulator git roles on their own routes", async () => {
    const commit = await repo.commitRoles({
      alpha: roleFixture("Alpha", "source-provider/source-model", {
        "subagents/helper/role.yaml": "name: Helper\nmodel: source-provider/source-tier-2\nprompt: Help carefully.\n",
      }),
      beta: roleFixture("Beta"),
      gamma: roleFixture("Gamma"),
      epsilon: roleFixture("Epsilon"),
      delta: roleFixture("Delta"),
    }, "all roles");
    const suiteDirectory = nextDirectory("suite-all");
    await writeSuite(suiteDirectory, {
      id: "git-role-all",
      target: {
        host: "dsh",
        role: ref("alpha", commit),
        teammates: [ref("beta", commit)],
        provider: "target-provider",
        model: "target-model",
      },
      judge: {
        provider: "judge-provider",
        model: "judge-model",
        timeoutMs: 120_000,
        role: "gamma",
        roles: [ref("gamma", commit), ref("epsilon", commit)],
      },
      interaction: {
        responder: "simulator",
        simulator: {
          provider: "sim-provider",
          model: "sim-model",
          timeoutMs: 60_000,
          role: ref("delta", commit),
        },
      },
    });
    const loaded = await loadWithNewResolver(suiteDirectory);
    expect(Object.keys(loaded.roleOrigins ?? {}).sort()).toEqual(["alpha", "beta", "delta", "epsilon", "gamma"]);
    expect(loaded.roleOrigins!.alpha!.modelRewrites).toEqual({ route: "target-provider/target-model", files: 2, lines: 2 });
    expect(loaded.roleOrigins!.beta!.modelRewrites).toEqual({ route: "target-provider/target-model", files: 1, lines: 1 });
    expect(loaded.roleOrigins!.gamma!.modelRewrites).toEqual({ route: "judge-provider/judge-model", files: 1, lines: 1 });
    expect(loaded.roleOrigins!.epsilon!.modelRewrites).toEqual({ route: "judge-provider/judge-model", files: 1, lines: 1 });
    expect(loaded.roleOrigins!.delta!.modelRewrites).toEqual({ route: "sim-provider/sim-model", files: 1, lines: 1 });
    for (const origin of Object.values(loaded.roleOrigins!)) {
      expect(origin.commit).toBe(commit);
      expect(origin.ref).toBeNull();
      expect(origin.source).toBe("../role-source");
      expect(origin.sourceDigest).toMatch(/^[a-f0-9]{64}$/);
    }

    const targetYaml = await readFile(join(loaded.roleDirectory, "role.yaml"), "utf8");
    expect(targetYaml).toContain("model: target-provider/target-model");
    expect(await readFile(join(loaded.roleDirectories[1]!, "role.yaml"), "utf8")).toContain("model: target-provider/target-model");
    expect(await readFile(join(loaded.roleDirectory, "subagents/helper/role.yaml"), "utf8")).toContain("model: target-provider/target-model");

    expect(loaded.judge!.role).toBe("gamma");
    const judgeRoles = loaded.judge!.roles;
    expect(judgeRoles.map((role) => role.id)).toEqual(["epsilon", "gamma"]);
    for (const role of judgeRoles) {
      expect(role.source).toBe("git");
      expect(role.reference).toBe(`git:../role-source#${role.id}@${commit}`);
      expect(role.origin?.modelRewrites.route).toBe("judge-provider/judge-model");
      expect(await readFile(join(role.directory, "role.yaml"), "utf8")).toContain("model: judge-provider/judge-model");
    }
    const simulator = loaded.interaction!.simulator!.role!;
    expect(simulator.id).toBe("delta");
    expect(simulator.reference).toBe(`git:../role-source#delta@${commit}`);
    expect(simulator.origin?.modelRewrites.route).toBe("sim-provider/sim-model");
    expect(await readFile(join(simulator.directory, "role.yaml"), "utf8")).toContain("model: sim-provider/sim-model");

    const contract = await deriveBenchmarkRunContract(loaded);
    const plan = contract.plan as {
      roles: Array<Record<string, any>>;
      judge: { roles: Array<Record<string, any>> };
      interaction: { simulator: { role: Record<string, any> } };
    };
    expect(plan.roles.map((role) => role.id)).toEqual(["alpha", "beta"]);
    for (const role of plan.roles) {
      expect(role.origin).toMatchObject({ kind: "git", roleId: role.id, commit, modelRewrites: { route: "target-provider/target-model" } });
    }
    for (const role of plan.judge.roles) {
      expect(role.source).toBe("git");
      expect(role.origin).toMatchObject({ kind: "git", roleId: role.id, commit, modelRewrites: { route: "judge-provider/judge-model" } });
    }
    expect(plan.interaction.simulator.role.origin).toMatchObject({
      kind: "git", roleId: "delta", commit, modelRewrites: { route: "sim-provider/sim-model" },
    });
    expect(contract.recordFields.roles.every((role) => role.origin !== undefined)).toBe(true);
    expect(contract.recordFields.judge!.roles!.every((role) => role.origin !== undefined)).toBe(true);
    expect(contract.recordFields.interaction!.simulator!.role!.origin).toBeDefined();
    expect(compositeRoleDigest(contract.recordFields.roles)).toBe(contract.recordFields.roleDigest);

    const digests = collectRoleDigests({
      targetRoles: contract.snapshot.roles,
      judgeRoles: loaded.judge!.roles,
      simulatorRole: simulator,
    });
    const described = describeRoleSources(loaded, digests)!;
    expect(described.map((entry) => entry.roleId)).toEqual(["alpha", "beta", "delta", "epsilon", "gamma"]);
    expect(described.find((entry) => entry.roleId === "alpha")).toMatchObject({
      source: "../role-source",
      ref: null,
      commit,
      modelRewrites: { route: "target-provider/target-model", files: 2, lines: 2 },
      digest: digests.get("alpha"),
    });
  });

  it("round-trips origin routes at the provider and model length bound through plan and record parsing", async () => {
    const provider = "p".repeat(4_096);
    const model = "m".repeat(4_096);
    const route = `${provider}/${model}`;
    expect(route.length).toBe(8_193);
    const commit = await repo.commitRoles({ alpha: roleFixture("Alpha") }, "alpha for the longest route");
    const suiteDirectory = nextDirectory("suite-long-route");
    await writeSuite(suiteDirectory, {
      id: "git-long-route",
      target: { host: "dsh", role: ref("alpha", commit), teammates: [], provider, model },
    });
    const loaded = await loadWithNewResolver(suiteDirectory);
    expect(loaded.roleOrigins!.alpha!.modelRewrites).toEqual({ route, files: 1, lines: 1 });
    expect(await readFile(join(loaded.roleDirectory, "role.yaml"), "utf8")).toContain(`model: ${route}`);
    const contract = await deriveBenchmarkRunContract(loaded);
    const plan = contract.plan as { roles: Array<{ id: string; origin?: BenchmarkRoleOrigin }> };
    expect(plan.roles[0]!.origin!.modelRewrites.route).toBe(route);
    const record = {
      ...contract.recordFields,
      id: "run-long-route",
      startedAt: "2026-01-01T00:00:00.000Z",
      status: "running",
      trials: [],
    };
    const parsed = parseBenchmarkRunRecord(record);
    expect(parsed.roles[0]!.origin!.modelRewrites.route).toBe(route);
    const origin = parsed.roles[0]!.origin!;
    const tooLong = {
      ...parsed,
      roles: [{
        ...parsed.roles[0]!,
        origin: { ...origin, modelRewrites: { ...origin.modelRewrites, route: `${route}x` } },
      }],
    };
    expect(() => parseBenchmarkRunRecord(tooLong)).toThrow("Invalid or unsupported benchmark result schema");
  });

  it("rejects one roleId with conflicting routes or sources across slots", async () => {
    const commit = await repo.commitRoles({ alpha: roleFixture("Alpha") }, "alpha");
    const conflictingRoute = nextDirectory("suite-conflict-route");
    await writeSuite(conflictingRoute, {
      id: "conflict-route",
      target: { host: "dsh", role: ref("alpha", commit), teammates: [], provider: "target-provider", model: "target-model" },
      judge: { provider: "judge-provider", model: "judge-model", role: ref("alpha", commit) },
    });
    const routeError = await loadWithNewResolver(conflictingRoute).then(() => null, (error: unknown) => error);
    expect(routeError).toBeInstanceOf(BenchmarkSpecError);
    expect((routeError as Error).message).toBe('Role id "alpha" uses conflicting role sources or routes');

    const conflictingSource = nextDirectory("suite-conflict-source");
    await writeSuite(conflictingSource, {
      id: "conflict-source",
      target: { host: "dsh", role: ref("alpha", commit), teammates: [], provider: "target-provider", model: "target-model" },
      judge: {
        provider: "judge-provider",
        model: "judge-model",
        role: ref("alpha", commit, "https://example.invalid/other-role-repo"),
      },
    });
    const sourceError = await loadWithNewResolver(conflictingSource).then(() => null, (error: unknown) => error);
    expect(sourceError).toBeInstanceOf(BenchmarkSpecError);
    expect((sourceError as Error).message).toBe('Role id "alpha" uses conflicting role sources or routes');
  });

  it("rejects using the target git role as the simulated user even on the same route", async () => {
    const commit = await repo.commitRoles({ alpha: roleFixture("Alpha") }, "alpha");
    const suiteDirectory = nextDirectory("suite-simulator-target");
    await writeSuite(suiteDirectory, {
      id: "simulator-target",
      target: { host: "dsh", role: ref("alpha", commit), teammates: [], provider: "target-provider", model: "target-model" },
      interaction: {
        responder: "simulator",
        simulator: {
          provider: "target-provider",
          model: "target-model",
          timeoutMs: 60_000,
          role: ref("alpha", commit),
        },
      },
    });
    const error = await loadWithNewResolver(suiteDirectory).then(() => null, (value: unknown) => value);
    expect(error).toBeInstanceOf(BenchmarkSpecError);
    expect((error as Error).message).toContain("The simulated user role must be independent");
  });
});

describe.skipIf(!gitAvailable)("git roles in candidate matrices", () => {
  it("shares one git role across candidates on the same route and rejects a route split", async () => {
    const commit = await repo.commitRoles({ shared: roleFixture("Shared") }, "shared");
    const suiteDirectory = nextDirectory("suite-matrix-shared");
    await writeSuite(suiteDirectory, {
      id: "matrix-shared",
      candidates: [
        { id: "one", role: ref("shared", commit), teammates: [], provider: "matrix-provider", model: "matrix-model" },
        { id: "two", role: ref("shared", commit), teammates: [], provider: "matrix-provider", model: "matrix-model" },
      ],
    });
    const loaded = await loadWithNewResolver(suiteDirectory);
    expect(loaded.candidates).toHaveLength(2);
    expect(loaded.candidates![0]!.roleDirectory).toBe(loaded.candidates![1]!.roleDirectory);
    expect(Object.keys(loaded.roleOrigins ?? {})).toEqual(["shared"]);
    expect(loaded.roleOrigins!.shared!.modelRewrites).toEqual({
      route: "matrix-provider/matrix-model", files: 1, lines: 1,
    });
    expect(loaded.candidates!.every((candidate) => candidate.roleOrigins?.shared?.commit === commit)).toBe(true);

    const splitDirectory = nextDirectory("suite-matrix-split");
    await writeSuite(splitDirectory, {
      id: "matrix-split",
      candidates: [
        { id: "one", role: ref("shared", commit), teammates: [], provider: "matrix-provider", model: "matrix-model" },
        { id: "two", role: ref("shared", commit), teammates: [], provider: "matrix-provider", model: "other-model" },
      ],
    });
    const split = await loadWithNewResolver(splitDirectory).then(() => null, (error: unknown) => error);
    expect(split).toBeInstanceOf(BenchmarkSpecError);
    expect((split as Error).message).toBe('Role id "shared" uses conflicting role sources or routes');
  });

  it("gives each candidate its own git role and route rewrite", async () => {
    const commit = await repo.commitRoles({
      "role-one": roleFixture("Role One"),
      "role-two": roleFixture("Role Two"),
      "role-three": roleFixture("Role Three"),
    }, "three roles");
    const suiteDirectory = nextDirectory("suite-matrix-roles");
    await writeSuite(suiteDirectory, {
      id: "matrix-roles",
      candidates: [
        { id: "alpha", role: ref("role-one", commit), teammates: [ref("role-three", commit)], provider: "provider-a", model: "model-a" },
        { id: "beta", role: ref("role-two", commit), teammates: [], provider: "provider-b", model: "model-b" },
      ],
    });
    const loaded = await loadWithNewResolver(suiteDirectory);
    expect(loaded.roleOrigins!["role-one"]!.modelRewrites.route).toBe("provider-a/model-a");
    expect(loaded.roleOrigins!["role-two"]!.modelRewrites.route).toBe("provider-b/model-b");
    expect(loaded.roleOrigins!["role-three"]!.modelRewrites.route).toBe("provider-a/model-a");
    expect(await readFile(join(loaded.candidates![0]!.roleDirectory, "role.yaml"), "utf8")).toContain("model: provider-a/model-a");
    expect(await readFile(join(loaded.candidates![0]!.roleDirectories[1]!, "role.yaml"), "utf8")).toContain("model: provider-a/model-a");
    expect(await readFile(join(loaded.candidates![1]!.roleDirectory, "role.yaml"), "utf8")).toContain("model: provider-b/model-b");
    const contract = await deriveBenchmarkRunContract(loaded);
    const plan = contract.plan as { candidates: Array<{ id: string; roles: Array<Record<string, any>> }> };
    const alpha = plan.candidates.find((candidate) => candidate.id === "alpha")!;
    const beta = plan.candidates.find((candidate) => candidate.id === "beta")!;
    expect(alpha.roles[0]!.origin.modelRewrites.route).toBe("provider-a/model-a");
    expect(beta.roles[0]!.origin.modelRewrites.route).toBe("provider-b/model-b");
    expect(contract.recordFields.candidates?.find((candidate) => candidate.id === "alpha")?.roles.map((role) => role.id)).toEqual(["role-one", "role-three"]);
    expect(contract.recordFields.candidates?.find((candidate) => candidate.id === "alpha")?.roles[1]!.origin?.modelRewrites.route).toBe("provider-a/model-a");
  });
});

describe.skipIf(!gitAvailable)("model rewrite and provenance contracts", () => {
  it("keeps roles without model lines byte-identical to the git source tree", async () => {
    const commit = await repo.commitRoles({
      plain: {
        "role.yaml": "name: Plain\ndescription: No model line.\nprompt: Work carefully.\n",
        "PROMPT.md": "Plain prompt.\n",
        "scripts/check.sh": { content: "#!/bin/sh\nexit 0\n", executable: true },
        ".gitkeep": "",
      },
    }, "plain");
    const suiteDirectory = nextDirectory("suite-plain");
    await writeGitRoleSuite(suiteDirectory, { roleId: "plain", commit });
    const loaded = await loadWithNewResolver(suiteDirectory);
    expect(loaded.roleOrigins!.plain!.modelRewrites).toEqual({ route: "example-provider/model-name", files: 0, lines: 0 });
    const sourceFiles = await readRoleTreeFiles(join(repo.directory, "roles", "plain"));
    const effectiveFiles = await readRoleTreeFiles(loaded.roleDirectory);
    expect(effectiveFiles).toEqual(sourceFiles);
  });

  it("rejects a role whose parsed string model the line rewrite cannot replace", async () => {
    const commit = await repo.commitRoles({
      flow: {
        "role.yaml": "{name: Flow, prompt: Work carefully., model: source-provider/source-model}\n",
      },
    }, "flow");
    const suiteDirectory = nextDirectory("suite-flow");
    await writeGitRoleSuite(suiteDirectory, { roleId: "flow", commit });
    const error = await loadWithNewResolver(suiteDirectory).then(() => null, (value: unknown) => value);
    expect(error).toBeInstanceOf(BenchmarkSpecError);
    expect((error as Error).message).toBe('Role "flow" declares a model that cannot be rewritten');
  });

  it("changes the suite digest for source provenance even when the effective role snapshot is identical", async () => {
    const first = await repo.commitRoles({ alpha: roleFixture("Alpha", "source-provider/model-a") }, "alpha a");
    const suiteDirectory = nextDirectory("suite-provenance");
    await writeSuite(suiteDirectory, {
      id: "provenance",
      target: { host: "dsh", role: ref("alpha", first), teammates: [], provider: "target-provider", model: "target-model" },
    });
    const loadedFirst = await loadWithNewResolver(suiteDirectory);
    const firstOrigin = loadedFirst.roleOrigins!.alpha!;
    const firstSnapshot = await snapshotBenchmarkRole(loadedFirst.roleDirectory);
    const firstDigest = loadedFirst.digest;

    await repo.patchRole("alpha", { "role.yaml": roleFixture("Alpha", "source-provider/model-b")["role.yaml"] });
    const second = repo.commit("alpha b");
    await writeSuite(suiteDirectory, {
      id: "provenance",
      target: { host: "dsh", role: ref("alpha", second), teammates: [], provider: "target-provider", model: "target-model" },
    });
    const loadedSecond = await loadWithNewResolver(suiteDirectory);
    const secondOrigin = loadedSecond.roleOrigins!.alpha!;
    const secondSnapshot = await snapshotBenchmarkRole(loadedSecond.roleDirectory);
    expect(secondOrigin.sourceDigest).not.toBe(firstOrigin.sourceDigest);
    expect(secondSnapshot.digest).toBe(firstSnapshot.digest);
    expect(loadedSecond.digest).not.toBe(firstDigest);

    // Route changes alter both rewrite output and the suite digest.
    await writeSuite(suiteDirectory, {
      id: "provenance",
      target: { host: "dsh", role: ref("alpha", second), teammates: [], provider: "other-provider", model: "other-model" },
    });
    const loadedThird = await loadWithNewResolver(suiteDirectory);
    expect(loadedThird.roleOrigins!.alpha!.modelRewrites.route).toBe("other-provider/other-model");
    expect(loadedThird.digest).not.toBe(loadedSecond.digest);
    expect((await snapshotBenchmarkRole(loadedThird.roleDirectory)).digest).not.toBe(secondSnapshot.digest);
  });

  it("omits git provenance entirely for local-path roles and keeps their plans unchanged", async () => {
    const suiteDirectory = nextDirectory("suite-local");
    await mkdir(join(suiteDirectory, "roles", "local"), { recursive: true });
    await writeFile(join(suiteDirectory, "roles", "local", "role.yaml"), "name: Local\ndescription: Local role.\nprompt: Work.\n");
    await writeSuite(suiteDirectory, {
      id: "local-only",
      target: { host: "dsh", role: "./roles/local", teammates: [], provider: "example-provider", model: "model-name" },
    });
    const loaded = await loadWithNewResolver(suiteDirectory);
    expect(loaded.roleOrigins).toBeUndefined();
    expect(loaded.suite.target!.role).toBe("./roles/local");
    const contract = await deriveBenchmarkRunContract(loaded);
    const plan = contract.plan as { roles: Array<Record<string, any>>; judge: null };
    expect(plan.roles).toEqual([{ id: "local", digest: contract.snapshot.roles[0]!.digest }]);
    expect("origin" in plan.roles[0]!).toBe(false);
    expect(contract.recordFields.roles).toEqual([{ id: "local", digest: contract.snapshot.roles[0]!.digest }]);
    expect(describeRoleSources(loaded, new Map())).toBeUndefined();
    expect(benchmarkSuiteTargets(loaded)[0]!.roleOrigins).toBeUndefined();
  });

  it("accepts record origins in reports, rejects mismatched origins and still parses legacy records", () => {
    const origin: BenchmarkRoleOrigin = {
      kind: "git",
      source: "../role-source",
      roleId: "example-role",
      ref: null,
      commit: "a".repeat(40),
      sourceDigest: "b".repeat(64),
      modelRewrites: { route: "example-provider/model-name", files: 1, lines: 1 },
    };
    const base = runRecord([trial("one", 0, true)], { caseIds: ["one"], repetitions: 1, plannedTrials: 1 });
    expect(parseBenchmarkRunRecord(base).roles[0]!.origin).toBeUndefined();
    const withOrigin: BenchmarkRunRecord = { ...base, roles: [{ ...base.roles[0]!, origin }] };
    expect(parseBenchmarkRunRecord(withOrigin).roles[0]!.origin).toEqual(origin);
    const mismatch = { ...withOrigin, roles: [{ ...withOrigin.roles[0]!, origin: { ...origin, roleId: "other-role" } }] };
    expect(() => parseBenchmarkRunRecord(mismatch)).toThrow("Invalid or unsupported benchmark result schema");
    const extraField = { ...withOrigin, roles: [{ ...withOrigin.roles[0]!, origin: { ...origin, extra: true } }] };
    expect(() => parseBenchmarkRunRecord(extraField)).toThrow("Invalid or unsupported benchmark result schema");
    const badDigest = { ...withOrigin, roles: [{ ...withOrigin.roles[0]!, origin: { ...origin, sourceDigest: "not-a-digest" } }] };
    expect(() => parseBenchmarkRunRecord(badDigest)).toThrow("Invalid or unsupported benchmark result schema");
    const comparison = compareBenchmarkRuns(parseBenchmarkRunRecord(base), parseBenchmarkRunRecord(withOrigin));
    expect(comparison.comparable).toBe(true);
    expect(comparison.compatibility.status).toBe("comparable");
  });

  it("round-trips a 4096-character canonical origin source and rejects 4097 characters", () => {
    const boundarySource = `https://example.invalid/${"a".repeat(4_072 - 9)}%E4%B8%AD`;
    expect(boundarySource.length).toBe(4_096);
    const origin: BenchmarkRoleOrigin = {
      kind: "git",
      source: boundarySource,
      roleId: "example-role",
      ref: null,
      commit: "a".repeat(40),
      sourceDigest: "b".repeat(64),
      modelRewrites: { route: "example-provider/model-name", files: 1, lines: 1 },
    };
    const base = runRecord([trial("one", 0, true)], { caseIds: ["one"], repetitions: 1, plannedTrials: 1 });
    const record: BenchmarkRunRecord = { ...base, roles: [{ ...base.roles[0]!, origin }] };
    expect(parseBenchmarkRunRecord(record).roles[0]!.origin!.source).toBe(boundarySource);
    const overLimit = {
      ...record,
      roles: [{ ...record.roles[0]!, origin: { ...origin, source: `${boundarySource}a` } }],
    };
    expect(() => parseBenchmarkRunRecord(overLimit)).toThrow("Invalid or unsupported benchmark result schema");
  });
});

describe.skipIf(!gitAvailable)("resume, watch and lock-change identity", () => {
  it("resumes when the locked git role state is unchanged and rejects a changed plan or suite digest", async () => {
    const first = await repo.commitRoles({ alpha: roleFixture("Alpha") }, "alpha");
    const suiteDirectory = nextDirectory("suite-resume");
    await writeGitRoleSuite(suiteDirectory, { commit: first });
    const loaded = await loadWithNewResolver(suiteDirectory);
    const contract = await deriveBenchmarkRunContract(loaded);
    const record = {
      ...contract.recordFields,
      id: "run-1",
      startedAt: "2026-01-01T00:00:00.000Z",
      status: "completed",
      trials: [],
    } as BenchmarkRunRecord;
    const runDirectory = join(root, "run");
    await mkdir(runDirectory, { recursive: true });
    await writeFile(join(runDirectory, "plan.json"), JSON.stringify(contract.plan));
    const prepared = await prepareBenchmarkResume({
      loaded,
      contract,
      state: { record, storedStatus: "incomplete", runJsonPresent: false, runJsonConsistent: false },
      directory: runDirectory,
    });
    expect(prepared.reusedTrialsCount).toBe(0);
    expect(prepared.rerunJobIds.size).toBe(contract.plannedJobs.length);

    // Changing an origin field in the stored plan is detected by plan comparison.
    const plan = JSON.parse(await readFile(join(runDirectory, "plan.json"), "utf8")) as { roles: Array<{ origin: BenchmarkRoleOrigin }> };
    plan.roles[0]!.origin.commit = "f".repeat(40);
    await writeFile(join(runDirectory, "plan.json"), JSON.stringify(plan));
    const planError = await prepareBenchmarkResume({
      loaded,
      contract,
      state: { record, storedStatus: "incomplete", runJsonPresent: false, runJsonConsistent: false },
      directory: runDirectory,
    }).then(() => null, (error: unknown) => error);
    expect(planError).toBeInstanceOf(BenchmarkResumeError);
    expect((planError as Error).message).toContain("requires the same plan");

    await writeFile(join(runDirectory, "plan.json"), JSON.stringify(contract.plan));
    await repo.patchRole("alpha", { PROMPT_MARKER: "changed\n" });
    await repo.commit("alpha changed");
    const nextCommit = repo.head();
    await writeGitRoleSuite(suiteDirectory, { commit: nextCommit });
    const reloaded = await loadWithNewResolver(suiteDirectory);
    const nextContract = await deriveBenchmarkRunContract(reloaded);
    const digestError = await prepareBenchmarkResume({
      loaded: reloaded,
      contract: nextContract,
      state: { record, storedStatus: "incomplete", runJsonPresent: false, runJsonConsistent: false },
      directory: runDirectory,
    }).then(() => null, (error: unknown) => error);
    expect(digestError).toBeInstanceOf(BenchmarkResumeError);
    expect((digestError as Error).message).toContain("requires the same suite digest");
  });

  it("reports controllable watch diagnostics for unlocked and offline-uncached git roles", async () => {
    await repo.commitRoles({ alpha: roleFixture("Alpha") }, "alpha");
    const outputDirectory = join(root, "watch-output");
    const invalidSuite = nextDirectory("suite-watch-invalid");
    await writeGitRoleSuite(invalidSuite, { ref: "main" });
    const invalidDiagnostics: string[] = [];
    const controller = new AbortController();
    await watchBenchmark(invalidSuite, {
      outputDirectory,
      signal: controller.signal,
      pollIntervalMs: 5,
      debounceMs: 0,
      onDiagnostic: (message) => { invalidDiagnostics.push(message); controller.abort(); },
    });
    expect(invalidDiagnostics[0]).toBe(
      'Git role "alpha" is not locked; run rolebox bench roles lock <suite>; waiting for a valid save.',
    );

    const commit = repo.head();
    const offlineSuite = nextDirectory("suite-watch-offline");
    await writeGitRoleSuite(offlineSuite, { commit });
    const savedOffline = process.env.ROLEBOX_OFFLINE;
    const savedCache = process.env.ROLEBOX_BENCH_GIT_CACHE;
    process.env.ROLEBOX_OFFLINE = "1";
    process.env.ROLEBOX_BENCH_GIT_CACHE = join(root, "empty-watch-cache");
    try {
      const offlineDiagnostics: string[] = [];
      const offlineController = new AbortController();
      await watchBenchmark(offlineSuite, {
        outputDirectory,
        signal: offlineController.signal,
        pollIntervalMs: 5,
        debounceMs: 0,
        onDiagnostic: (message) => { offlineDiagnostics.push(message); offlineController.abort(); },
      });
      expect(offlineDiagnostics[0]).toBe('Role "alpha" is not cached and ROLEBOX_OFFLINE is set; waiting for a valid role source.');
    } finally {
      if (savedOffline === undefined) delete process.env.ROLEBOX_OFFLINE;
      else process.env.ROLEBOX_OFFLINE = savedOffline;
      if (savedCache === undefined) delete process.env.ROLEBOX_BENCH_GIT_CACHE;
      else process.env.ROLEBOX_BENCH_GIT_CACHE = savedCache;
    }
    expect(commit).toBe(repo.head());
  });

  it("changes suite and role identity when the lock moves, so watch fingerprints cannot stay stale", async () => {
    const first = await repo.commitRoles({ alpha: roleFixture("Alpha") }, "alpha");
    const suiteDirectory = nextDirectory("suite-watch-lock");
    await writeGitRoleSuite(suiteDirectory, { ref: "main" });
    const entry = await lockGitRoleReference({
      suiteDirectory,
      reference: { source: "../role-source", roleId: "alpha", ref: "main" },
      cacheRoot,
    });
    await writeSuiteLock(suiteDirectory, { schemaVersion: 1, roles: [entry] });
    const loadedFirst = await loadWithNewResolver(suiteDirectory);
    await repo.patchRole("alpha", { "PROMPT.md": "changed prompt.\n" });
    const second = repo.commit("alpha changed");
    expect(second).not.toBe(first);
    // Ordinary load keeps the old lock and therefore the same digest.
    const stillPinned = await loadWithNewResolver(suiteDirectory, { offline: true });
    expect(stillPinned.digest).toBe(loadedFirst.digest);
    const moved = await lockGitRoleReference({
      suiteDirectory,
      reference: { source: "../role-source", roleId: "alpha", ref: "main" },
      cacheRoot,
    });
    await writeSuiteLock(suiteDirectory, { schemaVersion: 1, roles: [moved] });
    const loadedSecond = await loadWithNewResolver(suiteDirectory);
    expect(loadedSecond.digest).not.toBe(loadedFirst.digest);
    expect(loadedSecond.roleOrigins!.alpha!.commit).toBe(second);
    expect((await snapshotBenchmarkRole(loadedSecond.roleDirectory)).digest)
      .not.toBe((await snapshotBenchmarkRole(loadedFirst.roleDirectory)).digest);
  });
});
