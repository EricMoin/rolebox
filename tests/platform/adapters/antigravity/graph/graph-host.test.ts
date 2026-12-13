import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type { ResolvedRole } from "../../../../../src/types.ts";
import type { ToolResult } from "../../../../../src/platform/types.ts";
import type { AntigravitySubagentDispatch } from "../../../../../src/platform/adapters/antigravity/graph/graph-host.ts";
import {
  declareHostDrivenSingle,
  executeToolJson,
  executeToolRaw,
  leadRole,
  makeConversationServiceFetch,
  makeTrackedTempDirs,
  openGraphHostHarness,
  otherRole,
  parseToolResult,
  type GraphHostHarness,
} from "./graph-host-fixtures.ts";

let workspaceDir: string;
let storeRoot: string;
let stateDir: string;
const tempDirs = makeTrackedTempDirs();

beforeEach(() => {
  workspaceDir = tempDirs.make("rolebox-agy-graph-ws-");
  storeRoot = tempDirs.make("rolebox-agy-graph-store-");
  stateDir = tempDirs.make("rolebox-agy-graph-state-");
});

afterEach(() => {
  tempDirs.cleanup();
});

function openConversationServiceHarness(options: {
  readonly roles?: readonly ResolvedRole[];
  readonly conversationId?: string;
  readonly handleDelete?: boolean;
  readonly sessionPollIntervalMs?: number;
} = {}): {
  readonly harness: GraphHostHarness;
  readonly conversationService: ReturnType<typeof makeConversationServiceFetch>;
} {
  const conversationService = makeConversationServiceFetch({
    ...(options.conversationId === undefined ? {} : { conversationId: options.conversationId }),
    ...(options.handleDelete === undefined ? {} : { handleDelete: options.handleDelete }),
  });
  const harness = openGraphHostHarness({
    workspaceDir,
    stateDir,
    storeRoot,
    roles: options.roles ?? [leadRole, otherRole],
    fetch: conversationService.fetch,
    sessionPollIntervalMs: options.sessionPollIntervalMs ?? 25,
  });
  return { harness, conversationService };
}

function validGraphDeclaration(): Record<string, unknown> {
  return {
    version: 3,
    name: "valid-graph",
    budget: { max_executions: 4 },
    nodes: [
      {
        id: "step1",
        agent: "lead--worker",
        prompt: "Verify the patch.",
        outcomes: [{ id: "done" }, { id: "failed" }],
        completion: { mode: "explicit" },
        budget: { timeout_ms: 60_000 },
      },
    ],
    edges: [],
  };
}

interface LaunchedConversationGraph {
  readonly declaredRaw: ToolResult;
  readonly prompt: ReturnType<typeof makeConversationServiceFetch>["createdPrompts"][number];
  readonly launchMarker: string;
  readonly credential: string;
  readonly graphId: string;
  readonly nodeId: string;
}

async function launchValidConversationGraph(
  harness: GraphHostHarness,
  conversationService: ReturnType<typeof makeConversationServiceFetch>,
): Promise<LaunchedConversationGraph> {
  const tools = harness.graphHost.createTools();
  const parentCtx = harness.context("parent-conv", "lead");
  const declaredRaw = await executeToolRaw(
    tools,
    "graph_declare",
    { declaration: validGraphDeclaration() },
    parentCtx,
  );
  await expect.poll(() => conversationService.createdPrompts.length, { timeout: 2000, interval: 15 }).toBe(1);
  const prompt = conversationService.createdPrompts[0]!;
  const launchMarker = /rolebox-worker-launch:([a-f0-9-]+)/i.exec(prompt.text)?.[1];
  const credential = /credential:\s*(\S+)/.exec(prompt.text)?.[1];
  const graphId = /graph_id:\s*(\S+)/.exec(prompt.text)?.[1];
  const nodeId = /node_id:\s*(\S+)/.exec(prompt.text)?.[1];
  if (
    launchMarker === undefined ||
    credential === undefined ||
    graphId === undefined ||
    nodeId === undefined
  ) {
    throw new Error("fixture: the delivered prompt carried an incomplete attempt handoff");
  }
  return { declaredRaw, prompt, launchMarker, credential, graphId, nodeId };
}

function twoWaveDagDeclaration(): Record<string, unknown> {
  return {
    version: 3,
    name: "host-driven-dag",
    nodes: [
      {
        id: "apply",
        agent: "lead--worker",
        prompt: "Implement the change.",
        outcomes: [{ id: "applied" }],
        completion: { mode: "explicit" },
      },
      {
        id: "verify",
        agent: "lead--reviewer",
        prompt: "Verify the change.",
        outcomes: [{ id: "passed" }],
        completion: { mode: "explicit" },
      },
    ],
    edges: [{ from: "apply", outcome: "applied", to: "verify" }],
  };
}

interface TwoWaveDeclaration {
  execution_mode: string;
  pending_subagent_dispatches: AntigravitySubagentDispatch[];
}

async function declareTwoWaveDag(
  harness: GraphHostHarness,
): Promise<TwoWaveDeclaration & { readonly tools: ReturnType<GraphHostHarness["graphHost"]["createTools"]>; readonly parentCtx: ReturnType<GraphHostHarness["context"]> }> {
  const tools = harness.graphHost.createTools();
  const parentCtx = harness.context("parent-host-driven", "lead");
  const declared = await executeToolJson<TwoWaveDeclaration>(
    tools,
    "graph_declare",
    { declaration: twoWaveDagDeclaration() },
    parentCtx,
  );
  return { ...declared, tools, parentCtx };
}

async function runWaveOneToWaveTwoDispatch(harness: GraphHostHarness) {
  const { pending_subagent_dispatches, tools, parentCtx } = await declareTwoWaveDag(harness);
  const wave1 = pending_subagent_dispatches[0]!;
  // Parent invokes Wave 1 via native invoke_subagent -> PostToolUse marks token dispatched.
  await harness.hook({
    hookEventName: "PostToolUse",
    conversationId: "parent-host-driven",
    cwd: harness.workspaceDir,
    toolCall: { name: "invoke_subagent", args: { ...wave1.invoke_subagent } },
  });

  // Start graph_wait in flight while Wave 1 runs in the background.
  const waitWave2Promise = executeToolRaw(
    tools,
    "graph_wait",
    { graph_id: "host-driven-dag", timeout_ms: 3000 },
    parentCtx,
  );

  // Child subagent SessionStart consumes single-use launch token and records host-trusted confirmation.
  await harness.hook({
    hookEventName: "SessionStart",
    conversationId: "worker-wave1-conv",
    cwd: harness.workspaceDir,
    lastUserInput: wave1.invoke_subagent.Prompt,
  });

  // Wave 1 worker submits outcome -> accepted, triggers Wave 2 dispatch and wakes graph_wait!
  const wave1Cred = /credential:\s*(\S+)/.exec(wave1.invoke_subagent.Prompt)![1]!;
  const wave1Submit = await executeToolJson<{ decision: string }>(
    tools,
    "graph_submit_outcome",
    {
      graph_id: "host-driven-dag",
      node_id: "apply",
      outcome_id: "applied",
      credential: wave1Cred,
      data: { summary: "Applied cleanly" },
    },
    harness.context("worker-wave1-conv", "lead--worker"),
  );
  const wave2Wait = parseToolResult<{
    status: string;
    pending_subagent_dispatches: AntigravitySubagentDispatch[];
  }>(await waitWave2Promise);
  const wave2 = wave2Wait.pending_subagent_dispatches[0]!;
  return { tools, parentCtx, wave1, wave1Submit, wave2Wait, wave2 };
}

describe("AntigravityGraphHost", () => {
  it.each([
    {
      label: "another role's private child",
      declaration: () => ({
        id: "forbidden-target",
        nodes: [{ id: "n1", agent: "other--secret", task: "Leak", outcomes: ["done"] }],
        edges: [],
      }),
      error: "public roles or a direct private child",
    },
    {
      label: "a non-native tool presentation",
      declaration: () => ({
        id: "bad-presentation",
        nodes: [
          {
            id: "n1",
            agent: "lead--worker",
            task: "Work",
            outcomes: ["done"],
            toolPresentation: { mode: "discover" },
          },
        ],
        edges: [],
      }),
      error: "native tool presentation only",
    },
    {
      label: "a token/cost budget",
      declaration: () => ({
        id: "bad-budget",
        nodes: [
          {
            id: "n1",
            agent: "lead--worker",
            task: "Work",
            outcomes: ["done"],
            budget: { max_input_tokens: 1000 },
          },
        ],
        edges: [],
      }),
      error: "measured token/cost usage",
    },
  ])("refuses $label graph target declarations", async ({ declaration, error }) => {
    const { harness } = openConversationServiceHarness();
    try {
      const tools = harness.graphHost.createTools();
      const parentCtx = harness.context("parent-conv", "lead");
      await expect(
        executeToolRaw(tools, "graph_declare", { declaration: declaration() }, parentCtx),
      ).rejects.toThrow(error);
    } finally {
      harness.close();
    }
  });

  it("launches a direct private child through ConversationService", async () => {
    const { harness, conversationService } = openConversationServiceHarness();
    try {
      const launched = await launchValidConversationGraph(harness, conversationService);
      expect(typeof launched.declaredRaw).toBe("string");
      expect(launched.prompt.model).toBe("flash");
      expect(launched.prompt.text).toContain("Do the assigned task.");
      expect(launched.prompt.text).toContain("graph_submit_outcome");

      // ConversationService launch keeps its marker token live for the late
      // SessionStart hook and records the confirmed worker + graph binding so
      // restart reconciliation can resolve the execution.
      expect(launched.launchMarker).toBeTruthy();
      expect(harness.stateStore.inspectWorkerLaunch(launched.launchMarker).kind).toBe("pending");
      const workerState = harness.stateStore.read(launched.prompt.id);
      expect(workerState?.isWorker).toBe(true);
      expect(workerState?.workerGraph).toMatchObject({ graphId: "valid-graph", nodeId: "step1" });
      expect(
        harness.stateStore.readConfirmedWorker("valid-graph", workerState!.workerGraph!.attemptId)
          ?.conversationId,
      ).toBe(launched.prompt.id);
      expect(launched.credential).toBeTruthy();
      expect(launched.graphId).toBe("valid-graph");
      expect(launched.nodeId).toBe("step1");
    } finally {
      harness.close();
    }
  });

  it("settles via graph_submit_outcome and completes graph_wait", async () => {
    const { harness, conversationService } = openConversationServiceHarness();
    try {
      const launched = await launchValidConversationGraph(harness, conversationService);
      const tools = harness.graphHost.createTools();
      const parentCtx = harness.context("parent-conv", "lead");
      const workerCtx = harness.context(launched.prompt.id, "lead--worker");
      const submitted = await executeToolJson<{ decision: string }>(
        tools,
        "graph_submit_outcome",
        {
          graph_id: launched.graphId,
          node_id: launched.nodeId,
          outcome_id: "done",
          credential: launched.credential,
          data: { summary: "Patch verified cleanly." },
        },
        workerCtx,
      );
      expect(submitted.decision).toBe("accepted");

      // Mark worker conversation idle and await completion via graph_wait.
      conversationService.setWorkerDone(true);
      const waited = await executeToolJson<{ status: string }>(
        tools,
        "graph_wait",
        { graph_id: "valid-graph", timeout_ms: 3000 },
        parentCtx,
      );
      expect(waited.status).toBe("complete");
    } finally {
      harness.close();
    }
  });

  it("declares a multi-wave host-driven DAG and scopes pending dispatches to the parent", async () => {
    // No ANTIGRAVITY_LS_ADDRESS / ANTIGRAVITY_CSRF_TOKEN -> host-driven subagent mode.
    const harness = openGraphHostHarness({
      workspaceDir,
      stateDir,
      storeRoot,
      roles: [leadRole, otherRole],
      env: {},
      pollIntervalMs: 20,
    });
    try {
      expect(harness.graphHost.useConversationService).toBe(false);
      const { execution_mode, pending_subagent_dispatches, tools, parentCtx } =
        await declareTwoWaveDag(harness);
      expect(execution_mode).toBe("antigravity_subagent");
      expect(pending_subagent_dispatches).toHaveLength(1);

      const wave1 = pending_subagent_dispatches[0]!;
      expect(wave1.node_id).toBe("apply");
      expect(wave1.agent).toBe("lead--worker");
      expect(wave1.define_subagent).toMatchObject({
        Name: "rolebox--lead--worker",
        EnableMCPTools: true,
        EnableWriteTools: true,
        EnableSubagentTools: false,
      });
      expect(wave1.invoke_subagent.TypeName).toBe("rolebox--lead--worker");
      expect(wave1.invoke_subagent.Model).toBe("flash");
      expect(wave1.invoke_subagent.Prompt).toContain(`rolebox-worker-launch:${wave1.launch_token}`);

      // Security check: an unrelated session never receives pending_subagent_dispatches.
      expect(harness.graphHost.pendingDispatchesFor("host-driven-dag", "unrelated-conv")).toEqual([]);

      // Calling graph_wait before launching Wave 1 returns dispatch_required immediately (no hang).
      const preLaunchWait = await executeToolJson<{
        status: string;
        pending_subagent_dispatches: AntigravitySubagentDispatch[];
      }>(
        tools,
        "graph_wait",
        { graph_id: "host-driven-dag", timeout_ms: 2000 },
        parentCtx,
      );
      expect(preLaunchWait.status).toBe("dispatch_required");
      expect(preLaunchWait.pending_subagent_dispatches[0]?.node_id).toBe("apply");
    } finally {
      harness.close();
    }
  });

  it("refuses a forged submit credential from an unconfirmed session in host-driven mode", async () => {
    const harness = openGraphHostHarness({
      workspaceDir,
      stateDir,
      storeRoot,
      roles: [leadRole, otherRole],
      env: {},
      pollIntervalMs: 20,
    });
    try {
      const { pending_subagent_dispatches, tools } = await declareTwoWaveDag(harness);
      const wave1 = pending_subagent_dispatches[0]!;
      await harness.hook({
        hookEventName: "PostToolUse",
        conversationId: "parent-host-driven",
        cwd: workspaceDir,
        toolCall: { name: "invoke_subagent", args: { ...wave1.invoke_subagent } },
      });

      // Forged/unconfirmed session presenting Wave 1 credential must be refused.
      const wave1Cred = /credential:\s*(\S+)/.exec(wave1.invoke_subagent.Prompt)![1]!;
      const forged = await executeToolJson<{ decision?: string; refusals?: unknown[] }>(
        tools,
        "graph_submit_outcome",
        {
          graph_id: "host-driven-dag",
          node_id: "apply",
          outcome_id: "applied",
          credential: wave1Cred,
          data: { forged: true },
        },
        harness.context("impostor-conv", "lead--worker"),
      );
      expect(forged.decision).toBeUndefined();
      expect(forged.refusals?.length).toBeGreaterThan(0);
    } finally {
      harness.close();
    }
  });

  it("accepts wave 1 and wakes graph_wait with the read-only wave 2 dispatch", async () => {
    const harness = openGraphHostHarness({
      workspaceDir,
      stateDir,
      storeRoot,
      roles: [leadRole, otherRole],
      env: {},
      pollIntervalMs: 20,
    });
    try {
      const { wave1Submit, wave2Wait, wave2 } = await runWaveOneToWaveTwoDispatch(harness);
      expect(harness.stateStore.read("worker-wave1-conv")).toMatchObject({
        activeRoleId: "lead--worker",
        isWorker: true,
      });
      expect(wave1Submit.decision).toBe("accepted");

      expect(wave2Wait.status).toBe("dispatch_required");
      expect(wave2Wait.pending_subagent_dispatches).toHaveLength(1);
      expect(wave2.node_id).toBe("verify");
      expect(wave2.agent).toBe("lead--reviewer");
      // Read-only private child gets EnableWriteTools: false natively!
      expect(wave2.define_subagent).toMatchObject({
        Name: "rolebox--lead--reviewer",
        EnableMCPTools: true,
        EnableWriteTools: false,
        EnableSubagentTools: false,
      });
    } finally {
      harness.close();
    }
  });

  it("correlates wave 2 via PreInvocation without lastUserInput and completes the graph", async () => {
    const harness = openGraphHostHarness({
      workspaceDir,
      stateDir,
      storeRoot,
      roles: [leadRole, otherRole],
      env: {},
      pollIntervalMs: 20,
    });
    try {
      const { tools, parentCtx, wave2 } = await runWaveOneToWaveTwoDispatch(harness);

      // Simulate SessionStart omitting lastUserInput; PreInvocation still correlates the worker!
      await harness.hook({
        hookEventName: "SessionStart",
        conversationId: "worker-wave2-conv",
        cwd: workspaceDir,
      });
      await harness.hook({
        hookEventName: "PreInvocation",
        conversationId: "worker-wave2-conv",
        cwd: workspaceDir,
        lastUserInput: wave2.invoke_subagent.Prompt,
      });

      const wave2Cred = /credential:\s*(\S+)/.exec(wave2.invoke_subagent.Prompt)![1]!;
      const wave2Submit = await executeToolJson<{ decision: string }>(
        tools,
        "graph_submit_outcome",
        {
          graph_id: "host-driven-dag",
          node_id: "verify",
          outcome_id: "passed",
          credential: wave2Cred,
          data: { verified: true },
        },
        harness.context("worker-wave2-conv", "lead--reviewer"),
      );
      expect(wave2Submit.decision).toBe("accepted");

      const finalWait = await executeToolJson<{ status: string }>(
        tools,
        "graph_wait",
        { graph_id: "host-driven-dag", timeout_ms: 2000 },
        parentCtx,
      );
      expect(finalWait.status).toBe("complete");
    } finally {
      harness.close();
    }
  });

  it("observes worker failure via Stop hook in host-driven mode without hanging graph_wait", async () => {
    const harness = openGraphHostHarness({
      workspaceDir,
      stateDir,
      storeRoot,
      roles: [leadRole],
      env: {},
      pollIntervalMs: 20,
    });
    try {
      const tools = harness.graphHost.createTools();
      const parentCtx = harness.context("parent-fail-test", "lead");
      const declared = await declareHostDrivenSingle(tools, parentCtx, {
        name: "host-driven-fail",
        prompt: "Attempt work.",
      });
      const dispatch = declared.pending_subagent_dispatches[0]!;

      await harness.hook({
        hookEventName: "PostToolUse",
        conversationId: "parent-fail-test",
        cwd: workspaceDir,
        toolCall: { name: "invoke_subagent", args: { ...dispatch.invoke_subagent } },
      });
      await harness.hook({
        hookEventName: "SessionStart",
        conversationId: "worker-crashed-conv",
        cwd: workspaceDir,
        lastUserInput: dispatch.invoke_subagent.Prompt,
      });
      await harness.hook({
        hookEventName: "Stop",
        conversationId: "worker-crashed-conv",
        cwd: workspaceDir,
        terminationReason: "ERROR",
        error: "Subagent crashed before submitting outcome",
        fullyIdle: true,
        continuationActive: false,
      });

      const waited = await executeToolJson<{ status: string }>(
        tools,
        "graph_wait",
        { graph_id: "host-driven-fail", timeout_ms: 2000 },
        parentCtx,
      );
      expect(waited.status).toBe("attention");
      const status = await executeToolJson<{
        decisions?: Array<{ command: string; nodeId?: string; attemptId?: string; reason?: string }>;
      }>(tools, "graph_status", { graph_id: "host-driven-fail", format: "json" }, parentCtx);
      expect(status.decisions?.find((decision) => decision.command === "failure")).toMatchObject({
        nodeId: "step1",
        attemptId: "step1#1",
        reason: expect.stringContaining("Subagent crashed before submitting outcome"),
      });
    } finally {
      harness.close();
    }
  });

  it("does not resurface a dispatched attempt after its launch token TTL expires", async () => {
    const harness = openGraphHostHarness({
      workspaceDir,
      stateDir,
      storeRoot,
      roles: [leadRole],
      env: {},
      pollIntervalMs: 15,
      launchTtlMs: 1000,
    });
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const tools = harness.graphHost.createTools();
      const parentCtx = harness.context("parent-ttl", "lead");
      const declared = await declareHostDrivenSingle(tools, parentCtx, {
        name: "host-driven-ttl",
        prompt: "Work.",
      });
      const dispatch = declared.pending_subagent_dispatches[0]!;

      // Mark dispatched, then wait past TTL -> must NOT re-appear as pending_launch!
      await harness.hook({
        hookEventName: "PostToolUse",
        conversationId: "parent-ttl",
        cwd: workspaceDir,
        toolCall: { name: "invoke_subagent", args: { ...dispatch.invoke_subagent } },
      });
      // Advance past the launch token TTL instead of wall-clock sleeping.
      vi.setSystemTime(Date.now() + 1_100);

      await harness.graphHost.syncHostDrivenWorkers("host-driven-ttl");
      expect(harness.graphHost.pendingDispatchesFor("host-driven-ttl", "parent-ttl")).toEqual([]);
      const waited = await executeToolJson<{ status: string }>(
        tools,
        "graph_wait",
        { graph_id: "host-driven-ttl", timeout_ms: 1000 },
        parentCtx,
      );
      expect(waited.status).toBe("attention");
    } finally {
      vi.useRealTimers();
      harness.close();
    }
  });

  it("leaves a worker that stops normally without submitting unsettled and surfaces attention", async () => {
    const retryHarness = openGraphHostHarness({
      workspaceDir,
      stateDir,
      storeRoot: tempDirs.make("rolebox-agy-retry-store-"),
      roles: [leadRole],
      env: {},
      pollIntervalMs: 15,
    });
    try {
      const tools = retryHarness.graphHost.createTools();
      const parentCtx = retryHarness.context("parent-retry", "lead");
      const declared = await declareHostDrivenSingle(tools, parentCtx, {
        name: "host-driven-retry",
        prompt: "Work.",
      });
      const first = declared.pending_subagent_dispatches[0]!;

      // Worker confirms and stops normally WITHOUT calling graph_submit_outcome -> unsettled.
      await retryHarness.hook({
        hookEventName: "SessionStart",
        conversationId: "worker-retry-1",
        cwd: workspaceDir,
        lastUserInput: first.invoke_subagent.Prompt,
      });
      await retryHarness.hook({
        hookEventName: "Stop",
        conversationId: "worker-retry-1",
        cwd: workspaceDir,
        terminationReason: "NO_TOOL_CALL",
        fullyIdle: true,
        continuationActive: false,
      });

      const attention = await executeToolJson<{ status: string }>(
        tools,
        "graph_wait",
        { graph_id: "host-driven-retry", timeout_ms: 1000 },
        parentCtx,
      );
      expect(attention.status).toBe("attention");
    } finally {
      retryHarness.close();
    }
  });

  it("evicts the superseded attempt on graph_control retry and surfaces only the fresh dispatch", async () => {
    const retryHarness = openGraphHostHarness({
      workspaceDir,
      stateDir,
      storeRoot: tempDirs.make("rolebox-agy-retry-store-"),
      roles: [leadRole],
      env: {},
      pollIntervalMs: 15,
    });
    try {
      const tools = retryHarness.graphHost.createTools();
      const parentCtx = retryHarness.context("parent-retry", "lead");
      const declared = await declareHostDrivenSingle(tools, parentCtx, {
        name: "host-driven-retry",
        prompt: "Work.",
      });
      const first = declared.pending_subagent_dispatches[0]!;

      // Worker confirms and stops normally WITHOUT calling graph_submit_outcome -> unsettled.
      await retryHarness.hook({
        hookEventName: "SessionStart",
        conversationId: "worker-retry-1",
        cwd: workspaceDir,
        lastUserInput: first.invoke_subagent.Prompt,
      });
      await retryHarness.hook({
        hookEventName: "Stop",
        conversationId: "worker-retry-1",
        cwd: workspaceDir,
        terminationReason: "NO_TOOL_CALL",
        fullyIdle: true,
        continuationActive: false,
      });
      const attention = await executeToolJson<{ status: string }>(
        tools,
        "graph_wait",
        { graph_id: "host-driven-retry", timeout_ms: 1000 },
        parentCtx,
      );
      expect(attention.status).toBe("attention");

      // Retry the node -> must return ONLY the new attempt, never the superseded attempt #1.
      const retryParsed = await executeToolJson<{
        pending_subagent_dispatches?: AntigravitySubagentDispatch[];
      }>(
        tools,
        "graph_control",
        {
          graph_id: "host-driven-retry",
          command: "retry",
          node_id: "step1",
          reason: "Worker exited without submitting outcome",
        },
        parentCtx,
      );
      expect(retryParsed.pending_subagent_dispatches).toHaveLength(1);
      expect(retryParsed.pending_subagent_dispatches![0]!.attempt_id).not.toBe(first.attempt_id);
      expect(retryHarness.stateStore.inspectWorkerLaunch(first.launch_token).kind).toBe("absent");
    } finally {
      retryHarness.close();
    }
  });

  it("reports an unconfirmed dispatch as unrecoverable after an MCP restart", async () => {
    const restartStoreRoot = tempDirs.make("rolebox-agy-restart-store-");
    const host1 = openGraphHostHarness({
      workspaceDir,
      stateDir,
      storeRoot: restartStoreRoot,
      roles: [leadRole],
      env: {},
      pollIntervalMs: 15,
    });
    try {
      const tools1 = host1.graphHost.createTools();
      const parentCtx = host1.context("parent-restart", "lead");
      // Graph 1: unconfirmed when MCP restarts.
      await executeToolRaw(
        tools1,
        "graph_declare",
        {
          declaration: {
            version: 3,
            name: "lost-on-restart",
            nodes: [
              {
                id: "step1",
                agent: "lead--worker",
                prompt: "Never launched.",
                outcomes: [{ id: "done" }],
                completion: { mode: "explicit" },
              },
            ],
            edges: [],
          },
        },
        parentCtx,
      );
    } finally {
      host1.close();
    }

    // Simulate MCP server restart with a brand-new AntigravityGraphHost over the same storeRoot.
    const host2 = openGraphHostHarness({
      workspaceDir,
      stateDir,
      storeRoot: restartStoreRoot,
      roles: [leadRole],
      env: {},
      pollIntervalMs: 15,
    });
    try {
      const tools2 = host2.graphHost.createTools();
      const parentCtx = host2.context("parent-restart", "lead");
      // Unconfirmed graph immediately reports attention + unrecoverable_dispatches instead of hanging.
      const lostWait = await executeToolJson<{
        status: string;
        unrecoverable_dispatches?: Array<{ attempt_id: string }>;
      }>(tools2, "graph_wait", { graph_id: "lost-on-restart", timeout_ms: 1000 }, parentCtx);
      expect(lostWait.status).toBe("attention");
      expect(lostWait.unrecoverable_dispatches).toHaveLength(1);
    } finally {
      host2.close();
    }
  });

  it("recovers a confirmed worker's Stop error after an MCP restart and cleans its confirmation state", async () => {
    const restartStoreRoot = tempDirs.make("rolebox-agy-restart-store-");
    const host1 = openGraphHostHarness({
      workspaceDir,
      stateDir,
      storeRoot: restartStoreRoot,
      roles: [leadRole],
      env: {},
      pollIntervalMs: 15,
    });
    let confirmedDispatch: AntigravitySubagentDispatch;
    try {
      const tools1 = host1.graphHost.createTools();
      const parentCtx = host1.context("parent-restart", "lead");
      // Graph 2: worker confirms BEFORE MCP restarts, then crashes AFTER MCP restarts.
      const declared = await declareHostDrivenSingle(tools1, parentCtx, {
        name: "confirmed-on-restart",
        prompt: "Confirmed before restart.",
      });
      confirmedDispatch = declared.pending_subagent_dispatches[0]!;
      await host1.hook({
        hookEventName: "SessionStart",
        conversationId: "worker-survived-restart",
        cwd: workspaceDir,
        lastUserInput: confirmedDispatch.invoke_subagent.Prompt,
      });
    } finally {
      host1.close();
    }

    // Simulate MCP server restart with a brand-new AntigravityGraphHost over the same storeRoot.
    const host2 = openGraphHostHarness({
      workspaceDir,
      stateDir,
      storeRoot: restartStoreRoot,
      roles: [leadRole],
      env: {},
      pollIntervalMs: 15,
    });
    try {
      const tools2 = host2.graphHost.createTools();
      const parentCtx = host2.context("parent-restart", "lead");
      // Confirmed worker hits Stop ERROR after restart -> recovered and settled cleanly!
      await host2.hook({
        hookEventName: "Stop",
        conversationId: "worker-survived-restart",
        cwd: workspaceDir,
        terminationReason: "ERROR",
        error: "crashed after MCP restart",
        fullyIdle: true,
        continuationActive: false,
      });
      const recoveredWait = await executeToolJson<{ status: string }>(
        tools2,
        "graph_wait",
        { graph_id: "confirmed-on-restart", timeout_ms: 1000 },
        parentCtx,
      );
      expect(recoveredWait.status).toBe("attention");
      // Settled worker confirmation & terminal files are cleaned up.
      expect(
        host2.stateStore.readConfirmedWorker("confirmed-on-restart", confirmedDispatch.attempt_id),
      ).toBeNull();
      expect(
        host2.stateStore.readWorkerTerminal("confirmed-on-restart", confirmedDispatch.attempt_id),
      ).toBeNull();
    } finally {
      host2.close();
    }
  });
});

describe("AntigravityGraphHost timeout resource lifecycle", () => {
  it("releases the timed-out attempt's credential and process caches", async () => {
    const harness = openGraphHostHarness({
      workspaceDir,
      stateDir,
      storeRoot,
      roles: [leadRole],
      env: {},
      pollIntervalMs: 15,
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      const { graphHost } = harness;
      const tools = graphHost.createTools();
      const parentCtx = harness.context("parent-timeout", "lead");
      await executeToolRaw(
        tools,
        "graph_declare",
        {
          declaration: {
            version: 3,
            name: "host-driven-timeout",
            nodes: [{
              id: "only",
              agent: "lead--worker",
              prompt: "Work.",
              outcomes: [{ id: "done" }],
              completion: { mode: "explicit" },
              budget: { timeout_ms: 25 },
            }],
            edges: [],
          },
        },
        parentCtx,
      );
      const credentialIdentity = {
        graphId: "host-driven-timeout",
        nodeId: "only",
        attemptId: "only#1",
      };
      const internals = graphHost.host as unknown as {
        executions: { claimCount: number };
        runtimes: { pinnedCount: number };
      };
      expect(graphHost.host.credentials.has(credentialIdentity)).toBe(true);
      await vi.advanceTimersByTimeAsync(25);
      await vi.advanceTimersByTimeAsync(0);
      const status = await executeToolJson<{ decisions?: { command: string }[] }>(
        tools,
        "graph_status",
        { graph_id: "host-driven-timeout", format: "json" },
        parentCtx,
      );
      expect(status.decisions?.some(decision => decision.command === "timeout")).toBe(true);
      expect(graphHost.host.credentials.has(credentialIdentity)).toBe(false);
      expect(internals.executions.claimCount).toBe(0);
      expect(internals.runtimes.pinnedCount).toBe(0);
    } finally {
      vi.useRealTimers();
      harness.close();
    }
  });
});

describe("AntigravityGraphHost host-driven expiry and failure lifecycle", () => {
  it("evicts expired host-driven dispatches and records timeout after pendingDispatchesFor sees expiry", async () => {
    const harness = openGraphHostHarness({
      workspaceDir,
      stateDir,
      storeRoot,
      roles: [leadRole],
      env: {},
      pollIntervalMs: 10,
      launchTtlMs: 300,
    });
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const tools = harness.graphHost.createTools();
      const parentCtx = harness.context("parent-expire-readonly", "lead");
      const declared = await declareHostDrivenSingle(tools, parentCtx, {
        name: "host-driven-expire-readonly",
        prompt: "Work.",
      });
      const dispatch = declared.pending_subagent_dispatches[0]!;

      vi.setSystemTime(Date.now() + 450);
      // Listing expired work is read-only: it hides the entry without mutating
      // it into a terminal state the sync loop cannot evict.
      expect(
        harness.graphHost.pendingDispatchesFor(
          "host-driven-expire-readonly",
          "parent-expire-readonly",
        ),
      ).toEqual([]);
      expect(harness.stateStore.inspectWorkerLaunch(dispatch.launch_token).kind).toBe("expired");

      await harness.graphHost.syncHostDrivenWorkers("host-driven-expire-readonly");
      expect(harness.stateStore.inspectWorkerLaunch(dispatch.launch_token)).toEqual({ kind: "absent" });
      expect(
        harness.graphHost.pendingDispatchesFor(
          "host-driven-expire-readonly",
          "parent-expire-readonly",
        ),
      ).toEqual([]);

      const status = await executeToolJson<{ decisions?: Array<{ command: string }> }>(
        tools,
        "graph_status",
        { graph_id: "host-driven-expire-readonly", format: "json" },
        parentCtx,
      );
      expect(status.decisions?.some((decision) => decision.command === "timeout")).toBe(true);
    } finally {
      vi.useRealTimers();
      harness.close();
    }
  });

  it("clears unconsumed host-driven launch tokens when the graph host closes", async () => {
    const harness = openGraphHostHarness({
      workspaceDir,
      stateDir,
      storeRoot,
      roles: [leadRole],
      env: {},
      pollIntervalMs: 10,
    });
    try {
      const tools = harness.graphHost.createTools();
      const parentCtx = harness.context("parent-close", "lead");
      const declared = await declareHostDrivenSingle(tools, parentCtx, {
        name: "host-driven-close",
        prompt: "Work.",
      });
      const dispatch = declared.pending_subagent_dispatches[0]!;
      expect(harness.stateStore.inspectWorkerLaunch(dispatch.launch_token).kind).toBe("pending");
      harness.graphHost.close();
      expect(harness.stateStore.inspectWorkerLaunch(dispatch.launch_token)).toEqual({ kind: "absent" });
    } finally {
      harness.sessions.close();
    }
  });

  it("discards an unbound ConversationService worker when confirmExecution refuses binding", async () => {
    const conversationId = "worker-confirm-refused";
    const { harness, conversationService } = openConversationServiceHarness({
      roles: [leadRole],
      conversationId,
      handleDelete: true,
      sessionPollIntervalMs: 10,
    });
    const { stateStore, sessions, graphHost } = harness;
    const confirmSpy = vi.spyOn(graphHost.host, "confirmExecution").mockReturnValue(false);
    const reportSpy = vi.spyOn(graphHost.host, "reportDeliveryFailure");
    try {
      const tools = graphHost.createTools();
      const parentCtx = harness.context("parent-confirm-refused", "lead");
      await executeToolRaw(
        tools,
        "graph_declare",
        {
          declaration: {
            version: 3,
            name: "confirm-refused",
            nodes: [
              {
                id: "step1",
                agent: "lead--worker",
                prompt: "Work.",
                outcomes: [{ id: "done" }],
                completion: { mode: "explicit" },
              },
            ],
            edges: [],
          },
        },
        parentCtx,
      );
      await expect.poll(
        () =>
          conversationService.deletedIds.length > 0 &&
          reportSpy.mock.calls.length > 0 &&
          stateStore.read(conversationId)?.launchRejectedReason !== undefined,
        { timeout: 3_000, interval: 10 },
      ).toBe(true);
      expect(conversationService.deletedIds).toContain(conversationId);
      expect(reportSpy).toHaveBeenCalledWith(
        expect.anything(),
        expect.stringContaining("could not be bound to this attempt"),
      );
      expect(stateStore.read(conversationId)).toMatchObject({
        isWorker: true,
        activeRoleId: null,
      });
      expect(stateStore.read(conversationId)?.launchRejectedReason).toContain(
        "could not be bound to this attempt",
      );
      const attemptId = stateStore.read(conversationId)?.workerGraph?.attemptId;
      expect(attemptId).toBeTruthy();
      expect(stateStore.readConfirmedWorker("confirm-refused", attemptId!)).toBeNull();
      expect(sessions.executionState(conversationId).kind).toBe("unknown");
    } finally {
      confirmSpy.mockRestore();
      reportSpy.mockRestore();
      harness.close();
    }
  });
});
