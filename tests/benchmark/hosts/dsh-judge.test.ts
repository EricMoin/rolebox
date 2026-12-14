import { afterEach, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { executeDshJudge } from "../../../src/benchmark/hosts/dsh-judge.ts";
import { doctorDshRuntime, resolveDshRuntime } from "../../../src/benchmark/hosts/dsh.ts";
import type { BenchmarkJudgeRequest } from "../../../src/benchmark/judge.ts";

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
    expect(response.usage).toEqual({ inputTokens: 10, outputTokens: 5, costUsd: null, source: "host" });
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
    expect(response.usage).toEqual({ inputTokens: 9, outputTokens: 4, costUsd: null, source: "host" });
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
