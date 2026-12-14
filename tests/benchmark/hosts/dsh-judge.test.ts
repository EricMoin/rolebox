import { afterEach, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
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

async function request(mode = "judge", overrides: Partial<BenchmarkJudgeRequest> = {}): Promise<BenchmarkJudgeRequest> {
  const source = await readFile(provider, "utf8");
  return {
    protocolVersion: 1,
    workspace: await workspace(),
    provider: "example-provider",
    model: "scripted",
    plugins: [{ module: provider, sourceDigest: createHash("sha256").update(source).digest("hex"), config: {
      runtimeAnchor: resolveDshRuntime().anchor, mode,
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
