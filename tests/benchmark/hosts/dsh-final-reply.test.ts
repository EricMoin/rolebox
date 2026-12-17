import { spawnProcess, findExecutable } from "../../../scripts/node-process.ts";
import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { doctorDshRuntime, resolveDshRuntime } from "../../../src/benchmark/hosts/dsh.ts";
import { gradeBenchmarkTrial, selectDrivenOutput } from "../../../src/benchmark/grading.ts";
import { evaluateObservedAssertion } from "../../../src/benchmark/observed.ts";
import type { BenchmarkCase, BenchmarkWorkerRequest, BenchmarkWorkerResult } from "../../../src/benchmark/types.ts";

const available = doctorDshRuntime().available;
const fixtures = join(dirname(fileURLToPath(import.meta.url)), "..", "fixtures");
const temporaryRoots: string[] = [];
afterEach(async () => {
  await Promise.all(temporaryRoots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

/** Backstop for a hung real dsh worker (same allowance as the main host suite). */
const fixtureStartupAllowanceMs = 30_000;

async function execute(mode: string, options: {
  config?: Record<string, unknown>;
  turns?: string[];
  stopWhen?: { contains?: string; regex?: string };
  timeoutMs?: number;
} = {}): Promise<BenchmarkWorkerResult> {
  const root = await mkdtemp(join(tmpdir(), "rolebox-benchmark-final-reply-"));
  temporaryRoots.push(root);
  const workspace = join(root, "workspace");
  const rolesDirectory = join(root, "roles");
  await mkdir(workspace, { recursive: true });
  await mkdir(join(rolesDirectory, "fixture"), { recursive: true });
  await writeFile(join(rolesDirectory, "fixture", "role.yaml"), [
    "name: Fixture", "description: Isolated benchmark fixture", "prompt: Follow the isolated benchmark role.",
    "model: example-provider/scripted", "",
    "subagents:", "  - name: Worker", "    description: Isolated fixture worker",
    "    prompt: Complete the assigned graph fixture.", "    model: example-provider/scripted", "",
  ].join("\n"));
  const workerTimeoutMs = options.timeoutMs ?? 20_000;
  const request: BenchmarkWorkerRequest = {
    protocolVersion: 2, workspace, rolesDirectory, roleId: "fixture", provider: "example-provider", model: "scripted",
    host: { plugins: [{ module: join(fixtures, "scripted-dsh-provider.mjs"), config: {
      runtimeAnchor: resolveDshRuntime().anchor, mode, ...options.config,
    } }], env: [] },
    turns: options.turns ?? ["Complete the task."],
    ...(options.stopWhen ? { stopWhen: options.stopWhen } : {}),
    timeoutMs: workerTimeoutMs,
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
    return JSON.parse(await readFile(resultPath, "utf8")) as BenchmarkWorkerResult;
  } finally {
    clearTimeout(timer);
    if (process.exitCode === null && process.signalCode === null) process.kill("SIGKILL");
    await process.exited;
  }
}

function replyCase(assertions: BenchmarkCase["assertions"]): BenchmarkCase {
  return { id: "final-reply", prompt: "Declare a graph and wait for completion.", assertions };
}

describe.skipIf(!available)("dsh benchmark default final reply with a real host and scripted provider", () => {
  it("grades the post-wake final reply by default while driven turns stay addressable", async () => {
    const result = await execute("graph");
    expect(result.status, result.diagnostic).toBe("completed");
    expect(result.stopReason).toBe("turns_complete");
    expect(result.output).toBe("Awaiting graph completion");
    expect(result.turns).toEqual([{ index: 0, output: "Awaiting graph completion", chars: "Awaiting graph completion".length, truncated: false }]);
    expect(result.finalReply).toEqual({
      output: "fixture complete", chars: "fixture complete".length, truncated: false, source: "rolebox", turn: 2,
    });
    expect(selectDrivenOutput({}, result)).toEqual({ found: true, output: "fixture complete" });
    expect(selectDrivenOutput({ turn: 1 }, result)).toEqual({ found: true, output: "Awaiting graph completion" });
    expect(selectDrivenOutput({ turn: 2 }, result)).toEqual({ found: false, output: "" });

    const pass = await gradeBenchmarkTrial(replyCase([
      { kind: "equals", value: "fixture complete" },
      { kind: "contains", value: "Awaiting graph completion", turn: 1 },
    ]), result);
    expect(pass.verdict, JSON.stringify(pass)).toBe("pass");
    const defaultFails = await gradeBenchmarkTrial(replyCase([
      { kind: "equals", value: "Awaiting graph completion" },
    ]), result);
    expect(defaultFails.verdict).toBe("fail");
    const explicitWakeFails = await gradeBenchmarkTrial(replyCase([
      { kind: "contains", value: "fixture complete", turn: 2 },
    ]), result);
    expect(explicitWakeFails.verdict).toBe("fail");
    expect(explicitWakeFails.assertions[0]!.detail).toContain("selected turn");
  }, 60_000);

  it("applies stopWhen only to driven turns and never to the wake reply", async () => {
    const result = await execute("graph", { stopWhen: { contains: "fixture complete" } });
    expect(result.status, result.diagnostic).toBe("completed");
    expect(result.stopReason).toBe("turns_complete");
    expect(result.turns).toHaveLength(1);
    expect(result.output).toBe("Awaiting graph completion");
    expect(result.finalReply?.output).toBe("fixture complete");
  }, 60_000);

  it("keeps every driven turn plus the final reply across a multi-turn episode", async () => {
    const result = await execute("graph-multi", {
      turns: ["Declare a graph and wait.", "Finish the second driven turn."],
      timeoutMs: 25_000,
    });
    expect(result.status, result.diagnostic).toBe("completed");
    expect(result.stopReason).toBe("turns_complete");
    expect(result.turns.map(turn => turn.output)).toEqual(["WAITING_FIRST", "SECOND_DRIVEN"]);
    expect(result.output).toBe("SECOND_DRIVEN");
    expect(result.finalReply).toEqual({
      output: "GRAPH_WAKE_FINAL", chars: "GRAPH_WAKE_FINAL".length, truncated: false, source: "rolebox", turn: 3,
    });
    const grade = await gradeBenchmarkTrial(replyCase([
      { kind: "equals", value: "GRAPH_WAKE_FINAL" },
      { kind: "equals", value: "WAITING_FIRST", turn: 1 },
      { kind: "equals", value: "SECOND_DRIVEN", turn: 2 },
    ]), result);
    expect(grade.verdict, JSON.stringify(grade)).toBe("pass");
    expect((await gradeBenchmarkTrial(replyCase([
      { kind: "equals", value: "SECOND_DRIVEN" },
    ]), result)).verdict).toBe("fail");
  }, 60_000);

  it("never promotes unrelated, recovery or rolebox notices without async work", async () => {
    const cases: Array<{ label: string; notice: { source: Record<string, unknown>; text: string; reply: string } }> = [
      {
        label: "unrelated user notice",
        notice: { source: { kind: "user" }, text: "UNRELATED_NOTICE_PROMPT", reply: "UNRELATED_REPLY" },
      },
      {
        label: "recovery notice",
        notice: {
          source: { kind: "rolebox", form: "notice", summary: "[RECOVERY] internal recovery prompt" },
          text: "RECOVERY_NOTICE_PROMPT", reply: "RECOVERY_REPLY",
        },
      },
      {
        label: "stray rolebox notice without async work",
        notice: {
          source: { kind: "rolebox", form: "notice", summary: "Stray internal notice" },
          text: "STRAY_NOTICE_PROMPT", reply: "STRAY_ROLEBOX_REPLY",
        },
      },
    ];
    for (const entry of cases) {
      const result = await execute("stray-notice", { config: { notice: entry.notice } });
      expect(result.status, `${entry.label}: ${result.diagnostic}`).toBe("completed");
      expect(result.output, entry.label).toBe("fixture complete");
      expect(result.turns.map(turn => turn.output), entry.label).toEqual(["fixture complete"]);
      expect(result.finalReply, entry.label).toBeUndefined();
      // The notice really started a wake turn and was observed, then excluded
      // instead of being silently dropped before attribution.
      expect(result.observations?.turns.count, entry.label).toBeGreaterThanOrEqual(2);
    }
  }, 90_000);

  it("omits the final reply when the wake turn produced no assistant text", async () => {
    const result = await execute("graph-empty-wake");
    expect(result.status, result.diagnostic).toBe("completed");
    expect(result.output).toBe("Awaiting graph completion");
    expect(result.turns).toHaveLength(1);
    expect(result.finalReply).toBeUndefined();
    expect(result.observations?.turns.count).toBeGreaterThanOrEqual(2);
  }, 60_000);

  it("omits the final reply when the wake turn aborted after emitting text", async () => {
    const result = await execute("graph-aborted-wake");
    expect(result.output).toBe("Awaiting graph completion");
    expect(result.turns).toHaveLength(1);
    expect(result.finalReply).toBeUndefined();
    expect(result.observations?.turns.count).toBeGreaterThanOrEqual(2);
  }, 60_000);

  it("exposes bounded version 3 graph topology through real observations and observed selectors", async () => {
    const result = await execute("graph");
    expect(result.observations?.version).toBe(3);
    if (result.observations?.version !== 3) throw new Error("expected version 3 observations");
    const graph = result.observations.graphs[0];
    expect(graph).toMatchObject({ phase: "complete", attempts: 2 });
    expect(graph?.edges).toEqual([{ from: "produce", to: "consume", outcome: "done" }]);
    expect(graph?.nodes.map(node => node.agent)).toEqual(["fixture--worker", "fixture--worker"]);
    expect(Array.isArray(graph?.loopGroups)).toBe(true);
    expect(Array.isArray(graph?.terminalOutcomes)).toBe(true);
    const observations = result.observations;
    expect(evaluateObservedAssertion({ selector: "graphs[0].nodes[0].agent", equals: "fixture--worker" }, observations).passed).toBe(true);
    expect(evaluateObservedAssertion({ selector: "graphs[0].edges[0].to", equals: "consume" }, observations).passed).toBe(true);
    expect(evaluateObservedAssertion({ selector: "graphs[0].phase", equals: "complete" }, observations).passed).toBe(true);
    const serialized = JSON.stringify(observations);
    for (const prompt of ["Produce a fixture result.", "Consume the producer result."]) {
      expect(serialized).not.toContain(prompt);
    }
  }, 60_000);
});
