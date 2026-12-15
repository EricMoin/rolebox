import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { runBenchmarkWorker } from "../../src/benchmark/process.ts";
import { parseWorkerResult } from "../../src/benchmark/process-result.ts";
import { removeBenchmarkTree } from "../../src/benchmark/cleanup.ts";
import type { BenchmarkWorkerRequest } from "../../src/benchmark/types.ts";

const workerPath = fileURLToPath(new URL("./fixtures/process-worker.ts", import.meta.url));
let workspace: string;
let savedEnvironment: NodeJS.ProcessEnv;

beforeEach(() => {
  workspace = mkdtempSync(join(tmpdir(), "benchmark-process-test-"));
  savedEnvironment = { ...process.env };
});

afterEach(() => {
  for (const key of Object.keys(process.env)) if (!(key in savedEnvironment)) delete process.env[key];
  Object.assign(process.env, savedEnvironment);
  rmSync(workspace, { recursive: true, force: true });
});

function request(mode = "normal"): BenchmarkWorkerRequest {
  return { protocolVersion: 2, workspace, rolesDirectory: workspace,
    roleId: "fixture-role", provider: "fixture-provider", model: "fixture-model",
    host: { plugins: [], env: [] }, turns: [mode], timeoutMs: 1_000 };
}

function processExists(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch { return false; }
}

async function waitForFile(name: string): Promise<Record<string, unknown>> {
  const path = join(workspace, name);
  const deadline = Date.now() + 5_000;
  while (!existsSync(path)) {
    if (Date.now() >= deadline) throw new Error("Fixture did not start before the test deadline.");
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  return JSON.parse(readFileSync(path, "utf8"));
}

describe.skipIf(process.platform === "win32")("benchmark process worker", () => {
  it("accepts a verified v2 result independently of stdout and stderr", async () => {
    const result = await runBenchmarkWorker(request(), { workerPath });
    expect(result.status).toBe("completed");
    expect(result.output).toBe("fixture output");
    expect(result.turns).toEqual([{ index: 0, output: "fixture output", chars: 14, truncated: false }]);
    expect(result.stopReason).toBe("turns_complete");
    expect(result.usage).toEqual({ inputTokens: 2, outputTokens: 3, costUsd: null, source: "host" });
    expect(result.terminationConfirmed).toBe(true);
    expect(result.diagnostic).toBeUndefined();
    expect(result.runtime).toEqual({ dshVersion: "0.2.1-test", roleboxVersion: "2.0.0" });
  });

  it("keeps every driven turn and the episode stop reason", async () => {
    const input = request("turns");
    input.turns = ["turns", "second"];
    const result = await runBenchmarkWorker(input, { workerPath });
    expect(result.status).toBe("completed");
    expect(result.turns.map(turn => [turn.index, turn.output])).toEqual([
      [0, "turn 1: turns"],
      [1, "turn 2: second"],
    ]);
    expect(result.output).toBe("turn 2: second");
    expect(result.stopReason).toBe("turns_complete");
  });

  it.each([
    "malformed", "wrong-version", "missing-turns", "empty-turns", "output-mismatch", "turn-gap",
    "turn-chars", "turn-oversized", "turn-budget", "too-many-turns", "bad-stop",
    "noncompleted-turns-complete", "wrong-activation", "missing-activation", "malformed-json",
    "missing", "oversized", "bad-runtime", "long-output", "long-diagnostic", "long-runtime",
  ])("rejects the %s result", async mode => {
    const result = await runBenchmarkWorker(request(mode), { workerPath });
    expect(result.status).toBe("infra_error");
    expect(result.output).toBe("");
    expect(result.turns).toEqual([]);
    expect(result.stopReason).toBe("not_started");
    expect(result.terminationConfirmed).toBe(true);
  });

  it("accepts observations evidence through the worker result parser", async () => {
    const result = await runBenchmarkWorker(request("observations"), { workerPath });
    expect(result.status).toBe("completed");
    expect(result.observations).toMatchObject({
      turns: { count: 3, completed: 2 },
      loops: [{ phase: "complete", rounds: 2, failed: false }],
      functions: { active: ["checkpoint"], states: { checkpoint: { phase: "active", turn: 1 } } },
      hooks: { "record-tool": { roleId: "fixture", invocations: 1, failures: 0 } },
    });
  });

  it("rejects a malformed observation tree instead of scoring it", async () => {
    const result = await runBenchmarkWorker(request("bad-observations"), { workerPath });
    expect(result.status).toBe("infra_error");
    expect(result.observations).toBeUndefined();
    expect(result.terminationConfirmed).toBe(true);
  });

  it("rejects success from a worker that exits unsuccessfully", async () => {
    const result = await runBenchmarkWorker(request("nonzero"), { workerPath });
    expect(result.status).toBe("infra_error");
    expect(result.output).toBe("");
    expect(result.terminationConfirmed).toBe(true);
  });

  it("does not score completion without host teardown confirmation", async () => {
    const result = await runBenchmarkWorker(request("unconfirmed"), { workerPath });
    expect(result.status).toBe("infra_error");
    expect(result.terminationConfirmed).toBe(false);
  });

  it("preserves a worker-confirmed task timeout", async () => {
    const result = await runBenchmarkWorker(request("task-timeout"), { workerPath });
    expect(result.status, result.diagnostic).toBe("task_timeout");
    expect(result.stopReason).toBe("turn_failed");
    expect(result.turns).toHaveLength(1);
    expect(result.terminationConfirmed).toBe(true);
  });

  it("waits for short-lived helper descendants to drain after worker exit", async () => {
    const result = await runBenchmarkWorker(request("draining-descendant"), { workerPath });
    expect(result.status, result.diagnostic).toBe("completed");
    expect(result.terminationConfirmed).toBe(true);
    const descendant = JSON.parse(readFileSync(join(workspace, "descendant.json"), "utf8"));
    expect(processExists(descendant.pid)).toBe(false);
  });

  it("preserves a worker-confirmed task failure with its partial turn evidence", async () => {
    const result = await runBenchmarkWorker(request("task-failure"), { workerPath });
    expect(result.status, result.diagnostic).toBe("task_failure");
    expect(result.stopReason).toBe("turn_failed");
    expect(result.turns).toHaveLength(1);
    expect(result.terminationConfirmed).toBe(true);
  });

  it.each(["leak-output", "leak-turns", "leak-diagnostic", "leak-runtime", "leak-final-reply"])("redacts explicitly forwarded values from %s and invalidates scoring", async mode => {
    const secret = "synthetic-test-value";
    process.env.BENCHMARK_TEST_ALLOWED = secret;
    const input = request(mode);
    input.host.env = ["BENCHMARK_TEST_ALLOWED"];
    const result = await runBenchmarkWorker(input, { workerPath });
    expect(result.status, result.diagnostic).toBe("invalid");
    expect(JSON.stringify(result)).not.toContain(secret);
    expect(result.usage).toEqual({ inputTokens: 2, outputTokens: 3, costUsd: null, source: "host" });
    expect(result.diagnostic).toContain("redacted");
    // The redacted result must stay a valid v2 record: retained turn evidence
    // keeps its chars invariant, the final output mirrors the last turn, the
    // incomplete episode records a turn failure and no observation/host
    // evidence is kept from an invalidated trial.
    expect(result.turns).toHaveLength(1);
    expect(result.turns[0]!.chars).toBe(result.turns[0]!.output.length);
    expect(result.output).toBe(result.turns[0]!.output);
    expect(result.stopReason).toBe("turn_failed");
    expect(result.observations).toBeUndefined();
    expect(result.activation).toBeUndefined();
    expect(result.finalReply).toBeUndefined();
    expect(parseWorkerResult(result, input)).toBeDefined();
  });

  it("keeps a valid post-episode final reply through the worker result protocol", async () => {
    const result = await runBenchmarkWorker(request("final-reply"), { workerPath });
    expect(result.status, result.diagnostic).toBe("completed");
    expect(result.output).toBe("driven waiting");
    expect(result.turns).toEqual([{ index: 0, output: "driven waiting", chars: 14, truncated: false }]);
    expect(result.finalReply).toEqual({ output: "wake final", chars: 10, truncated: false, source: "rolebox", turn: 1 });
  });

  it("omits a final reply that carries an allowed value and invalidates the result", async () => {
    const secret = "synthetic-test-value";
    process.env.BENCHMARK_TEST_ALLOWED = secret;
    const input = request("leak-final-reply");
    input.host.env = ["BENCHMARK_TEST_ALLOWED"];
    const result = await runBenchmarkWorker(input, { workerPath });
    expect(result.status, result.diagnostic).toBe("invalid");
    expect(result.finalReply).toBeUndefined();
    expect(result.turns[0]!.output).toBe("fixture output");
    expect(JSON.stringify(result)).not.toContain(secret);
    expect(result.diagnostic).toContain("redacted");
    expect(parseWorkerResult(result, input)).toBeDefined();
  });

  it("removes a control directory containing read-only directories and files", async () => {
    const result = await runBenchmarkWorker(request("readonly-cleanup"), { workerPath });
    expect(result.status, result.diagnostic).toBe("completed");
    const controlRoot = readFileSync(join(workspace, "cleanup-root.txt"), "utf8");
    expect(existsSync(controlRoot)).toBe(false);
  });

  it("keeps the existing classification for an unrecoverable control-directory cleanup", async () => {
    const result = await runBenchmarkWorker(request("deep-cleanup"), { workerPath });
    expect(result.status).toBe("infra_error");
    expect(result.diagnostic).toBe("The benchmark control directory could not be removed.");
    expect(result.terminationConfirmed).toBe(true);
    const controlRoot = readFileSync(join(workspace, "cleanup-root.txt"), "utf8");
    expect(existsSync(controlRoot)).toBe(true);
    await removeBenchmarkTree(controlRoot, { maxDepth: 256 });
    expect(existsSync(controlRoot)).toBe(false);
  });

  it("redacts an allowed value whose escaped form is what the JSON result carries", async () => {
    const secret = 'synthetic-"quoted"\\value';
    process.env.BENCHMARK_TEST_ALLOWED = secret;
    const input = request("leak-output");
    input.host.env = ["BENCHMARK_TEST_ALLOWED"];
    // The worker writes the raw value, but any JSON serialization of the
    // result escapes it; the raw form alone must not be the detector.
    const simulated = JSON.stringify({ output: `answer ${secret}` });
    expect(simulated).not.toContain(secret);
    const result = await runBenchmarkWorker(input, { workerPath });
    expect(result.status, result.diagnostic).toBe("invalid");
    expect(result.turns[0]!.output).toContain("[redacted]");
    expect(JSON.stringify(result)).not.toContain(secret);
    expect(result.diagnostic).toContain("redacted");
    expect(parseWorkerResult(result, input)).toBeDefined();
  });

  it("redirects storage and only inherits explicitly allowed credentials", async () => {
    process.env.BENCHMARK_TEST_ALLOWED = "synthetic-test-value";
    process.env.BENCHMARK_TEST_UNLISTED = "synthetic-unlisted-value";
    process.env.NODE_OPTIONS = "--no-warnings";
    process.env.HOME = "ignored-home-override";
    process.env.XDG_STATE_HOME = "untrusted-state-override";
    process.env.ROLEBOX_HOT_RELOAD = "true";
    const input = request("environment");
    input.host.env = ["BENCHMARK_TEST_ALLOWED", "HOME", "XDG_STATE_HOME", "ROLEBOX_HOT_RELOAD"];
    const result = await runBenchmarkWorker(input, { workerPath });
    expect(result.status, result.diagnostic).toBe("completed");
    const output = JSON.parse(result.output);
    expect(output.allowed).toBe(true);
    expect(output.unexpected).toBe(false);
    expect(output.injectedOptions).toBe(false);
    expect(output.homeIsOverridden).toBe(true);
    expect(output.stateIsOverridden).toBe(true);
    expect(output.hotReload).toBe("false");
    expect(output.recovery).toBe("off");
    expect(output.requestMode).toBe(0o600);
    expect(output.rootMode).toBe(0o700);
    for (const directory of Object.values(output.directories) as string[]) {
      const path = relative(output.root, directory);
      expect(isAbsolute(path)).toBe(false);
      expect(path.startsWith("..")).toBe(false);
    }
    expect(relative(workspace, output.root).startsWith("..")).toBe(true);
    expect(existsSync(output.root)).toBe(false);
  });

  it("returns cancellation without spawning for a pre-aborted signal", async () => {
    const controller = new AbortController();
    controller.abort();
    const result = await runBenchmarkWorker(request("cancel"), { signal: controller.signal, workerPath });
    expect(result.status).toBe("cancelled");
    expect(result.terminationConfirmed).toBe(true);
    expect(result.stopReason).toBe("not_started");
    expect(existsSync(join(workspace, "started.json"))).toBe(false);
  });

  it("checks cancellation before rejecting an invalid deadline", async () => {
    const controller = new AbortController();
    controller.abort();
    const result = await runBenchmarkWorker({ ...request("cancel"), timeoutMs: 0 }, { signal: controller.signal, workerPath });
    expect(result.status).toBe("cancelled");
    expect(result.terminationConfirmed).toBe(true);
    expect(existsSync(join(workspace, "started.json"))).toBe(false);
  });

  it("does not lose cancellation during asynchronous startup", async () => {
    const controller = new AbortController();
    const running = runBenchmarkWorker(request("cancel"), { signal: controller.signal, workerPath });
    controller.abort();
    const result = await running;
    expect(result.status).toBe("cancelled");
    expect(result.terminationConfirmed).toBe(true);
    expect(existsSync(join(workspace, "started.json"))).toBe(false);
  });

  it("escalates cancellation to SIGKILL and removes the private control directory", async () => {
    const controller = new AbortController();
    const running = runBenchmarkWorker(request("cancel"), { signal: controller.signal, workerPath });
    const started = await waitForFile("started.json");
    controller.abort();
    const result = await running;
    expect(result.status).toBe("cancelled");
    expect(result.terminationConfirmed).toBe(true);
    expect(processExists(started.pid as number)).toBe(false);
    expect(existsSync(started.root as string)).toBe(false);
  });

  it("retains the control directory when process-group termination cannot be confirmed", async () => {
    const controller = new AbortController();
    const running = runBenchmarkWorker(request("cancel"), { signal: controller.signal, workerPath });
    const started = await waitForFile("started.json");
    const pid = started.pid as number;
    const root = started.root as string;
    const kill = process.kill;
    process.kill = ((target: number, signal?: NodeJS.Signals | number) => {
      if (target === -pid && signal !== 0) throw Object.assign(new Error("Fixture permission denial"), { code: "EPERM" });
      return kill(target, signal);
    }) as typeof process.kill;
    try {
      controller.abort();
      const result = await running;
      expect(result.status).toBe("cancelled");
      expect(result.terminationConfirmed).toBe(false);
      expect(processExists(pid)).toBe(true);
      expect(existsSync(root)).toBe(true);
    } finally {
      process.kill = kill;
      kill(-pid, "SIGKILL");
      const deadline = Date.now() + 2_000;
      while (processExists(pid) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20));
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("treats an outer deadline as infrastructure failure and confirms forced termination", async () => {
    const input = request("hang");
    input.timeoutMs = 1;
    const result = await runBenchmarkWorker(input, { workerPath });
    const started = JSON.parse(readFileSync(join(workspace, "started.json"), "utf8"));
    expect(result.status).toBe("infra_error");
    expect(result.diagnostic).toContain("outer deadline");
    expect(result.terminationConfirmed).toBe(true);
    expect(processExists(started.pid)).toBe(false);
    expect(existsSync(started.root)).toBe(false);
  }, 20_000);

  it("cleans up descendants and invalidates a worker that exits before them", async () => {
    const result = await runBenchmarkWorker(request("descendant"), { workerPath });
    const descendant = JSON.parse(readFileSync(join(workspace, "descendant.json"), "utf8"));
    expect(result.status).toBe("infra_error");
    expect(result.terminationConfirmed).toBe(true);
    expect(processExists(descendant.pid)).toBe(false);
  });

  it("turns a failed spawn into a bounded infrastructure result", async () => {
    const input = request();
    input.workspace = join(workspace, "does-not-exist");
    const result = await runBenchmarkWorker(input, { workerPath });
    expect(result.status).toBe("infra_error");
    expect(result.terminationConfirmed).toBe(true);
  });

  it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY, 2_147_483_647])("rejects an invalid deadline of %s", async timeoutMs => {
    const result = await runBenchmarkWorker({ ...request(), timeoutMs }, { workerPath });
    expect(result.status).toBe("invalid");
    expect(result.terminationConfirmed).toBe(true);
  });
});

describe.skipIf(process.platform === "win32")("benchmark process preset preflight", () => {
  const preset = { id: "focused", source: "suite" as const, digest: "a".repeat(64) };

  it("rejects an incomplete or malformed preset request before spawning a worker", async () => {
    // A missing worker proves the transport never reached the spawn path: a
    // spawn would produce an infrastructure error instead of this diagnostic.
    const workerPath = join(tmpdir(), "rolebox-no-such-preset-worker.ts");
    for (const [overrides, diagnostic] of [
      [{ preset }, "must pair a preset reference with a presets directory"],
      [{ presetsDirectory: "/presets" }, "must pair a preset reference with a presets directory"],
      [{ preset: { ...preset, id: "-focused" }, presetsDirectory: "/presets" }, "target preset reference is invalid"],
      [{ preset: { ...preset, digest: "A".repeat(64) }, presetsDirectory: "/presets" }, "target preset reference is invalid"],
      [{ preset: { ...preset, source: "profile" as never }, presetsDirectory: "/presets" }, "target preset reference is invalid"],
      [{ preset, presetsDirectory: "relative/presets" }, "target presets directory must be an absolute path"],
    ] as const) {
      const result = await runBenchmarkWorker({ ...request(), ...overrides }, { workerPath });
      expect(result.status, JSON.stringify(overrides)).toBe("invalid");
      expect(result.diagnostic, JSON.stringify(overrides)).toContain(diagnostic);
      expect(result.terminationConfirmed).toBe(true);
      expect(result.turns).toEqual([]);
    }
  });
});

describe.skipIf(process.platform === "win32")("benchmark process interaction preflight", () => {
  function withInteraction(interaction: unknown): BenchmarkWorkerRequest {
    const input = request("interactions");
    return { ...input, interaction: interaction as never };
  }
  const script = {
    onUnmatched: "error" as const,
    rules: [{ id: "confirm", match: { questionId: "confirm" }, action: { kind: "answer", custom: "yes" } as const }],
  };
  const simulator = {
    provider: "example-provider", model: "model-name", plugins: [], env: [], timeoutMs: 5_000,
  };

  it("rejects every inconsistent interaction request before spawning a worker", async () => {
    const invalid: Array<[string, unknown, string]> = [
      ["script without a script", { responder: "script", workspace, context: { caseId: "one", turns: ["t"] } }, "missing its effective script"],
      ["script with a simulator", { responder: "script", workspace, script, simulator }, "must not carry a simulator"],
      ["script with simulator directories", {
        responder: "script", workspace, script, simulatorRolesDirectory: "/tmp/roles", simulatorPresetsDirectory: "/tmp/presets",
      }, "must not carry simulator directories"],
      ["unknown responder", { responder: "human", workspace }, "responder is invalid"],
      ["simulator without a configuration", { responder: "simulator", workspace }, "missing its simulator configuration"],
      ["simulator with a script", { responder: "simulator", workspace, script, simulator }, "must not carry a script"],
      ["role without a directory", {
        responder: "simulator", workspace, simulator: { ...simulator, roleId: "sim-user" },
      }, "must be paired"],
      ["directory without a role", {
        responder: "simulator", workspace, simulator, simulatorRolesDirectory: "/tmp/roles",
      }, "must be paired"],
      ["relative roles directory", {
        responder: "simulator", workspace, simulator: { ...simulator, roleId: "sim-user" }, simulatorRolesDirectory: "roles",
      }, "absolute path"],
      ["preset without a directory", {
        responder: "simulator", workspace, simulator: { ...simulator, preset: { id: "sim-preset", source: "suite", digest: "a".repeat(64) } },
      }, "must be paired"],
      ["preset directory without a preset", {
        responder: "simulator", workspace, simulator, simulatorPresetsDirectory: "/tmp/presets",
      }, "must be paired"],
      ["relative presets directory", {
        responder: "simulator", workspace,
        simulator: { ...simulator, preset: { id: "sim-preset", source: "suite", digest: "a".repeat(64) } },
        simulatorPresetsDirectory: "presets",
      }, "absolute path"],
    ];
    for (const [label, interaction, diagnostic] of invalid) {
      const result = await runBenchmarkWorker(withInteraction(interaction), { workerPath });
      expect(result.status, label).toBe("invalid");
      expect(result.diagnostic, label).toContain(diagnostic);
      expect(result.interactions, label).toBeUndefined();
    }
  });

  it("accepts valid script and simulator requests and validates their evidence", async () => {
    const scripted = await runBenchmarkWorker(withInteraction({
      responder: "script", workspace, script, context: { caseId: "one", turns: ["t"] },
    }), { workerPath });
    expect(scripted.status, scripted.diagnostic).toBe("completed");
    expect(scripted.interactions).toMatchObject({
      responder: "script",
      asks: [{ ruleIds: ["confirm"], outcome: "answered", answers: [{ id: "confirm", selected: [], custom: "yes" }] }],
    });
    const simulated = await runBenchmarkWorker(withInteraction({
      responder: "simulator", workspace, simulator, context: { caseId: "one", turns: ["t"] },
    }), { workerPath });
    expect(simulated.status, simulated.diagnostic).toBe("completed");
    expect(simulated.interactions).toMatchObject({
      responder: "simulator", asks: [{ ruleIds: [], outcome: "answered", answers: [{ id: "confirm", selected: ["yes"] }] }],
    });
  });

  it("drops interaction evidence that exposed an explicitly allowed environment value", async () => {
    process.env.BENCHMARK_TEST_ALLOWED = "benchmark-leak-value";
    try {
      const interaction = {
        responder: "script", workspace, script,
        context: { caseId: "one", turns: ["t"] },
      };
      const input = { ...withInteraction(interaction), host: { plugins: [], env: ["BENCHMARK_TEST_ALLOWED"] } };
      const result = await runBenchmarkWorker(input, { workerPath });
      expect(result.status).toBe("invalid");
      expect(result.interactions).toBeUndefined();
      expect(JSON.stringify(result)).not.toContain("benchmark-leak-value");
    } finally {
      delete process.env.BENCHMARK_TEST_ALLOWED;
    }
  });
});
