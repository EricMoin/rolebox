import { afterEach, describe, expect, it } from "vitest";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  mountBenchmarkPreset,
  mountBenchmarkPresets,
  presetActivationEvidence,
  presetPromptProblem,
  readMaterializedPreset,
  resolveBenchmarkPreset,
  verifyBenchmarkPresetComposition,
  type AgentPresetInspectionLike,
  type AgentPresetRegistryLike,
  type DshPresetMount,
} from "../../../src/benchmark/hosts/dsh-presets.ts";
import { BenchmarkHostError, type DshHostBootstrap } from "../../../src/benchmark/hosts/dsh-runtime.ts";
import { canonicalJson, sha256Hex } from "../../../src/benchmark/digest.ts";
import type { BenchmarkPresetDefinition, BenchmarkPresetRef } from "../../../src/benchmark/types.ts";

const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });

interface Materialized {
  directory: string;
  ref: BenchmarkPresetRef;
  definition: BenchmarkPresetDefinition;
}

async function materialize(
  definition: BenchmarkPresetDefinition = { id: "focused", plugins: [{ name: "@deepseek-ai/dsh-tool-fs", config: {} }] },
  options: { id?: string; source?: "suite" | "installed" } = {},
): Promise<Materialized> {
  const directory = await mkdtemp(join(tmpdir(), "rolebox-benchmark-preset-file-"));
  roots.push(directory);
  const content = `${canonicalJson(definition)}\n`;
  await writeFile(join(directory, `${definition.id}.json`), content);
  const ref: BenchmarkPresetRef = {
    id: options.id ?? definition.id,
    source: options.source ?? "suite",
    digest: sha256Hex(canonicalJson(definition)),
  };
  return { directory, ref, definition };
}

async function failureOf(action: () => Promise<unknown>): Promise<BenchmarkHostError> {
  try { await action(); }
  catch (error) {
    expect(error).toBeInstanceOf(BenchmarkHostError);
    return error as BenchmarkHostError;
  }
  throw new Error("the operation unexpectedly succeeded");
}

function registry(overrides: Partial<AgentPresetRegistryLike> = {}): AgentPresetRegistryLike {
  return {
    resolve: async (id) => ({ id }),
    mount: async (_ctx, id) => ({ id: id! }),
    composedPreset: () => "focused",
    presetForSession: () => "focused",
    inspectCompositions: () => [{ id: "focused", modules: [{ moduleName: "@deepseek-ai/dsh-tool-fs" }], leakedServices: [] }],
    ...overrides,
  };
}

function compositionInput(active: readonly string[], required: readonly string[] = ["@deepseek-ai/dsh-tool-fs"]) {
  return {
    registry: registry({
      inspectCompositions: (): AgentPresetInspectionLike[] => [
        { id: "focused", modules: active.map((moduleName) => ({ moduleName })), leakedServices: [] },
      ],
    }),
    agent: {}, session: {},
    preset: { id: "focused", requiredModules: required },
  };
}

describe("materialized agent preset definitions", () => {
  it("reads the selected revision and re-checks its frozen digest", async () => {
    const { directory, ref, definition } = await materialize();
    await expect(readMaterializedPreset(directory, ref)).resolves.toEqual(definition);
  });

  it("classifies a missing, symlinked, oversized or malformed definition as infrastructure", async () => {
    const { directory, ref } = await materialize();
    const missing = { ...ref, id: "missing" };
    expect((await failureOf(() => readMaterializedPreset(directory, missing))).status).toBe("infra_error");

    const linked = join(directory, "linked.json");
    await symlink(join(directory, `${ref.id}.json`), linked);
    expect((await failureOf(() => readMaterializedPreset(directory, { ...ref, id: "linked" }))).status).toBe("infra_error");

    await mkdir(join(directory, "directory.json"));
    expect((await failureOf(() => readMaterializedPreset(directory, { ...ref, id: "directory" }))).status).toBe("infra_error");

    await writeFile(join(directory, "oversized.json"), "x".repeat(512 * 1_024 + 1));
    expect((await failureOf(() => readMaterializedPreset(directory, { ...ref, id: "oversized" }))).status).toBe("infra_error");

    await writeFile(join(directory, "malformed.json"), "not json");
    expect((await failureOf(() => readMaterializedPreset(directory, { ...ref, id: "malformed" }))).status).toBe("infra_error");
  });

  it("refuses a definition whose content matches the digest but not the selected id", async () => {
    const definition: BenchmarkPresetDefinition = { id: "other", plugins: [] };
    const directory = await mkdtemp(join(tmpdir(), "rolebox-benchmark-preset-id-"));
    roots.push(directory);
    await writeFile(join(directory, "focused.json"), `${canonicalJson(definition)}\n`);
    const error = await failureOf(() => readMaterializedPreset(directory, {
      id: "focused", source: "suite", digest: sha256Hex(canonicalJson(definition)),
    }));
    expect(error.status).toBe("invalid");
    expect(error.message).toContain("does not describe the selected agent preset");
  });

  it("classifies a tampered definition as infrastructure, never as a different condition", async () => {
    const { directory, ref } = await materialize();
    await writeFile(join(directory, `${ref.id}.json`), `${canonicalJson({ ...(await readMaterializedPreset(directory, ref)), plugins: [] })}\n`);
    const error = await failureOf(() => readMaterializedPreset(directory, ref));
    expect(error.status).toBe("infra_error");
    expect(error.message).toContain("does not match its frozen digest");
  });
});

describe("live agent preset composition verification", () => {
  it("proves identity, session projection and the active module inventory", () => {
    const evidence = verifyBenchmarkPresetComposition(compositionInput([
      "@deepseek-ai/dsh-tool-fs", "@deepseek-ai/dsh-tool-todo",
    ]));
    expect(evidence).toEqual({
      modulesDigest: sha256Hex(canonicalJson(["@deepseek-ai/dsh-tool-fs", "@deepseek-ai/dsh-tool-todo"])),
      moduleCount: 2,
    });
  });

  it("deduplicates repeated module names instead of inflating the inventory", () => {
    const evidence = verifyBenchmarkPresetComposition(compositionInput([
      "@deepseek-ai/dsh-tool-fs", "@deepseek-ai/dsh-tool-fs",
    ]));
    expect(evidence.moduleCount).toBe(1);
    expect(evidence.modulesDigest).toBe(sha256Hex(canonicalJson(["@deepseek-ai/dsh-tool-fs"])));
  });

  it("rejects a different composed preset, session projection or missing revision", async () => {
    for (const [label, input] of [
      ["composed", compositionInput(["@deepseek-ai/dsh-tool-fs"])],
      ["session", compositionInput(["@deepseek-ai/dsh-tool-fs"])],
      ["revision", compositionInput(["@deepseek-ai/dsh-tool-fs"])],
    ] as const) {
      const overrides = label === "composed"
        ? { composedPreset: () => "other" }
        : label === "session"
          ? { presetForSession: () => "other" }
          : { inspectCompositions: () => [{ id: "other", modules: [], leakedServices: [] }] };
      const error = await failureOf(async () => verifyBenchmarkPresetComposition({
        ...input, registry: registry(overrides),
      }));
      expect(error.status, label).toBe("invalid");
      expect(error.message, label).toMatch(/selected agent preset/);
    }
  });

  it("rejects a composition missing a required row module", async () => {
    const error = await failureOf(async () => verifyBenchmarkPresetComposition(
      compositionInput(["@deepseek-ai/dsh-tool-fs"], ["@deepseek-ai/dsh-tool-fs", "@deepseek-ai/dsh-tool-todo"]),
    ));
    expect(error.status).toBe("invalid");
    expect(error.message).toContain("missing a required preset module");
  });

  it("treats a missing composition inventory as a mismatch", async () => {
    const error = await failureOf(async () => verifyBenchmarkPresetComposition({
      ...compositionInput(["@deepseek-ai/dsh-tool-fs"]),
      registry: registry({ inspectCompositions: () => undefined as never }),
    }));
    expect(error.status).toBe("invalid");
  });
});

describe("agent preset resolve and mount wrappers", () => {
  it("reports a broken preset as invalid with a sanitized diagnostic", async () => {
    const error = await failureOf(() => resolveBenchmarkPreset(registry({
      resolve: async (id) => ({ id, broken: "cannot resolve /home/person/module.js" }),
    }), "focused"));
    expect(error.status).toBe("invalid");
    expect(error.message).toContain("not usable");
    expect(error.message).not.toContain("/home/person");
  });

  it("classifies a throwing resolve as invalid, never as infrastructure", async () => {
    const error = await failureOf(() => resolveBenchmarkPreset(registry({
      resolve: async () => { throw new Error("runtime failure"); },
    }), "focused"));
    expect(error.status).toBe("invalid");
  });

  it("refuses a mount that binds a different preset id", async () => {
    const error = await failureOf(() => mountBenchmarkPreset(registry({
      mount: async () => ({ id: "other" }),
    }), {}, "focused"));
    expect(error.status).toBe("invalid");
    expect(error.message).toContain("different agent preset");
  });

  it("classifies a throwing mount as invalid", async () => {
    const error = await failureOf(() => mountBenchmarkPreset(registry({
      mount: async () => { throw new Error("mount failed"); },
    }), {}, "focused"));
    expect(error.status).toBe("invalid");
  });

  it("mounts the registry and every declaration through the host and requires the service", async () => {
    const mounts: Array<{ plugin: unknown; config: unknown }> = [];
    const fake = registry();
    const host = {
      hostRequire: createRequire(import.meta.url),
      mount: (plugin: unknown, config?: unknown) => { mounts.push({ plugin, config }); },
      awaitFibers: async () => {},
      context: { get: () => fake },
    } as unknown as DshHostBootstrap;
    const mountInput: DshPresetMount = {
      default: "focused",
      declarations: [{ id: "focused", plugins: [{ name: "@deepseek-ai/dsh-tool-fs", config: {} }] }],
    };
    await expect(mountBenchmarkPresets(host, mountInput)).resolves.toBe(fake);
    expect(mounts).toHaveLength(2);
    expect(mounts[0]!.config).toEqual({ default: "focused" });
    expect(mounts[1]!.config).toEqual(mountInput.declarations[0]);

    const unavailable = { ...host, context: { get: () => undefined } } as unknown as DshHostBootstrap;
    const error = await failureOf(() => mountBenchmarkPresets(unavailable, mountInput));
    expect(error.status).toBe("infra_error");
  });

  it("reports an unusable runtime as infrastructure when packages cannot be imported", async () => {
    const anchor = await mkdtemp(join(tmpdir(), "rolebox-benchmark-preset-anchor-"));
    roots.push(anchor);
    const host = {
      hostRequire: createRequire(join(anchor, "package.json")),
      mount: () => {},
      awaitFibers: async () => {},
      context: { get: () => registry() },
    } as unknown as DshHostBootstrap;
    const error = await failureOf(() => mountBenchmarkPresets(host, { default: "focused", declarations: [] }));
    expect(error.status).toBe("infra_error");
  });
});

describe("agent preset prompt and evidence helpers", () => {
  it("verifies a declared prompt marker against the real system prompt", () => {
    expect(presetPromptProblem({}, "any prompt")).toBeUndefined();
    expect(presetPromptProblem({ promptContains: "MARK" }, "prefix MARK suffix")).toBeUndefined();
    expect(presetPromptProblem({ promptContains: "MARK" }, "prefix suffix"))
      .toBe("The actual dsh system prompt does not contain the preset's declared prompt marker.");
  });

  it("records composition evidence with the prompt marker's verification state", () => {
    const evidence = presetActivationEvidence(
      { id: "focused", source: "installed", digest: "d".repeat(64), promptContains: "MARK" },
      { modulesDigest: "a".repeat(64), moduleCount: 3 },
    );
    expect(evidence).toEqual({
      id: "focused", source: "installed", digest: "d".repeat(64),
      modulesDigest: "a".repeat(64), moduleCount: 3, promptVerified: true,
    });
    expect(presetActivationEvidence(
      { id: "plain", source: "suite", digest: "e".repeat(64) },
      { modulesDigest: "b".repeat(64), moduleCount: 0 },
    ).promptVerified).toBe(false);
  });
});
