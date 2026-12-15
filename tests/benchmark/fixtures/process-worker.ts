import { spawn } from "node:child_process";
import { readFile, rename, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { BenchmarkWorkerRequest, BenchmarkWorkerResult } from "../../../src/benchmark/types.ts";

const [requestPath, resultPath] = process.argv.slice(2) as [string, string];
const request = JSON.parse(await readFile(requestPath, "utf8")) as BenchmarkWorkerRequest;
const mode = request.turns[0] ?? "";
const turn = (index: number, output: string) => ({ index, output, chars: output.length, truncated: false });
const result: BenchmarkWorkerResult = {
  protocolVersion: 2, status: "completed", output: "fixture output",
  turns: [turn(0, "fixture output")], stopReason: "turns_complete",
  durationMs: 1, terminationConfirmed: true,
  runtime: { dshVersion: "0.2.1-test", roleboxVersion: "2.0.0" },
  activation: { roleId: request.roleId, provider: request.provider, model: request.model, promptDigest: "a".repeat(64) },
  usage: { inputTokens: 2, outputTokens: 3, costUsd: null, source: "host" },
};
const write = (value: unknown) => writeFile(resultPath, JSON.stringify(value));
async function writeEvidence(name: string, value: unknown): Promise<void> {
  const path = join(request.workspace, name);
  await writeFile(`${path}.tmp`, JSON.stringify(value));
  await rename(`${path}.tmp`, path);
}

switch (mode) {
  case "normal":
    process.stdout.write("This output is not the result protocol.\n");
    process.stderr.write("Private fixture log must not become a diagnostic.\n");
    await write(result);
    break;
  case "turns": {
    const outputs = request.turns.map((text, index) => turn(index, `turn ${index + 1}: ${text}`));
    await write({ ...result, turns: outputs, output: outputs.at(-1)!.output, stopReason: "turns_complete" });
    break;
  }
  case "stop-when": {
    const outputs = [turn(0, "first answer"), turn(1, "second answer")];
    await write({ ...result, turns: outputs, output: outputs.at(-1)!.output, stopReason: "stop_when" });
    break;
  }
  case "stop-when-second-turn": {
    const outputs = [turn(0, "first answer")];
    await write({ ...result, turns: outputs, output: outputs.at(-1)!.output, stopReason: "stop_when" });
    break;
  }
  case "turn-failed":
  case "task-failure": {
    const outputs = [turn(0, "partial output")];
    await write({ ...result, status: "task_failure", turns: outputs, output: outputs.at(-1)!.output, stopReason: "turn_failed" });
    break;
  }
  case "not-started":
    await write({ ...result, status: "infra_error", turns: [], output: "", stopReason: "not_started", diagnostic: "boot failed" });
    break;
  case "cancelled-turn":
    await write({ ...result, status: "cancelled", turns: [turn(0, "partial")], output: "partial", stopReason: "turn_failed" });
    break;
  case "interactions": {
    const interaction = request.interaction!;
    const counts = { answered: 1, aborted: 0, timedOut: 0, cancelled: 0, unmatched: 0, invalid: 0, infraError: 0 };
    const answers = interaction.responder === "script"
      ? [{ id: "confirm", selected: [], custom: process.env.BENCHMARK_TEST_ALLOWED ?? "yes" }]
      : [{ id: "confirm", selected: ["yes"] }];
    await write({
      ...result,
      interactions: {
        responder: interaction.responder,
        asks: [{
          sequence: 1, questionIds: ["confirm"],
          questions: [{ id: "confirm", header: null, question: "Overwrite?", multiSelect: false, options: ["yes"], truncated: false }],
          ruleIds: interaction.responder === "script" ? ["confirm"] : [],
          responder: interaction.responder,
          outcome: "answered",
          answers,
          durationMs: 1,
        }],
        droppedAsks: 0,
        counts,
      },
    });
    break;
  }
  case "observations": {
    await write({
      ...result,
      observations: {
        version: 1,
        turns: { count: 3, completed: 2 },
        tools: { total: 4, errors: 1, byName: { read: 3, edit: 1 } },
        team: { reported: true, teams: 1, members: 2, peerSessions: 1, events: 3, peerMessages: 1, turns: 2, deliveries: 0, errors: 0 },
        graphs: [{ id: "fixture-graph", phase: "complete", attempts: 1, loops: 0, nodes: [{ id: "produce", status: "settled", outcome: "done" }] }],
        loops: [{ phase: "complete", agent: "fixture", total: 2, current: 2, rounds: 2, failed: false }],
        memory: { available: true, total: 2, byScope: { role: 2 } },
        functions: { active: ["checkpoint"], sessions: 1, states: { checkpoint: { phase: "active", turn: 1, evidence: ["CHECKPOINT_ACTIVE"], tools: ["read"] } } },
        hooks: { "record-tool": { roleId: "fixture", events: ["tool.execute.after"], invocations: 1, failures: 0 } },
        subagents: { sessions: 1, graphNodes: 1, teamMembers: 1 },
        skills: { loaded: ["fixture-note"] },
        references: { loaded: ["guide"] },
      },
    });
    break;
  }
  case "bad-observations": {
    await write({
      ...result,
      observations: {
        version: 1,
        turns: { count: 1, completed: 1 },
        tools: { total: 0, errors: 0, byName: JSON.parse('{"constructor":1}') },
        team: { reported: false, teams: 0, members: 0, peerSessions: 0, events: 0, peerMessages: 0, turns: 0, deliveries: 0, errors: 0 },
        graphs: [], loops: [], memory: { available: false, total: 0, byScope: {} },
        functions: { active: [], sessions: 0, states: {} }, hooks: {},
        subagents: { sessions: 0, graphNodes: 0, teamMembers: 0 },
        skills: { loaded: [] }, references: { loaded: [] },
      },
    });
    break;
  }
  case "environment": {
    const isolatedNames = ["HOME", "DSH_HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME", "ROLEBOX_DATA_DIR", "ROLEBOX_CONFIG_DIR", "TMPDIR", "TEMP", "TMP"];
    const output = JSON.stringify({
      allowed: process.env.BENCHMARK_TEST_ALLOWED === "synthetic-test-value",
      unexpected: process.env.BENCHMARK_TEST_UNLISTED !== undefined,
      injectedOptions: process.env.NODE_OPTIONS !== undefined,
      homeIsOverridden: process.env.HOME !== "ignored-home-override",
      stateIsOverridden: process.env.XDG_STATE_HOME !== "untrusted-state-override",
      hotReload: process.env.ROLEBOX_HOT_RELOAD,
      recovery: process.env.ROLEBOX_ENGINE_RECOVERY,
      directories: Object.fromEntries(isolatedNames.map(name => [name, process.env[name]])),
      root: dirname(requestPath), requestMode: (await stat(requestPath)).mode & 0o777,
      rootMode: (await stat(dirname(requestPath))).mode & 0o777,
    });
    await write({ ...result, output, turns: [turn(0, output)] });
    break;
  }
  case "malformed": await write({ ...result, usage: { inputTokens: -1 } }); break;
  case "wrong-version": await write({ ...result, protocolVersion: 1 }); break;
  case "missing-turns": await write({ ...result, turns: undefined }); break;
  case "empty-turns": await write({ ...result, turns: [], output: "" }); break;
  case "output-mismatch": await write({ ...result, output: "different output" }); break;
  case "turn-gap": await write({ ...result, turns: [{ ...result.turns[0]!, index: 1 }] }); break;
  case "turn-chars": await write({ ...result, turns: [{ ...result.turns[0]!, chars: 3 }] }); break;
  case "turn-oversized": await write({ ...result, turns: [turn(0, "x".repeat(1_048_577))], output: "x".repeat(1_048_577) }); break;
  case "turn-budget": await write({
    ...result,
    turns: Array.from({ length: 8 }, (_, index) => turn(index, "x".repeat(1_048_576))),
    output: "x".repeat(1_048_576),
  }); break;
  case "too-many-turns": await write({
    ...result,
    turns: Array.from({ length: 21 }, (_, index) => turn(index, "x")),
    output: "x",
  }); break;
  case "bad-stop": await write({ ...result, stopReason: "turn_failed" }); break;
  case "noncompleted-turns-complete": await write({ ...result, status: "task_failure", stopReason: "turns_complete" }); break;
  case "wrong-activation": await write({ ...result, activation: { ...result.activation, model: "wrong-model" } }); break;
  case "missing-activation": await write({ ...result, activation: undefined }); break;
  case "malformed-json": await writeFile(resultPath, "{"); break;
  case "oversized": await write({ ...result, output: "x".repeat(9 * 1024 * 1024), turns: [turn(0, "x".repeat(9 * 1024 * 1024))] }); break;
  case "long-output": await write({ ...result, output: "x".repeat(4_194_305), turns: [turn(0, "x".repeat(4_194_305))] }); break;
  case "long-diagnostic": await write({ ...result, diagnostic: "x".repeat(65_537) }); break;
  case "long-runtime": await write({ ...result, runtime: { ...result.runtime, dshVersion: "x".repeat(129) } }); break;
  case "missing": break;
  case "nonzero": await write(result); process.exit(7); break;
  case "unconfirmed": await write({ ...result, terminationConfirmed: false }); break;
  case "bad-runtime": await write({ ...result, runtime: { dshVersion: 7, roleboxVersion: "2.0.0" } }); break;
  case "task-timeout": await write({ ...result, status: "task_timeout", stopReason: "turn_failed" }); break;
  case "leak-output": await write({ ...result, output: `answer ${process.env.BENCHMARK_TEST_ALLOWED}`, turns: [turn(0, `answer ${process.env.BENCHMARK_TEST_ALLOWED}`)] }); break;
  case "leak-turns": await write({ ...result, turns: [turn(0, `turn ${process.env.BENCHMARK_TEST_ALLOWED}`)], output: `turn ${process.env.BENCHMARK_TEST_ALLOWED}` }); break;
  case "leak-diagnostic": await write({ ...result, diagnostic: `provider rejected ${process.env.BENCHMARK_TEST_ALLOWED}` }); break;
  case "leak-runtime": await write({ ...result, runtime: { ...result.runtime, dshVersion: process.env.BENCHMARK_TEST_ALLOWED } }); break;
  case "hang":
  case "cancel": {
    process.on("SIGTERM", () => {});
    await writeEvidence("started.json", { pid: process.pid, root: dirname(requestPath) });
    setInterval(() => {}, 1_000);
    break;
  }
  case "descendant": {
    const child = spawn(process.execPath, [fileURLToPath(new URL("./process-descendant.ts", import.meta.url))], { stdio: "ignore" });
    await writeEvidence("descendant.json", { pid: child.pid });
    await write(result);
    process.exit(0);
  }
  case "draining-descendant": {
    const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 50)"], { stdio: "ignore" });
    await writeEvidence("descendant.json", { pid: child.pid });
    await write(result);
    process.exit(0);
  }
  default: process.exit(3);
}
