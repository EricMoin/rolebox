import { afterEach, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { executeDshSimulator } from "../../../src/benchmark/hosts/dsh-simulator.ts";
import { doctorDshRuntime, resolveDshRuntime } from "../../../src/benchmark/hosts/dsh-runtime.ts";
import { canonicalJson, sha256Hex } from "../../../src/benchmark/digest.ts";
import { loadPresetDialect } from "../../../src/benchmark/preset.ts";
import type { BenchmarkSimulatorRequest } from "../../../src/benchmark/interaction.ts";
import type { BenchmarkPresetDefinition } from "../../../src/benchmark/types.ts";
import { PRESET_TOOL_MARKER, presetDefinition } from "../fixtures/presets.ts";

const provider = fileURLToPath(new URL("../fixtures/scripted-dsh-provider.mjs", import.meta.url));
const available = doctorDshRuntime().available;
const presetRuntimeAvailable = available && await loadPresetDialect().then(() => true, () => false);
const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });

async function workspace(prefix = "bench-simulator-host-"): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), prefix));
  roots.push(root);
  return root;
}

async function roleDirectory(options: { marker?: string; model?: string } = {}): Promise<{ root: string; directory: string }> {
  const root = await workspace("bench-simulator-role-");
  const directory = join(root, "roles");
  await mkdir(join(directory, "sim-user"), { recursive: true });
  await writeFile(join(directory, "sim-user", "role.yaml"), [
    "name: sim-user",
    "description: Independent simulated user",
    "prompt: >",
    "  You are an independent simulated end user of a benchmark task.",
    `  ${options.marker ?? "SIMULATOR_ROLE_MARKER"}`,
    `model: ${options.model ?? "example-provider/scripted"}`,
    "",
  ].join("\n"));
  return { root, directory };
}

async function materializedPreset(definition: BenchmarkPresetDefinition = presetDefinition()): Promise<{
  directory: string;
  reference: { id: string; source: "suite"; digest: string; promptContains?: string };
}> {
  const root = await workspace("bench-simulator-preset-");
  const directory = join(root, "presets");
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, `${definition.id}.json`), `${canonicalJson(definition)}\n`);
  return {
    directory,
    reference: {
      id: definition.id, source: "suite", digest: sha256Hex(canonicalJson(definition)),
      promptContains: PRESET_TOOL_MARKER,
    },
  };
}

function questions(): BenchmarkSimulatorRequest["questions"] {
  return [{
    id: "confirm", header: "Confirm", question: "Overwrite the existing file?",
    options: [{ label: "yes" }, { label: "no" }],
  }];
}

async function request(
  mode = "simulator",
  config: Record<string, unknown> = {},
  overrides: Partial<BenchmarkSimulatorRequest> = {},
): Promise<BenchmarkSimulatorRequest> {
  const source = await readFile(provider, "utf8");
  return {
    protocolVersion: 1,
    workspace: await workspace(),
    provider: "example-provider",
    model: "scripted",
    plugins: [{
      module: provider,
      sourceDigest: createHash("sha256").update(source).digest("hex"),
      config: { runtimeAnchor: resolveDshRuntime().anchor, mode, ...config },
    }],
    env: [],
    timeoutMs: 20_000,
    questions: questions(),
    context: { caseId: "case-1", turns: ["Ask the user whether to overwrite the file."], prior: [] },
    ...overrides,
  };
}

describe.skipIf(!available)("dsh simulator child host", () => {
  it("answers one strict batch and reports usage with confirmed teardown", async () => {
    const response = await executeDshSimulator(await request());
    expect(response.status, response.diagnostic).toBe("completed");
    expect(response.answers).toEqual([{ id: "confirm", selected: ["yes"] }]);
    expect(response.usage).toEqual({ inputTokens: 9, outputTokens: 4, costUsd: null, source: "host", coverage: { started: 1, accounted: 1, status: "complete" } });
    expect(response.outputDigest).toMatch(/^[a-f0-9]{64}$/);
    expect(response.terminationConfirmed).toBe(true);
    expect(response.activation).toBeUndefined();
    expect(response.presetActivation).toBeUndefined();
  }, 45_000);

  it("activates an independent simulator role and verifies its real prompt digest", async () => {
    const role = await roleDirectory();
    const response = await executeDshSimulator(await request("simulator", { roleMarker: "SIMULATOR_ROLE_MARKER" }, {
      roleId: "sim-user", rolesDirectory: role.directory,
    }));
    expect(response.status, response.diagnostic).toBe("completed");
    expect(response.answers).toEqual([{ id: "confirm", selected: ["yes"] }]);
    expect(response.activation).toEqual({
      roleId: "sim-user", provider: "example-provider", model: "scripted",
      promptDigest: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    expect(response.terminationConfirmed).toBe(true);
  }, 45_000);

  it("refuses an unverified role (prompt marker missing) and a conflicting role model", async () => {
    const role = await roleDirectory();
    const unverified = await executeDshSimulator(await request("simulator", { roleMarker: "MARKER_NOT_IN_PROMPT" }, {
      roleId: "sim-user", rolesDirectory: role.directory,
    }));
    expect(unverified.status).toBe("invalid");
    expect(unverified.answers).toBeUndefined();
    expect(unverified.activation).toBeUndefined();
    expect(unverified.diagnostic).toContain("JSON");
    expect(unverified.terminationConfirmed).toBe(true);

    const conflict = await roleDirectory({ model: "other-provider/other-model" });
    const rejected = await executeDshSimulator(await request("simulator", {}, {
      roleId: "sim-user", rolesDirectory: conflict.directory,
    }));
    expect(rejected.status).toBe("invalid");
    expect(rejected.diagnostic).toContain("conflicts");
    expect(rejected.terminationConfirmed).toBe(true);
  }, 60_000);

  it("refuses an unresolvable role instead of falling back to a roleless simulator", async () => {
    const role = await roleDirectory();
    const response = await executeDshSimulator(await request("simulator", {}, {
      roleId: "absent", rolesDirectory: role.directory,
    }));
    expect(response.status).toBe("invalid");
    expect(response.diagnostic).toBe("The simulator role did not resolve.");
    expect(response.answers).toBeUndefined();
    expect(response.terminationConfirmed).toBe(true);
  }, 45_000);

  it("rejects an invalid answer document, a missing JSON block and an ask attempt", async () => {
    const prose = await executeDshSimulator(await request("simulator", { rawText: "I would rather not answer." }));
    expect(prose.status).toBe("invalid");
    expect(prose.diagnostic).toContain("exactly one JSON answer block");
    expect(prose.terminationConfirmed).toBe(true);

    const badBatch = await executeDshSimulator(await request("simulator", {
      rawText: "```json\n" + JSON.stringify({ answers: [{ id: "confirm", selected: ["maybe"] }] }) + "\n```",
    }));
    expect(badBatch.status).toBe("invalid");
    expect(badBatch.diagnostic).toContain("does not offer");
    expect(badBatch.terminationConfirmed).toBe(true);

    // The simulator host never mounts the ask seam: an instruction that asks a
    // question cannot complete the strict answer contract.
    const asks = await executeDshSimulator(await request("ask"));
    expect(asks.status).not.toBe("completed");
    expect(asks.answers).toBeUndefined();
  }, 60_000);

  it("rejects an unregistered provider route and a changed plugin source", async () => {
    const missingRoute = await executeDshSimulator(await request("simulator", {}, { provider: "missing-provider" }));
    expect(missingRoute.status).toBe("invalid");
    expect(missingRoute.diagnostic).toContain("no registered dsh adapter");
    expect(missingRoute.terminationConfirmed).toBe(true);

    const source = await readFile(provider, "utf8");
    const changed = await executeDshSimulator(await request("simulator", {}, {
      plugins: [{
        module: provider,
        sourceDigest: "0".repeat(64),
        config: { runtimeAnchor: resolveDshRuntime().anchor, mode: "simulator" },
      }],
    }));
    expect(changed.status).toBe("invalid");
    expect(changed.diagnostic).toContain("changed after its source snapshot");
    expect(JSON.stringify(changed)).not.toContain(source.slice(0, 40));
  }, 45_000);

  it("turns a simulator deadline into a timeout without a target failure", async () => {
    const response = await executeDshSimulator(await request("simulator-timeout", {}, { timeoutMs: 1_500 }));
    expect(response.status).toBe("timeout");
    expect(response.diagnostic).toContain("deadline");
    expect(response.answers).toBeUndefined();
    expect(response.terminationConfirmed).toBe(true);
  }, 45_000);

  it("defends against pairing mismatches passed directly to the child", async () => {
    const role = await roleDirectory();
    const roleOnly = await executeDshSimulator(await request("simulator", {}, { roleId: "sim-user" }));
    expect(roleOnly.status).toBe("invalid");
    expect(roleOnly.diagnostic).toContain("role request is incomplete");

    const preset = await materializedPreset();
    const presetOnly = await executeDshSimulator(await request("simulator", {}, { preset: preset.reference }));
    expect(presetOnly.status).toBe("invalid");
    expect(presetOnly.diagnostic).toContain("preset request is incomplete");

    // A directory without a matching role id is just as incomplete.
    const directoryOnly = await executeDshSimulator(await request("simulator", {}, { rolesDirectory: role.directory }));
    expect(directoryOnly.status).toBe("invalid");
    expect(directoryOnly.diagnostic).toContain("role request is incomplete");
  }, 60_000);
});

describe.skipIf(!presetRuntimeAvailable)("dsh simulator child host preset", () => {
  it("mounts a suite-local preset and verifies its prompt contribution", async () => {
    const preset = await materializedPreset();
    const response = await executeDshSimulator(await request("simulator", {
      presetMarker: PRESET_TOOL_MARKER, roleMarker: "SIMULATOR_ROLE_MARKER",
    }, {
      roleId: "sim-user",
      rolesDirectory: (await roleDirectory()).directory,
      preset: preset.reference,
      presetsDirectory: preset.directory,
    }));
    expect(response.status, response.diagnostic).toBe("completed");
    expect(response.answers).toEqual([{ id: "confirm", selected: ["yes"] }]);
    expect(response.presetActivation).toMatchObject({
      id: "focused", source: "suite", promptVerified: true,
    });
    expect(response.presetActivation!.digest).toBe(preset.reference.digest);
    expect(response.activation).toMatchObject({ roleId: "sim-user" });
    expect(response.terminationConfirmed).toBe(true);
  }, 60_000);

  it("classifies a missing materialized preset as an infrastructure fault", async () => {
    const definition = presetDefinition();
    const response = await executeDshSimulator(await request("simulator", {}, {
      preset: {
        id: definition.id, source: "suite", digest: sha256Hex(canonicalJson(definition)),
      },
      presetsDirectory: join(await workspace(), "missing-presets"),
    }));
    expect(response.status).toBe("infra_error");
    expect(response.diagnostic).toContain("could not be read");
    expect(response.terminationConfirmed).toBe(true);
  }, 45_000);

  it("classifies a preset that requires the ask tool as an invalid composition", async () => {
    const definition = presetDefinition("ask-preset", [{
      id: "ask-user", name: "@deepseek-ai/dsh-tool-ask-user", config: {},
    }]);
    const preset = await materializedPreset(definition);
    const response = await executeDshSimulator(await request("simulator", {}, {
      preset: { id: preset.reference.id, source: preset.reference.source, digest: preset.reference.digest },
      presetsDirectory: preset.directory,
    }));
    expect(response.status).toBe("invalid");
    expect(response.status).not.toBe("completed");
    expect(response.answers).toBeUndefined();
    expect(response.terminationConfirmed).toBe(true);
    expect(response.diagnostic).toMatch(/not usable|missing a required preset module/);
    expect(response.diagnostic).toContain("@deepseek-ai/dsh-tool-ask-user");
  }, 60_000);

  it("rejects a preset prompt marker that never reaches the child context", async () => {
    const preset = await materializedPreset();
    const response = await executeDshSimulator(await request("simulator", {
      presetMarker: PRESET_TOOL_MARKER,
    }, {
      preset: { ...preset.reference, promptContains: "PRESET_MARKER_NOT_IN_PROMPT" },
      presetsDirectory: preset.directory,
    }));
    expect(response.status).toBe("invalid");
    expect(response.diagnostic).toContain("does not contain the preset's declared prompt marker");
    expect(response.terminationConfirmed).toBe(true);
  }, 60_000);
});
