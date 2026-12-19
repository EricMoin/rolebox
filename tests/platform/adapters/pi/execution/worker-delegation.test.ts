/**
 * Pi worker subgraph delegation and host-boundary parity.
 *
 * The Pi entry configures the shared OutcomeHost with
 * `workerDelegationToolsForRole(...)`, the spawned worker config carries the
 * granted delegation tools, and the remote channel serves them only when the
 * host grant authorizes them. The host itself keeps enforcing direct-child
 * ownership, graph ownership, and attempt credentials.
 */
import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ResolvedRole, ResolvedSubAgent } from "../../../../../src/types.ts";
import type { CanonicalToolContext } from "../../../../../src/platform/types.ts";
import { bindRoleVisibility } from "../../../../../src/platform/role-visibility.ts";
import {
  GRAPH_TOOL_NAMES,
  WORKER_DELEGATION_GRAPH_TOOLS,
} from "../../../../../src/graph/domain/worker-tools.ts";
import { workerDelegationToolsForRole } from "../../../../../src/graph/policy/worker-delegation.ts";
import { buildGraphWorkerRolePrompt } from "../../../../../src/prompt/graph-worker.ts";
import { buildProcessSystemPrompt } from "../../../../../src/prompt/process-system-prompt.ts";
import { piWorkerToolConfig } from "../../../../../src/platform/adapters/pi/tools/worker-tools.ts";
import { OutcomeHost } from "../../../../../src/graph/host/outcome-host.ts";
import { GraphWait } from "../../../../../src/graph/application/graph-wait.ts";
import { createGraphToolSet } from "../../../../../src/graph/tools/graph-tools.ts";
import { createOutcomeGraphTools } from "../../../../../src/graph/tools/index.ts";
import { createGraphWaitTool } from "../../../../../src/graph/tools/wait.ts";
import { createValidatorRegistry } from "../../../../../src/graph/outcome/validators.ts";
import { openGraphWorkerChannel, invokeGraphWorkerChannel } from "../../../../../src/graph/application/worker-channel.ts";
import type { OutcomeDispatchRequest } from "../../../../../src/graph/outcome/dispatch-effects.ts";
import { removeTempTrees } from "../../../../graph/helpers/temp-dirs.ts";

const PUBLISHED = new Map<string, string>(GRAPH_TOOL_NAMES.map(name => [name, name]));
const tmpDirs: string[] = [];
afterEach(() => removeTempTrees(tmpDirs));

function makeRoles(): {
  roles: ResolvedRole[];
  coordinator: ResolvedRole;
  leaf: ResolvedSubAgent;
  disabled: ResolvedRole;
} {
  const leaf: ResolvedSubAgent = {
    id: "coordinator--leaf",
    parentId: "coordinator",
    inheritedFrom: {},
    config: { name: "Leaf", description: "Leaf worker", prompt: "Do leaf work." },
    prompt: "Do leaf work.",
    skills: [], references: [], functions: [], subagents: [],
  };
  const coordinator: ResolvedRole = {
    id: "coordinator",
    config: { name: "Coordinator", description: "Coordinates", prompt: "Coordinate work." },
    prompt: "Coordinate work.",
    skills: [], references: [], functions: [], subagents: [leaf],
  };
  const disabledLeaf: ResolvedSubAgent = {
    id: "disabled--leaf",
    parentId: "disabled",
    inheritedFrom: {},
    config: { name: "Disabled Leaf", description: "Leaf", prompt: "Leaf work." },
    prompt: "Leaf work.",
    skills: [], references: [], functions: [], subagents: [],
  };
  const disabled: ResolvedRole = {
    id: "disabled",
    config: { name: "Disabled", description: "Disabled delegation", prompt: "Do not delegate.", tools: { graph_declare: false } },
    prompt: "Do not delegate.",
    skills: [], references: [], functions: [], subagents: [disabledLeaf],
  };
  return { roles: [coordinator, disabled], coordinator, leaf, disabled };
}

describe("Pi worker delegation grant resolution", () => {
  it("grants downward delegation only to roles with direct private subagents and graph_declare", () => {
    const { roles } = makeRoles();
    expect(workerDelegationToolsForRole(roles, "coordinator", PUBLISHED)).toEqual(WORKER_DELEGATION_GRAPH_TOOLS);
    expect(workerDelegationToolsForRole(roles, "coordinator--leaf", PUBLISHED)).toEqual([]);
    expect(workerDelegationToolsForRole(roles, "disabled", PUBLISHED)).toEqual([]);
    expect(workerDelegationToolsForRole(roles, "missing", PUBLISHED)).toEqual([]);
    expect(workerDelegationToolsForRole(roles, undefined, PUBLISHED)).toEqual([]);
    // Hosts that publish only one of the required tools withhold delegation.
    const partial = new Map([["graph_declare", "graph_declare"]]);
    expect(workerDelegationToolsForRole(roles, "coordinator", partial)).toEqual([]);
  });

  it("carries delegation tools in the Pi worker tool config and leaves leaf roles empty", () => {
    const { roles } = makeRoles();
    const coordinator = piWorkerToolConfig(
      ["read"], undefined, { mode: "discover" }, {}, ["read", "bash"],
      workerDelegationToolsForRole(roles, "coordinator", PUBLISHED),
    );
    expect(coordinator.delegationTools).toEqual(WORKER_DELEGATION_GRAPH_TOOLS);
    const leaf = piWorkerToolConfig(
      ["read"], undefined, { mode: "discover" }, {}, ["read", "bash"],
      workerDelegationToolsForRole(roles, "coordinator--leaf", PUBLISHED),
    );
    expect(leaf.delegationTools).toEqual([]);
  });
});

describe("Pi worker delegation prompts", () => {
  it("includes direct subagents and same-turn graph_wait instructions for delegating roles", () => {
    const { coordinator } = makeRoles();
    const prompt = buildGraphWorkerRolePrompt(coordinator, {
      canDelegate: true,
      publishedToolNames: PUBLISHED,
    });
    expect(prompt).toContain("## Available sub-agents");
    expect(prompt).toContain("coordinator--leaf");
    expect(prompt).toContain("call graph_wait(graph_id=...) in the SAME turn");
    expect(prompt).toContain("with graph_declare");
    expect(prompt).toContain("with graph_submit_outcome");
    expect(prompt).not.toContain("Graph control tools and recursive agent dispatch remain unavailable");
  });

  it("omits subagents for leaf roles and keeps the delegation-unavailable grant guidance", () => {
    const { leaf } = makeRoles();
    const prompt = buildGraphWorkerRolePrompt(leaf, {
      canDelegate: true,
      publishedToolNames: PUBLISHED,
    });
    expect(prompt).not.toContain("## Available sub-agents");
    expect(prompt).not.toContain("call graph_wait(graph_id=...)");
    const grant = buildProcessSystemPrompt({
      agentConfig: { systemPrompt: "role" },
      graphWorkerActive: true,
      workerTools: {
        baseline: ["bash", "graph_submit_outcome"],
        grants: [],
        presentation: { mode: "discover" },
        proxies: [],
        delegationTools: [],
      },
      log: { debug() {} } as never,
    });
    expect(grant).toContain("Graph control tools and recursive agent dispatch remain unavailable.");
  });

  it("adds delegation entry points and guidance to the worker grant block", () => {
    const prompt = buildProcessSystemPrompt({
      agentConfig: { systemPrompt: "role", graphWorkerSystemPrompt: "worker role" },
      graphWorkerActive: true,
      workerTools: {
        baseline: ["bash", "graph_submit_outcome"],
        grants: [],
        presentation: { mode: "discover" },
        proxies: [],
        delegationTools: WORKER_DELEGATION_GRAPH_TOOLS,
      },
      log: { debug() {} } as never,
    });
    expect(prompt).toContain("Worker entry points are bash, graph_submit_outcome, graph_declare, graph_wait, graph_status, graph_control, graph_worker_tools");
    expect(prompt).toContain("You may declare a sub-graph targeting only your own direct child sub-agents");
  });
});

function singleNodeGraph(name: string, nodeId: string, agent: string) {
  return {
    version: 3 as const,
    name,
    nodes: [{ id: nodeId, agent, prompt: `Run ${nodeId}`, outcomes: [{ id: "done" }] }],
    edges: [],
  };
}

async function hostFixture() {
  const dir = mkdtempSync(join(tmpdir(), "pi-worker-delegation-"));
  tmpDirs.push(dir);
  const storeRoot = join(dir, "store");
  mkdirSync(storeRoot);
  const rolesFixture = makeRoles();
  const dispatched: Array<{ request: OutcomeDispatchRequest; sessionId: string }> = [];
  const sessionAgents = new Map<string, string>();
  let host: OutcomeHost | undefined;
  host = OutcomeHost.open({
    workspaceDir: dir,
    storeRoot,
    deliver: (request, effect) => {
      const sessionId = `worker-${request.attemptId.replace(/[^a-zA-Z0-9._-]/g, "-")}`;
      sessionAgents.set(sessionId, request.agent);
      dispatched.push({ request, sessionId });
      host?.confirmExecution(effect, { executionId: sessionId });
    },
    validators: createValidatorRegistry([]),
    declareInvocationIdentity: false,
    workerSessionOf: execution => execution.executionId,
    workerDelegationToolsOf: (_invocation, workerAgent) =>
      workerDelegationToolsForRole(rolesFixture.roles, workerAgent, PUBLISHED),
  });
  const waiter = new GraphWait(storeRoot);
  const toolset = createGraphToolSet({
    stateDir: dir,
    credentialIsolation: host.credentialIsolation,
    hostIdentity: host.workerIdentity,
    outcomeDispatch: host.dispatch,
    outcomeValidators: createValidatorRegistry([]),
    outcomeArtifactRoot: dir,
    onGraphDeclared: (graphId, sessionId, agent) =>
      host!.startDeclaredGraph(graphId, { sessionId, agent }),
  });
  const agentOf = (sessionId?: string) => (sessionId ? sessionAgents.get(sessionId) ?? "" : "");
  const isWorker = (sessionId?: string) => Boolean(sessionId && host?.workerPrincipalOf(sessionId));
  const tools = bindRoleVisibility(host.bindTools({
    ...createOutcomeGraphTools(toolset, { getEffectiveAgent: agentOf }),
    graph_wait: createGraphWaitTool(waiter),
  }, agentOf), rolesFixture.roles, agentOf, isWorker);
  const channel = await openGraphWorkerChannel(tools, dir, storeRoot, {
    routeDir: join(dir, "routes"),
    delegationToolsOf(context) {
      const principal = host?.workerPrincipalOf(context.sessionID);
      return principal === undefined ? undefined : host?.workerToolGrantOf(principal).delegationTools;
    },
  });
  const context = (sessionID: string, agent = ""): CanonicalToolContext => ({
    sessionID, messageID: "m", agent, directory: dir, worktree: dir,
    abort: new AbortController().signal, metadata() {}, async ask() {},
  });
  return {
    dir, storeRoot, host, waiter, tools, channel, dispatched, context,
    close: () => { channel.close(); waiter.close(); host?.close(); },
  };
}

describe("Pi worker channel host boundary", () => {
  it("serves granted delegation tools and keeps ownership, direct-child and credential rules in the shared host", async () => {
    const f = await hostFixture();
    try {
      const declared = await f.tools.graph_declare.execute(
        { declaration: singleNodeGraph("g-root", "coord", "coordinator") },
        f.context("root", "root-role"),
      );
      expect(JSON.parse(String(declared)).start.kind).toBe("started");
      const rootDispatch = f.dispatched.find(entry => entry.request.graphId === "g-root")!;
      const principal = f.host.workerPrincipalOf(rootDispatch.sessionId)!;
      expect(principal.attemptId).toBe(rootDispatch.request.attemptId);
      expect(f.host.workerToolGrantOf(principal).delegationTools).toEqual(WORKER_DELEGATION_GRAPH_TOOLS);

      const coordinatorGrant = f.channel.issue(rootDispatch.sessionId, "coordinator");
      // The worker can declare only for its own direct private child.
      for (const target of ["coordinator", "coordinator--leaf--missing", "disabled--leaf"]) {
        const refused = String(await invokeGraphWorkerChannel(coordinatorGrant, "graph_declare", {
          declaration: singleNodeGraph(`g-bad-${target}`, "x", target),
        }));
        expect(refused).toContain("refused");
      }
      expect(f.dispatched).toHaveLength(1);
      const childDecl = JSON.parse(String(await invokeGraphWorkerChannel(coordinatorGrant, "graph_declare", {
        declaration: singleNodeGraph("g-child", "leaf", "coordinator--leaf"),
      })));
      expect(childDecl.start.kind).toBe("started");
      expect(f.dispatched).toHaveLength(2);
      const childDispatch = f.dispatched.find(entry => entry.request.graphId === "g-child")!;
      expect(childDispatch.request.agent).toBe("coordinator--leaf");

      // Leaf worker has no delegation grant: the channel refuses every graph tool but submission.
      const leafGrant = f.channel.issue(childDispatch.sessionId, "coordinator--leaf");
      const leafPrincipal = f.host.workerPrincipalOf(childDispatch.sessionId)!;
      expect(f.host.workerToolGrantOf(leafPrincipal).delegationTools).toEqual([]);
      for (const name of ["graph_declare", "graph_wait", "graph_status", "graph_control", "graph_audit"]) {
        await expect(invokeGraphWorkerChannel(leafGrant, name, {})).rejects.toThrow("403");
      }
      // The coordinator cannot read or control the parent graph it does not own.
      const parentStatus = String(await invokeGraphWorkerChannel(coordinatorGrant, "graph_status", {
        graph_id: "g-root", format: "json",
      }));
      expect(parentStatus).not.toContain('"graphId": "g-root"');
      expect(parentStatus).not.toContain(rootDispatch.request.credential);
      const parentControl = JSON.parse(String(await invokeGraphWorkerChannel(coordinatorGrant, "graph_control", {
        graph_id: "g-root", command: "cancel", reason: "not mine",
      })));
      expect(parentControl.kind).toBe("refused");
      expect(parentControl.refusals[0].code).toBe("control-not-authorized");
      // graph_wait is served for the worker's own child graph (ownership enforced by the host body).
      await expect(invokeGraphWorkerChannel(coordinatorGrant, "graph_wait", {
        graph_id: "g-root", timeout_ms: 50,
      })).rejects.toThrow("400");

      // A forged credential never settles the attempt.
      let forged = "";
      try {
        forged = String(await invokeGraphWorkerChannel(leafGrant, "graph_submit_outcome", {
          graph_id: "g-child", node_id: "leaf", outcome_id: "done", credential: "forged",
        }));
      } catch (error) {
        forged = String(error);
      }
      expect(forged).not.toContain('"decision": "accepted"');
      const submitted = JSON.parse(String(await invokeGraphWorkerChannel(leafGrant, "graph_submit_outcome", {
        graph_id: "g-child", node_id: "leaf", outcome_id: "done",
        credential: childDispatch.request.credential,
      })));
      expect(submitted.decision).toBe("accepted");
      const waited = JSON.parse(String(await invokeGraphWorkerChannel(coordinatorGrant, "graph_wait", {
        graph_id: "g-child", timeout_ms: 5_000,
      })));
      expect(waited.status).toBe("complete");
    } finally {
      f.close();
    }
  });
});
