import { afterEach, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { executeDshJudge } from "../../../src/benchmark/hosts/dsh-judge.ts";
import { doctorDshRuntime, resolveDshRuntime } from "../../../src/benchmark/hosts/dsh.ts";
import { canonicalJson, sha256Hex } from "../../../src/benchmark/digest.ts";
import type { BenchmarkJudgeRequest } from "../../../src/benchmark/judge.ts";
import type { BenchmarkPresetDefinition } from "../../../src/benchmark/types.ts";
import { PRESET_TOOL_MARKER, presetDefinition } from "../fixtures/presets.ts";

const provider = fileURLToPath(new URL("../fixtures/scripted-dsh-provider.mjs", import.meta.url));
const available = doctorDshRuntime().available;
const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });

async function workspace(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "bench-judge-host-"));
  roots.push(root);
  return root;
}

async function request(
  mode = "judge",
  overrides: Partial<BenchmarkJudgeRequest> = {},
  config: Record<string, unknown> = {},
): Promise<BenchmarkJudgeRequest> {
  const source = await readFile(provider, "utf8");
  return {
    protocolVersion: 1,
    workspace: await workspace(),
    provider: "example-provider",
    model: "scripted",
    plugins: [{ module: provider, sourceDigest: createHash("sha256").update(source).digest("hex"), config: {
      runtimeAnchor: resolveDshRuntime().anchor, mode, ...config,
    } }],
    env: [],
    timeoutMs: 20_000,
    rubric: "The answer is a clear explanation.",
    taskTurns: ["Explain the change."],
    output: "Focused changes are easier to review.",
    inputTruncated: false,
    ...overrides,
  };
}

const DEFAULT_MARKER = "JUDGE_ROLE_MARKER";
const STRICT_MARKER = "JUDGE_ROLE_MARKER_STRICT";

async function judgeRoleDirectory(id: string, marker: string, model = "example-provider/scripted"): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "bench-judge-role-"));
  roots.push(root);
  const directory = join(root, "roles", id);
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, "role.yaml"), [
    `name: ${id}`,
    "description: Fixture judge role.",
    "prompt: >",
    "  You are a strict benchmark judge. Return exactly one fenced JSON block",
    "  with the keys verdict, score, reason and evidence.",
    `  ${marker}`,
    `model: ${model}`,
    "",
  ].join("\n"));
  return join(root, "roles");
}

async function rolefulRequest(
  mode: string,
  rolesDirectory: string,
  options: { roleId?: string; marker?: string; timeoutMs?: number } = {},
): Promise<BenchmarkJudgeRequest> {
  return request(mode, {
    roleId: options.roleId ?? "judge",
    rolesDirectory,
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
  }, { roleMarker: options.marker ?? DEFAULT_MARKER });
}

describe.skipIf(!available)("dsh judge host with a scripted provider", () => {
  it("returns a strict structured verdict, usage and confirmed teardown", async () => {
    const response = await executeDshJudge(await request());
    expect(response.status, response.diagnostic).toBe("completed");
    expect(response.verdict).toEqual({
      verdict: "pass", score: 0.8, reason: "Fixture judge reason.", evidence: ["fixture evidence"],
    });
    expect(response.usage).toEqual({ inputTokens: 10, outputTokens: 5, costUsd: null, source: "host", coverage: { started: 1, accounted: 1, status: "complete" } });
    expect(response.outputDigest).toMatch(/^[a-f0-9]{64}$/);
    expect(response.terminationConfirmed).toBe(true);
    expect(response.activation).toBeUndefined();
  }, 45_000);

  it("rejects a malformed verdict as invalid, not as a zero score", async () => {
    const response = await executeDshJudge(await request("judge-prose"));
    expect(response.status).toBe("invalid");
    expect(response.verdict).toBeUndefined();
    expect(response.diagnostic).toContain("JSON");
    expect(response.terminationConfirmed).toBe(true);
  }, 45_000);

  it("rejects a missing provider route before sending a judge request", async () => {
    const response = await executeDshJudge(await request("judge", { provider: "missing-provider" }));
    expect(response.status).toBe("invalid");
    expect(response.diagnostic).toContain("no registered dsh adapter");
    expect(response.terminationConfirmed).toBe(true);
  }, 45_000);

  it("rejects a changed judge plugin before importing it", async () => {
    const response = await executeDshJudge(await request("judge", {
      plugins: [{
        module: provider,
        sourceDigest: "0".repeat(64),
        config: { runtimeAnchor: resolveDshRuntime().anchor, mode: "judge" },
      }],
    }));
    expect(response.status).toBe("invalid");
    expect(response.diagnostic).toContain("changed after its source snapshot");
    expect(response.terminationConfirmed).toBe(true);
  }, 45_000);

  it("rejects an unresolvable judge plugin as infrastructure-invalid configuration", async () => {
    const response = await executeDshJudge(await request("judge", {
      plugins: [{ module: "judge-plugin-that-does-not-exist", config: {} }],
    }));
    expect(response.status).toBe("invalid");
    expect(response.diagnostic).toContain("could not be resolved");
    expect(response.terminationConfirmed).toBe(true);
  }, 45_000);
});

describe.skipIf(!available)("dsh judge real role activation", () => {
  it("activates the default judge role through rolebox and records the verified activation", async () => {
    const rolesDirectory = await judgeRoleDirectory("judge", DEFAULT_MARKER);
    const response = await executeDshJudge(await rolefulRequest("judge-role", rolesDirectory));
    expect(response.status, response.diagnostic).toBe("completed");
    expect(response.verdict).toEqual({
      verdict: "pass", score: 0.9, reason: "Fixture role judge reason.", evidence: ["role marker"],
    });
    expect(response.activation).toEqual({
      roleId: "judge", provider: "example-provider", model: "scripted",
      promptDigest: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    expect(response.usage).toEqual({ inputTokens: 9, outputTokens: 4, costUsd: null, source: "host", coverage: { started: 1, accounted: 1, status: "complete" } });
    expect(response.terminationConfirmed).toBe(true);
  }, 45_000);

  it("activates a per-assertion override role with a distinct verified prompt", async () => {
    const defaultRoles = await judgeRoleDirectory("judge", DEFAULT_MARKER);
    const defaultResponse = await executeDshJudge(await rolefulRequest("judge-role", defaultRoles));
    expect(defaultResponse.status, defaultResponse.diagnostic).toBe("completed");
    const strictRoles = await judgeRoleDirectory("strict-judge", STRICT_MARKER);
    const strict = await executeDshJudge(await rolefulRequest("judge-role", strictRoles, {
      roleId: "strict-judge", marker: STRICT_MARKER,
    }));
    expect(strict.status, strict.diagnostic).toBe("completed");
    expect(strict.activation?.roleId).toBe("strict-judge");
    expect(strict.activation?.provider).toBe("example-provider");
    expect(strict.activation?.model).toBe("scripted");
    // Distinct role prompts must produce distinct verified system prompts.
    expect(strict.activation?.promptDigest).not.toBe(defaultResponse.activation?.promptDigest);
  }, 45_000);

  it("rejects a run whose actual system prompt lacks the expected role marker", async () => {
    const rolesDirectory = await judgeRoleDirectory("judge", DEFAULT_MARKER);
    const response = await executeDshJudge(await rolefulRequest("judge-role", rolesDirectory, {
      marker: "JUDGE_ROLE_MARKER_NOT_PRESENT",
    }));
    expect(response.status).toBe("invalid");
    expect(response.verdict).toBeUndefined();
    expect(response.activation).toBeUndefined();
    expect(response.diagnostic).toContain("JSON");
    expect(response.terminationConfirmed).toBe(true);
  }, 45_000);

  it("refuses an unresolvable judge role instead of falling back to a roleless judge", async () => {
    const rolesDirectory = await judgeRoleDirectory("judge", DEFAULT_MARKER);
    const response = await executeDshJudge(await rolefulRequest("judge-role", rolesDirectory, { roleId: "absent" }));
    expect(response.status).toBe("invalid");
    expect(response.diagnostic).toBe("The judge role did not resolve.");
    expect(response.verdict).toBeUndefined();
    expect(response.activation).toBeUndefined();
    expect(response.terminationConfirmed).toBe(true);
  }, 45_000);

  it("refuses a role whose declared model conflicts with the fixed judge route", async () => {
    const rolesDirectory = await judgeRoleDirectory("conflict-judge", DEFAULT_MARKER, "other-provider/other-model");
    const response = await executeDshJudge(await rolefulRequest("judge-role", rolesDirectory, { roleId: "conflict-judge" }));
    expect(response.status).toBe("invalid");
    expect(response.diagnostic).toBe("The judge role model conflicts with the judge's fixed provider/model route.");
    expect(response.verdict).toBeUndefined();
    expect(response.terminationConfirmed).toBe(true);
  }, 45_000);

  it("keeps deadline handling and teardown confirmation for a roleful judge", async () => {
    const rolesDirectory = await judgeRoleDirectory("judge", DEFAULT_MARKER);
    const response = await executeDshJudge(await rolefulRequest("judge-role-timeout", rolesDirectory, {
      timeoutMs: 1_500,
    }));
    expect(response.status).toBe("timeout");
    expect(response.diagnostic).toContain("deadline");
    expect(response.activation).toBeUndefined();
    expect(response.terminationConfirmed).toBe(true);
  }, 45_000);

  it("defends against an incomplete role request passed directly to the host", async () => {
    const response = await executeDshJudge(await request("judge", { roleId: "judge" }));
    expect(response.status).toBe("invalid");
    expect(response.diagnostic).toBe("The judge role request is incomplete.");
    expect(response.terminationConfirmed).toBe(true);
  }, 45_000);
});

describe.skipIf(!available)("dsh judge real agent preset", () => {
  interface PresetRequestOptions {
    id?: string;
    presetMarker?: string;
    marker?: string;
    roleMarker?: string;
    roleId?: string;
    rolesDirectory?: string;
    definition?: BenchmarkPresetDefinition;
    materialize?: boolean;
    presetWithoutDirectory?: boolean;
    definitionFiles?: BenchmarkPresetDefinition[];
  }

  async function presetRequest(mode: string, options: PresetRequestOptions = {}): Promise<BenchmarkJudgeRequest> {
    const definition = options.definition ?? presetDefinition(options.id ?? "focused");
    const root = await mkdtemp(join(tmpdir(), "bench-judge-preset-"));
    roots.push(root);
    const presetsDirectory = join(root, "presets");
    await mkdir(presetsDirectory, { recursive: true });
    if (options.materialize !== false) {
      for (const file of options.definitionFiles ?? [definition]) {
        await writeFile(join(presetsDirectory, `${file.id}.json`), `${canonicalJson(file)}\n`);
      }
    }
    const preset = {
      id: definition.id,
      source: "suite" as const,
      digest: sha256Hex(canonicalJson(definition)),
      ...(options.marker !== undefined ? { promptContains: options.marker } : {}),
    };
    return request(mode, {
      ...(options.roleId !== undefined ? { roleId: options.roleId } : {}),
      ...(options.rolesDirectory !== undefined ? { rolesDirectory: options.rolesDirectory } : {}),
      ...(options.presetWithoutDirectory ? { preset } : { preset, presetsDirectory }),
    }, {
      ...(options.presetMarker !== undefined ? { presetMarker: options.presetMarker } : {}),
      ...(options.roleMarker !== undefined ? { roleMarker: options.roleMarker } : {}),
    });
  }

  it("mounts the default judge preset from its materialized revision and proves the prompt contribution", async () => {
    const response = await executeDshJudge(await presetRequest("judge-preset", {
      marker: PRESET_TOOL_MARKER, presetMarker: PRESET_TOOL_MARKER,
    }));
    expect(response.status, response.diagnostic).toBe("completed");
    expect(response.verdict).toEqual({
      verdict: "pass", score: 0.9, reason: "Fixture preset judge reason.", evidence: ["preset marker"],
    });
    expect(response.presetActivation).toMatchObject({
      id: "focused", source: "suite", promptVerified: true,
    });
    expect(response.presetActivation!.moduleCount).toBeGreaterThanOrEqual(1);
    expect(response.presetActivation!.digest).toMatch(/^[a-f0-9]{64}$/);
    expect(response.presetActivation!.modulesDigest).toMatch(/^[a-f0-9]{64}$/);
    expect(response.activation).toBeUndefined();
    expect(response.terminationConfirmed).toBe(true);
  }, 60_000);

  it("verifies a per-assertion preset override as a distinct revision", async () => {
    const strict: BenchmarkPresetDefinition = { ...presetDefinition("strict"), description: "Strict judge preset." };
    const response = await executeDshJudge(await presetRequest("judge-preset", {
      definition: strict,
      definitionFiles: [presetDefinition("focused"), strict],
      marker: PRESET_TOOL_MARKER, presetMarker: PRESET_TOOL_MARKER,
    }));
    expect(response.status, response.diagnostic).toBe("completed");
    expect(response.presetActivation).toMatchObject({ id: "strict", source: "suite", promptVerified: true });
    expect(response.presetActivation!.digest).toBe(sha256Hex(canonicalJson(strict)));
  }, 60_000);

  it("stacks a judge role and a judge preset: both prompts and the composition are verified", async () => {
    const rolesDirectory = await judgeRoleDirectory("judge", DEFAULT_MARKER);
    const response = await executeDshJudge(await presetRequest("judge-preset", {
      roleId: "judge", rolesDirectory, roleMarker: DEFAULT_MARKER,
      marker: PRESET_TOOL_MARKER, presetMarker: PRESET_TOOL_MARKER,
    }));
    expect(response.status, response.diagnostic).toBe("completed");
    expect(response.activation).toMatchObject({ roleId: "judge", provider: "example-provider", model: "scripted" });
    expect(response.activation!.promptDigest).toMatch(/^[a-f0-9]{64}$/);
    expect(response.presetActivation).toMatchObject({ id: "focused", promptVerified: true });
    expect(response.verdict).toEqual({
      verdict: "pass", score: 0.9, reason: "Fixture preset judge reason.", evidence: ["preset marker"],
    });
  }, 60_000);

  it("rejects a preset prompt marker that never reaches the judge context", async () => {
    const response = await executeDshJudge(await presetRequest("judge-preset", {
      // The canned judge emits a structurally valid verdict when its own marker
      // is present, but the declared marker can never be in the real prompt.
      marker: "PRESET_MARKER_NOT_IN_JUDGE_PROMPT", presetMarker: PRESET_TOOL_MARKER,
    }));
    expect(response.status).toBe("invalid");
    expect(response.verdict).toBeUndefined();
    expect(response.activation).toBeUndefined();
    expect(response.presetActivation).toBeUndefined();
    expect(response.diagnostic).toContain("does not contain the preset's declared prompt marker");
    expect(response.terminationConfirmed).toBe(true);
  }, 60_000);

  it("classifies an unusable preset row as invalid, never as a roleless judge", async () => {
    const response = await executeDshJudge(await presetRequest("judge-preset", {
      definition: { id: "focused", plugins: [{ name: "preset-module-not-installed", config: {} }] },
      presetMarker: PRESET_TOOL_MARKER,
    }));
    expect(response.status).toBe("invalid");
    expect(response.verdict).toBeUndefined();
    expect(response.presetActivation).toBeUndefined();
    expect(response.diagnostic).toContain("not usable");
    expect(response.terminationConfirmed).toBe(true);
  }, 60_000);

  it("classifies a missing materialized judge preset as an infrastructure fault", async () => {
    const response = await executeDshJudge(await presetRequest("judge-preset", {
      materialize: false, presetMarker: PRESET_TOOL_MARKER,
    }));
    expect(response.status).toBe("infra_error");
    expect(response.verdict).toBeUndefined();
    expect(response.presetActivation).toBeUndefined();
    expect(response.diagnostic).toContain("could not be read");
    expect(response.terminationConfirmed).toBe(true);
  }, 60_000);

  it("rejects an incomplete preset request and a preset+role model conflict before a judge turn", async () => {
    const incomplete = await executeDshJudge(await presetRequest("judge-preset", {
      presetWithoutDirectory: true, presetMarker: PRESET_TOOL_MARKER,
    }));
    expect(incomplete.status).toBe("invalid");
    expect(incomplete.diagnostic).toBe("The judge agent preset request is incomplete.");

    const rolesDirectory = await judgeRoleDirectory("conflict-judge", DEFAULT_MARKER, "other-provider/other-model");
    const conflict = await executeDshJudge(await presetRequest("judge-preset", {
      roleId: "conflict-judge", rolesDirectory, roleMarker: DEFAULT_MARKER,
      marker: PRESET_TOOL_MARKER, presetMarker: PRESET_TOOL_MARKER,
    }));
    expect(conflict.status).toBe("invalid");
    expect(conflict.diagnostic).toContain("conflicts");
    expect(conflict.verdict).toBeUndefined();
    expect(conflict.terminationConfirmed).toBe(true);
  }, 60_000);
});
