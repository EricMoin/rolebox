import { afterEach, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnProcess, findExecutable } from "../../../scripts/node-process.ts";
import { doctorDshRuntime, doctorInteractionRuntime, resolveDshRuntime } from "../../../src/benchmark/hosts/dsh-runtime.ts";
import { foldInteractionScript } from "../../../src/benchmark/interaction.ts";
import { parseWorkerResult } from "../../../src/benchmark/process-result.ts";
import { canonicalJson, sha256Hex } from "../../../src/benchmark/digest.ts";
import type {
  BenchmarkInteractionQuestion,
  BenchmarkInteractionRequest,
  BenchmarkInteractionScriptInput,
  BenchmarkWorkerRequest,
  BenchmarkWorkerResult,
} from "../../../src/benchmark/types.ts";
import { PRESET_TOOL_MARKER, presetDefinition } from "../fixtures/presets.ts";

const provider = fileURLToPath(new URL("../fixtures/scripted-dsh-provider.mjs", import.meta.url));
const available = doctorDshRuntime().available && doctorInteractionRuntime().available;
const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });

const askQuestion: BenchmarkInteractionQuestion = {
  id: "confirm",
  header: "Confirm",
  question: "Overwrite the existing file?",
  options: [{ label: "yes" }, { label: "no" }],
};

const script = (
  rules: BenchmarkInteractionScriptInput["rules"],
  onUnmatched: BenchmarkInteractionScriptInput["onUnmatched"] = "error",
): BenchmarkInteractionScriptInput => ({ onUnmatched, rules });

function scriptInteraction(options: {
  rules?: BenchmarkInteractionScriptInput["rules"];
  onUnmatched?: BenchmarkInteractionScriptInput["onUnmatched"];
} = {}): BenchmarkInteractionRequest {
  const authored = script(options.rules ?? [
    { id: "confirm", match: { questionId: "confirm" }, answer: { selected: ["yes"] } },
  ], options.onUnmatched ?? "error");
  return {
    responder: "script",
    workspace: "",
    script: foldInteractionScript(authored),
    context: { caseId: "one", turns: ["Complete the task."] },
  };
}

interface FixtureOptions {
  mode?: string;
  interaction?: BenchmarkInteractionRequest | null;
  turns?: string[];
  timeoutMs?: number;
  config?: Record<string, unknown>;
}

/** Run the real trial worker in an isolated process, exactly like the runner. */
async function runWorker(request: BenchmarkWorkerRequest, root: string, timeoutMs = 90_000): Promise<BenchmarkWorkerResult> {
  const requestPath = join(root, "request.json");
  const resultPath = join(root, "result.json");
  await writeFile(requestPath, JSON.stringify(request));
  const process_ = spawnProcess(
    [findExecutable("node")!, resolve("src/benchmark/hosts/dsh-worker.ts"), requestPath, resultPath],
    {
      cwd: request.workspace,
      env: {
        PATH: globalThis.process.env.PATH, HOME: root, ROLEBOX_DATA_DIR: join(root, "data"),
        ROLEBOX_CONFIG_DIR: join(root, "config"), ROLEBOX_ENGINE_RECOVERY: "off", ROLEBOX_LOG_LEVEL: "fatal",
      },
      stdout: "ignore", stderr: "pipe",
    },
  );
  const stderr = new Response(process_.stderr).text();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([process_.exited, new Promise<never>((_, reject) => {
      timer = setTimeout(() => { process_.kill(); reject(new Error("Interaction worker exceeded its outer deadline.")); }, timeoutMs);
    })]);
    expect(await stderr).not.toContain("Unhandled");
    return JSON.parse(await readFile(resultPath, "utf8")) as BenchmarkWorkerResult;
  } finally {
    clearTimeout(timer);
    if (process_.exitCode === null && process_.signalCode === null) process_.kill("SIGKILL");
    await process_.exited;
  }
}

interface Fixture {
  result: BenchmarkWorkerResult;
  workspace: string;
  root: string;
  request: BenchmarkWorkerRequest;
}

async function execute(options: FixtureOptions = {}): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), "bench-interaction-host-"));
  roots.push(root);
  const workspace = join(root, "workspace");
  const rolesDirectory = join(root, "roles");
  await mkdir(workspace, { recursive: true });
  await mkdir(join(rolesDirectory, "fixture"), { recursive: true });
  await writeFile(join(rolesDirectory, "fixture", "role.yaml"), [
    "name: Fixture",
    "description: Isolated benchmark fixture",
    "prompt: Follow the isolated benchmark role and answer the user's question when asked.",
    "model: example-provider/scripted",
    "",
  ].join("\n"));
  const source = await readFile(provider, "utf8");
  const baseInteraction = options.interaction === undefined
    ? scriptInteraction()
    : options.interaction ?? undefined;
  const request: BenchmarkWorkerRequest = {
    protocolVersion: 2,
    workspace,
    rolesDirectory,
    roleId: "fixture",
    provider: "example-provider",
    model: "scripted",
    host: {
      plugins: [{
        module: provider,
        sourceDigest: createHash("sha256").update(source).digest("hex"),
        config: { runtimeAnchor: resolveDshRuntime().anchor, mode: options.mode ?? "ask", ...options.config },
      }],
      env: [],
    },
    turns: options.turns ?? ["Ask the user whether to overwrite the file, then reply with the answer marker."],
    timeoutMs: options.timeoutMs ?? 30_000,
    ...(baseInteraction !== undefined
      ? { interaction: { ...baseInteraction, workspace } }
      : {}),
  };
  const result = await runWorker(request, root);
  return { result, workspace, root, request };
}

describe.skipIf(!available)("dsh trial host interaction responder", () => {
  it("answers a real ask_user_question call through the mounted tool and records it", async () => {
    const { result } = await execute();
    expect(result.status, result.diagnostic).toBe("completed");
    expect(result.output).toBe("USER_ANSWERED_YES");
    expect(result.activation).toMatchObject({ roleId: "fixture", provider: "example-provider", model: "scripted" });
    expect(result.interactions).toMatchObject({
      responder: "script",
      counts: { answered: 1, aborted: 0, timedOut: 0, cancelled: 0, unmatched: 0, invalid: 0, infraError: 0 },
      asks: [{
        sequence: 1,
        questionIds: ["confirm"],
        ruleIds: ["confirm"],
        responder: "script",
        outcome: "answered",
        answers: [{ id: "confirm", selected: ["yes"] }],
      }],
    });
    expect(result.observations?.interactions).toMatchObject({
      responder: "script", asks: 1, answered: 1,
      aborted: 0, timedOut: 0, cancelled: 0, unmatched: 0, invalid: 0, infraError: 0,
    });
    expect(result.terminationConfirmed).toBe(true);
    // The ask tool result is a real tool call in the driven episode.
    expect(result.observations?.tools.byName.ask_user_question).toBe(1);
  }, 45_000);

  it("keeps a duplicate-id ask batch as recorded invalid evidence, not a protocol infra_error", async () => {
    const { result, request } = await execute({
      mode: "ask",
      config: { questions: [askQuestion, { ...askQuestion }] },
    });
    expect(result.status, result.diagnostic).toBe("invalid");
    expect(result.status).not.toBe("task_failure");
    expect(result.status).not.toBe("infra_error");
    expect(result.output).toBe("USER_INVALID");
    const ask = result.interactions?.asks[0]!;
    expect(ask).toMatchObject({
      sequence: 1,
      responder: "script",
      questionIds: ["confirm", "invalid-question-2"],
      ruleIds: [null, null],
      outcome: "invalid",
      answers: null,
    });
    expect(ask.questions.map((entry) => entry.id)).toEqual(["confirm", "invalid-question-2"]);
    expect(ask.diagnostic).toContain("appears more than once");
    expect(ask.diagnostic).toContain("evidence normalized for schema safety");
    expect(result.interactions?.counts.invalid).toBe(1);
    expect(result.interactions?.fatal).toMatchObject({
      status: "invalid", diagnostic: expect.stringContaining("appears more than once"),
    });
    expect(result.observations?.interactions).toMatchObject({
      responder: "script", asks: 1, answered: 0, invalid: 1,
    });
    expect(result.terminationConfirmed).toBe(true);
    // The parent accepts this worker result; it must never become the generic
    // "result did not satisfy the protocol" infra_error that drops the ask.
    const parsed = parseWorkerResult(result, request);
    expect(parsed, "duplicate-id ask result must satisfy the strict protocol").toBeDefined();
    expect(parsed!.status).toBe("invalid");
    expect(parsed!.interactions?.asks[0]).toMatchObject({
      outcome: "invalid", answers: null, questionIds: ["confirm", "invalid-question-2"],
    });
  }, 60_000);

  it("returns script abort and timeout as graded scenario outcomes", async () => {
    const aborted = await execute({
      interaction: scriptInteraction({ rules: [{ id: "stop", match: { any: true }, abort: true }] }),
    });
    expect(aborted.result.status, aborted.result.diagnostic).toBe("completed");
    expect(aborted.result.output).toBe("USER_ABORTED");
    expect(aborted.result.interactions?.asks[0]).toMatchObject({ outcome: "aborted", answers: null });
    expect(aborted.result.interactions?.fatal).toBeUndefined();

    const timedOut = await execute({
      interaction: scriptInteraction({ rules: [{ id: "stop", match: { any: true }, timeout: true }] }),
    });
    expect(timedOut.result.status, timedOut.result.diagnostic).toBe("completed");
    expect(timedOut.result.output).toBe("USER_TIMED_OUT");
    expect(timedOut.result.interactions?.asks[0]).toMatchObject({ outcome: "timed_out", answers: null });
    expect(timedOut.result.interactions?.fatal).toBeUndefined();
  }, 60_000);

  it("makes an unmatched or invalid script unscored instead of a task failure", async () => {
    const unmatched = await execute({
      interaction: scriptInteraction({ rules: [{ id: "other", match: { questionId: "other" }, answer: { selected: ["yes"] } }] }),
    });
    expect(unmatched.result.status).toBe("invalid");
    expect(unmatched.result.status).not.toBe("task_failure");
    expect(unmatched.result.interactions?.fatal).toEqual({
      status: "invalid", diagnostic: expect.stringContaining("SCRIPT_ON_UNMATCHED"),
    });
    expect(unmatched.result.interactions?.asks[0]).toMatchObject({ outcome: "unmatched", answers: null });

    const invalid = await execute({
      interaction: scriptInteraction({ rules: [{ id: "off-list", match: { any: true }, answer: { selected: ["maybe"] } }] }),
    });
    expect(invalid.result.status).toBe("invalid");
    expect(invalid.result.interactions?.fatal?.status).toBe("invalid");
    expect(invalid.result.interactions?.asks[0]).toMatchObject({ outcome: "invalid", answers: null });
  }, 60_000);

  it("answers repeated and multi-question batches in one episode", async () => {
    const rounds: BenchmarkInteractionQuestion[][] = [
      [askQuestion],
      [{ id: "confirm", question: "Overwrite the second file?", options: [{ label: "yes" }, { label: "no" }] }],
    ];
    const { result } = await execute({
      mode: "ask-rounds",
      config: { rounds },
      interaction: scriptInteraction({
        rules: [{ id: "confirm", match: { questionId: "confirm" }, answer: { selected: ["yes"] } }],
      }),
      turns: ["Ask the user twice, then reply."],
    });
    expect(result.status, result.diagnostic).toBe("completed");
    expect(result.output).toBe("MULTI_ROUND_YES");
    expect(result.interactions?.asks.map((ask) => [ask.sequence, ask.questionIds, ask.outcome])).toEqual([
      [1, ["confirm"], "answered"],
      [2, ["confirm"], "answered"],
    ]);
    expect(result.interactions?.counts.answered).toBe(2);
    expect(result.observations?.interactions).toMatchObject({ asks: 2, answered: 2 });
  }, 60_000);

  it("keeps the ask tool unmounted when the suite configures no responder", async () => {
    const { result } = await execute({ interaction: null });
    expect(result.status, result.diagnostic).toBe("completed");
    expect(result.output).toContain("USER_OTHER:");
    expect(result.output).toContain("ask_user_question");
    expect(result.interactions).toBeUndefined();
    expect(result.observations?.interactions).toBeUndefined();
    expect(result.terminationConfirmed).toBe(true);
  }, 45_000);

  it("rejects a subagent ask with the host rule and delegates a non-primary peer", async () => {
    const { result, workspace } = await execute({ mode: "ask-delegated" });
    expect(result.status, result.diagnostic).toBe("completed");
    expect(result.output).toBe("DELEGATED_PROBE_DONE");
    const probes = JSON.parse(await readFile(join(workspace, "ask-delegated.json"), "utf8")) as {
      child: { accepted: boolean; code?: string | null };
      peer: { accepted: boolean; code?: string | null };
    };
    // The service rejects a subagent before the answerer waterfall.
    expect(probes.child).toMatchObject({ accepted: false, code: "DELEGATED_CALLER" });
    // The trial answerer only accepts its primary session; a peer is delegated
    // and, with no other answerer, the service reports NO_PROVIDER.
    expect(probes.peer).toMatchObject({ accepted: false, code: "NO_PROVIDER" });
    // Neither rejected/delegated ask may reach the trial's own evidence.
    expect(result.interactions?.asks).toEqual([]);
    expect(result.interactions?.counts).toMatchObject({ answered: 0, aborted: 0, infraError: 0 });
  }, 45_000);

  it.skipIf(process.platform === "win32")("mounts the simulator responder as an isolated child and keeps its usage separate", async () => {
    const root = await mkdtemp(join(tmpdir(), "bench-interaction-sim-host-"));
    roots.push(root);
    const workspace = join(root, "workspace");
    const rolesDirectory = join(root, "roles");
    const simulatorRoles = join(root, "simulator-roles");
    const presetsDirectory = join(root, "presets");
    await mkdir(workspace, { recursive: true });
    await mkdir(join(rolesDirectory, "fixture"), { recursive: true });
    await mkdir(join(simulatorRoles, "sim-user"), { recursive: true });
    await mkdir(presetsDirectory, { recursive: true });
    await writeFile(join(rolesDirectory, "fixture", "role.yaml"), [
      "name: Fixture", "description: Isolated benchmark fixture",
      "prompt: Follow the isolated benchmark role and answer the user's question when asked.",
      "model: example-provider/scripted", "",
    ].join("\n"));
    const definition = presetDefinition();
    const presetRef = {
      id: definition.id,
      source: "suite" as const,
      digest: sha256Hex(canonicalJson(definition)),
      promptContains: PRESET_TOOL_MARKER,
    };
    await writeFile(join(presetsDirectory, `${definition.id}.json`), `${canonicalJson(definition)}\n`);
    const roleMarker = "SIMULATOR_ROLE_MARKER";
    await writeFile(join(simulatorRoles, "sim-user", "role.yaml"), [
      "name: sim-user",
      "description: Independent simulated user",
      "prompt: >",
      "  You are an independent simulated end user of a benchmark task.",
      `  ${roleMarker}`,
      "model: example-provider/scripted",
      "",
    ].join("\n"));
    const source = await readFile(provider, "utf8");
    const sourceDigest = createHash("sha256").update(source).digest("hex");
    const interaction: BenchmarkInteractionRequest = {
      responder: "simulator",
      workspace,
      simulator: {
        provider: "example-provider",
        model: "scripted",
        plugins: [{
          module: provider,
          sourceDigest,
          config: {
            runtimeAnchor: resolveDshRuntime().anchor,
            mode: "simulator",
            roleMarker,
            presetMarker: PRESET_TOOL_MARKER,
            answers: [{ id: "confirm", selected: ["yes"] }],
          },
        }],
        env: [],
        timeoutMs: 20_000,
        roleId: "sim-user",
        preset: presetRef,
      },
      simulatorRolesDirectory: simulatorRoles,
      simulatorPresetsDirectory: presetsDirectory,
      context: { caseId: "one", turns: ["Ask the user whether to overwrite the file."] },
    };
    const request: BenchmarkWorkerRequest = {
      protocolVersion: 2, workspace, rolesDirectory, roleId: "fixture",
      provider: "example-provider", model: "scripted",
      host: {
        plugins: [{
          module: provider, sourceDigest,
          config: { runtimeAnchor: resolveDshRuntime().anchor, mode: "ask" },
        }],
        env: [],
      },
      turns: ["Ask the user whether to overwrite the file, then reply with the answer marker."],
      timeoutMs: 60_000,
      interaction,
    };
    const result = await runWorker(request, root);
    expect(result.status, result.diagnostic).toBe("completed");
    expect(result.output).toBe("USER_ANSWERED_YES");
    // The simulator child ran its own role/session; its activation is not the
    // target activation and its usage never enters the target usage.
    expect(result.activation).toMatchObject({ roleId: "fixture" });
    expect(result.usage).toEqual({ inputTokens: 20, outputTokens: 10, costUsd: null, source: "host", coverage: { started: 2, accounted: 2, status: "complete" } });
    expect(result.interactions?.asks[0]).toMatchObject({
      responder: "simulator",
      outcome: "answered",
      answers: [{ id: "confirm", selected: ["yes"] }],
      simulator: {
        roleId: "sim-user",
        presetId: definition.id,
        roleVerified: true,
        presetVerified: true,
        terminationConfirmed: true,
        usage: { inputTokens: 9, outputTokens: 4, costUsd: null, source: "host", coverage: { started: 1, accounted: 1, status: "complete" } },
        activation: { roleId: "sim-user", provider: "example-provider", model: "scripted", promptDigest: expect.stringMatching(/^[a-f0-9]{64}$/) },
        presetActivation: { id: definition.id, source: "suite", digest: presetRef.digest },
      },
    });
    expect(result.observations?.interactions).toMatchObject({
      responder: "simulator", asks: 1, answered: 1,
      simulator: { role: "sim-user", preset: definition.id, roleVerified: true, presetVerified: true, inputTokens: 9, outputTokens: 4 },
    });
    expect(result.observations?.interactions?.simulator?.role).not.toBe("fixture");
    expect(result.terminationConfirmed).toBe(true);
  }, 90_000);

  it.skipIf(process.platform === "win32")("records a simulator fault as unscored instead of a target failure", async () => {
    const root = await mkdtemp(join(tmpdir(), "bench-interaction-sim-fault-"));
    roots.push(root);
    const workspace = join(root, "workspace");
    const rolesDirectory = join(root, "roles");
    await mkdir(workspace, { recursive: true });
    await mkdir(join(rolesDirectory, "fixture"), { recursive: true });
    await writeFile(join(rolesDirectory, "fixture", "role.yaml"),
      "name: Fixture\ndescription: Isolated benchmark fixture\nprompt: Answer the user.\nmodel: example-provider/scripted\n");
    const source = await readFile(provider, "utf8");
    const sourceDigest = createHash("sha256").update(source).digest("hex");
    const request: BenchmarkWorkerRequest = {
      protocolVersion: 2, workspace, rolesDirectory, roleId: "fixture",
      provider: "example-provider", model: "scripted",
      host: { plugins: [{ module: provider, sourceDigest, config: { runtimeAnchor: resolveDshRuntime().anchor, mode: "ask" } }], env: [] },
      turns: ["Ask the user whether to overwrite the file, then reply with the answer marker."],
      timeoutMs: 60_000,
      interaction: {
        responder: "simulator",
        workspace,
        simulator: {
          provider: "example-provider", model: "scripted",
          plugins: [{ module: provider, sourceDigest, config: { runtimeAnchor: resolveDshRuntime().anchor, mode: "simulator", rawText: "I will not answer." } }],
          env: [], timeoutMs: 20_000,
        },
        context: { caseId: "one", turns: ["Ask the user whether to overwrite the file."] },
      },
    };
    const result = await runWorker(request, root);
    expect(result.status).toBe("invalid");
    expect(result.status).not.toBe("task_failure");
    expect(result.interactions?.fatal?.status).toBe("invalid");
    expect(result.interactions?.asks[0]).toMatchObject({ outcome: "invalid", answers: null });
    expect(result.output).toBe("USER_INVALID");
    expect(result.terminationConfirmed).toBe(true);
  }, 90_000);

  it.skipIf(process.platform === "win32")("cancels a pending ask and its in-flight simulator child through the trial worker", async () => {
    const root = await mkdtemp(join(tmpdir(), "bench-interaction-cancel-"));
    roots.push(root);
    const workspace = join(root, "workspace");
    const rolesDirectory = join(root, "roles");
    const marker = join(root, "simulator-started.json");
    await mkdir(workspace, { recursive: true });
    await mkdir(join(rolesDirectory, "fixture"), { recursive: true });
    await writeFile(join(rolesDirectory, "fixture", "role.yaml"), [
      "name: Fixture", "description: Isolated benchmark fixture",
      "prompt: Follow the isolated benchmark role and answer the user's question when asked.",
      "model: example-provider/scripted", "",
    ].join("\n"));
    const source = await readFile(provider, "utf8");
    const sourceDigest = createHash("sha256").update(source).digest("hex");
    const request: BenchmarkWorkerRequest = {
      protocolVersion: 2, workspace, rolesDirectory, roleId: "fixture",
      provider: "example-provider", model: "scripted",
      host: {
        plugins: [{
          module: provider, sourceDigest,
          config: {
            runtimeAnchor: resolveDshRuntime().anchor,
            mode: "ask-cancel",
            cancelMarker: marker,
          },
        }],
        env: [],
      },
      turns: ["Ask the user whether to overwrite the file, then reply with the answer marker."],
      timeoutMs: 40_000,
      interaction: {
        responder: "simulator",
        workspace,
        simulator: {
          provider: "example-provider", model: "scripted",
          plugins: [{
            module: provider, sourceDigest,
            config: {
              runtimeAnchor: resolveDshRuntime().anchor,
              mode: "simulator-timeout",
              startedFile: marker,
            },
          }],
          env: [], timeoutMs: 10_000,
        },
        context: { caseId: "one", turns: ["Ask the user whether to overwrite the file."] },
      },
    };
    const result = await runWorker(request, root, 60_000);
    // The target provider cancels its agent only after the simulator child
    // records that it started, so the child is genuinely in flight.
    const started = JSON.parse(await readFile(marker, "utf8")) as { pid: number };
    expect(typeof started.pid).toBe("number");
    expect(result.status, result.diagnostic).toBe("cancelled");
    expect(result.status).not.toBe("task_failure");
    expect(result.terminationConfirmed).toBe(true);
    const ask = result.interactions?.asks[0]!;
    expect(ask).toMatchObject({
      responder: "simulator",
      questionIds: ["confirm"],
      ruleIds: [],
      outcome: "cancelled",
      answers: null,
    });
    expect(ask.simulator).toMatchObject({ terminationConfirmed: true });
    expect(result.interactions?.counts.cancelled).toBe(1);
    expect(result.interactions?.fatal).toBeUndefined();
    expect(result.observations?.interactions).toMatchObject({
      responder: "simulator", asks: 1, cancelled: 1,
    });
    // The in-flight simulator child is terminated with the cancelled ask.
    const deadline = Date.now() + 2_000;
    let alive = true;
    while (Date.now() < deadline) {
      try { process.kill(started.pid, 0); } catch { alive = false; break; }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(alive, "simulator child must be terminated with the cancelled ask").toBe(false);
    const parsed = parseWorkerResult(result, request);
    expect(parsed, "cancelled ask result must satisfy the strict protocol").toBeDefined();
    expect(parsed!.status).toBe("cancelled");
    expect(parsed!.interactions?.asks[0]).toMatchObject({ outcome: "cancelled", answers: null });
  }, 90_000);
});
