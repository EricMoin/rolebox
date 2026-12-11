import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { ResolvedRole } from "../../../../../src/types.ts";
import type { CanonicalToolContext } from "../../../../../src/platform/types.ts";
import {
  AntigravityConversationClient,
  type FetchLike,
} from "../../../../../src/platform/adapters/antigravity/conversation-client.ts";
import { AntigravitySessionStateStore } from "../../../../../src/platform/adapters/antigravity/hooks/state.ts";
import { handleAntigravityHook } from "../../../../../src/platform/adapters/antigravity/hooks/handler.ts";
import { AntigravitySessionAdapter } from "../../../../../src/platform/adapters/antigravity/session.ts";
import {
  AntigravityGraphHost,
  type AntigravitySubagentDispatch,
} from "../../../../../src/platform/adapters/antigravity/graph/graph-host.ts";

let workspaceDir: string;
let storeRoot: string;
let stateDir: string;

const leadRole: ResolvedRole = {
  id: "lead",
  config: {
    name: "Lead",
    description: "Coordinates work.",
    prompt: "Coordinate workers.",
    model: "pro",
  },
  prompt: "Coordinate workers.",
  skills: [],
  functions: [],
  references: [],
  subagents: [
    {
      id: "lead--worker",
      parentId: "lead",
      inheritedFrom: {},
      config: {
        name: "Worker",
        description: "Direct private worker.",
        prompt: "Do the assigned task.",
        model: "flash",
      },
      prompt: "Do the assigned task.",
      skills: [],
      functions: [],
      references: [],
      subagents: [],
    },
    {
      id: "lead--reviewer",
      parentId: "lead",
      inheritedFrom: {},
      config: {
        name: "Read Only Reviewer",
        description: "Direct read-only verifier.",
        prompt: "Review without editing files.",
        model: "pro",
        tools: { edit: false, write: false, bash: false },
      },
      prompt: "Review without editing files.",
      skills: [],
      functions: [],
      references: [],
      subagents: [],
    },
  ],
};

const otherRole: ResolvedRole = {
  id: "other",
  config: {
    name: "Other",
    description: "Unrelated role.",
    prompt: "Other prompt.",
  },
  prompt: "Other prompt.",
  skills: [],
  functions: [],
  references: [],
  subagents: [
    {
      id: "other--secret",
      parentId: "other",
      inheritedFrom: {},
      config: {
        name: "Secret",
        description: "Foreign private child.",
        prompt: "Private.",
      },
      prompt: "Private.",
      skills: [],
      functions: [],
      references: [],
      subagents: [],
    },
    {
      id: "lead--reviewer",
      parentId: "lead",
      inheritedFrom: {},
      config: {
        name: "Read Only Reviewer",
        description: "Direct read-only verifier.",
        prompt: "Review without editing files.",
        model: "pro",
        tools: { edit: false, write: false, bash: false },
      },
      prompt: "Review without editing files.",
      skills: [],
      functions: [],
      references: [],
      subagents: [],
    },
  ],
};

function makeContext(sessionID: string, agent: string): CanonicalToolContext {
  return {
    sessionID,
    messageID: "msg-1",
    agent,
    directory: workspaceDir,
    worktree: workspaceDir,
    abort: new AbortController().signal,
    metadata() {},
    async ask() {},
  };
}

beforeEach(() => {
  workspaceDir = mkdtempSync(join(tmpdir(), "rolebox-agy-graph-ws-"));
  storeRoot = mkdtempSync(join(tmpdir(), "rolebox-agy-graph-store-"));
  stateDir = mkdtempSync(join(tmpdir(), "rolebox-agy-graph-state-"));
});

afterEach(() => {
  rmSync(workspaceDir, { recursive: true, force: true });
  rmSync(storeRoot, { recursive: true, force: true });
  rmSync(stateDir, { recursive: true, force: true });
});

describe("AntigravityGraphHost", () => {
  it("validates graph targets, launches worker via ConversationService, and settles via graph_submit_outcome + graph_wait", async () => {
    const createdPrompts: Array<{ id: string; model?: string; text: string }> = [];
    let workerDone = false;

    const fakeFetch: FetchLike = async (url, init) => {
      const body = init?.body ? (JSON.parse(init.body) as Record<string, unknown>) : {};
      if (url.endsWith("/CreateConversation")) {
        const id = `worker-conv-${createdPrompts.length + 1}`;
        const promptItems = Array.isArray(body.prompt) ? body.prompt : [];
        const text = typeof promptItems[0]?.text === "string" ? promptItems[0].text : "";
        createdPrompts.push({
          id,
          model: typeof body.model === "string" ? body.model : undefined,
          text,
        });
        return {
          ok: true,
          status: 200,
          statusText: "OK",
          async text() {
            return JSON.stringify({
              conversation: { id, state: { runState: "RUN_STATE_RUNNING" } },
            });
          },
        };
      }
      if (url.endsWith("/GetConversation")) {
        return {
          ok: true,
          status: 200,
          statusText: "OK",
          async text() {
            return JSON.stringify({
              id: body.conversationId,
              state: { runState: workerDone ? "RUN_STATE_IDLE" : "RUN_STATE_RUNNING" },
            });
          },
        };
      }
      return { ok: false, status: 404, statusText: "Not Found", async text() { return ""; } };
    };

    const client = new AntigravityConversationClient({
      address: "127.0.0.1:5387",
      csrfToken: "csrf",
      fetch: fakeFetch,
    });
    const stateStore = new AntigravitySessionStateStore({ stateDir });
    const sessions = new AntigravitySessionAdapter({
      directory: workspaceDir,
      roles: [leadRole, otherRole],
      client,
      stateStore,
      pollIntervalMs: 25,
    });
    const graphHost = new AntigravityGraphHost({
      directory: workspaceDir,
      storeRoot,
      roles: [leadRole, otherRole],
      sessions,
    });

    try {
      const tools = graphHost.createTools();
      const parentCtx = makeContext("parent-conv", "lead");

      // Refuses another role's private child.
      await expect(
        tools.graph_declare.execute(
          {
            declaration: {
              id: "forbidden-target",
              nodes: [{ id: "n1", agent: "other--secret", task: "Leak", outcomes: ["done"] }],
              edges: [],
            },
          },
          parentCtx,
        ),
      ).rejects.toThrow("public roles or a direct private child");

      // Refuses non-native toolPresentation.
      await expect(
        tools.graph_declare.execute(
          {
            declaration: {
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
            },
          },
          parentCtx,
        ),
      ).rejects.toThrow("native tool presentation only");

      // Refuses token/cost budgets.
      await expect(
        tools.graph_declare.execute(
          {
            declaration: {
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
            },
          },
          parentCtx,
        ),
      ).rejects.toThrow("measured token/cost usage");

      // Declares valid graph targeting direct private child `lead--worker`.
      const declaredRaw = await tools.graph_declare.execute(
        {
          declaration: {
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
          },
        },
        parentCtx,
      );
      expect(typeof declaredRaw).toBe("string");

      // Wait briefly for async delivery to call CreateConversation.
      const deadline = Date.now() + 2000;
      while (createdPrompts.length === 0 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 15));
      }
      expect(createdPrompts).toHaveLength(1);
      expect(createdPrompts[0]?.model).toBe("flash");
      expect(createdPrompts[0]?.text).toContain("Do the assigned task.");
      expect(createdPrompts[0]?.text).toContain("graph_submit_outcome");

      // ConversationService launch keeps its marker token live for the late
      // SessionStart hook and records the confirmed worker + graph binding so
      // restart reconciliation can resolve the execution.
      const launchMarker = /rolebox-worker-launch:([a-f0-9-]+)/i.exec(createdPrompts[0]!.text)?.[1];
      expect(launchMarker).toBeTruthy();
      expect(stateStore.inspectWorkerLaunch(launchMarker!).kind).toBe("pending");
      const workerState = stateStore.read(createdPrompts[0]!.id);
      expect(workerState?.isWorker).toBe(true);
      expect(workerState?.workerGraph).toMatchObject({ graphId: "valid-graph", nodeId: "step1" });
      expect(
        stateStore.readConfirmedWorker("valid-graph", workerState!.workerGraph!.attemptId)?.conversationId,
      ).toBe(createdPrompts[0]!.id);

      // Extract attempt credential from the delivered prompt and submit outcome as worker.
      const credMatch = /credential:\s*(\S+)/.exec(createdPrompts[0]!.text);
      const graphIdMatch = /graph_id:\s*(\S+)/.exec(createdPrompts[0]!.text);
      const nodeIdMatch = /node_id:\s*(\S+)/.exec(createdPrompts[0]!.text);
      expect(credMatch?.[1]).toBeTruthy();
      expect(graphIdMatch?.[1]).toBe("valid-graph");
      expect(nodeIdMatch?.[1]).toBe("step1");

      const workerCtx = makeContext(createdPrompts[0]!.id, "lead--worker");
      const submitted = await tools.graph_submit_outcome.execute(
        {
          graph_id: graphIdMatch![1],
          node_id: nodeIdMatch![1],
          outcome_id: "done",
          credential: credMatch![1],
          data: { summary: "Patch verified cleanly." },
        },
        workerCtx,
      );
      const submittedJson = JSON.parse(
        typeof submitted === "string" ? submitted : submitted.output,
      ) as { decision: string };
      expect(submittedJson.decision).toBe("accepted");

      // Mark worker conversation idle and await completion via graph_wait.
      workerDone = true;
      const waited = await tools.graph_wait.execute(
        { graph_id: "valid-graph", timeout_ms: 3000 },
        parentCtx,
      );
      const waitedJson = JSON.parse(typeof waited === "string" ? waited : waited.output) as {
        status: string;
      };
      expect(waitedJson.status).toBe("complete");
    } finally {
      graphHost.close();
      sessions.close();
    }
  });

  it("runs multi-wave graphs in host-driven invoke_subagent mode without LS credentials", async () => {
    // No ANTIGRAVITY_LS_ADDRESS / ANTIGRAVITY_CSRF_TOKEN -> host-driven subagent mode.
    const stateStore = new AntigravitySessionStateStore({ stateDir });
    const sessions = new AntigravitySessionAdapter({
      directory: workspaceDir,
      roles: [leadRole, otherRole],
      env: {},
      stateStore,
      pollIntervalMs: 20,
    });
    const graphHost = new AntigravityGraphHost({
      directory: workspaceDir,
      storeRoot,
      roles: [leadRole, otherRole],
      sessions,
      env: {},
      pollIntervalMs: 20,
    });

    try {
      expect(graphHost.useConversationService).toBe(false);
      const tools = graphHost.createTools();
      const parentCtx = makeContext("parent-host-driven", "lead");
      const loadRoles = async () => [leadRole, otherRole];

      // 1. Declare a 2-wave DAG: apply (write-enabled private child) -> verify (read-only private child).
      const declaredRaw = await tools.graph_declare.execute(
        {
          declaration: {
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
          },
        },
        parentCtx,
      );
      const declared = JSON.parse(typeof declaredRaw === "string" ? declaredRaw : declaredRaw.output) as {
        execution_mode: string;
        pending_subagent_dispatches: AntigravitySubagentDispatch[];
      };
      expect(declared.execution_mode).toBe("antigravity_subagent");
      expect(declared.pending_subagent_dispatches).toHaveLength(1);

      const wave1 = declared.pending_subagent_dispatches[0]!;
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
      expect(graphHost.pendingDispatchesFor("host-driven-dag", "unrelated-conv")).toEqual([]);

      // 2. Calling graph_wait before launching Wave 1 returns dispatch_required immediately (no hang).
      const preLaunchWaitRaw = await tools.graph_wait.execute(
        { graph_id: "host-driven-dag", timeout_ms: 2000 },
        parentCtx,
      );
      const preLaunchWait = JSON.parse(
        typeof preLaunchWaitRaw === "string" ? preLaunchWaitRaw : preLaunchWaitRaw.output,
      ) as { status: string; pending_subagent_dispatches: AntigravitySubagentDispatch[] };
      expect(preLaunchWait.status).toBe("dispatch_required");
      expect(preLaunchWait.pending_subagent_dispatches[0]?.node_id).toBe("apply");

      // 3. Parent invokes Wave 1 via native invoke_subagent -> PostToolUse marks token dispatched.
      await handleAntigravityHook(
        {
          hookEventName: "PostToolUse",
          conversationId: "parent-host-driven",
          cwd: workspaceDir,
          toolCall: { name: "invoke_subagent", args: { ...wave1.invoke_subagent } },
        },
        { stateStore, loadRoles },
      );

      // Start graph_wait in flight while Wave 1 runs in the background.
      const waitWave2Promise = tools.graph_wait.execute(
        { graph_id: "host-driven-dag", timeout_ms: 3000 },
        parentCtx,
      );

      // Forged/unconfirmed session presenting Wave 1 credential must be refused.
      const wave1Cred = /credential:\s*(\S+)/.exec(wave1.invoke_subagent.Prompt)![1]!;
      const forgedRaw = await tools.graph_submit_outcome.execute(
        {
          graph_id: "host-driven-dag",
          node_id: "apply",
          outcome_id: "applied",
          credential: wave1Cred,
          data: { forged: true },
        },
        makeContext("impostor-conv", "lead--worker"),
      );
      const forged = JSON.parse(typeof forgedRaw === "string" ? forgedRaw : forgedRaw.output) as {
        decision?: string;
        refusals?: unknown[];
      };
      expect(forged.decision).toBeUndefined();
      expect(forged.refusals?.length).toBeGreaterThan(0);

      // 4. Child subagent SessionStart consumes single-use launch token and records host-trusted confirmation.
      await handleAntigravityHook(
        {
          hookEventName: "SessionStart",
          conversationId: "worker-wave1-conv",
          cwd: workspaceDir,
          lastUserInput: wave1.invoke_subagent.Prompt,
        },
        { stateStore, loadRoles },
      );
      expect(stateStore.read("worker-wave1-conv")).toMatchObject({
        activeRoleId: "lead--worker",
        isWorker: true,
      });

      // Wave 1 worker submits outcome -> accepted, triggers Wave 2 dispatch and wakes graph_wait!
      const wave1SubmitRaw = await tools.graph_submit_outcome.execute(
        {
          graph_id: "host-driven-dag",
          node_id: "apply",
          outcome_id: "applied",
          credential: wave1Cred,
          data: { summary: "Applied cleanly" },
        },
        makeContext("worker-wave1-conv", "lead--worker"),
      );
      expect(
        JSON.parse(typeof wave1SubmitRaw === "string" ? wave1SubmitRaw : wave1SubmitRaw.output).decision,
      ).toBe("accepted");

      const wave2WaitRaw = await waitWave2Promise;
      const wave2Wait = JSON.parse(
        typeof wave2WaitRaw === "string" ? wave2WaitRaw : wave2WaitRaw.output,
      ) as { status: string; pending_subagent_dispatches: AntigravitySubagentDispatch[] };
      expect(wave2Wait.status).toBe("dispatch_required");
      expect(wave2Wait.pending_subagent_dispatches).toHaveLength(1);

      const wave2 = wave2Wait.pending_subagent_dispatches[0]!;
      expect(wave2.node_id).toBe("verify");
      expect(wave2.agent).toBe("lead--reviewer");
      // Read-only private child gets EnableWriteTools: false natively!
      expect(wave2.define_subagent).toMatchObject({
        Name: "rolebox--lead--reviewer",
        EnableMCPTools: true,
        EnableWriteTools: false,
        EnableSubagentTools: false,
      });

      // 5. Simulate SessionStart omitting lastUserInput; PreInvocation still correlates the worker!
      await handleAntigravityHook(
        {
          hookEventName: "SessionStart",
          conversationId: "worker-wave2-conv",
          cwd: workspaceDir,
        },
        { stateStore, loadRoles },
      );
      await handleAntigravityHook(
        {
          hookEventName: "PreInvocation",
          conversationId: "worker-wave2-conv",
          cwd: workspaceDir,
          lastUserInput: wave2.invoke_subagent.Prompt,
        },
        { stateStore, loadRoles },
      );

      const wave2Cred = /credential:\s*(\S+)/.exec(wave2.invoke_subagent.Prompt)![1]!;
      const wave2SubmitRaw = await tools.graph_submit_outcome.execute(
        {
          graph_id: "host-driven-dag",
          node_id: "verify",
          outcome_id: "passed",
          credential: wave2Cred,
          data: { verified: true },
        },
        makeContext("worker-wave2-conv", "lead--reviewer"),
      );
      expect(
        JSON.parse(typeof wave2SubmitRaw === "string" ? wave2SubmitRaw : wave2SubmitRaw.output).decision,
      ).toBe("accepted");

      const finalWaitRaw = await tools.graph_wait.execute(
        { graph_id: "host-driven-dag", timeout_ms: 2000 },
        parentCtx,
      );
      const finalWait = JSON.parse(
        typeof finalWaitRaw === "string" ? finalWaitRaw : finalWaitRaw.output,
      ) as { status: string };
      expect(finalWait.status).toBe("complete");
    } finally {
      graphHost.close();
      sessions.close();
    }
  });

  it("observes worker failure via Stop hook in host-driven mode without hanging graph_wait", async () => {
    const stateStore = new AntigravitySessionStateStore({ stateDir });
    const sessions = new AntigravitySessionAdapter({
      directory: workspaceDir,
      roles: [leadRole],
      env: {},
      stateStore,
      pollIntervalMs: 20,
    });
    const graphHost = new AntigravityGraphHost({
      directory: workspaceDir,
      storeRoot,
      roles: [leadRole],
      sessions,
      env: {},
      pollIntervalMs: 20,
    });

    try {
      const tools = graphHost.createTools();
      const parentCtx = makeContext("parent-fail-test", "lead");
      const loadRoles = async () => [leadRole];

      const declaredRaw = await tools.graph_declare.execute(
        {
          declaration: {
            version: 3,
            name: "host-driven-fail",
            nodes: [
              {
                id: "step1",
                agent: "lead--worker",
                prompt: "Attempt work.",
                outcomes: [{ id: "done" }],
                completion: { mode: "explicit" },
              },
            ],
            edges: [],
          },
        },
        parentCtx,
      );
      const dispatch = (
        JSON.parse(typeof declaredRaw === "string" ? declaredRaw : declaredRaw.output) as {
          pending_subagent_dispatches: AntigravitySubagentDispatch[];
        }
      ).pending_subagent_dispatches[0]!;

      await handleAntigravityHook(
        {
          hookEventName: "PostToolUse",
          conversationId: "parent-fail-test",
          cwd: workspaceDir,
          toolCall: { name: "invoke_subagent", args: { ...dispatch.invoke_subagent } },
        },
        { stateStore, loadRoles },
      );
      await handleAntigravityHook(
        {
          hookEventName: "SessionStart",
          conversationId: "worker-crashed-conv",
          cwd: workspaceDir,
          lastUserInput: dispatch.invoke_subagent.Prompt,
        },
        { stateStore, loadRoles },
      );
      await handleAntigravityHook(
        {
          hookEventName: "Stop",
          conversationId: "worker-crashed-conv",
          cwd: workspaceDir,
          terminationReason: "ERROR",
          error: "Subagent crashed before submitting outcome",
          fullyIdle: true,
          continuationActive: false,
        },
        { stateStore, loadRoles },
      );

      const waitedRaw = await tools.graph_wait.execute(
        { graph_id: "host-driven-fail", timeout_ms: 2000 },
        parentCtx,
      );
      const waited = JSON.parse(typeof waitedRaw === "string" ? waitedRaw : waitedRaw.output) as {
        status: string;
      };
      expect(["stopped", "attention"]).toContain(waited.status);
    } finally {
      graphHost.close();
      sessions.close();
    }
  });

  it("handles launch token TTL expiry, retry supersession, normal Stop without submission, and MCP restart recovery", async () => {
    const stateStore = new AntigravitySessionStateStore({ stateDir });
    const loadRoles = async () => [leadRole];

    // ── A. Launch token expiry never re-surfaces expired or already-dispatched attempts ──
    {
      const sessions = new AntigravitySessionAdapter({
        directory: workspaceDir,
        roles: [leadRole],
        env: {},
        stateStore,
        pollIntervalMs: 15,
      });
      const graphHost = new AntigravityGraphHost({
        directory: workspaceDir,
        storeRoot,
        roles: [leadRole],
        sessions,
        env: {},
        pollIntervalMs: 15,
        launchTtlMs: 1000,
      });
      try {
        const tools = graphHost.createTools();
        const parentCtx = makeContext("parent-ttl", "lead");
        const declaredRaw = await tools.graph_declare.execute(
          {
            declaration: {
              version: 3,
              name: "host-driven-ttl",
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
        const dispatch = (
          JSON.parse(typeof declaredRaw === "string" ? declaredRaw : declaredRaw.output) as {
            pending_subagent_dispatches: AntigravitySubagentDispatch[];
          }
        ).pending_subagent_dispatches[0]!;

        // Mark dispatched, then wait past TTL -> must NOT re-appear as pending_launch!
        await handleAntigravityHook(
          {
            hookEventName: "PostToolUse",
            conversationId: "parent-ttl",
            cwd: workspaceDir,
            toolCall: { name: "invoke_subagent", args: { ...dispatch.invoke_subagent } },
          },
          { stateStore, loadRoles },
        );
        await new Promise((r) => setTimeout(r, 1100));

        await graphHost.syncHostDrivenWorkers("host-driven-ttl");
        expect(graphHost.pendingDispatchesFor("host-driven-ttl", "parent-ttl")).toEqual([]);
        const waitedRaw = await tools.graph_wait.execute(
          { graph_id: "host-driven-ttl", timeout_ms: 1000 },
          parentCtx,
        );
        const waited = JSON.parse(typeof waitedRaw === "string" ? waitedRaw : waitedRaw.output) as {
          status: string;
        };
        expect(["stopped", "attention"]).toContain(waited.status);
      } finally {
        graphHost.close();
        sessions.close();
      }
    }

    // ── B. graph_control retry evicts superseded attempt #1 and surfaces only attempt #2 ──
    {
      const retryStoreRoot = mkdtempSync(join(tmpdir(), "rolebox-agy-retry-store-"));
      const sessions = new AntigravitySessionAdapter({
        directory: workspaceDir,
        roles: [leadRole],
        env: {},
        stateStore,
        pollIntervalMs: 15,
      });
      const graphHost = new AntigravityGraphHost({
        directory: workspaceDir,
        storeRoot: retryStoreRoot,
        roles: [leadRole],
        sessions,
        env: {},
        pollIntervalMs: 15,
      });
      try {
        const tools = graphHost.createTools();
        const parentCtx = makeContext("parent-retry", "lead");
        const declaredRaw = await tools.graph_declare.execute(
          {
            declaration: {
              version: 3,
              name: "host-driven-retry",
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
        const first = (
          JSON.parse(typeof declaredRaw === "string" ? declaredRaw : declaredRaw.output) as {
            pending_subagent_dispatches: AntigravitySubagentDispatch[];
          }
        ).pending_subagent_dispatches[0]!;

        // Worker confirms and stops normally WITHOUT calling graph_submit_outcome -> unsettled.
        await handleAntigravityHook(
          {
            hookEventName: "SessionStart",
            conversationId: "worker-retry-1",
            cwd: workspaceDir,
            lastUserInput: first.invoke_subagent.Prompt,
          },
          { stateStore, loadRoles },
        );
        await handleAntigravityHook(
          {
            hookEventName: "Stop",
            conversationId: "worker-retry-1",
            cwd: workspaceDir,
            terminationReason: "NO_TOOL_CALL",
            fullyIdle: true,
            continuationActive: false,
          },
          { stateStore, loadRoles },
        );

        const attentionRaw = await tools.graph_wait.execute(
          { graph_id: "host-driven-retry", timeout_ms: 1000 },
          parentCtx,
        );
        const attention = JSON.parse(
          typeof attentionRaw === "string" ? attentionRaw : attentionRaw.output,
        ) as { status: string };
        expect(["attention", "stopped"]).toContain(attention.status);

        // Retry the node -> must return ONLY the new attempt, never the superseded attempt #1.
        const retryRaw = await tools.graph_control.execute(
          {
            graph_id: "host-driven-retry",
            command: "retry",
            node_id: "step1",
            reason: "Worker exited without submitting outcome",
          },
          parentCtx,
        );
        const retryParsed = JSON.parse(typeof retryRaw === "string" ? retryRaw : retryRaw.output) as {
          pending_subagent_dispatches?: AntigravitySubagentDispatch[];
        };
        expect(retryParsed.pending_subagent_dispatches).toHaveLength(1);
        expect(retryParsed.pending_subagent_dispatches![0]!.attempt_id).not.toBe(first.attempt_id);
        expect(stateStore.inspectWorkerLaunch(first.launch_token).kind).toBe("absent");
      } finally {
        graphHost.close();
        sessions.close();
        rmSync(retryStoreRoot, { recursive: true, force: true });
      }
    }

    // ── C. MCP restart: confirmed worker settles Stop; unconfirmed dispatch surfaces attention ──
    {
      const restartStoreRoot = mkdtempSync(join(tmpdir(), "rolebox-agy-restart-store-"));
      const sessions1 = new AntigravitySessionAdapter({
        directory: workspaceDir,
        roles: [leadRole],
        env: {},
        stateStore,
        pollIntervalMs: 15,
      });
      const host1 = new AntigravityGraphHost({
        directory: workspaceDir,
        storeRoot: restartStoreRoot,
        roles: [leadRole],
        sessions: sessions1,
        env: {},
        pollIntervalMs: 15,
      });
      let confirmedDispatch: AntigravitySubagentDispatch;
      try {
        const tools1 = host1.createTools();
        const parentCtx = makeContext("parent-restart", "lead");
        // Graph 1: unconfirmed when MCP restarts.
        await tools1.graph_declare.execute(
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

        // Graph 2: worker confirms BEFORE MCP restarts, then crashes AFTER MCP restarts.
        const g2Raw = await tools1.graph_declare.execute(
          {
            declaration: {
              version: 3,
              name: "confirmed-on-restart",
              nodes: [
                {
                  id: "step1",
                  agent: "lead--worker",
                  prompt: "Confirmed before restart.",
                  outcomes: [{ id: "done" }],
                  completion: { mode: "explicit" },
                },
              ],
              edges: [],
            },
          },
          parentCtx,
        );
        confirmedDispatch = (
          JSON.parse(typeof g2Raw === "string" ? g2Raw : g2Raw.output) as {
            pending_subagent_dispatches: AntigravitySubagentDispatch[];
          }
        ).pending_subagent_dispatches[0]!;
        await handleAntigravityHook(
          {
            hookEventName: "SessionStart",
            conversationId: "worker-survived-restart",
            cwd: workspaceDir,
            lastUserInput: confirmedDispatch.invoke_subagent.Prompt,
          },
          { stateStore, loadRoles },
        );
      } finally {
        host1.close();
        sessions1.close();
      }

      // Simulate MCP server restart with a brand-new AntigravityGraphHost over the same storeRoot.
      const sessions2 = new AntigravitySessionAdapter({
        directory: workspaceDir,
        roles: [leadRole],
        env: {},
        stateStore,
        pollIntervalMs: 15,
      });
      const host2 = new AntigravityGraphHost({
        directory: workspaceDir,
        storeRoot: restartStoreRoot,
        roles: [leadRole],
        sessions: sessions2,
        env: {},
        pollIntervalMs: 15,
      });
      try {
        const tools2 = host2.createTools();
        const parentCtx = makeContext("parent-restart", "lead");

        // Unconfirmed graph immediately reports attention + unrecoverable_dispatches instead of hanging.
        const lostWaitRaw = await tools2.graph_wait.execute(
          { graph_id: "lost-on-restart", timeout_ms: 1000 },
          parentCtx,
        );
        const lostWait = JSON.parse(
          typeof lostWaitRaw === "string" ? lostWaitRaw : lostWaitRaw.output,
        ) as { status: string; unrecoverable_dispatches?: Array<{ attempt_id: string }> };
        expect(lostWait.status).toBe("attention");
        expect(lostWait.unrecoverable_dispatches).toHaveLength(1);

        // Confirmed worker hits Stop ERROR after restart -> recovered and settled cleanly!
        await handleAntigravityHook(
          {
            hookEventName: "Stop",
            conversationId: "worker-survived-restart",
            cwd: workspaceDir,
            terminationReason: "ERROR",
            error: "crashed after MCP restart",
            fullyIdle: true,
            continuationActive: false,
          },
          { stateStore, loadRoles },
        );
        const recoveredWaitRaw = await tools2.graph_wait.execute(
          { graph_id: "confirmed-on-restart", timeout_ms: 1000 },
          parentCtx,
        );
        const recoveredWait = JSON.parse(
          typeof recoveredWaitRaw === "string" ? recoveredWaitRaw : recoveredWaitRaw.output,
        ) as { status: string };
        expect(["stopped", "attention"]).toContain(recoveredWait.status);
        // Settled worker confirmation & terminal files are cleaned up.
        expect(stateStore.readConfirmedWorker("confirmed-on-restart", confirmedDispatch!.attempt_id)).toBeNull();
        expect(stateStore.readWorkerTerminal("confirmed-on-restart", confirmedDispatch!.attempt_id)).toBeNull();
      } finally {
        host2.close();
        sessions2.close();
        rmSync(restartStoreRoot, { recursive: true, force: true });
      }
    }
  });
});

describe("AntigravityGraphHost timeout resource lifecycle", () => {
  it("releases the timed-out attempt's credential and process caches", async () => {
    const stateStore = new AntigravitySessionStateStore({ stateDir });
    const sessions = new AntigravitySessionAdapter({
      directory: workspaceDir,
      roles: [leadRole],
      env: {},
      stateStore,
      pollIntervalMs: 15,
    });
    const graphHost = new AntigravityGraphHost({
      directory: workspaceDir,
      storeRoot,
      roles: [leadRole],
      sessions,
      env: {},
      pollIntervalMs: 15,
    });
    try {
      const tools = graphHost.createTools();
      const parentCtx = makeContext("parent-timeout", "lead");
      await tools.graph_declare.execute({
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
      }, parentCtx);
      const internals = graphHost.host as unknown as {
        vault: { size: number };
        executions: { claimCount: number };
        runtimes: { pinnedCount: number };
      };
      expect(internals.vault.size).toBeGreaterThan(0);
      const deadline = Date.now() + 2_000;
      let timedOut = false;
      while (Date.now() < deadline && !timedOut) {
        const status = JSON.parse(String(await tools.graph_status.execute(
          { graph_id: "host-driven-timeout", format: "json" }, parentCtx,
        ))) as { decisions?: { command: string }[] };
        timedOut = status.decisions?.some(decision => decision.command === "timeout") === true;
        if (!timedOut) await new Promise(resolve => setTimeout(resolve, 10));
      }
      expect(timedOut).toBe(true);
      while (Date.now() < deadline && (internals.vault.size > 0 || internals.executions.claimCount > 0 || internals.runtimes.pinnedCount > 0)) {
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      expect(internals.vault.size).toBe(0);
      expect(internals.executions.claimCount).toBe(0);
      expect(internals.runtimes.pinnedCount).toBe(0);
    } finally {
      graphHost.close();
      sessions.close();
    }
  });
});
