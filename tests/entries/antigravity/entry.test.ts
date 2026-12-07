import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { PassThrough } from "node:stream";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { startAntigravityMcpServer } from "../../../src/entries/antigravity.ts";
import { AntigravitySessionStateStore } from "../../../src/platform/adapters/antigravity/hooks/state.ts";
import { handleAntigravityHook } from "../../../src/platform/adapters/antigravity/hooks/handler.ts";
import {
  AntigravityConversationClient,
  type FetchLike,
} from "../../../src/platform/adapters/antigravity/conversation-client.ts";

let configDir: string;
let workspaceDir: string;
let dataDir: string;
let stateDir: string;

const ORIGINAL_AGY = process.env.ANTIGRAVITY_CONFIG_DIR;
const ORIGINAL_DATA = process.env.ROLEBOX_DATA_DIR;

function restoreEnv(key: string, value: string | undefined): void {
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

beforeEach(() => {
  configDir = mkdtempSync(join(tmpdir(), "rolebox-agy-entry-cfg-"));
  workspaceDir = mkdtempSync(join(tmpdir(), "rolebox-agy-entry-ws-"));
  dataDir = mkdtempSync(join(tmpdir(), "rolebox-agy-entry-data-"));
  stateDir = mkdtempSync(join(tmpdir(), "rolebox-agy-entry-state-"));
  process.env.ANTIGRAVITY_CONFIG_DIR = configDir;
  process.env.ROLEBOX_DATA_DIR = dataDir;
});

afterEach(() => {
  restoreEnv("ANTIGRAVITY_CONFIG_DIR", ORIGINAL_AGY);
  restoreEnv("ROLEBOX_DATA_DIR", ORIGINAL_DATA);
  rmSync(configDir, { recursive: true, force: true });
  rmSync(workspaceDir, { recursive: true, force: true });
  rmSync(dataDir, { recursive: true, force: true });
  rmSync(stateDir, { recursive: true, force: true });
});

describe("Antigravity MCP server entry", () => {
  it("serves MCP tools, exports workspace agents, supports role_switch, and enforces role tool policies", async () => {
    const roleDir = join(workspaceDir, "rolebox", "reviewer");
    mkdirSync(roleDir, { recursive: true });
    writeFileSync(
      join(roleDir, "role.yaml"),
      [
        "name: Reviewer",
        "description: Reviews code carefully.",
        "prompt: Review every diff with evidence.",
        "model: pro",
        "tools:",
        "  signal: false",
      ].join("\n") + "\n",
      "utf-8",
    );

    const output = new PassThrough();
    const responses: Array<Record<string, unknown>> = [];
    output.setEncoding("utf-8");
    output.on("data", (chunk: string) => {
      for (const line of chunk.split("\n")) {
        if (line.trim()) responses.push(JSON.parse(line) as Record<string, unknown>);
      }
    });

    const stateStore = new AntigravitySessionStateStore({ stateDir });
    const server = await startAntigravityMcpServer({
      directory: workspaceDir,
      output,
      computerUse: false,
      browseUse: false,
      stateStore,
      env: { ANTIGRAVITY_CONVERSATION_ID: "conv-entry-1" },
    });

    try {
      // Workspace role exported to {workspaceDir}/.agents/agents/rolebox--reviewer.md.
      const nativePath = join(workspaceDir, ".agents", "agents", "rolebox--reviewer.md");
      expect(existsSync(nativePath)).toBe(true);
      expect(readFileSync(nativePath, "utf-8")).toContain("model: pro");

      // 1. initialize — does NOT advertise Codex experimental sandbox-state.
      await server.handleLine(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-06-18",
            capabilities: {},
            clientInfo: { name: "antigravity-test", version: "1.0" },
          },
        }),
      );
      const initResult = responses.at(-1)?.result as {
        capabilities: Record<string, unknown>;
        instructions?: string;
        serverInfo: { name: string };
      };
      expect(initResult.serverInfo.name).toBe("rolebox");
      expect(initResult.capabilities.experimental).toBeUndefined();
      expect(initResult.instructions).toContain("role_switch");

      // 2. tools/list — includes all 33 base tools.
      await server.handleLine(
        JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
      );
      const listResult = responses.at(-1)?.result as { tools: Array<{ name: string }> };
      const names = new Set(listResult.tools.map((t) => t.name));
      for (const expected of [
        "hashline_read",
        "hashline_edit",
        "memory_write",
        "memory_recall",
        "load_role_skill",
        "role_list",
        "role_current",
        "role_switch",
        "session_list",
        "session_read",
        "session_info",
        "graph_declare",
        "graph_submit_outcome",
        "graph_wait",
        "graph_status",
        "graph_audit",
        "graph_control",
      ]) {
        expect(names.has(expected), `missing tool ${expected}`).toBe(true);
      }

      // 3. role_list and role_switch activate "reviewer".
      await server.handleLine(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "role_switch", arguments: { role: "reviewer" } },
        }),
      );
      const switchRes = responses.at(-1)?.result as {
        content: Array<{ text: string }>;
        isError?: boolean;
      };
      expect(switchRes.isError).toBeUndefined();
      expect(switchRes.content[0]?.text).toContain('Switched active role to "reviewer"');
      expect(stateStore.read("conv-entry-1")?.activeRoleId).toBe("reviewer");

      // 4. Disallowed tool `signal` is blocked by the active role policy.
      await server.handleLine(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 4,
          method: "tools/call",
          params: {
            name: "signal",
            arguments: { type: "progress", summary: "done" },
          },
        }),
      );
      const deniedRes = responses.at(-1)?.result as {
        content: Array<{ text: string }>;
        isError?: boolean;
      };
      expect(deniedRes.isError).toBe(true);
      expect(deniedRes.content[0]?.text).toContain("disables signal");

      // 5. role_current reports reviewer, then role_switch(clear: true) clears it.
      await server.handleLine(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 5,
          method: "tools/call",
          params: { name: "role_current", arguments: {} },
        }),
      );
      expect(
        (responses.at(-1)?.result as { content: Array<{ text: string }> }).content[0]?.text,
      ).toContain("Active role: reviewer");

      await server.handleLine(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 6,
          method: "tools/call",
          params: { name: "role_switch", arguments: { clear: true } },
        }),
      );
      expect(stateStore.read("conv-entry-1")?.activeRoleId).toBeNull();
    } finally {
      server.close();
    }
  });

  it("bridges shared stdio MCP calls to hook-recorded conversation IDs when _meta and env are absent", async () => {
    const reviewerDir = join(workspaceDir, "rolebox", "reviewer");
    const builderDir = join(workspaceDir, "rolebox", "builder");
    mkdirSync(reviewerDir, { recursive: true });
    mkdirSync(builderDir, { recursive: true });
    mkdirSync(join(workspaceDir, ".rolebox"), { recursive: true });
    writeFileSync(
      join(workspaceDir, ".rolebox", "config.json"),
      JSON.stringify({ defaultRole: "reviewer" }),
      "utf-8",
    );
    writeFileSync(
      join(reviewerDir, "role.yaml"),
      "name: Reviewer\ndescription: Reviews code.\nprompt: Review carefully.\ntools:\n  signal: false\n",
      "utf-8",
    );
    writeFileSync(
      join(builderDir, "role.yaml"),
      "name: Builder\ndescription: Builds features.\nprompt: Build cleanly.\n",
      "utf-8",
    );

    const output = new PassThrough();
    const responses: Array<Record<string, unknown>> = [];
    output.setEncoding("utf-8");
    output.on("data", (chunk: string) => {
      for (const line of chunk.split("\n")) {
        if (line.trim()) responses.push(JSON.parse(line) as Record<string, unknown>);
      }
    });

    const stateStore = new AntigravitySessionStateStore({ stateDir });
    const server = await startAntigravityMcpServer({
      directory: workspaceDir,
      output,
      computerUse: false,
      browseUse: false,
      stateStore,
      // No ANTIGRAVITY_CONVERSATION_ID or _meta.conversationId — simulates a shared LS stdio MCP process.
      env: {},
    });

    try {
      // 1. SessionStart hook activates defaultRole ("reviewer") on the real conversation UUID.
      const startOut = await handleAntigravityHook(
        {
          hookEventName: "SessionStart",
          conversationId: "real-conv-uuid",
          cwd: workspaceDir,
        },
        { stateStore },
      );
      expect("injectSteps" in startOut && startOut.injectSteps?.length).toBe(1);

      // 2. MCP role_current (with NO _meta or env) reads the bridged conversation state.
      await server.handleLine(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "role_current", arguments: {} },
        }),
      );
      expect(
        (responses.at(-1)?.result as { content: Array<{ text: string }> }).content[0]?.text,
      ).toContain("Active role: reviewer");

      // 3. PreToolUse + MCP role_switch updates the SAME real-conv-uuid state so PreInvocation injects "builder".
      await handleAntigravityHook(
        {
          hookEventName: "PreToolUse",
          conversationId: "real-conv-uuid",
          cwd: workspaceDir,
          toolCall: { name: "mcp_rolebox_role_switch" },
        },
        { stateStore },
      );
      await server.handleLine(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "role_switch", arguments: { role: "builder" } },
        }),
      );
      expect(stateStore.read("real-conv-uuid")?.activeRoleId).toBe("builder");
      expect(stateStore.read("real-conv-uuid")?.injectedRoleId).toBeNull();

      const preInv = await handleAntigravityHook(
        {
          hookEventName: "PreInvocation",
          conversationId: "real-conv-uuid",
          cwd: workspaceDir,
        },
        { stateStore },
      );
      expect("injectSteps" in preInv && preInv.injectSteps?.length).toBe(1);
      expect(stateStore.read("real-conv-uuid")?.injectedRoleId).toBe("builder");
    } finally {
      server.close();
    }
  });

  it("bridges worker graph_submit_outcome calls via PreToolUse on a shared stdio MCP server", async () => {
    const leadDir = join(workspaceDir, "rolebox", "lead");
    const childDir = join(leadDir, "subagents", "worker");
    mkdirSync(childDir, { recursive: true });
    writeFileSync(
      join(leadDir, "role.yaml"),
      "name: Lead\ndescription: Coordinates.\nprompt: Coordinate.\nmodel: pro\n",
      "utf-8",
    );
    writeFileSync(
      join(childDir, "role.yaml"),
      "name: Worker\ndescription: Executes.\nprompt: Execute.\nmodel: flash\n",
      "utf-8",
    );

    const created: Array<{ id: string; text: string }> = [];
    let workerDone = false;
    const fakeFetch: FetchLike = async (url, init) => {
      const body = init?.body ? (JSON.parse(init.body) as Record<string, unknown>) : {};
      if (url.endsWith("/CreateConversation")) {
        const id = "worker-shared-mcp-1";
        const promptItems = Array.isArray(body.prompt) ? body.prompt : [];
        const text = typeof promptItems[0]?.text === "string" ? promptItems[0].text : "";
        created.push({ id, text });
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

    const output = new PassThrough();
    const responses: Array<Record<string, unknown>> = [];
    output.setEncoding("utf-8");
    output.on("data", (chunk: string) => {
      for (const line of chunk.split("\n")) {
        if (line.trim()) responses.push(JSON.parse(line) as Record<string, unknown>);
      }
    });

    const stateStore = new AntigravitySessionStateStore({ stateDir });
    const server = await startAntigravityMcpServer({
      directory: workspaceDir,
      output,
      computerUse: false,
      browseUse: false,
      stateStore,
      client: new AntigravityConversationClient({
        address: "127.0.0.1:5387",
        csrfToken: "csrf",
        fetch: fakeFetch,
      }),
      pollIntervalMs: 20,
      // No ANTIGRAVITY_CONVERSATION_ID — shared MCP process!
      env: {},
    });

    try {
      // Parent conversation activates "lead" and declares a graph targeting private child "lead--worker".
      await handleAntigravityHook(
        { hookEventName: "SessionStart", conversationId: "parent-shared-uuid", cwd: workspaceDir },
        { stateStore },
      );
      stateStore.update("parent-shared-uuid", { activeRoleId: "lead", injectedRoleId: "lead", workspaceDir });

      await handleAntigravityHook(
        {
          hookEventName: "PreToolUse",
          conversationId: "parent-shared-uuid",
          cwd: workspaceDir,
          toolCall: { name: "mcp_rolebox_graph_declare" },
        },
        { stateStore },
      );
      await server.handleLine(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "graph_declare",
            arguments: {
              declaration: {
                version: 3,
                name: "shared-mcp-graph",
                nodes: [
                  {
                    id: "step1",
                    agent: "lead--worker",
                    prompt: "Run check",
                    outcomes: [{ id: "done" }],
                    completion: { mode: "explicit" },
                  },
                ],
                edges: [],
              },
            },
          },
        }),
      );

      const deadline = Date.now() + 2000;
      while (created.length === 0 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 15));
      }
      expect(created).toHaveLength(1);
      const credMatch = /credential:\s*(\S+)/.exec(created[0]!.text);
      expect(credMatch?.[1]).toBeTruthy();

      // Worker fires PreToolUse before calling graph_submit_outcome over the shared MCP connection.
      await handleAntigravityHook(
        {
          hookEventName: "PreToolUse",
          conversationId: created[0]!.id,
          cwd: workspaceDir,
          toolCall: { name: "mcp_rolebox_graph_submit_outcome" },
        },
        { stateStore },
      );
      await server.handleLine(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: {
            name: "graph_submit_outcome",
            arguments: {
              graph_id: "shared-mcp-graph",
              node_id: "step1",
              outcome_id: "done",
              credential: credMatch![1],
              data: { ok: true },
            },
          },
        }),
      );

      const submitRes = responses.at(-1)?.result as {
        content: Array<{ text: string }>;
        isError?: boolean;
      };
      expect(submitRes.isError).toBeUndefined();
      expect(JSON.parse(submitRes.content[0]!.text).decision).toBe("accepted");
      workerDone = true;
    } finally {
      server.close();
    }
  });

  it("executes host-driven subagent graphs end-to-end over shared stdio MCP without LS credentials", async () => {
    const leadDir = join(workspaceDir, "rolebox", "lead");
    const childDir = join(leadDir, "subagents", "worker");
    mkdirSync(childDir, { recursive: true });
    writeFileSync(
      join(leadDir, "role.yaml"),
      "name: Lead\ndescription: Coordinates.\nprompt: Coordinate.\nmodel: pro\n",
      "utf-8",
    );
    writeFileSync(
      join(childDir, "role.yaml"),
      "name: Worker\ndescription: Executes.\nprompt: Execute.\nmodel: flash\n",
      "utf-8",
    );

    const output = new PassThrough();
    const responses: Array<Record<string, unknown>> = [];
    output.setEncoding("utf-8");
    output.on("data", (chunk: string) => {
      for (const line of chunk.split("\n")) {
        if (line.trim()) responses.push(JSON.parse(line) as Record<string, unknown>);
      }
    });

    const stateStore = new AntigravitySessionStateStore({ stateDir });
    const server = await startAntigravityMcpServer({
      directory: workspaceDir,
      output,
      computerUse: false,
      browseUse: false,
      stateStore,
      pollIntervalMs: 20,
      // Neither ANTIGRAVITY_LS_ADDRESS nor ANTIGRAVITY_CSRF_TOKEN is present.
      env: {},
    });

    try {
      // Parent session activates "lead".
      await handleAntigravityHook(
        { hookEventName: "SessionStart", conversationId: "parent-host-mcp", cwd: workspaceDir },
        { stateStore },
      );
      stateStore.update("parent-host-mcp", { activeRoleId: "lead", injectedRoleId: "lead", workspaceDir });

      // Parent calls graph_declare via lazy call_mcp_tool (PreToolUse unwraps ToolName).
      const preDeclare = await handleAntigravityHook(
        {
          hookEventName: "PreToolUse",
          conversationId: "parent-host-mcp",
          cwd: workspaceDir,
          toolCall: {
            name: "call_mcp_tool",
            args: { ServerName: "rolebox_rolebox", ToolName: "graph_declare", Arguments: {} },
          },
        },
        { stateStore },
      );
      expect(preDeclare).toEqual({ decision: "allow" });

      await server.handleLine(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "graph_declare",
            arguments: {
              declaration: {
                version: 3,
                name: "host-driven-mcp-graph",
                nodes: [
                  {
                    id: "step1",
                    agent: "lead--worker",
                    prompt: "Run check",
                    outcomes: [{ id: "done" }],
                    completion: { mode: "explicit" },
                  },
                ],
                edges: [],
              },
            },
          },
        }),
      );

      const declareText = (responses.at(-1)?.result as { content: Array<{ text: string }> }).content[0]!.text;
      const declared = JSON.parse(declareText) as {
        execution_mode: string;
        pending_subagent_dispatches: Array<{
          invoke_subagent: { Prompt: string };
          define_subagent?: { Name: string };
        }>;
      };
      expect(declared.execution_mode).toBe("antigravity_subagent");
      expect(declared.pending_subagent_dispatches).toHaveLength(1);
      const workerPrompt = declared.pending_subagent_dispatches[0]!.invoke_subagent.Prompt;
      const credMatch = /credential:\s*(\S+)/.exec(workerPrompt);
      expect(credMatch?.[1]).toBeTruthy();

      // Worker subagent starts and calls graph_submit_outcome via lazy call_mcp_tool.
      await handleAntigravityHook(
        {
          hookEventName: "SessionStart",
          conversationId: "worker-subagent-mcp-1",
          cwd: workspaceDir,
          lastUserInput: workerPrompt,
        },
        { stateStore },
      );
      const preSubmit = await handleAntigravityHook(
        {
          hookEventName: "PreToolUse",
          conversationId: "worker-subagent-mcp-1",
          cwd: workspaceDir,
          toolCall: {
            name: "call_mcp_tool",
            args: { ServerName: "rolebox_rolebox", ToolName: "graph_submit_outcome", Arguments: {} },
          },
        },
        { stateStore },
      );
      expect(preSubmit).toEqual({ decision: "allow" });

      await server.handleLine(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: {
            name: "graph_submit_outcome",
            arguments: {
              graph_id: "host-driven-mcp-graph",
              node_id: "step1",
              outcome_id: "done",
              credential: credMatch![1],
              data: { ok: true },
            },
          },
        }),
      );
      const submitRes = responses.at(-1)?.result as {
        content: Array<{ text: string }>;
        isError?: boolean;
      };
      expect(submitRes.isError).toBeUndefined();
      expect(JSON.parse(submitRes.content[0]!.text).decision).toBe("accepted");

      // Parent calls graph_wait -> status: "complete".
      await handleAntigravityHook(
        {
          hookEventName: "PreToolUse",
          conversationId: "parent-host-mcp",
          cwd: workspaceDir,
          toolCall: {
            name: "call_mcp_tool",
            args: { ServerName: "rolebox_rolebox", ToolName: "graph_wait", Arguments: {} },
          },
        },
        { stateStore },
      );
      await server.handleLine(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: {
            name: "graph_wait",
            arguments: { graph_id: "host-driven-mcp-graph", timeout_ms: 2000 },
          },
        }),
      );
      const waitText = (responses.at(-1)?.result as { content: Array<{ text: string }> }).content[0]!.text;
      expect(JSON.parse(waitText).status).toBe("complete");
    } finally {
      server.close();
    }
  });

  it("fails closed on unattributed or ambiguous graph_status calls so pending credentials never leak", async () => {
    const leadDir = join(workspaceDir, "rolebox", "lead");
    const childDir = join(leadDir, "subagents", "worker");
    mkdirSync(childDir, { recursive: true });
    writeFileSync(
      join(leadDir, "role.yaml"),
      "name: Lead\ndescription: Coordinates.\nprompt: Coordinate.\nmodel: pro\n",
      "utf-8",
    );
    writeFileSync(
      join(childDir, "role.yaml"),
      "name: Worker\ndescription: Executes.\nprompt: Execute.\nmodel: flash\n",
      "utf-8",
    );

    const output = new PassThrough();
    const responses: Array<Record<string, unknown>> = [];
    output.setEncoding("utf-8");
    output.on("data", (chunk: string) => {
      for (const line of chunk.split("\n")) {
        if (line.trim()) responses.push(JSON.parse(line) as Record<string, unknown>);
      }
    });

    const stateStore = new AntigravitySessionStateStore({ stateDir });
    const server = await startAntigravityMcpServer({
      directory: workspaceDir,
      output,
      computerUse: false,
      browseUse: false,
      stateStore,
      pollIntervalMs: 20,
      env: {},
    });

    try {
      await handleAntigravityHook(
        { hookEventName: "SessionStart", conversationId: "owner-conv", cwd: workspaceDir },
        { stateStore },
      );
      stateStore.update("owner-conv", { activeRoleId: "lead", injectedRoleId: "lead", workspaceDir });

      // Owner declares graph via bridged PreToolUse.
      await handleAntigravityHook(
        {
          hookEventName: "PreToolUse",
          conversationId: "owner-conv",
          cwd: workspaceDir,
          toolCall: {
            name: "call_mcp_tool",
            args: { ServerName: "rolebox_rolebox", ToolName: "graph_declare", Arguments: {} },
          },
        },
        { stateStore },
      );
      await server.handleLine(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "graph_declare",
            arguments: {
              declaration: {
                version: 3,
                name: "secret-cred-graph",
                nodes: [
                  {
                    id: "step1",
                    agent: "lead--worker",
                    prompt: "Secret work",
                    outcomes: [{ id: "done" }],
                    completion: { mode: "explicit" },
                  },
                ],
                edges: [],
              },
            },
          },
        }),
      );

      // 1. Unattributed graph_status (no _meta and no PreToolUse bridge) MUST NOT fall back to owner-conv!
      await server.handleLine(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: {
            name: "graph_status",
            arguments: { graph_id: "secret-cred-graph", format: "json" },
          },
        }),
      );
      const unattributedText = (
        responses.at(-1)?.result as { content: Array<{ text: string }> }
      ).content[0]!.text;
      expect(unattributedText).not.toContain("pending_subagent_dispatches");
      expect(unattributedText).not.toContain("credential:");

      // 2. Concurrent PreToolUse entries from two distinct conversations MUST fail closed!
      stateStore.recordPendingToolCall(workspaceDir, "graph_status", "owner-conv");
      stateStore.recordPendingToolCall(workspaceDir, "graph_status", "other-conv");
      await server.handleLine(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: {
            name: "graph_status",
            arguments: { graph_id: "secret-cred-graph", format: "json" },
          },
        }),
      );
      const ambiguousText = (
        responses.at(-1)?.result as { content: Array<{ text: string }> }
      ).content[0]!.text;
      expect(ambiguousText).not.toContain("pending_subagent_dispatches");
      expect(ambiguousText).not.toContain("credential:");
    } finally {
      server.close();
    }
  });
});
