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
import { AntigravitySessionAdapter } from "../../../../../src/platform/adapters/antigravity/session.ts";
import { AntigravityGraphHost } from "../../../../../src/platform/adapters/antigravity/graph/graph-host.ts";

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
});
