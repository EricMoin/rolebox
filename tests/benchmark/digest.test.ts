import { afterEach, describe, expect, it } from "vitest";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dump } from "js-yaml";
import { BENCHMARK_SEMANTICS_VERSION, canonicalJson, compositeRoleDigest, sha256Hex } from "../../src/benchmark/digest.ts";
import { loadBenchmarkSuite } from "../../src/benchmark/spec.ts";
import { loadPresetDialect } from "../../src/benchmark/preset.ts";
import { presetDeclaration } from "./fixtures/presets.ts";

const presetDigestAvailable = await loadPresetDialect().then(() => true, () => false);
const digestRoots: string[] = [];
afterEach(async () => { for (const root of digestRoots.splice(0)) await rm(root, { recursive: true, force: true }); });

async function digestFixture(options: {
  candidates?: Record<string, unknown>[];
  target?: boolean;
  schedule?: unknown;
  presets?: unknown;
  rolePrompts?: Record<string, string>;
  roleNames?: Record<string, string>;
  extraRoleFiles?: Record<string, string>;
  prepare?: (directory: string) => Promise<void>;
  run?: Record<string, unknown>;
} = {}): Promise<{ digest: string; directory: string; load: () => Promise<Awaited<ReturnType<typeof loadBenchmarkSuite>>> }> {
  const directory = await mkdtemp(join(tmpdir(), "bench-digest-"));
  digestRoots.push(directory);
  const roles = options.rolePrompts ?? { "role-a": "You are role A.", "role-b": "You are role B." };
  for (const [name, prompt] of Object.entries(roles)) {
    await mkdir(join(directory, "roles", name), { recursive: true });
    await writeFile(join(directory, "roles", name, "role.yaml"), [
      `name: ${options.roleNames?.[name] ?? name}`,
      "description: Fixture role.",
      `prompt: ${JSON.stringify(prompt)}`,
      "",
    ].join("\n"));
  }
  await mkdir(join(directory, "role"), { recursive: true });
  await writeFile(join(directory, "role", "role.yaml"), "name: Role\ndescription: Role\n");
  const candidates = options.candidates ?? [
    { id: "beta", role: "./roles/role-b", teammates: [], provider: "example-provider", model: "model-name" },
    { id: "alpha", role: "./roles/role-a", teammates: [], provider: "example-provider", model: "model-name" },
  ];
  const suite: Record<string, unknown> = {
    schemaVersion: 2, id: "digest-fixture",
    host: { plugins: [], env: [] }, dataset: "cases.jsonl",
    run: { repetitions: 1, concurrency: 1, timeoutMs: 120_000, ...(options.run ?? {}) },
  };
  if (options.target) suite.target = { host: "dsh", role: "role", teammates: [], provider: "example-provider", model: "model-name" };
  else suite.candidates = candidates;
  if (options.schedule !== undefined) suite.schedule = options.schedule;
  if (options.presets !== undefined) suite.presets = options.presets;
  await writeFile(join(directory, "suite.yaml"), dump(suite));
  await writeFile(join(directory, "cases.jsonl"), JSON.stringify({
    id: "one", prompt: "Say hello", assertions: [{ kind: "equals", value: "hello" }],
  }) + "\n");
  for (const [path, content] of Object.entries(options.extraRoleFiles ?? {})) {
    await mkdir(join(directory, path, ".."), { recursive: true });
    await writeFile(join(directory, path), content);
  }
  if (options.prepare !== undefined) await options.prepare(directory);
  const load = () => loadBenchmarkSuite(directory);
  return { digest: (await load()).digest, directory, load };
}

describe("canonical JSON", () => {
  it("sorts object keys recursively and drops undefined members", () => {
    expect(canonicalJson({ b: 1, a: { d: 2, c: undefined } })).toBe('{"a":{"d":2},"b":1}');
    expect(canonicalJson({ a: [3, { z: 1, y: undefined }] })).toBe('{"a":[3,{"z":1}]}');
    expect(canonicalJson({ a: "text", b: null, c: true })).toBe('{"a":"text","b":null,"c":true}');
  });

  it("encodes arrays positionally and normalizes undefined entries to null", () => {
    expect(canonicalJson([1, undefined, "x"])).toBe('[1,null,"x"]');
    expect(canonicalJson([])).toBe("[]");
  });

  it("rejects values that cannot be hashed deterministically", () => {
    expect(() => canonicalJson(undefined)).toThrow("undefined");
    expect(() => canonicalJson({ a: Number.NaN })).toThrow("non-finite");
    expect(() => canonicalJson({ a: Number.POSITIVE_INFINITY })).toThrow("non-finite");
    expect(() => canonicalJson(1n)).toThrow("cannot encode");
    expect(() => canonicalJson({ fn: () => 1 })).toThrow("cannot encode");
  });
});

describe("sha256 digests", () => {
  it("hashes UTF-8 text and bytes deterministically", () => {
    expect(sha256Hex("a")).toBe("ca978112ca1bbdcafac231b39a23dc4da786eff8147c4e72b9807785afee48bb");
    expect(sha256Hex(Buffer.from("a"))).toBe(sha256Hex("a"));
    expect(sha256Hex("世界")).toMatch(/^[a-f0-9]{64}$/);
    expect(sha256Hex("世界")).not.toBe(sha256Hex("世界 "));
  });
});

describe("composite role digests", () => {
  it("is independent of role order and normalizes only id+digest", () => {
    const a = { id: "alpha", digest: "1".repeat(64) };
    const b = { id: "beta", digest: "2".repeat(64) };
    expect(compositeRoleDigest([a, b])).toBe(compositeRoleDigest([b, a]));
    expect(compositeRoleDigest([a, b])).toBe(compositeRoleDigest([{ id: b.id, digest: b.digest }, { id: a.id, digest: a.digest }]));
    expect(compositeRoleDigest([])).toBe(sha256Hex("[]"));
  });

  it("changes when any role id or content digest changes", () => {
    const role = { id: "alpha", digest: "1".repeat(64) };
    expect(compositeRoleDigest([role])).not.toBe(compositeRoleDigest([{ ...role, digest: "2".repeat(64) }]));
    expect(compositeRoleDigest([role])).not.toBe(compositeRoleDigest([{ ...role, id: "beta" }]));
    expect(compositeRoleDigest([role, { id: "beta", digest: "2".repeat(64) }]))
      .not.toBe(compositeRoleDigest([role]));
  });

  it("produces a stable lowercase sha256 hex digest", () => {
    expect(compositeRoleDigest([{ id: "alpha", digest: "1".repeat(64) }])).toMatch(/^[a-f0-9]{64}$/);
  });
});

describe("benchmark semantics version", () => {
  it("pins the P0 default output/judge/evidence semantics version", () => {
    expect(BENCHMARK_SEMANTICS_VERSION).toBe(2);
  });
});


describe("benchmark suite digests", () => {
  it("pins the single-target digest bytes and keeps them independent of candidate-only fields", async () => {
    const single = await digestFixture({ target: true });
    // Golden digest for this exact single-target fixture under semantics version 2.
    // P1 must not insert candidates/schedule/judge-score keys into a target suite digest.
    expect(single.digest).toBe("28e6c1a9801e710647f2a11f7b1ef758ab6289de1e15da948af60c9fe4a9f23d");
    const reloaded = await single.load();
    expect(reloaded.suite.candidates).toBeUndefined();
    expect(reloaded.digest).toBe(single.digest);
    expect(BENCHMARK_SEMANTICS_VERSION).toBe(2);
  });

  it("sorts candidate definitions into the matrix digest and freezes routes, teammates, ids and schedule", async () => {
    const matrix = await digestFixture();
    const loaded = await matrix.load();
    expect(loaded.candidates?.map((entry) => entry.id)).toEqual(["alpha", "beta"]);
    // Authored candidate order is not semantic.
    const reversed = await digestFixture({
      candidates: [
        { id: "alpha", role: "./roles/role-a", teammates: [], provider: "example-provider", model: "model-name" },
        { id: "beta", role: "./roles/role-b", teammates: [], provider: "example-provider", model: "model-name" },
      ],
    });
    expect(reversed.digest).toBe(matrix.digest);
    // 1. Candidate route changes are a new condition.
    const route = await digestFixture({
      candidates: [
        { id: "beta", role: "./roles/role-b", teammates: [], provider: "example-provider", model: "model-name" },
        { id: "alpha", role: "./roles/role-a", teammates: [], provider: "example-provider", model: "other-model" },
      ],
    });
    expect(route.digest).not.toBe(matrix.digest);
    // 2. Candidate ids are frozen.
    const renamed = await digestFixture({
      candidates: [
        { id: "gamma", role: "./roles/role-a", teammates: [], provider: "example-provider", model: "model-name" },
        { id: "beta", role: "./roles/role-b", teammates: [], provider: "example-provider", model: "model-name" },
      ],
    });
    expect(renamed.digest).not.toBe(matrix.digest);
    // 3. Teammate ids enter the digest (their contents remain per-role digests).
    const withTeammate = await digestFixture({
      extraRoleFiles: {
        "roles/reviewer/role.yaml": "name: Reviewer\ndescription: Fixture reviewer.\nmodel: example-provider/model-name\n",
      },
      candidates: [
        { id: "beta", role: "./roles/role-b", teammates: [], provider: "example-provider", model: "model-name" },
        { id: "alpha", role: "./roles/role-a", teammates: ["./roles/reviewer"], provider: "example-provider", model: "model-name" },
      ],
    });
    expect(withTeammate.digest).not.toBe(matrix.digest);
    // 4. Schedule mode and seed are frozen; the same seed is stable.
    const sequential = await digestFixture({ schedule: { mode: "sequential" } });
    expect(sequential.digest).not.toBe(matrix.digest);
    const randomA = await digestFixture({ schedule: { mode: "random", seed: 7 } });
    const randomB = await digestFixture({ schedule: { mode: "random", seed: 7 } });
    const randomC = await digestFixture({ schedule: { mode: "random", seed: 8 } });
    expect(randomA.digest).not.toBe(matrix.digest);
    expect(randomA.digest).toBe(randomB.digest);
    expect(randomA.digest).not.toBe(randomC.digest);
    // 5. A matrix digest differs from the equivalent single-target digest.
    expect(matrix.digest).not.toBe((await digestFixture({ target: true })).digest);
  });

  it("keeps role contents and the primary role id out of the suite digest", async () => {
    const matrix = await digestFixture();
    // Role file contents are identified by per-role digests in plan/record, not the suite digest.
    const edited = await digestFixture({
      rolePrompts: { "role-a": "Completely different prompt for role A.", "role-b": "You are role B." },
    });
    expect(edited.digest).toBe(matrix.digest);
    // Renaming the primary role directory changes the recorded primaryRoleId but not the digest.
    const renamedRole = await digestFixture({
      rolePrompts: { "role-a": "You are role A.", "role-b": "You are role B.", "role-renamed": "You are role A." },
      candidates: [
        { id: "beta", role: "./roles/role-b", teammates: [], provider: "example-provider", model: "model-name" },
        { id: "alpha", role: "./roles/role-renamed", teammates: [], provider: "example-provider", model: "model-name" },
      ],
    });
    expect(renamedRole.digest).toBe(matrix.digest);
    expect((await renamedRole.load()).primaryRoleId).toBe("role-renamed");
    expect((await matrix.load()).primaryRoleId).toBe("role-a");
  });

  it.skipIf(!presetDigestAvailable)("keys candidate preset selection into the matrix digest", async () => {
    const presets = { local: [{ file: "./presets/focused.patch.yml" }, { file: "./presets/strict.patch.yml" }] };
    const prepare = async (directory: string) => {
      await mkdir(join(directory, "presets"), { recursive: true });
      await writeFile(join(directory, "presets", "focused.patch.yml"), presetDeclaration({ id: "focused" }));
      await writeFile(join(directory, "presets", "strict.patch.yml"), presetDeclaration({ id: "strict", rowId: "preset-strict" }));
    };
    const setup = async (preset: string | undefined) => (await digestFixture({
      presets,
      prepare,
      candidates: [
        { id: "beta", role: "./roles/role-b", teammates: [], provider: "example-provider", model: "model-name" },
        { id: "alpha", role: "./roles/role-a", teammates: [], provider: "example-provider", model: "model-name",
          ...(preset !== undefined ? { preset } : {}) },
      ],
    })).digest;
    const none = await setup(undefined);
    const focused = await setup("focused");
    const strict = await setup("strict");
    expect(focused).not.toBe(none);
    expect(strict).not.toBe(focused);
  });
});

describe("benchmark budget and stall digest participation", () => {
  it("changes the digest only when budget or stallTimeoutMs is authored", async () => {
    const plain = await digestFixture({ target: true });
    const budget = await digestFixture({ target: true, run: { budget: { inputTokens: 100 } } });
    expect(budget.digest).not.toBe(plain.digest);
    const budgetAgain = await digestFixture({ target: true, run: { budget: { inputTokens: 100 } } });
    expect(budgetAgain.digest).toBe(budget.digest);
    const budgetChanged = await digestFixture({ target: true, run: { budget: { inputTokens: 101 } } });
    expect(budgetChanged.digest).not.toBe(budget.digest);
    const stall = await digestFixture({ target: true, run: { stallTimeoutMs: 30_000 } });
    expect(stall.digest).not.toBe(plain.digest);
    expect(stall.digest).not.toBe(budget.digest);
    const both = await digestFixture({ target: true, run: { budget: { inputTokens: 100 }, stallTimeoutMs: 30_000 } });
    expect(both.digest).not.toBe(budget.digest);
    expect(both.digest).not.toBe(stall.digest);
    const loaded = await stall.load();
    expect(loaded.suite.run.timeoutMs).toBe(120_000);
    expect(loaded.suite.run.stallTimeoutMs).toBe(30_000);
    expect(loaded.suite.run).not.toHaveProperty("budget");
    // The digest does not invent defaults for absent optional fields.
    const loadedPlain = await plain.load();
    expect(loadedPlain.suite.run).toEqual({ repetitions: 1, concurrency: 1, timeoutMs: 120_000 });
  });

  it("keeps the golden single-target digest stable without authored budget or stall keys", async () => {
    const single = await digestFixture({ target: true });
    expect(single.digest).toBe("28e6c1a9801e710647f2a11f7b1ef758ab6289de1e15da948af60c9fe4a9f23d");
    const explicitNoBudget = await digestFixture({ target: true, run: {} });
    expect(explicitNoBudget.digest).toBe(single.digest);
  });
});
