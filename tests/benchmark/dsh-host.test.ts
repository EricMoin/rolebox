import { spawnProcess, findExecutable } from "../../scripts/node-process.ts";
import { afterEach, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { doctorDshRuntime, resolveDshRuntime } from "../../src/benchmark/hosts/dsh.ts";
import { canonicalJson, sha256Hex } from "../../src/benchmark/digest.ts";
import type {
  BenchmarkPresetDefinition,
  BenchmarkPresetRef,
  BenchmarkWorkerRequest,
  BenchmarkWorkerResult,
} from "../../src/benchmark/types.ts";
import { PRESET_TOOL_MARKER, PRESET_TOOL_MODULE, presetDefinition } from "./fixtures/presets.ts";
import { queryGraphs } from "../../src/graph/query/graph-query.ts";
import { graphStoreRoot } from "../../src/graph/store/schema.ts";

/** Backstop for a hung real dsh worker; a shared CI runner cold-starts far slower than a developer machine (production's own startup allowance is 10 s, src/benchmark/process.ts:9). */
const fixtureStartupAllowanceMs = 30_000;

const temporaryRoots: string[] = [];
afterEach(async () => { await Promise.all(temporaryRoots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });

const available = doctorDshRuntime().available;
const fixtures = join(dirname(fileURLToPath(import.meta.url)), "fixtures");

async function execute(mode: string, options: {
  model?: string;
  config?: Record<string, unknown>;
  allowedEnv?: string[];
  sourceDigest?: string;
  timeoutMs?: number;
  turns?: string[];
  stopWhen?: { contains?: string; regex?: string };
  roleLines?: string[];
  assets?: Record<string, string>;
  preset?: {
    definition?: BenchmarkPresetDefinition;
    marker?: string;
    source?: "suite" | "installed";
    materialize?: "valid" | "missing";
  };
  /** Send the preset reference without its directory to exercise the pre-run guard. */
  incompletePreset?: boolean;
} = {}): Promise<BenchmarkWorkerResult> {
  const root = await mkdtemp(join(tmpdir(), "rolebox-benchmark-dsh-"));
  temporaryRoots.push(root);
  const workspace = join(root, "workspace");
  const rolesDirectory = join(root, "roles");
  await mkdir(workspace, { recursive: true });
  await mkdir(join(rolesDirectory, "fixture"), { recursive: true });
  await mkdir(join(rolesDirectory, "fixture", "skills", "fixture-note"), { recursive: true });
  await writeFile(join(rolesDirectory, "fixture", "skills", "fixture-note", "SKILL.md"),
    "---\nname: fixture-note\ndescription: A benchmark instruction fixture.\n---\nNATIVE_SKILL_LOADED\n");
  await writeFile(join(rolesDirectory, "fixture", "role.yaml"), [
    "name: Fixture", "description: Isolated benchmark fixture", "prompt: Follow the isolated benchmark role.",
    `model: example-provider/${options.model ?? "scripted"}`, "",
    "skills: [fixture-note]",
    ...(options.roleLines ?? []),
    ...(mode === "skill" ? [] : ["subagents:", "  - name: Worker", "    description: Isolated fixture worker",
      "    prompt: Complete the assigned graph fixture.", "    model: example-provider/scripted", ""]),
  ].join("\n"));
  for (const [path, content] of Object.entries(options.assets ?? {})) {
    const target = join(rolesDirectory, "fixture", path);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, content);
    if (path.startsWith("..")) throw new Error("fixture asset escaped its role");
  }
  if (mode === "hook-function") await writeFile(join(workspace, "note.txt"), "hook fixture note\n");
  if (mode === "team" || mode === "team-member-error") {
    await mkdir(join(rolesDirectory, "reviewer"), { recursive: true });
    await writeFile(join(rolesDirectory, "reviewer", "role.yaml"), [
      "name: Reviewer", "description: Team peer fixture",
      "prompt: Publish one short peer message with PEER_OK.",
      "model: example-provider/scripted", "",
    ].join("\n"));
  }
  let preset: BenchmarkPresetRef | undefined;
  let presetsDirectory: string | undefined;
  if (options.preset) {
    const definition = options.preset.definition ?? presetDefinition();
    presetsDirectory = join(root, "presets");
    await mkdir(presetsDirectory, { recursive: true });
    if ((options.preset.materialize ?? "valid") === "valid") {
      await writeFile(join(presetsDirectory, `${definition.id}.json`), `${canonicalJson(definition)}\n`);
    }
    preset = {
      id: definition.id,
      source: options.preset.source ?? "suite",
      digest: sha256Hex(canonicalJson(definition)),
      ...(options.preset.marker !== undefined ? { promptContains: options.preset.marker } : {}),
    };
  }
  const workerTimeoutMs = options.timeoutMs ?? (mode.includes("timeout") ? 100 : 15_000);
  const request: BenchmarkWorkerRequest = {
    protocolVersion: 2, workspace, rolesDirectory, roleId: "fixture", provider: "example-provider", model: "scripted",
    host: { plugins: [{ module: join(fixtures, "scripted-dsh-provider.mjs"), sourceDigest: options.sourceDigest, config: {
      runtimeAnchor: resolveDshRuntime().anchor, mode, ...options.config,
    } }], env: options.allowedEnv ?? [] },
    turns: options.turns ?? ["Complete the task."],
    ...(options.stopWhen ? { stopWhen: options.stopWhen } : {}),
    timeoutMs: workerTimeoutMs,
    ...(preset !== undefined && !options.incompletePreset ? { preset, presetsDirectory } : {}),
    ...(preset !== undefined && options.incompletePreset ? { preset } : {}),
  };
  const requestPath = join(root, "request.json");
  const resultPath = join(root, "result.json");
  await writeFile(requestPath, JSON.stringify(request));
  const process = spawnProcess([findExecutable("node")!, resolve("src/benchmark/hosts/dsh-worker.ts"), requestPath, resultPath], {
    cwd: workspace,
    env: { PATH: globalThis.process.env.PATH, HOME: root, ROLEBOX_DATA_DIR: join(root, "data"),
      ROLEBOX_CONFIG_DIR: join(root, "config"), ROLEBOX_ENGINE_RECOVERY: "off", ROLEBOX_LOG_LEVEL: "fatal" },
    stdout: "ignore", stderr: "pipe",
  });
  const stderr = new Response(process.stderr).text();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([process.exited, new Promise<never>((_, reject) => {
      timer = setTimeout(() => { process.kill(); reject(new Error("Worker fixture exceeded its outer deadline.")); }, workerTimeoutMs + fixtureStartupAllowanceMs);
    })]);
    expect(await stderr).not.toContain("Unhandled");
    const result = JSON.parse(await readFile(resultPath, "utf8")) as BenchmarkWorkerResult;
    if (mode.startsWith("child-")) {
      const diagnostic = `Worker status: ${result.status}; termination confirmed: ${result.terminationConfirmed}; ${result.diagnostic ?? "no diagnostic"}`;
      for (const [file, expected] of [["child-started.json", { started: true }], ["child-stopped.json", { stopped: true }]] as const) {
        const evidence = await readFile(join(workspace, file), "utf8").catch(cause => {
          throw new Error(`Missing descendant evidence ${file}. ${diagnostic}`, { cause });
        });
        expect(JSON.parse(evidence), diagnostic).toEqual(expected);
      }
    }
    if (mode === "graph") {
      const graphs = queryGraphs(graphStoreRoot(join(root, "data"), workspace));
      expect(graphs.blocked).toBeUndefined();
      expect(graphs.graphs).toHaveLength(1);
      expect(graphs.graphs[0]?.phase).toBe("complete");
      expect(graphs.graphs[0]?.current?.attempts).toHaveLength(2);
    }
    return result;
  } finally {
    clearTimeout(timer);
    if (process.exitCode === null && process.signalCode === null) process.kill("SIGKILL");
    await process.exited;
  }
}

describe("dsh benchmark runtime resolution", () => {
  it("reports missing runtimes without importing their plugins", async () => {
    const root = await mkdtemp(join(tmpdir(), "rolebox-no-dsh-"));
    temporaryRoots.push(root);
    const report = doctorDshRuntime(root);
    expect(report.available).toBe(false);
    expect(report.diagnostic).not.toContain(root);
  });

  it("checks release coherence and activation declarations without executing package code", async () => {
    const root = await mkdtemp(join(tmpdir(), "rolebox-static-dsh-"));
    temporaryRoots.push(root);
    const packageInfo = JSON.parse(await readFile(new URL("../../package.json", import.meta.url), "utf8")) as {
      devDependencies: Record<string, string>;
    };
    for (const [name, version] of Object.entries(packageInfo.devDependencies).filter(([name]) => name.startsWith("@deepseek-ai/"))) {
      const directory = join(root, "node_modules", name);
      await mkdir(join(directory, "lib", "types"), { recursive: true });
      await writeFile(join(directory, "package.json"), JSON.stringify({ name, version, main: "lib/index.js" }));
      await writeFile(join(directory, "lib", "index.js"), 'throw new Error("Doctor must never import a plugin");');
    }
    const subagentTypes = join(root, "node_modules/@deepseek-ai/dsh-subagent/lib/types/index.d.ts");
    await writeFile(subagentTypes, "declare class SubagentService { start(): void }");
    expect(doctorDshRuntime(root)).toMatchObject({ available: false, diagnostic: expect.stringContaining("activation API") });
    await writeFile(subagentTypes, "declare class SubagentService { startActivation(): void }");
    expect(doctorDshRuntime(root).available).toBe(true);
    expect(doctorDshRuntime(root, true).available).toBe(true);
    await writeFile(join(root, "node_modules/@deepseek-ai/dsh-tool-fs/package.json"),
      JSON.stringify({ name: "@deepseek-ai/dsh-tool-fs", version: "0.0.1", main: "lib/index.js" }));
    expect(doctorDshRuntime(root, true)).toMatchObject({ available: false, diagnostic: expect.stringContaining("Workspace tools") });
    expect(doctorDshRuntime(root).available).toBe(true);
    await writeFile(join(root, "node_modules/@deepseek-ai/dsh-llm/package.json"),
      JSON.stringify({ name: "@deepseek-ai/dsh-llm", version: "0.0.1", main: "lib/index.js" }));
    expect(doctorDshRuntime(root)).toMatchObject({ available: false, diagnostic: expect.stringContaining("release versions") });
  });
});

describe.skipIf(!available)("dsh benchmark with a real host and scripted provider (requires installed dsh runtime)", () => {
  it("activates the primary role and observes its actual route, prompt, usage and terminal event", async () => {
    const result = await execute("success");
    expect(result.status, result.diagnostic).toBe("completed");
    expect(result.output).toBe("fixture complete");
    expect(result.activation).toMatchObject({ roleId: "fixture", provider: "example-provider", model: "scripted" });
    expect(result.activation?.promptDigest).toMatch(/^[a-f0-9]{64}$/);
    expect(result.usage).toEqual({ inputTokens: 10, outputTokens: 5, costUsd: null, source: "host", coverage: { started: 1, accounted: 1, status: "complete" } });
    expect(result.terminationConfirmed).toBe(true);
  }, 45_000);

  it("keeps absent token accounting unknown", async () => {
    const result = await execute("missing-usage");
    expect(result.status, result.diagnostic).toBe("completed");
    expect(result.usage).toEqual({ inputTokens: null, outputTokens: null, costUsd: null, source: "unavailable", coverage: { started: 1, accounted: 0, status: "unknown" } });
  }, 45_000);

  it("includes descendant requests in usage and disposes their handles", async () => {
    const result = await execute("child-success");
    expect(result.status, result.diagnostic).toBe("completed");
    expect(result.usage).toEqual({ inputTokens: 20, outputTokens: 10, costUsd: null, source: "host", coverage: { started: 2, accounted: 2, status: "complete" } });
    expect(result.terminationConfirmed).toBe(true);
    // A descendant session's reply is not the primary session's final reply.
    expect(result.finalReply).toBeUndefined();
  }, 45_000);

  it("waits for a real two-node graph and keeps the driven-episode output frozen", async () => {
    const result = await execute("graph");
    expect(result.status, result.diagnostic).toBe("completed");
    // The graph completion followup arrives on a post-episode wake turn: it is
    // observed, but the driven episode's output stays frozen.
    expect(result.output).toBe("Awaiting graph completion");
    expect(result.turns).toHaveLength(1);
    expect(result.usage.inputTokens).toBeGreaterThanOrEqual(50);
    expect(result.terminationConfirmed).toBe(true);
    expect(result.observations?.graphs).toHaveLength(1);
    expect(result.observations?.graphs[0]).toMatchObject({ phase: "complete", attempts: 2 });
    expect([...result.observations!.graphs[0]!.nodes].sort((left, right) => left.id.localeCompare(right.id))).toEqual([
      { id: "consume", agent: "fixture--worker", status: "settled", outcome: "done" },
      { id: "produce", agent: "fixture--worker", status: "settled", outcome: "done" },
    ]);
    // The post-episode graph-completion wake produced the default final reply
    // without replacing the driven turn or the last driven output.
    expect(result.finalReply).toEqual({
      output: "fixture complete", chars: "fixture complete".length, truncated: false, source: "rolebox", turn: 2,
    });
  }, 45_000);

  it("loads a role's named skill through the real native skill tool", async () => {
    const result = await execute("skill");
    expect(result.status, result.diagnostic).toBe("completed");
    expect(result.output).toBe("NATIVE_SKILL_LOADED");
    expect(result.usage.inputTokens).toBe(20);
  }, 45_000);

  it("completes a two-round native loop through the acting-role routing fix", async () => {
    const result = await execute("loop");
    expect(result.status, result.diagnostic).toBe("completed");
    expect(result.terminationConfirmed).toBe(true);
    expect(result.usage.inputTokens).toBeGreaterThanOrEqual(40);
    expect(result.usage.outputTokens).toBeGreaterThanOrEqual(20);
    expect(result.observations?.loops).toHaveLength(1);
    expect(result.observations?.loops[0]).toMatchObject({ phase: "complete", failed: false, total: 2, rounds: 2 });
    expect(result.observations?.loops[0]!.agent).toBe("fixture");
  }, 45_000);

  it("classifies a stopped graph as a task failure after the run reaches a terminal stop", async () => {
    const result = await execute("graph-stopped", { timeoutMs: 20_000 });
    expect(result.status, result.diagnostic).toBe("task_failure");
    expect(result.diagnostic).toContain("graph run stopped");
    expect(result.output).toBe("GRAPH_STOPPED");
    expect(result.turns).toHaveLength(1);
    expect(result.terminationConfirmed).toBe(true);
    expect(result.observations?.graphs[0]).toMatchObject({ phase: "stopped" });
    expect(result.observations?.graphs[0]!.nodes).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "produce", status: "settled", outcome: "failed" }),
      expect.objectContaining({ id: "stranded", status: "pending" }),
    ]));
  }, 30_000);

  it("classifies a restored unsuccessful loop as an infrastructure error", async () => {
    const result = await execute("loop-failed");
    expect(result.status, result.diagnostic).toBe("infra_error");
    expect(result.diagnostic).toContain("native dsh loop");
    expect(result.diagnostic).toContain("interrupted");
    expect(result.terminationConfirmed).toBe(true);
    expect(result.observations?.loops[0]).toMatchObject({ phase: "interrupted", failed: true });
  }, 20_000);

  it("classifies a blocked graph ledger as an infrastructure error", async () => {
    const result = await execute("blocked-ledger");
    expect(result.status, result.diagnostic).toBe("infra_error");
    expect(result.diagnostic).toContain("graph ledger");
    expect(result.terminationConfirmed).toBe(true);
  }, 20_000);

  it("rejects a conflicting role model before making a model request", async () => {
    const result = await execute("success", { model: "different-model" });
    expect(result.status).toBe("invalid");
    expect(result.activation).toBeUndefined();
    expect(result.diagnostic).toContain("conflicts");
  }, 45_000);

  it("does not confuse idle after a failed request with completion", async () => {
    const result = await execute("failure");
    expect(result.status).toBe("infra_error");
    expect(result.diagnostic).toContain("error");
    expect(result.terminationConfirmed).toBe(true);
  }, 45_000);

  it("records the model's output limit as a task failure without scoring partial text", async () => {
    const result = await execute("max-tokens");
    expect(result.status, result.diagnostic).toBe("task_failure");
    // The in-progress driven turn is preserved as bounded partial evidence on
    // a failed episode (P1.6); it is never scored by assertions.
    expect(result.output).toBe("fixture complete");
    expect(result.turns).toEqual([{ index: 0, output: "fixture complete", chars: 16, truncated: false }]);
    expect(result.stopReason).toBe("turn_failed");
    expect(result.usage.coverage).toEqual({ started: 1, accounted: 1, status: "complete" });
    expect(result.terminationConfirmed).toBe(true);
  }, 45_000);

  it("cancels and drains the real agent on timeout", async () => {
    const result = await execute("timeout");
    expect(result.status).toBe("task_timeout");
    expect(result.terminationConfirmed).toBe(true);
  }, 45_000);

  it("cancels active descendants and drains their owned handles", async () => {
    const result = await execute("child-timeout", { timeoutMs: 2_000 });
    expect(result.status).toBe("task_timeout");
    expect(result.terminationConfirmed).toBe(true);
  }, 45_000);

  it("drives an ordered multi-turn episode and stops when the stop condition matches", async () => {
    const result = await execute("multi-turn", {
      turns: ["first", "second", "third"],
      stopWhen: { contains: "answer 2" },
    });
    expect(result.status, result.diagnostic).toBe("completed");
    expect(result.stopReason).toBe("stop_when");
    expect(result.turns.map(turn => turn.output)).toEqual(["answer 1", "answer 2"]);
    expect(result.output).toBe("answer 2");
    expect(result.usage.inputTokens).toBeGreaterThanOrEqual(20);
    expect(result.observations?.turns.completed).toBe(2);
    expect(result.terminationConfirmed).toBe(true);
  }, 45_000);

  it("completes every turn when no stop condition matches", async () => {
    const result = await execute("multi-turn", { turns: ["first", "second", "third"] });
    expect(result.status, result.diagnostic).toBe("completed");
    expect(result.stopReason).toBe("turns_complete");
    expect(result.turns.map(turn => [turn.index, turn.output])).toEqual([
      [0, "answer 1"], [1, "answer 2"], [2, "answer 3"],
    ]);
    expect(result.output).toBe("answer 3");
    expect(result.observations?.turns.completed).toBe(3);
  }, 45_000);

  it("observes a custom hook injection and a function gate/transition", async () => {
    const result = await execute("hook-function", {
      roleLines: [
        "functions: [checkpoint, finish]",
        "auto_activate: [checkpoint]",
        "hooks:",
        "  custom:",
        "    - name: record-tool",
        "      events: [tool.execute.after]",
        "      module: hooks/record.mjs",
      ],
      assets: {
        "functions/checkpoint.md": [
          "---",
          "name: checkpoint",
          "description: Benchmark checkpoint function",
          "gate: tool_observed(read)",
          "observe:",
          "  - on: tool_after",
          "    tool: read",
          "    set_evidence: read-done",
          "transitions:",
          "  - when: gate",
          "    activate: [finish]",
          "---",
          "",
          "Keep a checkpoint.",
        ].join("\n"),
        "functions/finish.md": [
          "---",
          "name: finish",
          "description: Benchmark finish function",
          "---",
          "",
          "Finish the task.",
        ].join("\n"),
        "hooks/record.mjs": [
          "export function onToolAfter(ctx){ ctx.inject('[benchmark-hook] recorded a tool call') }",
          "export function onDispose(){}",
        ].join("\n"),
      },
    });
    expect(result.status, result.diagnostic).toBe("completed");
    // The final text is only produced when the hook correction reached a later
    // prompt AND the read tool result reached the function kernel.
    expect(result.output).toBe("HOOK_DONE");
    // A non-waking hook injection is never a final reply.
    expect(result.finalReply).toBeUndefined();
    expect(result.observations?.hooks["record-tool"]).toMatchObject({ roleId: "fixture", invocations: 1, failures: 0 });
    expect(result.observations?.functions.active).toEqual(["checkpoint", "finish"]);
    expect(result.observations?.functions.states.checkpoint).toMatchObject({
      phase: "active", evidence: ["read-done"], tools: ["read"],
    });
    expect(result.observations?.functions.states.finish).toMatchObject({ phase: "active" });
    expect(result.terminationConfirmed).toBe(true);
  }, 45_000);

  it("runs a durable team across a multi-turn episode and settles after peer delivery", async () => {
    const result = await execute("team", {
      turns: [
        "Create a team, add the reviewer role, and send it a short message. Reply TEAM_STARTED.",
        "Poll team_status until the reviewer has published PEER_OK, then reply TEAM_DONE.",
        "If PEER_OK is now visible, reply TEAM_DONE.",
      ],
      stopWhen: { contains: "TEAM_DONE" },
      timeoutMs: 40_000,
    });
    expect(result.status, result.diagnostic).toBe("completed");
    expect(result.output).toBe("TEAM_DONE");
    expect(result.stopReason).toBe("stop_when");
    expect(result.turns.map(turn => turn.output)).toEqual(["TEAM_STARTED", "TEAM_DONE"]);
    expect(result.observations?.team).toMatchObject({
      reported: true, teams: 1, members: 2, peerSessions: 1, peerMessages: 1, errors: 0,
    });
    expect(result.observations?.team.turns).toBeGreaterThanOrEqual(2);
    expect(result.observations?.team.errors).toBe(0);
    expect(result.terminationConfirmed).toBe(true);
  }, 60_000);

  it("classifies a paused team with an errored member as a task failure", async () => {
    const result = await execute("team-member-error", {
      turns: ["Create a team, add the reviewer role, and send it a short message. Reply TEAM_STARTED."],
      timeoutMs: 40_000,
    });
    expect(result.status, result.diagnostic).toBe("task_failure");
    expect(result.diagnostic).toContain("team member failed");
    expect(result.observations?.team).toMatchObject({ reported: true, teams: 1, members: 2, errors: 1 });
    expect(result.terminationConfirmed).toBe(true);
  }, 60_000);

  it("classifies a completed trial with an unconfirmed teardown as an infrastructure error", async () => {
    const result = await execute("teardown-failure");
    expect(result.status, result.diagnostic).toBe("infra_error");
    expect(result.diagnostic).toContain("teardown did not confirm");
    expect(result.terminationConfirmed).toBe(false);
    expect(result.output).toBe("fixture complete");
  }, 20_000);

  it("rejects environment references outside the explicit allowlist", async () => {
    const result = await execute("success", { config: { response: { $env: "BENCHMARK_FIXTURE_SECRET" } } });
    expect(result.status).toBe("invalid");
    expect(result.diagnostic).toContain("explicitly allowed env");
  }, 45_000);

  it("rejects a changed plugin entry before activating a role or calling a model", async () => {
    const result = await execute("success", { sourceDigest: "0".repeat(64) });
    expect(result.status).toBe("invalid");
    expect(result.diagnostic).toContain("source snapshot");
    expect(result.activation).toBeUndefined();
    expect(result.output).toBe("");
    expect(result.usage.source).toBe("unavailable");
    expect(result.terminationConfirmed).toBe(true);
  }, 45_000);

  it("loads an unchanged plugin entry with a matching source digest", async () => {
    const source = await readFile(join(fixtures, "scripted-dsh-provider.mjs"), "utf8");
    const result = await execute("success", { sourceDigest: createHash("sha256").update(source).digest("hex") });
    expect(result.status, result.diagnostic).toBe("completed");
    expect(result.output).toBe("fixture complete");
  }, 45_000);
});

describe.skipIf(!available)("dsh benchmark real target agent preset", () => {
  const roleMarker = "Follow the isolated benchmark role.";

  it("mounts the selected preset and keeps the role prompt stacked on top of it", async () => {
    const result = await execute("preset", {
      config: { roleMarker, presetTools: ["read", "write", "edit"] },
      preset: { definition: presetDefinition(), marker: PRESET_TOOL_MARKER },
      timeoutMs: 30_000,
    });
    expect(result.status, result.diagnostic).toBe("completed");
    // The scripted provider only emits this when the role prompt and the
    // preset's own tool rows both reached the real request.
    expect(result.output).toBe("PRESET_AND_ROLE_EFFECTIVE");
    expect(result.activation).toMatchObject({ roleId: "fixture", provider: "example-provider", model: "scripted" });
    expect(result.presetActivation).toMatchObject({
      id: "focused", source: "suite", promptVerified: true,
    });
    expect(result.presetActivation!.digest).toMatch(/^[a-f0-9]{64}$/);
    expect(result.presetActivation!.modulesDigest).toMatch(/^[a-f0-9]{64}$/);
    expect(result.presetActivation!.moduleCount).toBeGreaterThanOrEqual(1);
    expect(result.terminationConfirmed).toBe(true);
    expect(JSON.stringify(result)).not.toContain("focused.json");
  }, 60_000);

  it("rejects a declared marker that never reaches the real system prompt", async () => {
    const result = await execute("preset", {
      config: { roleMarker, presetTools: ["read"] },
      preset: { definition: presetDefinition(), marker: "PRESET_MARKER_NOT_IN_PROMPT" },
      timeoutMs: 30_000,
    });
    expect(result.status).toBe("invalid");
    expect(result.output).toBe("");
    expect(result.activation).toBeUndefined();
    expect(result.turns).toEqual([]);
    expect(result.diagnostic).toContain("does not contain the preset's declared prompt marker");
    // Composition itself was verified; only the prompt proof failed.
    expect(result.presetActivation).toMatchObject({ id: "focused", promptVerified: true });
    expect(result.terminationConfirmed).toBe(true);
  }, 60_000);

  it("classifies an unusable preset row as invalid instead of silently running without the preset", async () => {
    const result = await execute("preset", {
      config: { roleMarker, presetTools: [] },
      preset: {
        definition: { id: "focused", plugins: [{ name: "preset-module-not-installed", config: {} }] },
        marker: PRESET_TOOL_MARKER,
      },
      timeoutMs: 30_000,
    });
    expect(result.status).toBe("invalid");
    expect(result.output).toBe("");
    expect(result.activation).toBeUndefined();
    expect(result.presetActivation).toBeUndefined();
    expect(result.diagnostic).toContain("not usable");
    expect(result.diagnostic).not.toContain(process.cwd());
    expect(result.terminationConfirmed).toBe(true);
  }, 60_000);

  it("classifies a missing materialized definition as an infrastructure fault", async () => {
    const result = await execute("preset", {
      config: { roleMarker, presetTools: [] },
      preset: { definition: presetDefinition(), materialize: "missing" },
      timeoutMs: 30_000,
    });
    expect(result.status).toBe("infra_error");
    expect(result.output).toBe("");
    expect(result.presetActivation).toBeUndefined();
    expect(result.diagnostic).toContain("could not be read");
    expect(result.terminationConfirmed).toBe(true);
  }, 60_000);

  it("rejects an incomplete preset request and a conflicting role model before a model request", async () => {
    const incomplete = await execute("preset", {
      config: { roleMarker, presetTools: [] },
      preset: { definition: presetDefinition() },
      incompletePreset: true,
    });
    expect(incomplete.status).toBe("invalid");
    expect(incomplete.diagnostic).toBe("The agent preset request is incomplete.");

    const conflict = await execute("preset", {
      model: "different-model",
      config: { roleMarker, presetTools: [] },
      preset: { definition: presetDefinition() },
      timeoutMs: 30_000,
    });
    expect(conflict.status).toBe("invalid");
    expect(conflict.diagnostic).toContain("conflicts");
    expect(conflict.presetActivation).toBeUndefined();
    expect(conflict.activation).toBeUndefined();
  }, 60_000);
});
