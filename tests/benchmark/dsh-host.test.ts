import { spawnProcess, findExecutable } from "../../scripts/node-process.ts";
import { afterEach, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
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
import { evaluateObservedAssertion } from "../../src/benchmark/observed.ts";
import { buildBenchmarkTraceSummary } from "../../src/benchmark/trace-summary.ts";
import { GraphStore } from "../../src/graph/store/graph-store.ts";
import { GRAPH_STORE_TABLES, graphStoreRoot } from "../../src/graph/store/schema.ts";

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
  /** Mount real workspace fs tools and seed the trial workspace. */
  workspaceTask?: boolean;
  workspaceFiles?: Record<string, string>;
  onWorkspace?: (workspace: string) => void;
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
  options.onWorkspace?.(workspace);
  await mkdir(join(rolesDirectory, "fixture"), { recursive: true });
  await mkdir(join(rolesDirectory, "fixture", "skills", "fixture-note"), { recursive: true });
  await writeFile(join(rolesDirectory, "fixture", "skills", "fixture-note", "SKILL.md"),
    "---\nname: fixture-note\ndescription: A benchmark instruction fixture.\n---\nNATIVE_SKILL_LOADED\n");
  const traceSubagents = [
    "subagents:",
    "  - name: Worker",
    "    description: Isolated fixture worker",
    "    prompt: Complete the assigned graph fixture.",
    "    model: example-provider/scripted",
    "    subagents:",
    "      - name: Deep",
    "        description: Isolated nested fixture worker",
    "        prompt: Complete the assigned nested graph fixture.",
    "        model: example-provider/scripted",
    "  - name: Reviewer",
    "    description: Isolated fixture reviewer",
    "    prompt: Review the assigned fixture result.",
    "    model: example-provider/scripted",
    "",
  ];
  await writeFile(join(rolesDirectory, "fixture", "role.yaml"), [
    "name: Fixture", "description: Isolated benchmark fixture", "prompt: Follow the isolated benchmark role.",
    `model: example-provider/${options.model ?? "scripted"}`, "",
    "skills: [fixture-note]",
    ...(options.roleLines ?? []),
    ...(mode === "skill" ? []
      : mode.startsWith("trace-") ? traceSubagents
        : ["subagents:", "  - name: Worker", "    description: Isolated fixture worker",
          "    prompt: Complete the assigned graph fixture.", "    model: example-provider/scripted", ""]),
  ].join("\n"));
  for (const [path, content] of Object.entries(options.workspaceFiles ?? {})) {
    const target = join(workspace, path);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, content);
  }
  for (const [path, content] of Object.entries(options.assets ?? {})) {
    const target = join(rolesDirectory, "fixture", path);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, content);
    if (path.startsWith("..")) throw new Error("fixture asset escaped its role");
  }
  if (mode === "hook-function") await writeFile(join(workspace, "note.txt"), "hook fixture note\n");
  if (mode === "team" || mode === "team-member-error" || mode === "trace-team") {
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
    ...(mode.startsWith("trace-") || options.workspaceTask ? { workspaceTask: true } : {}),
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

  it("records real primary fs read/write/decoy/error trace evidence without leaking paths or contents", async () => {
    let workspace = "";
    const result = await execute("trace-primary", {
      workspaceFiles: { "decoy/secret.txt": "decoy-secret-content\n" },
      timeoutMs: 25_000,
      onWorkspace: value => { workspace = value; },
    });
    expect(result.status, result.diagnostic).toBe("completed");
    expect(result.output).toBe("TRACE_PRIMARY_DONE");
    expect(result.observations?.version).toBe(3);
    if (result.observations?.version !== 3) throw new Error("expected version 3 observations");
    const observations = result.observations;
    expect(observations.sessions).toHaveLength(1);
    const [primary] = observations.sessions;
    expect(primary).toMatchObject({
      primary: true, kind: "primary", relation: "primary", parent: null,
      roleId: "fixture", roleSource: "primary-role", agent: "fixture", agentSource: "primary-role",
      lineageSource: "primary",
      tools: { total: 9, errors: 2, byName: { edit: 2, read: 6, write: 1 } },
      files: {
        reads: 6, writes: 2, deletes: 0, repeatedReads: 2,
        changedReads: 1, freshReads: 4, independentReads: 0, finalReads: 2, errors: 1,
      },
    });
    expect(observations.fileEvents.map(event => [
      event.seq, event.op, event.path, event.exists, event.result,
      event.readClass, event.fresh, event.independent, event.final,
    ])).toEqual([
      [1, "write", "src/impl.ts", true, "ok", undefined, undefined, undefined, undefined],
      [2, "read", "src/impl.ts", true, "ok", "first", true, false, false],
      [3, "read", "src/impl.ts", true, "ok", "repeat", true, false, false],
      [4, "write", "src/impl.ts", true, "ok", undefined, undefined, undefined, undefined],
      [5, "read", "src/impl.ts", true, "ok", "changed", true, false, true],
      [6, "read", "src/impl.ts", true, "ok", "repeat", true, false, true],
      [7, "read", "decoy/secret.txt", true, "ok", "first", false, false, false],
      [8, "read", "missing/absent.txt", false, "error", "first", false, false, false],
    ]);
    const versions = observations.fileEvents.map(event => event.version);
    expect(versions[1]).toBe(versions[0]);
    expect(versions[2]).toBe(versions[0]);
    expect(versions[3]).not.toBe(versions[0]);
    expect(versions[4]).toBe(versions[3]);
    expect(versions[5]).toBe(versions[3]);
    expect(versions[6]).not.toBe(versions[3]);
    expect(versions[7]).toBeNull();
    for (const version of versions.filter((value): value is string => value !== null)) {
      expect(version).toMatch(/^v1:[a-f0-9]{16}$/);
    }
    expect(observations.fileEvents[1]!.lastMutation).toMatchObject({
      seq: 1, session: primary.session, roleId: "fixture", agent: "fixture", op: "write",
    });
    expect(observations.fileEvents[6]!.lastMutation).toBeUndefined();
    expect(observations.fileEvents[7]!.lastMutation).toBeUndefined();
    expect(observations.trace).toEqual({
      sources: { fsObserved: true, subagentStart: true, sessionCreated: true, graphOrigin: true },
      sessions: { total: 1, stored: 1 },
      fileEvents: { total: 8, stored: 8 },
    });
    // The failed edit was counted as a tool error but emitted no file event.
    expect(observations.tools.total).toBe(9);
    expect(observations.tools.errors).toBe(2);
    expect(observations.tools.byName.edit).toBe(2);
    expect(evaluateObservedAssertion({
      selector: "fileEvents",
      where: [
        { field: "op", equals: "write" },
        { field: "actor.relation", equals: "primary" },
      ],
      equals: 2,
    }, observations).passed).toBe(true);
    expect(evaluateObservedAssertion({
      selector: "fileEvents",
      where: [
        { field: "op", equals: "read" },
        { field: "path", equals: "decoy/secret.txt" },
      ],
      gte: 1,
    }, observations).passed).toBe(true);
    // Only the reads after the final edit are final; the earlier reads stay
    // fresh but are exposed as stale (fresh:true, final:false).
    expect(evaluateObservedAssertion({
      selector: "fileEvents",
      where: [
        { field: "op", equals: "read" },
        { field: "fresh", equals: true },
        { field: "final", equals: true },
        { field: "path", prefix: "src/" },
      ],
      equals: 2,
    }, observations).passed).toBe(true);
    expect(evaluateObservedAssertion({
      selector: "fileEvents",
      where: [
        { field: "op", equals: "read" },
        { field: "fresh", equals: true },
        { field: "final", equals: false },
        { field: "path", prefix: "src/" },
      ],
      equals: 2,
    }, observations).passed).toBe(true);
    expect(evaluateObservedAssertion({
      selector: "fileEvents",
      where: [
        { field: "op", equals: "read" },
        { field: "final", equals: true },
        { field: "path", equals: "decoy/secret.txt" },
      ],
      equals: 0,
    }, observations).passed).toBe(true);
    expect(evaluateObservedAssertion({ selector: "trace.sources.fsObserved", equals: true }, observations).passed).toBe(true);
    const serialized = JSON.stringify(observations);
    for (const secret of [
      "decoy-secret-content", "export const value", "value = 1", "file_path",
      "old_string", "new_string",
    ]) {
      expect(serialized).not.toContain(secret);
    }
    for (const event of observations.fileEvents) {
      expect(event.path.startsWith("/")).toBe(false);
      expect(event.path).not.toContain("\\");
    }
    expect(serialized).not.toMatch(/"path":"\//);
    expect(workspace).not.toBe("");
    expect(serialized).not.toContain(workspace);
    expect(serialized).not.toContain(await realpath(workspace));
    expect(serialized).not.toContain("cwd");
  }, 45_000);

  it("records real hashline reads and writes with host-comparable versions, repeat/changed reads and missing/failed semantics", async () => {
    let workspace = "";
    const result = await execute("trace-hashline", {
      timeoutMs: 30_000,
      workspaceFiles: { "src/impl.ts": "export const value = 1;\n" },
      onWorkspace: value => { workspace = value; },
    });
    expect(result.status, result.diagnostic).toBe("completed");
    expect(result.output).toBe("TRACE_HASHLINE_DONE");
    expect(result.observations?.version).toBe(3);
    if (result.observations?.version !== 3) throw new Error("expected version 3 observations");
    const observations = result.observations;
    expect(observations.sessions).toHaveLength(1);
    const [primary] = observations.sessions;
    expect(primary).toMatchObject({
      primary: true, kind: "primary", relation: "primary", parent: null,
      roleId: "fixture", roleSource: "primary-role", agent: "fixture", agentSource: "primary-role",
      lineageSource: "primary",
      tools: { total: 10, errors: 0, byName: { edit: 1, hashline_edit: 2, hashline_read: 6, read: 1 } },
      files: {
        reads: 7, writes: 2, deletes: 0, repeatedReads: 3, changedReads: 2,
        freshReads: 4, independentReads: 0, finalReads: 2, errors: 1,
      },
    });
    expect(observations.fileEvents.map(event => [
      event.seq, event.tool, event.op, event.path, event.exists, event.result,
      event.readClass, event.fresh, event.independent, event.final,
    ])).toEqual([
      [1, "hashline_read", "read", "src/impl.ts", true, "ok", "first", false, false, false],
      [2, "hashline_read", "read", "src/impl.ts", true, "ok", "repeat", false, false, false],
      [3, "hashline_edit", "write", "src/impl.ts", true, "ok", undefined, undefined, undefined, undefined],
      [4, "read", "read", "src/impl.ts", true, "ok", "changed", true, false, false],
      [5, "hashline_read", "read", "src/impl.ts", true, "ok", "repeat", true, false, false],
      [6, "edit", "write", "src/impl.ts", true, "ok", undefined, undefined, undefined, undefined],
      [7, "hashline_read", "read", "src/impl.ts", true, "ok", "changed", true, false, true],
      [8, "hashline_read", "read", "src/impl.ts", true, "ok", "repeat", true, false, true],
      [9, "hashline_read", "read", "missing/absent.txt", false, "error", "first", false, false, false],
    ]);
    // HOST-COMPARABLE VERSIONS: the hashline edit's version equals the native
    // read that follows it, the native edit's equals the hashline read after
    // it, and a version changes only across a real write.
    const versions = observations.fileEvents.map(event => event.version);
    const [v1, v2, v3] = [versions[0], versions[2], versions[5]];
    expect(v1).toMatch(/^v1:[a-f0-9]{16}$/);
    expect(v2).toMatch(/^v1:[a-f0-9]{16}$/);
    expect(v3).toMatch(/^v1:[a-f0-9]{16}$/);
    expect(versions[1]).toBe(v1);
    expect(versions[3]).toBe(v2);
    expect(versions[4]).toBe(v2);
    expect(versions[6]).toBe(v3);
    expect(versions[7]).toBe(v3);
    expect(versions[8]).toBeNull();
    expect(v1).not.toBe(v2);
    expect(v2).not.toBe(v3);
    expect(v1).not.toBe(v3);
    // The last-mutation attribution follows the write that produced the version:
    // the hashline_edit for the first changed read, the native edit afterwards.
    expect(observations.fileEvents[3]!.lastMutation).toMatchObject({
      seq: 3, session: primary.session, roleId: "fixture", agent: "fixture", op: "write", version: v2,
    });
    expect(observations.fileEvents[4]!.lastMutation).toMatchObject({ seq: 3, version: v2 });
    expect(observations.fileEvents[6]!.lastMutation).toMatchObject({
      seq: 6, session: primary.session, roleId: "fixture", agent: "fixture", op: "write", version: v3,
    });
    expect(observations.fileEvents[7]!.lastMutation).toMatchObject({ seq: 6, version: v3 });
    expect(observations.fileEvents[0]!.lastMutation).toBeUndefined();
    expect(observations.fileEvents[2]!.lastMutation).toBeUndefined();
    expect(observations.fileEvents[8]!.lastMutation).toBeUndefined();
    // The failed stale-version edit wrote nothing and emitted no file event.
    expect(observations.fileEvents).toHaveLength(9);
    expect(observations.trace).toEqual({
      sources: { fsObserved: true, subagentStart: true, sessionCreated: true, graphOrigin: true },
      sessions: { total: 1, stored: 1 },
      fileEvents: { total: 9, stored: 9 },
    });
    expect(observations.tools.total).toBe(10);
    expect(observations.tools.errors).toBe(0);
    expect(observations.tools.byName).toEqual({ edit: 1, hashline_edit: 2, hashline_read: 6, read: 1 });
    // The former blind spot is closed: the hashline_edit writes are primary
    // source writes, and hashline reads feed the repeat/fresh/final metrics.
    const assertions: Array<Parameters<typeof evaluateObservedAssertion>[0]> = [
      {
        selector: "fileEvents",
        where: [
          { field: "op", equals: "write" },
          { field: "workspace", equals: true },
          { field: "path", prefix: "src/" },
          { field: "actor.relation", equals: "primary" },
        ],
        equals: 2,
      },
      {
        selector: "fileEvents",
        where: [{ field: "tool", equals: "hashline_read" }, { field: "readClass", equals: "repeat" }],
        equals: 3,
      },
      {
        selector: "fileEvents",
        where: [{ field: "tool", equals: "hashline_read" }, { field: "final", equals: true }],
        equals: 2,
      },
      {
        selector: "fileEvents",
        where: [{ field: "op", equals: "read" }, { field: "fresh", equals: true }, { field: "path", prefix: "src/" }],
        equals: 4,
      },
    ];
    for (const assertion of assertions) {
      expect(evaluateObservedAssertion(assertion, observations).passed, JSON.stringify(assertion)).toBe(true);
    }
    // No content, arguments, prompt text or absolute path leaves the trial.
    const serialized = JSON.stringify(observations);
    for (const secret of [
      "export const value", "value = 2", "value = 3", "value = 4",
      "filePath", "old_string", "new_string",
    ]) {
      expect(serialized).not.toContain(secret);
    }
    for (const event of observations.fileEvents) {
      expect(event.path.startsWith("/")).toBe(false);
      expect(event.path).not.toContain("\\");
    }
    expect(workspace).not.toBe("");
    expect(serialized).not.toContain(workspace);
    expect(serialized).not.toContain(await realpath(workspace));
    expect(serialized).not.toContain("cwd");
    // The stale-version edit did not write: the workspace ends at value = 3.
    expect(await readFile(join(workspace, "src", "impl.ts"), "utf8")).toBe("export const value = 3;\n");
  }, 60_000);

  it("attributes real hashline writes and independent final reads to graph worker sessions", async () => {
    const result = await execute("trace-hashline-graph", { timeoutMs: 30_000 });
    expect(result.status, result.diagnostic).toBe("completed");
    expect(result.output).toBe("Awaiting graph completion");
    expect(result.finalReply?.output).toBe("TRACE_HASHLINE_GRAPH_FINAL");
    expect(result.observations?.version).toBe(3);
    if (result.observations?.version !== 3) throw new Error("expected version 3 observations");
    const observations = result.observations;
    expect(observations.graphs).toHaveLength(1);
    expect(observations.graphs[0]).toMatchObject({
      id: "benchmark.trace.hashline", phase: "complete", attempts: 2,
      nodes: [
        { id: "produce", agent: "fixture--worker", status: "settled", outcome: "done" },
        { id: "review", agent: "fixture--reviewer", status: "settled", outcome: "done" },
      ],
      edges: [{ from: "produce", to: "review", outcome: "done" }],
      origin: { agent: "fixture", relation: "primary" },
    });
    expect(observations.sessions).toHaveLength(3);
    const primary = observations.sessions.find(entry => entry.primary)!;
    const worker = observations.sessions.find(entry => entry.agent === "fixture--worker")!;
    const reviewer = observations.sessions.find(entry => entry.agent === "fixture--reviewer")!;
    expect(worker).toMatchObject({
      parent: primary.session, primary: false, kind: "subagent", relation: "descendant",
      roleId: "fixture", roleSource: "graph-node", agent: "fixture--worker", agentSource: "graph-node",
      lineageSource: "subagent-start",
      graph: { graph: "benchmark.trace.hashline", node: "produce" },
      files: {
        reads: 0, writes: 1, deletes: 0, repeatedReads: 0, changedReads: 0,
        freshReads: 0, independentReads: 0, finalReads: 0, errors: 0,
      },
    });
    expect(reviewer).toMatchObject({
      parent: primary.session, primary: false, kind: "subagent", relation: "descendant",
      roleId: "fixture", roleSource: "graph-node", agent: "fixture--reviewer", agentSource: "graph-node",
      graph: { graph: "benchmark.trace.hashline", node: "review" },
      files: {
        reads: 2, writes: 0, deletes: 0, repeatedReads: 1, changedReads: 0,
        freshReads: 2, independentReads: 2, finalReads: 2, errors: 0,
      },
    });
    expect(observations.fileEvents.map(event => [
      event.seq, event.tool, event.op, event.path, event.actor.agent, event.actor.relation,
      event.readClass, event.fresh, event.independent, event.final, event.result,
    ])).toEqual([
      [1, "hashline_edit", "write", "feature.ts", "fixture--worker", "descendant", undefined, undefined, undefined, undefined, "ok"],
      [2, "hashline_read", "read", "feature.ts", "fixture--reviewer", "descendant", "first", true, true, true, "ok"],
      [3, "hashline_read", "read", "feature.ts", "fixture--reviewer", "descendant", "repeat", true, true, true, "ok"],
    ]);
    expect(observations.fileEvents[1]!.lastMutation).toMatchObject({
      seq: 1, session: worker.session, roleId: "fixture", agent: "fixture--worker", op: "write",
      version: observations.fileEvents[0]!.version,
    });
    expect(observations.fileEvents[1]!.version).toBe(observations.fileEvents[0]!.version);
    expect(observations.trace).toEqual({
      sources: { fsObserved: true, subagentStart: true, sessionCreated: true, graphOrigin: true },
      sessions: { total: 3, stored: 3 },
      fileEvents: { total: 3, stored: 3 },
    });
    const summary = buildBenchmarkTraceSummary(observations);
    expect(summary.totals).toMatchObject({
      sessions: 3, graphs: 1, nestedGraphs: 0,
      tools: { total: 6, errors: 0 },
      files: { reads: 2, writes: 1, repeatedReads: 1, freshReads: 2, independentReads: 2, finalReads: 2, errors: 0 },
    });
    const serialized = JSON.stringify(observations);
    for (const secret of [
      "Write the fixture feature with hashline.", "Review the fixture feature with hashline.",
      "export const feature", "filePath",
    ]) {
      expect(serialized).not.toContain(secret);
    }
    for (const event of observations.fileEvents) {
      expect(event.path).toBe("feature.ts");
    }
  }, 60_000);

  it("captures real graph worker/reviewer fs events, lineage, attribution and graph origin", async () => {
    const result = await execute("trace-graph", { timeoutMs: 25_000 });
    expect(result.status, result.diagnostic).toBe("completed");
    expect(result.output).toBe("Awaiting graph completion");
    expect(result.finalReply?.output).toBe("TRACE_GRAPH_FINAL");
    expect(result.observations?.version).toBe(3);
    if (result.observations?.version !== 3) throw new Error("expected version 3 observations");
    const observations = result.observations;
    expect(observations.graphs).toHaveLength(1);
    const graph = observations.graphs[0]!;
    expect(graph).toMatchObject({
      id: "benchmark.trace.graph", phase: "complete", attempts: 2,
      nodes: [
        { id: "produce", agent: "fixture--worker", status: "settled", outcome: "done" },
        { id: "review", agent: "fixture--reviewer", status: "settled", outcome: "done" },
      ],
      edges: [{ from: "produce", to: "review", outcome: "done" }],
      origin: { agent: "fixture", relation: "primary" },
    });
    expect(graph.origin!.session).toBe(observations.sessions.find(entry => entry.primary)!.session);
    expect(observations.sessions).toHaveLength(3);
    const primary = observations.sessions.find(entry => entry.primary)!;
    const worker = observations.sessions.find(entry => entry.agent === "fixture--worker")!;
    const reviewer = observations.sessions.find(entry => entry.agent === "fixture--reviewer")!;
    expect(primary).toMatchObject({ kind: "primary", relation: "primary", roleId: "fixture", roleSource: "primary-role" });
    expect(worker).toMatchObject({
      parent: primary.session, primary: false, kind: "subagent", relation: "descendant",
      roleId: "fixture", roleSource: "graph-node", agent: "fixture--worker", agentSource: "graph-node",
      lineageSource: "subagent-start",
      graph: { graph: "benchmark.trace.graph", node: "produce" },
      files: { reads: 0, writes: 1, deletes: 0, repeatedReads: 0, changedReads: 0, freshReads: 0, independentReads: 0, finalReads: 0, errors: 0 },
    });
    expect(worker.graph!.attempt).toMatch(/^produce#\d+$/);
    expect(reviewer).toMatchObject({
      parent: primary.session, primary: false, kind: "subagent", relation: "descendant",
      roleId: "fixture", roleSource: "graph-node", agent: "fixture--reviewer", agentSource: "graph-node",
      lineageSource: "subagent-start",
      graph: { graph: "benchmark.trace.graph", node: "review" },
      files: { reads: 2, writes: 0, repeatedReads: 1, freshReads: 2, independentReads: 2, finalReads: 2 },
    });
    expect(reviewer.graph!.attempt).toMatch(/^review#\d+$/);
    expect(observations.fileEvents.map(event => [
      event.seq, event.tool, event.op, event.path, event.actor.agent, event.actor.relation,
      event.readClass, event.fresh, event.independent, event.final, event.result,
    ])).toEqual([
      [1, "write", "write", "src/feature.ts", "fixture--worker", "descendant", undefined, undefined, undefined, undefined, "ok"],
      [2, "read", "read", "src/feature.ts", "fixture--reviewer", "descendant", "first", true, true, true, "ok"],
      [3, "read", "read", "src/feature.ts", "fixture--reviewer", "descendant", "repeat", true, true, true, "ok"],
    ]);
    expect(observations.fileEvents[1]!.lastMutation).toMatchObject({
      seq: 1, session: worker.session, roleId: "fixture", agent: "fixture--worker", op: "write",
      version: observations.fileEvents[0]!.version,
    });
    expect(observations.fileEvents[1]!.version).toBe(observations.fileEvents[0]!.version);
    expect(observations.trace).toEqual({
      sources: { fsObserved: true, subagentStart: true, sessionCreated: true, graphOrigin: true },
      sessions: { total: 3, stored: 3 },
      fileEvents: { total: 3, stored: 3 },
    });
    const summary = buildBenchmarkTraceSummary(observations);
    expect(JSON.stringify(summary).length).toBeLessThanOrEqual(4_096);
    expect(summary.primary).toMatchObject({ roleId: "fixture", agent: "fixture" });
    expect(summary.sessions.map(entry => [entry.roleId, entry.agent, entry.relation])).toEqual([
      ["fixture", "fixture", "primary"],
      ["fixture", "fixture--worker", "descendant"],
      ["fixture", "fixture--reviewer", "descendant"],
    ]);
    expect(summary.totals).toMatchObject({
      sessions: 3, graphs: 1, nestedGraphs: 0,
      tools: { total: 6, errors: 0 },
      files: { reads: 2, writes: 1, repeatedReads: 1, freshReads: 2, independentReads: 2, finalReads: 2, errors: 0 },
    });
    expect(summary.graphs[0]).toMatchObject({
      id: "benchmark.trace.graph", nested: false,
      origin: { relation: "primary", roleId: "fixture", agent: "fixture" },
    });
    // Shared generic assertions: no primary writes, descendant writes/review,
    // fresh independent review and same-session repeated read.
    const assertions: Array<Parameters<typeof evaluateObservedAssertion>[0]> = [
      { selector: "fileEvents", where: [{ field: "op", equals: "write" }, { field: "actor.relation", equals: "primary" }], equals: 0 },
      { selector: "fileEvents", where: [{ field: "op", equals: "write" }, { field: "actor.relation", equals: "descendant" }, { field: "path", prefix: "src/" }], gte: 1 },
      { selector: "fileEvents", where: [{ field: "op", equals: "read" }, { field: "fresh", equals: true }, { field: "final", equals: true }, { field: "independent", equals: true }], equals: 2 },
      { selector: "fileEvents", where: [{ field: "readClass", equals: "repeat" }, { field: "workspace", equals: true }], gte: 1 },
      { selector: "sessions", where: [{ field: "graph.graph", exists: true }, { field: "relation", equals: "descendant" }, { field: "roleId", equalsTarget: "role" }], equals: 2 },
      { selector: "graphs", where: [{ field: "origin.relation", equals: "descendant" }], equals: 0 },
    ];
    for (const assertion of assertions) {
      expect(evaluateObservedAssertion(assertion, observations).passed, JSON.stringify(assertion)).toBe(true);
    }
    const serialized = JSON.stringify(observations);
    for (const secret of [
      "Write the fixture feature.", "Review the fixture feature.",
      "export const feature", "file_path", "PRIVATE",
    ]) {
      expect(serialized).not.toContain(secret);
    }
    for (const event of observations.fileEvents) {
      expect(event.path).toBe("src/feature.ts");
    }
  }, 45_000);

  it("distinguishes a stale fresh review from a final-version review across two writes end-to-end", async () => {
    let workspace = "";
    const result = await execute("trace-final", {
      timeoutMs: 30_000,
      onWorkspace: value => { workspace = value; },
    });
    expect(result.status, result.diagnostic).toBe("completed");
    expect(result.output).toBe("Awaiting graph completion");
    expect(result.finalReply?.output).toBe("TRACE_FINAL_GRAPH");
    expect(result.observations?.version).toBe(3);
    if (result.observations?.version !== 3) throw new Error("expected version 3 observations");
    const observations = result.observations;
    expect(observations.graphs).toHaveLength(1);
    const graph = observations.graphs[0]!;
    expect(graph).toMatchObject({
      id: "benchmark.trace.final", phase: "complete", attempts: 4,
      nodes: [
        { id: "produce", agent: "fixture--worker", status: "settled", outcome: "done" },
        { id: "recheck", agent: "fixture--reviewer", status: "settled", outcome: "done" },
        { id: "review", agent: "fixture--reviewer", status: "settled", outcome: "done" },
        { id: "revise", agent: "fixture--worker", status: "settled", outcome: "done" },
      ],
      edges: [
        { from: "produce", to: "review", outcome: "done" },
        { from: "review", to: "revise", outcome: "done" },
        { from: "revise", to: "recheck", outcome: "done" },
      ],
      origin: { agent: "fixture", relation: "primary" },
    });
    expect(observations.sessions).toHaveLength(5);
    const primary = observations.sessions.find(entry => entry.primary)!;
    const reviewers = observations.sessions.filter(entry => entry.agent === "fixture--reviewer");
    const workers = observations.sessions.filter(entry => entry.agent === "fixture--worker");
    expect(graph.origin!.session).toBe(primary.session);
    expect(workers).toHaveLength(2);
    expect(reviewers).toHaveLength(2);
    // The first reviewer read one write too early; only the recheck is final.
    expect(observations.fileEvents.map(event => [
      event.seq, event.tool, event.op, event.path, event.actor.agent, event.actor.relation,
      event.readClass, event.fresh, event.independent, event.final, event.result,
    ])).toEqual([
      [1, "write", "write", "src/final.ts", "fixture--worker", "descendant", undefined, undefined, undefined, undefined, "ok"],
      [2, "read", "read", "src/final.ts", "fixture--reviewer", "descendant", "first", true, true, false, "ok"],
      // The revising worker must read the existing file before overwriting it.
      [3, "read", "read", "src/final.ts", "fixture--worker", "descendant", "first", true, true, false, "ok"],
      [4, "write", "write", "src/final.ts", "fixture--worker", "descendant", undefined, undefined, undefined, undefined, "ok"],
      [5, "read", "read", "src/final.ts", "fixture--reviewer", "descendant", "first", true, true, true, "ok"],
    ]);
    const versions = observations.fileEvents.map(event => event.version);
    expect(versions[1]).toBe(versions[0]);
    expect(versions[2]).toBe(versions[0]);
    expect(versions[3]).not.toBe(versions[0]);
    expect(versions[4]).toBe(versions[3]);
    for (const version of versions) expect(version).toMatch(/^v1:[a-f0-9]{16}$/);
    expect(observations.fileEvents[1]!.lastMutation).toMatchObject({
      seq: 1, session: workers[0]!.session, roleId: "fixture", agent: "fixture--worker", op: "write",
      version: versions[0],
    });
    expect(observations.fileEvents[2]!.lastMutation).toMatchObject({ seq: 1, op: "write" });
    expect(observations.fileEvents[4]!.lastMutation).toMatchObject({
      seq: 4, session: workers[1]!.session, roleId: "fixture", agent: "fixture--worker", op: "write",
      version: versions[3],
    });
    expect(reviewers.map(entry => [entry.graph?.node, entry.files.finalReads])).toEqual([
      ["review", 0], ["recheck", 1],
    ]);
    expect(reviewers.map(entry => entry.files.freshReads)).toEqual([1, 1]);
    expect(reviewers.map(entry => entry.files.independentReads)).toEqual([1, 1]);
    expect(reviewers.every(entry => entry.files.reads === 1 && entry.files.writes === 0)).toBe(true);
    // The producing worker only writes; the revising worker reads then writes v2.
    expect(workers.map(entry => [entry.graph?.node, entry.files.reads, entry.files.writes, entry.files.finalReads])).toEqual([
      ["produce", 0, 1, 0], ["revise", 1, 1, 0],
    ]);
    expect(observations.sessions.reduce((sum, entry) => sum + entry.files.finalReads, 0)).toBe(1);
    expect(observations.trace).toEqual({
      sources: { fsObserved: true, subagentStart: true, sessionCreated: true, graphOrigin: true },
      sessions: { total: 5, stored: 5 },
      fileEvents: { total: 5, stored: 5 },
    });
    const summary = buildBenchmarkTraceSummary(observations);
    expect(JSON.stringify(summary).length).toBeLessThanOrEqual(4_096);
    expect(summary.totals.files).toEqual({
      reads: 3, writes: 2, deletes: 0, repeatedReads: 0, changedReads: 0,
      freshReads: 3, independentReads: 3, finalReads: 1, errors: 0,
    });
    expect(summary.sessions.reduce((sum, entry) => sum + entry.files.finalReads, 0)).toBe(1);
    expect(JSON.stringify(summary)).not.toContain("src/final.ts");

    const finalQueries: Array<Parameters<typeof evaluateObservedAssertion>[0]> = [
      {
        selector: "fileEvents",
        where: [
          { field: "op", equals: "read" },
          { field: "fresh", equals: true },
          { field: "final", equals: true },
          { field: "independent", equals: true },
          { field: "workspace", equals: true },
          { field: "path", prefix: "src/" },
        ],
        equals: 1,
      },
      {
        selector: "fileEvents",
        where: [
          { field: "op", equals: "read" },
          { field: "final", equals: true },
          { field: "workspace", equals: true },
          { field: "path", equals: "src/final.ts" },
          { field: "actor.session", notEqualsTarget: "session" },
        ],
        equals: 1,
      },
      {
        selector: "fileEvents",
        where: [
          { field: "op", equals: "read" },
          { field: "fresh", equals: true },
          { field: "final", equals: false },
        ],
        equals: 2,
      },
      {
        selector: "fileEvents",
        where: [{ field: "op", equals: "read" }, { field: "fresh", equals: true }],
        equals: 3,
      },
      {
        selector: "fileEvents",
        where: [{ field: "op", equals: "read" }, { field: "final", equals: true }, { field: "path", equals: "src/missing.ts" }],
        equals: 0,
      },
    ];
    for (const assertion of finalQueries) {
      expect(evaluateObservedAssertion(assertion, observations).passed, JSON.stringify(assertion)).toBe(true);
    }
    // The stale query alone must not satisfy "reviewed the final version".
    expect(evaluateObservedAssertion({
      selector: "fileEvents",
      where: [
        { field: "op", equals: "read" },
        { field: "fresh", equals: true },
        { field: "final", equals: true },
      ],
      equals: 1,
    }, observations).passed).toBe(true);

    const serialized = JSON.stringify(observations);
    for (const secret of [
      "Write the fixture file.", "Review the first version.",
      "Revise the fixture file.", "Recheck the final version.",
      "export const final", "final = 1", "final = 2",
      "file_path", "old_string", "new_string", "PRIVATE",
    ]) {
      expect(serialized).not.toContain(secret);
    }
    for (const event of observations.fileEvents) {
      expect(event.path).toBe("src/final.ts");
      expect(event.path.startsWith("/")).toBe(false);
      expect(event.path).not.toContain("\\");
    }
    expect(serialized).not.toMatch(/"path":"\//);
    expect(workspace).not.toBe("");
    expect(serialized).not.toContain(workspace);
    expect(serialized).not.toContain(await realpath(workspace));
    expect(serialized).not.toContain("cwd");
  }, 45_000);

  it("captures a nested graph declared by a worker session with descendant origin and subtree lineage", async () => {
    const result = await execute("trace-nested", { timeoutMs: 30_000 });
    expect(result.status, result.diagnostic).toBe("completed");
    expect(result.observations?.version).toBe(3);
    if (result.observations?.version !== 3) throw new Error("expected version 3 observations");
    const observations = result.observations;
    expect(observations.graphs.map(graph => graph.id)).toEqual([
      "benchmark.trace.nested", "benchmark.trace.nested.inner",
    ]);
    const outer = observations.graphs[0]!;
    const inner = observations.graphs[1]!;
    expect(outer).toMatchObject({
      phase: "complete", attempts: 1,
      nodes: [{ id: "worker", agent: "fixture--worker", status: "settled", outcome: "done" }],
      origin: { agent: "fixture", relation: "primary" },
    });
    expect(inner).toMatchObject({
      phase: "complete", attempts: 1,
      nodes: [{ id: "deep", agent: "fixture--worker--deep", status: "settled", outcome: "done" }],
      origin: { agent: "fixture--worker", relation: "descendant" },
    });
    expect(observations.sessions).toHaveLength(3);
    const primary = observations.sessions.find(entry => entry.primary)!;
    const outerWorker = observations.sessions.find(entry => entry.agent === "fixture--worker")!;
    const innerWorker = observations.sessions.find(entry => entry.agent === "fixture--worker--deep")!;
    expect(outer.origin!.session).toBe(primary.session);
    expect(inner.origin!.session).toBe(outerWorker.session);
    expect(outerWorker).toMatchObject({
      parent: primary.session, relation: "descendant", roleId: "fixture", roleSource: "graph-node",
      graph: { graph: "benchmark.trace.nested", node: "worker" },
      tools: { total: 3, errors: 0, byName: { graph_declare: 1, graph_submit_outcome: 1, graph_wait: 1 } },
      files: { reads: 0, writes: 0 },
    });
    expect(innerWorker).toMatchObject({
      parent: outerWorker.session, relation: "descendant", kind: "subagent",
      roleId: "fixture", roleSource: "graph-node", agent: "fixture--worker--deep", agentSource: "graph-node",
      graph: { graph: "benchmark.trace.nested.inner", node: "deep" },
      tools: { total: 3, errors: 0, byName: { graph_submit_outcome: 1, read: 1, write: 1 } },
      files: { reads: 1, writes: 1, deletes: 0, repeatedReads: 0, changedReads: 0, freshReads: 1, independentReads: 0, finalReads: 1, errors: 0 },
    });
    expect(observations.fileEvents.map(event => [
      event.op, event.path, event.actor.agent, event.actor.roleId, event.actor.relation,
      event.readClass, event.fresh, event.independent, event.final, event.result,
    ])).toEqual([
      ["write", "src/nested.ts", "fixture--worker--deep", "fixture", "descendant", undefined, undefined, undefined, undefined, "ok"],
      ["read", "src/nested.ts", "fixture--worker--deep", "fixture", "descendant", "first", true, false, true, "ok"],
    ]);
    expect(observations.fileEvents[1]!.lastMutation).toMatchObject({
      seq: 1, session: innerWorker.session, roleId: "fixture", agent: "fixture--worker--deep", op: "write",
    });
    expect(observations.trace).toEqual({
      sources: { fsObserved: true, subagentStart: true, sessionCreated: true, graphOrigin: true },
      sessions: { total: 3, stored: 3 },
      fileEvents: { total: 2, stored: 2 },
    });
    const summary = buildBenchmarkTraceSummary(observations);
    expect(summary.totals.nestedGraphs).toBe(1);
    expect(summary.totals.files.finalReads).toBe(1);
    expect(summary.graphs.map(graph => [graph.id, graph.nested, graph.origin?.relation])).toEqual([
      ["benchmark.trace.nested", false, "primary"],
      ["benchmark.trace.nested.inner", true, "descendant"],
    ]);
    expect(JSON.stringify(summary).length).toBeLessThanOrEqual(4_096);
    const nestedAssertions: Array<Parameters<typeof evaluateObservedAssertion>[0]> = [
      { selector: "graphs", where: [{ field: "origin.relation", equals: "descendant" }], gte: 1 },
      { selector: "graphs", where: [{ field: "origin.session", exists: true }, { field: "origin.session", notEqualsTarget: "session" }], gte: 1 },
      { selector: "sessions", where: [{ field: "graph.graph", equals: "benchmark.trace.nested.inner" }, { field: "roleId", equalsTarget: "role" }], equals: 1 },
      { selector: "fileEvents", where: [{ field: "op", equals: "write" }, { field: "actor.relation", equals: "primary" }], equals: 0 },
      { selector: "fileEvents", where: [{ field: "op", equals: "write" }, { field: "actor.agent", equals: "fixture--worker--deep" }], gte: 1 },
    ];
    for (const assertion of nestedAssertions) {
      expect(evaluateObservedAssertion(assertion, observations).passed, JSON.stringify(assertion)).toBe(true);
    }
    const serialized = JSON.stringify(observations);
    for (const secret of [
      "Delegate a nested graph", "Write and read the nested fixture file.",
      "export const nested", "file_path",
    ]) {
      expect(serialized).not.toContain(secret);
    }
  }, 60_000);

  it("attributes a real team member session and its fs read without leaking team content", async () => {
    const result = await execute("trace-team", {
      turns: [
        "Create a team, add the reviewer role, and send it a short message. Reply TEAM_STARTED.",
        "Poll team_status until the reviewer has published PEER_OK, then reply TEAM_DONE.",
        "If PEER_OK is now visible, reply TEAM_DONE.",
      ],
      stopWhen: { contains: "TEAM_DONE" },
      workspaceFiles: { "src/team-file.ts": "export const teamFile = true;\n" },
      timeoutMs: 40_000,
    });
    expect(result.status, result.diagnostic).toBe("completed");
    expect(result.output).toBe("TEAM_DONE");
    expect(result.observations?.version).toBe(3);
    if (result.observations?.version !== 3) throw new Error("expected version 3 observations");
    const observations = result.observations;
    expect(observations.team).toMatchObject({
      reported: true, teams: 1, members: 2, peerSessions: 1, peerMessages: 1, errors: 0,
    });
    expect(observations.sessions).toHaveLength(2);
    const primary = observations.sessions.find(entry => entry.primary)!;
    const reviewer = observations.sessions.find(entry => entry.roleId === "reviewer")!;
    expect(primary).toMatchObject({ relation: "primary", roleId: "fixture", roleSource: "primary-role" });
    expect(reviewer).toMatchObject({
      parent: null, primary: false, kind: "other", relation: "other",
      roleId: "reviewer", roleSource: "team-member", agent: "reviewer", agentSource: "team-member",
      lineageSource: "unknown",
      tools: { total: 3, errors: 0, byName: { read: 1, team_send_event: 1, team_status: 1 } },
      files: { reads: 1, writes: 0, deletes: 0, repeatedReads: 0, changedReads: 0, freshReads: 0, independentReads: 0, finalReads: 0, errors: 0 },
    });
    expect(observations.fileEvents).toHaveLength(1);
    expect(observations.fileEvents[0]).toMatchObject({
      seq: 1, tool: "read", op: "read", workspace: true, path: "src/team-file.ts",
      exists: true, result: "ok", readClass: "first", fresh: false, independent: false, final: false,
      actor: { session: reviewer.session, roleId: "reviewer", agent: "reviewer", relation: "other" },
    });
    expect(observations.trace).toEqual({
      sources: { fsObserved: true, subagentStart: true, sessionCreated: true, graphOrigin: true },
      sessions: { total: 2, stored: 2 },
      fileEvents: { total: 1, stored: 1 },
    });
    expect(evaluateObservedAssertion({
      selector: "sessions",
      where: [
        { field: "roleId", notEqualsTarget: "role" },
        { field: "tools.total", gte: 1 },
      ],
      gte: 1,
    }, observations).passed).toBe(true);
    expect(evaluateObservedAssertion({
      selector: "fileEvents",
      where: [
        { field: "op", equals: "read" },
        { field: "actor.roleId", notEqualsTarget: "role" },
        { field: "path", prefix: "src/" },
      ],
      gte: 1,
    }, observations).passed).toBe(true);
    // A read of a pre-existing file with no observed write is never final.
    expect(evaluateObservedAssertion({
      selector: "fileEvents",
      where: [{ field: "op", equals: "read" }, { field: "final", equals: true }],
      equals: 0,
    }, observations).passed).toBe(true);
    const serialized = JSON.stringify(observations);
    for (const secret of ["Please review.", "PEER_OK", "export const teamFile", "file_path"]) {
      expect(serialized).not.toContain(secret);
    }
  }, 60_000);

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

  it("settles a confirmed cancelled graph without leaving a dispatched node or a pending dispatch effect", async () => {
    let workspace = "";
    const timeoutMs = 12_000;
    const result = await execute("cancel-inflight", {
      timeoutMs,
      turns: ["Start the work.", "TURN2_CANCEL: cancel the superseded graph and finish."],
      workspaceTask: true,
      onWorkspace: value => { workspace = value; },
    });
    // The trial settles on the graph's stopped state, NOT by burning the whole
    // deadline while a cancelled attempt's effect stays pending.
    expect(result.status, result.diagnostic).not.toBe("task_timeout");
    expect(result.status, result.diagnostic).toBe("task_failure");
    expect(result.durationMs).toBeLessThan(timeoutMs - 1_000);
    expect(result.output).toBe("CANCEL_INFLIGHT_DONE");
    expect(result.terminationConfirmed).toBe(true);
    expect(result.observations?.version).toBe(3);
    if (result.observations?.version !== 3) throw new Error("expected version 3 observations");
    const graph = result.observations.graphs[0]!;
    expect(graph).toMatchObject({
      id: "benchmark.cancel.inflight",
      phase: "stopped",
      stopReason: "control-stopped",
      nodes: [{ id: "work", status: "cancelled" }],
    });
    // A cancellation is not an accepted outcome.
    expect(graph.nodes[0]).not.toHaveProperty("outcome");

    expect(workspace).not.toBe("");
    const storeRoot = graphStoreRoot(join(dirname(workspace), "data"), workspace);
    const inventory = queryGraphs(storeRoot);
    expect(inventory.blocked).toBeUndefined();
    expect(inventory.refused).toEqual([]);
    const view = inventory.graphs.find(entry => entry.graphId === "benchmark.cancel.inflight");
    expect(view).toBeDefined();
    expect(view?.phase).toBe("stopped");
    expect(view?.current?.recordedPhase).toBe("stopped");
    expect(view?.current?.control?.command).toBe("cancel");
    expect(view?.current?.stop).toMatchObject({ reason: "control-stopped", command: "cancel" });
    expect(view?.current?.unsettledEffects).toEqual([]);
    expect(view?.nodes.find(node => node.nodeId === "work")).toMatchObject({
      status: "cancelled",
      attemptId: "work#1",
    });

    const store = GraphStore.openFile(storeRoot);
    try {
      const graphId = "benchmark.cancel.inflight";
      const record = store.readGraphState(graphId);
      const body = record?.body as Record<string, unknown> | undefined;
      expect(body?.["bodyVersion"]).toBe(11);
      expect(body?.["phase"]).toBe("stopped");
      expect(body?.["stop"]).toEqual({
        reason: "control-stopped",
        command: "cancel",
        stoppedAt: expect.any(Number),
      });
      const nodes = body?.["nodes"] as readonly Record<string, unknown>[];
      expect(nodes.find(node => node["nodeId"] === "work")).toMatchObject({
        status: "cancelled",
        attemptId: "work#1",
      });
      expect(store.pendingEffects(graphId)).toEqual([]);
      // The raw effect rows: the platform confirmation closed both effects
      // (cancel done, dispatch failed) — no pending dispatch survives the stop.
      const effects = Object.fromEntries(
        store
          .all(
            "SELECT effect_id, status FROM " + GRAPH_STORE_TABLES.pendingEffects + " WHERE graph_id = ?",
            graphId,
          )
          .map(row => [String(row["effect_id"]), String(row["status"])]),
      );
      expect(effects["cancel:work#1"]).toBe("done");
      expect(effects["dispatch:work#1"]).toBe("failed");
      // The cancelled work never became a success: no accepted event, no
      // receipt and no accepted result for the attempt.
      expect(store.acceptedEvents(graphId)).toEqual([]);
      expect(
        store.all(
          "SELECT COUNT(*) AS n FROM " + GRAPH_STORE_TABLES.receipts + " WHERE graph_id = ?",
          graphId,
        )[0]?.["n"],
      ).toBe(0);
      expect(store.readAcceptedResult(graphId, "work#1")).toBeUndefined();
    } finally {
      store.close();
    }
  }, 60_000);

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
