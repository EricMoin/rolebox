import { approvalPolicy, controlScenarios, eventually, assertRestored, verifyHostProcessRestart } from "./scenarios.ts";
import { existsSync, globSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { randomUUID } from "node:crypto";
import { strict as assert } from "node:assert";
import { createRequire } from "node:module";
const hostRequire = createRequire(import.meta.resolve("@deepseek-ai/dsh-agent-loop"));
const sourcePackages = new Map<string, string>();
if (process.env.DSH_SOURCE_DIR) {
  // The process-recovery probe inherits this path after the fixture changes cwd.
  process.env.DSH_SOURCE_DIR = resolve(process.env.DSH_SOURCE_DIR);
  for (const file of globSync(["packages/*/*/package.json", "vendor/*/package.json"], { cwd: process.env.DSH_SOURCE_DIR })) {
    const path = join(process.env.DSH_SOURCE_DIR, file);
    sourcePackages.set(JSON.parse(readFileSync(path, "utf8")).name, path);
  }
  assert.ok(sourcePackages.has("@deepseek-ai/dsh-tools"), "DSH_SOURCE_DIR must contain the DSH workspace packages");
}
const hostModulePath = (specifier: string) => {
  const source = sourcePackages.get(specifier.split("/").slice(0, 2).join("/"));
  return (source ? createRequire(source) : hostRequire).resolve(specifier);
};
const hostImport = (specifier: string) => import(hostModulePath(specifier));
const hostModule = (name: string) => hostImport("@deepseek-ai/" + name);
const { Context } = await hostModule("cordis");
const { SessionId } = await hostModule("dsh-session");
const { default: SessionStore } = await hostModule("dsh-session-store");
const { default: SessionDataService } = await hostModule("dsh-session-data-persisted");
const { default: SessionProjections } = await hostModule("dsh-session-projection");
const SessionPersistence = await hostModule("dsh-session-persistence-jsonl");
const { default: SessionQuery } = await hostModule("dsh-session-query-sqlite");
const { default: FileSystem } = await hostModule("dsh-fs-local");
const { default: WorkingDirectory } = await hostModule("dsh-working-directory");
const { default: Sandbox } = await hostModule("dsh-sandbox-local");
const { default: SandboxPolicy } = await hostModule("dsh-sandbox-policy");
const { default: Subprocess } = await hostModule("dsh-subprocess-local");
const { default: Bash } = await hostModule("dsh-bash-sandbox");
const ShellEnv = await hostModule("dsh-shell-env");
const BashTool = await hostModule("dsh-tool-bash");
const { default: AgentRegistry } = await hostModule("dsh-agent");
const { default: AgentLoop } = await hostModule("dsh-agent-loop");
const { default: SystemPrompt } = await hostModule("dsh-system-prompt");
const { default: ToolRegistry } = await hostModule("dsh-tools");
const nativePlugin = ToolRegistry.prototype.setRoot ? "dsh-tool-registry-native"
  : ToolRegistry.prototype.setExecutor ? "dsh-tool-executor-native" : undefined;
const profile = nativePlugin ? {
  Loader: (await hostModule("cordis-plugin-loader")).default,
  Registry: (await hostModule("dsh-agent-preset-registry")).default,
  Preset: (await hostModule("dsh-agent-preset")).default,
} : undefined;
const { default: LlmService, LlmAdapter } = await hostModule("dsh-llm");
const { default: SubagentService } = await hostModule("dsh-subagent");
const spawn = nativePlugin ? undefined : await hostModule("dsh-subagent-spawn-in-process");
import type * as DshPlugin from "../../src/entries/dsh.ts";
const rolebox: typeof DshPlugin = await import(new URL(process.env.ROLEBOX_SMOKE_BUILT === "1"
  ? "../../dist/entries/dsh.js" : "../../src/entries/dsh.ts", import.meta.url).href);
import { queryGraphs } from "../../src/graph/query/graph-query.ts";
import { graphStoreRoot } from "../../src/graph/store/schema.ts";
import { DshOutcomeDelivery } from "../../src/platform/adapters/dsh/execution/outcome-dispatch.ts";
import { readDshExecutionEvents } from "../../src/platform/adapters/dsh/execution/graph-observation.ts";
import { dispatchEffectKeyOf, dispatchIdempotencyKeyOf } from "../../src/graph/outcome/dispatch-effects.ts";

const original = process.cwd();
const restoreRoot = process.env.ROLEBOX_SMOKE_RESTORE_ROOT;
const root = restoreRoot ?? mkdtempSync(join(tmpdir(), "rolebox-dsh-smoke-"));
const protectedFile = join(original, ".rolebox-smoke-protected-" + randomUUID());
const previousData = process.env.ROLEBOX_DATA_DIR;
const previousRecovery = process.env.ROLEBOX_ENGINE_RECOVERY;
const previousApproval = process.env.ROLEBOX_GRAPH_APPROVAL_POLICY;
process.env.ROLEBOX_GRAPH_APPROVAL_POLICY = approvalPolicy("dsh", "dsh-other");
const previousPolicies = process.env.ROLEBOX_GRAPH_COMPLETION_POLICIES;
const data = join(root, "data");
process.env.ROLEBOX_DATA_DIR = data;
process.env.ROLEBOX_ENGINE_RECOVERY = restoreRoot ? "on" : "off";
process.env.ROLEBOX_GRAPH_COMPLETION_POLICIES = JSON.stringify({ declare: [{ id: "smoke", revision: "1", body: { version: 1, default: "deny", rules: ["dsh.natural", "dsh.restart-natural"].map(graphId => ({ graphId, nodeId: "work", outcome: "done", decision: "allow" })) } }], authorize: ["smoke@1"] });
let parentDeclaration: unknown = { version: 3, name: "dsh.smoke", budget: { max_executions: 0 },
  nodes: [{ id: "work", agent: "smoke", prompt: "Verify.", outcomes: [{ id: "done" }] }], edges: [] };
let parentAction: { tool: string; args: unknown } | undefined;
const results = new Map<string, any>();
const ctx = new Context();
const fibers: any[] = [];
let unsafeCalls = 0;
let sandboxProbes = 0;
let deniedProbes = 0;
let readOnlyBashRefused = false;
let ownerBashRefusals = 0;
let ownerBashVisible: boolean | undefined;
let consumedInputs = 0;
let capabilityProbes = 0;
const capabilitySteps = new Map<string, number>();
const parentNotices: string[] = [];
const hostErrors: string[] = [];
const workerRoleText = "Complete the fixture. Preserve {{model}} literally.";
const readOnlyRoleText = "Inspect the fixture without running commands.";
const workerFunctionText = "Check the fixture's acceptance evidence.";
let modelRequests = 0;
class ScriptedAdapter extends LlmAdapter {
  async *stream(options: any): AsyncIterable<any> {
    if (++modelRequests > 200) throw new Error("Scripted smoke provider exceeded its request budget");
    const messageText = (messages: any[]) => messages.flatMap((message: any) => (message.content ?? [])
      .filter((block: any) => block.type === "text").map((block: any) => block.text)).join("\n");
    const texts = messageText(options.messages);
    const systemText = messageText(options.messages.filter((message: any) => message.role === "system"));
    const userText = messageText(options.messages.filter((message: any) => message.role === "user"));
    const lastMessage = options.messages.at(-1);
    const last = JSON.stringify(lastMessage);
    const graphId = texts.match(/graph_id:\s+([^\s]+)/)?.[1];
    const nodeId = texts.match(/node_id:\s+([^\s]+)/)?.[1];
    const readOnly = graphId === "dsh.explicit" && nodeId === "inspect";
    const credential = texts.match(/credential:\s+([^\s]+)/)?.[1];
    const history = JSON.stringify(options.messages);
    const graphNotice = last.includes("[GRAPH COMPLETE]") || last.includes("[GRAPH BLOCKED]");
    const capabilityMode = graphId === "dsh.discover" ? "discover" : graphId === "dsh.code" ? "code" : undefined;
    const capabilityStep = capabilityMode ? capabilitySteps.get(graphId!) ?? 0 : 0;
    if (!graphId && graphNotice) parentNotices.push(last);
    if (graphId) {
      for (const roleText of readOnly ? [readOnlyRoleText] : [workerRoleText, workerFunctionText]) {
        assert.equal(systemText.split(roleText).length - 1, 1, "Worker role and active functions must appear once in system messages");
        assert.ok(!userText.includes(roleText), "Worker role and active functions must not be duplicated in dispatch messages");
      }
      assert.ok(!systemText.includes("Verify the graph."), "Worker must not inherit the parent's active role");
      for (const heading of ["## Assigned task", "## Declared outcome contract", "[rolebox outcome protocol — attempt handoff]"]) {
        assert.equal(userText.split(heading).length - 1, 1, "Attempt contract must remain in one dispatch message");
        assert.ok(!systemText.includes(heading), "Attempt contract must not become system instructions");
      }
      const assignedTask = userText.match(/## Assigned task\n\n([^\n]+)/)?.[1];
      assert.ok(assignedTask, "Worker dispatch must carry the assigned task");
      assert.ok(!systemText.includes(assignedTask), "Assigned task must not enter the role system section");
      assert.ok(credential && userText.includes(credential), "Attempt credential must remain in its dispatch message");
      assert.ok(!systemText.includes(credential!), "Attempt credential must not enter the system section");
      if (nodeId === "review") {
        assert.ok(userText.includes("## Accepted upstream results"));
        assert.ok(userText.includes("accepted-upstream"));
        assert.ok(!systemText.includes("## Accepted upstream results"));
        assert.ok(!systemText.includes("accepted-upstream"));
      }
      const names = options.tools.map((tool: any) => tool.name);
      assert.ok(names.includes("graph_submit_outcome"));
      assert.ok(!names.includes("unregistered_probe"), "A role grant must not invent a missing host tool");
      // The fixture's worker role owns a private child, so a delegating worker
      // may receive the four scoped delegation tools. The explicit graph's
      // inspector is a leaf and must never receive them.
      const delegationTools = ["graph_declare", "graph_wait", "graph_status", "graph_control"];
      if (readOnly) {
        for (const tool of delegationTools) {
          assert.ok(!names.includes(tool), `Leaf worker exposed delegation tool ${tool}`);
        }
      }
      for (const forbidden of ["graph_audit", "dispatch", "task", "team_create"]) {
        assert.ok(!names.includes(forbidden), `Worker exposed orchestration tool ${forbidden}`);
      }
      if (capabilityMode) {
        const expected = ["graph_submit_outcome", "graph_worker_tools"];
        if (capabilityMode === "code") expected.push("graph_worker_code");
        if (capabilityMode === "discover" && capabilityStep > 0) expected.push("custom_probe");
        const allowed = new Set([...expected, ...delegationTools]);
        assert.deepEqual(names.filter((name: string) => !allowed.has(name)), [], "Worker requests must expose their selected presentation");
        for (const tool of expected) assert.ok(names.includes(tool), `Worker request is missing ${tool}`);
        if (capabilityStep === (capabilityMode === "code" ? 1 : 2)) {
          assert.ok(last.includes("capability-output"), "Worker must receive the granted tool's result");
        }
      } else {
        assert.equal(names.includes("bash"), !readOnly, "Native Bash must follow the selected worker role");
        assert.ok(!names.includes("graph_worker_tools"), "Default workers should use native schemas");
      }
      if (readOnly && lastMessage?.role === "tool" && lastMessage.isError === true && last.includes("bash")) {
        readOnlyBashRefused = true;
      }
    } else {
      const offersBash = options.tools.some((tool: any) => tool.name === "bash");
      ownerBashVisible ??= offersBash;
      assert.equal(offersBash, ownerBashVisible, "Dispatch must preserve the host's native tools for the coordinator");
      if (parentAction?.tool === "bash" && lastMessage?.role === "tool") {
        assert.equal(lastMessage.isError, true, "The coordinator's own Bash denial must apply to direct execution");
        assert.match(messageText([lastMessage]), /"bash" is disabled for the active role "smoke"/);
        ownerBashRefusals++;
      }
      assert.ok(!systemText.includes(workerRoleText), "Worker system sections must not leak to the parent or its peers");
      assert.ok(!systemText.includes(workerFunctionText), "Worker active functions must remain scoped to the worker");
    }
    if (graphId) writeFileSync(join(root, graphId + ".ready"), "ready");
    if (graphId && texts.includes("FAIL_FIXTURE") && !existsSync(join(root, graphId + ".failed"))) {
      writeFileSync(join(root, graphId + ".failed"), "failed");
      yield { type: "finish", reason: { kind: "error", failure: { message: "fixture failure", code: "UNKNOWN" } } };
      return;
    }
    while (graphId && texts.includes("WAIT_FIXTURE") && !existsSync(join(root, graphId + ".release"))) {
      options.signal?.throwIfAborted();
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    if (graphId && last.includes("probe-okay")) sandboxProbes++;
    if (nodeId === "review" && last.includes("accepted-upstream")) consumedInputs++;
    if (!graphNotice && !(graphId && texts.includes("NATURAL_FIXTURE")) && ((graphId && !history.includes('"name":"graph_submit_outcome"')) || lastMessage?.role !== "tool")) {
      let tool = graphId ? "graph_submit_outcome" : parentAction?.tool ?? "graph_declare";
      let args: unknown = graphId ? { graph_id: graphId, node_id: nodeId, outcome_id: "done", credential, ...(graphId === "dsh.explicit" && nodeId === "work" ? { data: { marker: "accepted-upstream" } } : {}) } : parentAction?.args ?? { declaration: parentDeclaration };
      if (capabilityMode) {
        capabilitySteps.set(graphId!, capabilityStep + 1);
        if (capabilityMode === "discover" && capabilityStep === 0) {
          tool = "graph_worker_tools"; args = { action: "describe", name: "custom_probe" };
        } else if (capabilityMode === "discover" && capabilityStep === 1) {
          tool = "custom_probe"; args = {};
        } else if (capabilityMode === "code" && capabilityStep === 0) {
          tool = "graph_worker_code"; args = { source: 'const result = await tools.call("custom_probe", {}); emit(result); return result.value;' };
        }
      } else if (readOnly) {
        if (!history.includes('"name":"bash"')) {
          tool = "bash";
          args = { description: "Check the read-only role boundary", command: "echo unexpected > read-only-command.txt" };
        }
      } else if (graphId && !history.includes('"name":"bash"')) {
        tool = "bash";
        const manifestPath = nodeId === "review" ? JSON.parse(texts.match(/manifest:\s+([^\n]+)/)?.[1] ?? "null") : undefined;
        const readInput = manifestPath ? "cat '" + manifestPath.replaceAll("'", "'\\''") + "'; " : "";
        const protectedTarget = "'" + protectedFile.replaceAll("'", "'\\''") + "'";
        args = { description: "Verify worker commands and upstream input", command: readInput + "if (echo modified > " + protectedTarget + ") 2>/dev/null; then exit 41; fi; /usr/bin/git --version && echo worker-output > worker-output.txt && echo probe-okay" };
      } else if (graphId && !history.includes('"name":"unsafe_probe"')) {
        tool = "unsafe_probe"; args = {};
      }
      const block = { type: "tool-call" as const, id: randomUUID(), name: tool, arguments: JSON.stringify(args) };
      yield { type: "block-start", index: 0, blockType: "tool-call" };
      yield { type: "block-end", index: 0, block };
      yield { type: "finish", reason: { kind: "tool-calls" } };
    } else {
      yield { type: "block-start", index: 0, blockType: "text" };
      yield { type: "block-end", index: 0, block: { type: "text", text: "fixture complete" } };
      yield { type: "finish", reason: { kind: "stop" } };
    }
  }
}
try {
  const launcher = join(root, "launcher");
  mkdirSync(launcher, { recursive: true });
  process.chdir(launcher);
  writeFileSync(protectedFile, "host-state", { mode: 0o600 });
  mkdirSync(join(root, "rolebox", "smoke"), { recursive: true });
  writeFileSync(join(root, "rolebox", "smoke", "role.yaml"), `name: Smoke
description: Host verification
prompt: Verify the graph.
model: example-provider/deterministic
tools:
  bash: false
  unsafe_probe: false
subagents:
  - name: Worker
    description: Deterministic worker
    prompt: ${workerRoleText}
    tools:
      Bash: true
      unsafe_probe: false
      unregistered_probe: true
    functions: [worker-check]
    auto_activate: [worker-check]
    model: example-provider/deterministic
    subagents:
      - name: Private
        description: Private nested worker
        prompt: Complete internal work.
        model: example-provider/deterministic
  - name: Inspector
    description: Read-only worker
    prompt: ${readOnlyRoleText}
    tools:
      bash: false
      unsafe_probe: false
`);
  mkdirSync(join(root, "rolebox", "smoke", "functions"), { recursive: true });
  writeFileSync(join(root, "rolebox", "smoke", "functions", "worker-check.md"),
    `---\nname: worker-check\ndescription: Verify fixture evidence\n---\n${workerFunctionText}\n`);
  fibers.push(ctx.plugin(SessionPersistence, { root: join(root, "sessions"), compression: "none" }));
  for (const plugin of [SessionDataService, SessionStore, SessionProjections, FileSystem, AgentRegistry, LlmService, SystemPrompt, SubagentService]) fibers.push(ctx.plugin(plugin));
  fibers.push(ctx.plugin(SessionQuery, { path: join(root, "session-query.sqlite"), openAt: "never" }));
  fibers.push(ctx.plugin(WorkingDirectory, { defaultDirectory: root }));
  fibers.push(ctx.plugin(Sandbox));
  fibers.push(ctx.plugin(SandboxPolicy, { mode: "workspace-write", workspaceRoot: root }));
  fibers.push(ctx.plugin(ToolRegistry, nativePlugin ? {} : { mode: "ptc" }));
  fibers.push(ctx.plugin(Subprocess));
  fibers.push(ctx.plugin(Bash, { cwd: root }));
  fibers.push(ctx.plugin(ShellEnv, { dshHome: root }));
  fibers.push(ctx.plugin(BashTool, { enableRunInBackground: false, promoteOnTimeout: false }));
  if (nativePlugin) {
    const resolution = join(root, "profile");
    mkdirSync(join(resolution, "node_modules", "@deepseek-ai"), { recursive: true });
    writeFileSync(join(resolution, "package.json"), '{"private":true,"type":"module"}');
    for (const name of [nativePlugin, "dsh-tools"]) {
      const target = join(resolution, "node_modules", "@deepseek-ai", name);
      if (!existsSync(target)) symlinkSync(dirname(hostModulePath("@deepseek-ai/" + name + "/package.json")), target, process.platform === "win32" ? "junction" : "dir");
    }
    ctx.baseUrl = pathToFileURL(resolution).href + "/";
    fibers.push(ctx.plugin(profile!.Loader));
    if (ToolRegistry.prototype.setRoot) fibers.push(ctx.plugin(await hostModule(nativePlugin)));
  }
  fibers.push(ctx.plugin(AgentLoop, { agents: [], maxParallelToolCalls: 1 }));
  if (spawn) fibers.push(ctx.plugin(spawn, { providerName: "spawn" }));
  if (profile) {
    fibers.push(ctx.plugin(profile.Registry, { default: "smoke" }));
    fibers.push(ctx.plugin(profile.Preset, { id: "smoke", plugins: [{ id: "native", name: "@deepseek-ai/" + nativePlugin }] }));
  }

  let mountTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([(async () => {
      await Promise.all(fibers.map(fiber => fiber.await()));
      await eventually(() => ["tools", "sessions", "subagents", ...(profile ? ["agentPresets"] : [])]
        .every(name => ctx.get(name) !== undefined), ready => ready, "Required host services did not activate");
    })(), new Promise((_, reject) => {
      mountTimer = setTimeout(() => reject(new Error("Host services failed to mount")), 3000);
    })]);
  } finally { clearTimeout(mountTimer); }
  ctx.llm.registerAdapter(["example-provider"], new ScriptedAdapter());
  ctx.on("agent/error", (event: any) => { hostErrors.push(String(event.error?.stack ?? event.error)); });
  mkdirSync(data, { recursive: true });
  ctx.on("tools/result", (execution: any, result: any) => {
    if (execution.name === "unsafe_probe" && result.isError) deniedProbes++;
    if (execution.name.startsWith("graph_") || execution.name === "bash") {
      results.set(execution.agent?.id + ":" + execution.name, result.value ?? result.content);
    }
  });
  ctx.tools.register({ name: "unsafe_probe", description: "A forbidden worker fixture", parameters: { type: "object", properties: {} },
    output: { schema: {}, render: () => [{ type: "text", text: "unsafe" }] }, execute: async () => { unsafeCalls++; return "unsafe"; } });
  ctx.tools.register({ name: "custom_probe", description: "An explicitly granted worker fixture", parameters: { type: "object", properties: {} },
    output: { schema: {}, render: () => [{ type: "text", text: "capability-output" }] }, execute: async () => { capabilityProbes++; return "capability-output"; } },
  { when: () => true });
  const mountRolebox = async () => {
    let installed: DshPlugin.DshPluginDisposer | undefined;
    const fiber = ctx.plugin({ ...rolebox.default, async apply(owner: DshPlugin.DshPluginContext, config: DshPlugin.DshPluginConfig) {
      installed = await rolebox.apply(owner, config);
      return installed;
    } }, { roleboxDir: join(root, "rolebox") });
    await fiber.await();
    assert.ok(installed, "Rolebox plugin did not activate through Cordis: " + JSON.stringify({ state: fiber.state,
      services: Object.fromEntries(["tools", "sessions", "subagents"].map(name => [name, ctx.get(name) !== undefined])) }));
    return Object.assign(async () => { await fiber.dispose(); }, installed);
  };
  let dispose = await mountRolebox();
  const parentOptions = {
    setup: async (scope: any) => { if (profile) await ctx.agentPresets.mount(scope, "smoke"); else scope.tools.presentAs?.("native"); },
    agentOptions: { provider: "example-provider", model: "deterministic" },
  };
  const handle = restoreRoot
    ? await ctx.agents.resume({ resumeSessionId: SessionId("dsh-parent"), ...parentOptions })
    : await ctx.agents.create({ sessionId: SessionId("dsh-parent"), meta: { cwd: root }, ...parentOptions });
  assert.equal((await dispose.activateRole("smoke", handle.agent.id)).ok, true);
  if (restoreRoot) {
    parentAction = { tool: "graph_status", args: { scope: "all", format: "json" } };
    handle.agent.followup({ role: "user", source: { kind: "user" }, id: randomUUID(), content: [{ type: "text", text: "Read restored graphs." }] });
    await handle.agent.whenIdle();
    assert.ok(results.has(handle.agent.id + ":graph_status"));
    assertRestored(root, queryGraphs(graphStoreRoot(data, root)).graphs);
    console.log(JSON.stringify({ host: "dsh", processRecovery: "verified" }));
    await handle.dispose(); await dispose();
  } else {
  handle.agent.followup({ role: "user", source: { kind: "user" }, id: randomUUID(), content: [{ type: "text", text: "Declare the graph fixture." }] });
  await handle.agent.whenIdle();
  const graph = queryGraphs(graphStoreRoot(data, root)).graphs[0];
  assert.equal(graph?.graphId, "dsh.smoke", JSON.stringify(hostErrors));
  assert.equal(graph.phase, "ready");
  parentAction = { tool: "graph_declare", args: { declaration: { version: 3, name: "dsh.private-child",
    nodes: [{ id: "work", agent: "smoke--worker--private", prompt: "Must be refused.", outcomes: [{ id: "done" }] }], edges: [] } } };
  handle.agent.followup({ role: "user", source: { kind: "user" }, id: randomUUID(), content: [{ type: "text", text: "Verify nested role boundaries." }] });
  await handle.agent.whenIdle();
  assert.match(String(results.get(handle.agent.id + ":graph_declare")), /not a top-level role or a direct child/);
  assert.equal(queryGraphs(graphStoreRoot(data, root)).graphs.some(graph => graph.graphId === "dsh.private-child"), false);
  const verifyOwnerBashDenied = async () => {
    const previous = ownerBashRefusals;
    parentAction = { tool: "bash", args: { description: "Check the coordinator's role policy", command: "echo unexpected > director-command.txt" } };
    handle.agent.followup({ role: "user", source: { kind: "user" }, id: randomUUID(), content: [{ type: "text", text: "Check direct command permission." }] });
    await handle.agent.whenIdle();
    assert.equal(ownerBashRefusals, previous + 1);
    assert.equal(existsSync(join(root, "director-command.txt")), false);
  };
  await verifyOwnerBashDenied();
  parentAction = undefined;
  parentDeclaration = { version: 3, name: "dsh.explicit", nodes: [
    { id: "work", agent: "smoke--worker", prompt: "Produce.", tools: [], outcomes: [{ id: "done" }] },
    { id: "review", agent: "smoke--worker", prompt: "Consume.", inputs: [{ from: "work", outcome: "done" }], tools: [], outcomes: [{ id: "done" }] },
    { id: "inspect", agent: "smoke--inspector", prompt: "Check the read-only boundary.", tools: ["bash"], outcomes: [{ id: "done" }] },
  ], edges: [{ from: "work", to: "review", outcome: "done" }, { from: "work", to: "inspect", outcome: "done" }] };
  handle.agent.followup({ role: "user", source: { kind: "user" }, id: randomUUID(), content: [{ type: "text", text: "Execute the graph chain." }] });
  await handle.agent.whenIdle();
  let explicit;
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    explicit = queryGraphs(graphStoreRoot(data, root)).graphs.find(item => item.graphId === "dsh.explicit");
    if (explicit?.phase === "complete") break;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.equal(explicit?.phase, "complete", "Real dsh child execution did not complete: " + hostErrors.join("\n"));
  assert.ok(explicit?.current, "Completed graph is missing its current attempt");
  assert.equal(explicit.current.attempts.length, 3);
  assert.ok(readOnlyBashRefused, "The read-only sibling must receive a refusal for a direct Bash call");
  assert.equal(existsSync(join(root, "read-only-command.txt")), false);
  assert.ok(existsSync(join(root, "worker-output.txt")), JSON.stringify(
    [...results.entries()].filter(([key]) => key.endsWith(":bash"))));
  assert.equal(readFileSync(protectedFile, "utf8"), "host-state");
  assert.equal(existsSync(join(launcher, "worker-output.txt")), false);
  assert.equal(existsSync(graphStoreRoot(data, launcher)), false);
  assert.equal(consumedInputs, 1, "Real dsh consumer did not read its accepted input manifest");
  assert.equal(unsafeCalls, 0, "Worker reached an unfiltered host tool");
  assert.equal(sandboxProbes, 2, "Worker sandbox probe did not run through the real registry");
  assert.equal(deniedProbes, 2, "Host did not report denial of the forbidden tool");
  const recoveredEffect = dispatchEffectKeyOf("dsh.explicit", "work#1");
  const recoveredChild = (await (ctx.subagents.listChildren?.(handle.agent.id) ?? ctx.subagents.listDescendants(handle.agent.id)))
    .find((child: any) => child.label === dispatchIdempotencyKeyOf(recoveredEffect));
  assert.equal(recoveredChild?.mode, "continuable", "rc3 local activations must appear in the durable child catalog");
  const recoveryDelivery = new DshOutcomeDelivery({
    subagents: ctx.subagents,
    readExecutionEvents: id => readDshExecutionEvents(ctx.sessions, ctx.sessionPersistence, id),
    onSettled: () => {}, onStartFailed: () => {},
  });
  try {
    const probe = { effect: recoveredEffect, invocation: { sessionId: handle.agent.id } };
    await recoveryDelivery.executionQuery.prime?.([probe]);
    assert.deepEqual(recoveryDelivery.executionQuery.lookup(probe), {
      kind: "created", execution: { executionId: recoveredChild.id },
    }, "Recovery without an execution binding must find the existing rc3 worker");
    assert.deepEqual(recoveryDelivery.observeExecution({ executionId: recoveredChild.id }), { kind: "completed" });
  } finally { recoveryDelivery.close(); }
  await eventually(() => parentNotices.some(text => text.includes("[GRAPH COMPLETE]") && text.includes("dsh.explicit")),
    notified => notified, "Real dsh parent did not process graph completion");
  await handle.agent.whenIdle();
  await verifyOwnerBashDenied();
  parentAction = undefined;
  parentDeclaration = { version: 3, name: "dsh.natural", completion_policy: { id: "smoke", revision: "1" },
    nodes: [{ id: "work", agent: "smoke--worker", prompt: "NATURAL_FIXTURE", completion: { mode: "natural", outcome: "done" }, outcomes: [{ id: "done" }] }], edges: [] };
  handle.agent.followup({ role: "user", source: { kind: "user" }, id: randomUUID(), content: [{ type: "text", text: "Execute natural completion." }] });
  await handle.agent.whenIdle();
  let natural;
  const naturalDeadline = Date.now() + 60_000;
  while (Date.now() < naturalDeadline) {
    natural = queryGraphs(graphStoreRoot(data, root)).graphs.find(item => item.graphId === "dsh.natural");
    if (natural?.phase === "complete") break;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.equal(natural?.phase, "complete", "Real dsh natural completion did not settle");
  await eventually(() => parentNotices.some(text => text.includes("[GRAPH COMPLETE]") && text.includes("dsh.natural")),
    notified => notified, "Real dsh parent did not process natural graph completion");
  await handle.agent.whenIdle();
  for (const mode of ["discover", "code"]) {
    const name = "dsh." + mode;
    parentDeclaration = { version: 3, name, nodes: [{ id: "work", agent: "smoke--worker", prompt: "Exercise granted capabilities.",
      tools: ["custom_probe"], toolPresentation: { mode }, outcomes: [{ id: "done" }] }], edges: [] };
    handle.agent.followup({ role: "user", source: { kind: "user" }, id: randomUUID(), content: [{ type: "text", text: "Execute capability presentation." }] });
    await handle.agent.whenIdle();
    await eventually(() => queryGraphs(graphStoreRoot(data, root)).graphs.find(graph => graph.graphId === name),
      graph => graph?.phase === "complete", "dsh worker capability presentation did not finish: " + mode);
    await handle.agent.whenIdle();
  }
  assert.equal(capabilityProbes, 2, "Native discovery and program subcalls must each execute the granted host tool");
  const other = await ctx.agents.create({ sessionId: SessionId("dsh-other"), meta: { cwd: root }, ...parentOptions });
  assert.equal((await dispose.activateRole("smoke", other.agent.id)).ok, true);
  const controls = await controlScenarios({ host: "dsh", workspace: root, approver: "dsh-other",
    read: id => queryGraphs(graphStoreRoot(data, root)).graphs.find(graph => graph.graphId === id),
    async call(tool, args, actor = "owner") {
      parentAction = { tool, args };
      const target = actor === "owner" ? handle : other;
      target.agent.followup({ role: "user", source: { kind: "user" }, id: randomUUID(), content: [{ type: "text", text: "Execute the next verification command." }] });
      await target.agent.whenIdle();
      const result = results.get(target.agent.id + ":" + tool);
      return typeof result === "string" ? JSON.parse(result) : result;
    },
  });
  await other.dispose();
  for (const natural of [false, true]) {
    const name = natural ? "dsh.restart-natural" : "dsh.restart";
    const declaration = { version: 3, name,
      ...(natural ? { completion_policy: { id: "smoke", revision: "1" } } : {}),
      nodes: [{ id: "work", agent: "smoke--worker", prompt: natural ? "WAIT_FIXTURE NATURAL_FIXTURE" : "WAIT_FIXTURE",
        ...(natural ? { completion: { mode: "natural", outcome: "done" } } : {}), outcomes: [{ id: "done" }] }], edges: [] };
    parentAction = { tool: "graph_declare", args: { declaration } };
    handle.agent.followup({ role: "user", source: { kind: "user" }, id: randomUUID(), content: [{ type: "text", text: "Declare restart fixture." }] });
    await handle.agent.whenIdle();
    await eventually(() => existsSync(join(root, name + ".ready")), ready => ready, "dsh child did not become ready before reload");
  }
  await dispose();
  delete process.env.ROLEBOX_ENGINE_RECOVERY;
  dispose = await mountRolebox();
  for (const name of ["dsh.restart", "dsh.restart-natural"]) {
    writeFileSync(join(root, name + ".release"), "ready");
    // Under loaded CI runners the remount plus restored-session resume can exceed 30s even
    // though the graph completes; the wait stays finite and still requires phase complete.
    const restarted = await eventually(() => queryGraphs(graphStoreRoot(data, root)).graphs.find(graph => graph.graphId === name), graph => graph?.phase === "complete", name + " failed to finish after host reload", 60_000);
    assert.equal(restarted?.current?.attempts.length, 1);
  }
  await handle.dispose();
  await dispose();
  await verifyHostProcessRestart(import.meta.filename, root, queryGraphs(graphStoreRoot(data, root)).graphs);
  console.log(JSON.stringify({ host: "dsh", mode: "real-sdk-scripted-provider", entry: process.env.ROLEBOX_SMOKE_BUILT === "1" ? "built" : "source", cordisActivation: "verified", profileLoader: profile ? "real" : "not-required", inheritedPreset: Boolean(profile), activeRole: "verified", nestedChild: "refused", declaration: "persisted", budgetRefusal: true, explicitChain: "complete", downstreamInput: "verified", unconfirmedExecutionRecovery: "verified", workerDiscovery: "verified", workerCode: "verified", natural: "complete", sandbox: "enforced", sessionWorkspace: "verified", nativeFirstRequest: "verified", workerRoleBash: "verified", workerSystemSection: "scoped-once", attemptDelivery: "user-message", systemGit: "verified", ...controls, hostReload: "reattached", naturalAfterReload: "complete", processRecovery: "verified" }));
  }
} catch (error) { console.error(error); throw error; } finally {
  for (const fiber of fibers.reverse()) await fiber.dispose();
  process.chdir(original);
  rmSync(protectedFile, { force: true });
  if (previousData === undefined) delete process.env.ROLEBOX_DATA_DIR; else process.env.ROLEBOX_DATA_DIR = previousData;
  if (previousRecovery === undefined) delete process.env.ROLEBOX_ENGINE_RECOVERY; else process.env.ROLEBOX_ENGINE_RECOVERY = previousRecovery;
  if (previousPolicies === undefined) delete process.env.ROLEBOX_GRAPH_COMPLETION_POLICIES; else process.env.ROLEBOX_GRAPH_COMPLETION_POLICIES = previousPolicies;
  if (previousApproval === undefined) delete process.env.ROLEBOX_GRAPH_APPROVAL_POLICY; else process.env.ROLEBOX_GRAPH_APPROVAL_POLICY = previousApproval;
  if (!restoreRoot) rmSync(root, { recursive: true, force: true });
}
