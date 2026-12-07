import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { ResolvedRole } from "../../../../../src/types.ts";
import { AntigravitySessionStateStore } from "../../../../../src/platform/adapters/antigravity/hooks/state.ts";
import {
  formatWorkerLaunchMarker,
  handleAntigravityHook,
} from "../../../../../src/platform/adapters/antigravity/hooks/handler.ts";

let workspaceDir: string;
let stateDir: string;
let store: AntigravitySessionStateStore;

const reviewerRole: ResolvedRole = {
  id: "reviewer",
  config: {
    name: "Reviewer",
    description: "Read-only code reviewer.",
    prompt: "Inspect code carefully without modifying files.",
    tools: { bash: false, edit: false, write: false, computer_click: false },
    permission: { deny: ["browse_*"] },
  },
  prompt: "Inspect code carefully without modifying files.",
  skills: [],
  functions: [],
  references: [],
  subagents: [],
};

const builderRole: ResolvedRole = {
  id: "builder",
  config: {
    name: "Builder",
    description: "Implements features.",
    prompt: "Write clean tested code.",
  },
  prompt: "Write clean tested code.",
  skills: [],
  functions: [],
  references: [],
  subagents: [],
};

const loadRoles = async () => [reviewerRole, builderRole];

beforeEach(() => {
  workspaceDir = mkdtempSync(join(tmpdir(), "rolebox-agy-hook-ws-"));
  stateDir = mkdtempSync(join(tmpdir(), "rolebox-agy-hook-state-"));
  store = new AntigravitySessionStateStore({ stateDir });
});

afterEach(() => {
  rmSync(workspaceDir, { recursive: true, force: true });
  rmSync(stateDir, { recursive: true, force: true });
});

describe("Antigravity lifecycle hook handler", () => {
  it("activates project defaultRole on SessionStart and injects its prompt", async () => {
    mkdirSync(join(workspaceDir, ".rolebox"), { recursive: true });
    writeFileSync(
      join(workspaceDir, ".rolebox", "config.json"),
      JSON.stringify({ defaultRole: "reviewer" }),
      "utf-8",
    );

    const out = await handleAntigravityHook(
      {
        hookEventName: "SessionStart",
        conversationId: "conv-1",
        cwd: workspaceDir,
        transcriptPath: "/tmp/conv-1/transcript.jsonl",
      },
      { stateStore: store, loadRoles },
    );

    expect("injectSteps" in out && Array.isArray(out.injectSteps)).toBe(true);
    const step = (out as { injectSteps: Array<{ systemMessage: { systemMessage: string } }> })
      .injectSteps[0];
    expect(step?.systemMessage.systemMessage).toContain("[rolebox] Active role: reviewer");
    expect(step?.systemMessage.systemMessage).toContain(
      "Inspect code carefully without modifying files.",
    );

    const saved = store.read("conv-1");
    expect(saved?.activeRoleId).toBe("reviewer");
    expect(saved?.injectedRoleId).toBe("reviewer");
    expect(saved?.transcriptPath).toBe("/tmp/conv-1/transcript.jsonl");
  });

  it("injects prompt once on PreInvocation after role_switch, and skips duplicates", async () => {
    store.update("conv-2", {
      activeRoleId: "builder",
      injectedRoleId: null,
      workspaceDir,
    });

    const first = await handleAntigravityHook(
      { hookEventName: "PreInvocation", conversationId: "conv-2", cwd: workspaceDir },
      { stateStore: store, loadRoles },
    );
    expect("injectSteps" in first && first.injectSteps?.length).toBe(1);
    expect(store.read("conv-2")?.injectedRoleId).toBe("builder");

    // Second PreInvocation without another role switch produces no duplicate injection.
    const second = await handleAntigravityHook(
      { hookEventName: "PreInvocation", conversationId: "conv-2", cwd: workspaceDir },
      { stateStore: store, loadRoles },
    );
    expect(second).toEqual({});
  });

  it("enforces PreToolUse denials for native and prefixed MCP tools and returns decision allow for permitted calls", async () => {
    // No active role still returns explicit decision: "allow" (omitting decision denies in Antigravity).
    const noRoleAllow = await handleAntigravityHook(
      {
        hookEventName: "PreToolUse",
        conversationId: "conv-no-role",
        cwd: workspaceDir,
        toolCall: { id: "t0", name: "read_file" },
      },
      { stateStore: store, loadRoles },
    );
    expect(noRoleAllow).toEqual({ decision: "allow" });

    // Missing conversationId on PreToolUse also degrades to explicit decision: "allow".
    const missingConvAllow = await handleAntigravityHook(
      {
        hookEventName: "PreToolUse",
        cwd: workspaceDir,
        toolCall: { id: "t0b", name: "update_focus" },
      },
      { stateStore: store, loadRoles },
    );
    expect(missingConvAllow).toEqual({ decision: "allow" });

    store.update("conv-3", { activeRoleId: "reviewer", injectedRoleId: "reviewer", workspaceDir });

    // Native run_command maps to bash: false -> denied.
    const deniedCmd = await handleAntigravityHook(
      {
        hookEventName: "PreToolUse",
        conversationId: "conv-3",
        cwd: workspaceDir,
        toolCall: { id: "t1", name: "run_command", args: { CommandLine: "ls" } },
      },
      { stateStore: store, loadRoles },
    );
    expect(deniedCmd).toMatchObject({ decision: "deny" });

    // Native edit_file maps to edit: false -> denied.
    const deniedEdit = await handleAntigravityHook(
      {
        hookEventName: "PreToolUse",
        conversationId: "conv-3",
        cwd: workspaceDir,
        toolCall: { id: "t2", name: "edit_file" },
      },
      { stateStore: store, loadRoles },
    );
    expect(deniedEdit).toMatchObject({ decision: "deny" });

    // Prefixed MCP tool matching permission.deny wildcard -> denied (both mcp_rolebox_ and mcp_rolebox_rolebox_).
    for (const prefixed of ["mcp_rolebox_browse_open", "mcp_rolebox_rolebox_browse_open"]) {
      const deniedBrowse = await handleAntigravityHook(
        {
          hookEventName: "PreToolUse",
          conversationId: "conv-3",
          cwd: workspaceDir,
          toolCall: { id: "t3", name: prefixed },
        },
        { stateStore: store, loadRoles },
      );
      expect(deniedBrowse).toMatchObject({ decision: "deny" });
    }

    // Allowed native tool returns explicit decision: "allow" (delegates to default policy without auto-approving).
    const allowedRead = await handleAntigravityHook(
      {
        hookEventName: "PreToolUse",
        conversationId: "conv-3",
        cwd: workspaceDir,
        toolCall: { id: "t4", name: "read_file" },
      },
      { stateStore: store, loadRoles },
    );
    expect(allowedRead).toEqual({ decision: "allow" });

    // Exempt role_switch tool remains allowed so the session can switch roles.
    const allowedSwitch = await handleAntigravityHook(
      {
        hookEventName: "PreToolUse",
        conversationId: "conv-3",
        cwd: workspaceDir,
        toolCall: { id: "t5", name: "mcp_rolebox_role_switch" },
      },
      { stateStore: store, loadRoles },
    );
    expect(allowedSwitch).toEqual({ decision: "allow" });
  });

  it("handles Stop one-shot continuation and respects continuationActive loop guard", async () => {
    store.update("conv-4", {
      activeRoleId: "builder",
      injectedRoleId: "builder",
      pendingContinuation: "Finish running the verification check.",
    });

    // When continuationActive is true, never re-trigger in a loop.
    const guarded = await handleAntigravityHook(
      {
        hookEventName: "Stop",
        conversationId: "conv-4",
        terminationReason: "NO_TOOL_CALL",
        continuationActive: true,
      },
      { stateStore: store, loadRoles },
    );
    expect(guarded).toEqual({});

    // On normal stop with continuationActive false, emits continue once and clears state.
    const continued = await handleAntigravityHook(
      {
        hookEventName: "Stop",
        conversationId: "conv-4",
        terminationReason: "NO_TOOL_CALL",
        continuationActive: false,
      },
      { stateStore: store, loadRoles },
    );
    expect(continued).toEqual({
      decision: "continue",
      reason: "Finish running the verification check.",
    });
    expect(store.read("conv-4")?.pendingContinuation).toBeUndefined();

    // Next Stop allows normal termination.
    const done = await handleAntigravityHook(
      {
        hookEventName: "Stop",
        conversationId: "conv-4",
        terminationReason: "NO_TOOL_CALL",
        continuationActive: false,
      },
      { stateStore: store, loadRoles },
    );
    expect(done).toEqual({});
  });

  it("does not duplicate prompt on SessionStart for already-injected workers and correlates pending launch tokens", async () => {
    mkdirSync(join(workspaceDir, ".rolebox"), { recursive: true });
    writeFileSync(
      join(workspaceDir, ".rolebox", "config.json"),
      JSON.stringify({ defaultRole: "reviewer" }),
      "utf-8",
    );

    // Case 1: worker state already written before SessionStart -> no duplicate injection.
    store.update("worker-already-written", {
      activeRoleId: "builder",
      injectedRoleId: "builder",
      isWorker: true,
      workspaceDir,
    });
    const noDup = await handleAntigravityHook(
      {
        hookEventName: "SessionStart",
        conversationId: "worker-already-written",
        cwd: workspaceDir,
      },
      { stateStore: store, loadRoles },
    );
    expect(noDup).toEqual({});

    // Case 2: SessionStart fires BEFORE CreateConversation returns -> launch token correlates worker
    // and prevents defaultRole ("reviewer") from hijacking the worker.
    const token = store.registerWorkerLaunch("builder", workspaceDir);
    const raced = await handleAntigravityHook(
      {
        hookEventName: "SessionStart",
        conversationId: "worker-raced",
        cwd: workspaceDir,
        lastUserInput: `${formatWorkerLaunchMarker(token)}\nWrite clean tested code.`,
      },
      { stateStore: store, loadRoles },
    );
    expect(raced).toEqual({});
    expect(store.read("worker-raced")).toMatchObject({
      activeRoleId: "builder",
      injectedRoleId: "builder",
      isWorker: true,
    });
    // Worker launch does not overwrite the workspace's interactive conversation pointer.
    expect(store.latestWorkspaceConversation(workspaceDir)).toBeNull();
  });

  it("enforces PreToolUse denials for IDE/CLI native tool names and records pending attribution for MCP tools", async () => {
    store.update("conv-ide", { activeRoleId: "reviewer", injectedRoleId: "reviewer", workspaceDir });

    // IDE/CLI write & edit variants map to write: false / edit: false -> denied.
    for (const nativeTool of ["write_to_file", "replace_file_content", "multi_replace_file_content"]) {
      const res = await handleAntigravityHook(
        {
          hookEventName: "PreToolUse",
          conversationId: "conv-ide",
          cwd: workspaceDir,
          toolCall: { name: nativeTool },
        },
        { stateStore: store, loadRoles },
      );
      expect(res, `expected ${nativeTool} to be denied`).toMatchObject({ decision: "deny" });
    }

    // Native tools (including built-in UI tools) do not queue pending MCP attribution.
    const focusHook = await handleAntigravityHook(
      {
        hookEventName: "PreToolUse",
        conversationId: "conv-ide",
        cwd: workspaceDir,
        toolCall: { name: "update_focus", args: { focus: "Testing" } },
      },
      { stateStore: store, loadRoles },
    );
    expect(focusHook).toEqual({ decision: "allow" });
    expect(store.consumePendingToolCall(workspaceDir, "write_to_file")).toBeNull();
    expect(store.consumePendingToolCall(workspaceDir, "update_focus")).toBeNull();

    // Prefixed MCP tool queues host-trusted conversationId for the shared MCP server.
    const switchHook = await handleAntigravityHook(
      {
        hookEventName: "PreToolUse",
        conversationId: "conv-ide",
        cwd: workspaceDir,
        toolCall: { name: "mcp_rolebox_role_switch" },
      },
      { stateStore: store, loadRoles },
    );
    expect(switchHook).toEqual({ decision: "allow" });
    expect(store.consumePendingToolCall(workspaceDir, "role_switch")).toBe("conv-ide");

    // Lazy call_mcp_tool targeting rolebox_rolebox unwraps ToolName for attribution and policy.
    const lazySwitch = await handleAntigravityHook(
      {
        hookEventName: "PreToolUse",
        conversationId: "conv-ide",
        cwd: workspaceDir,
        toolCall: {
          name: "call_mcp_tool",
          args: { ServerName: "rolebox_rolebox", ToolName: "role_switch", Arguments: { role: "builder" } },
        },
      },
      { stateStore: store, loadRoles },
    );
    expect(lazySwitch).toEqual({ decision: "allow" });
    // Even when a global plugin MCP server consumes from a different cwd (plugin root),
    // the fallback matches the pending rolebox tool call.
    expect(store.consumePendingToolCall("/tmp/other-plugin-cwd", "role_switch")).toBe("conv-ide");

    const lazyDeniedBrowse = await handleAntigravityHook(
      {
        hookEventName: "PreToolUse",
        conversationId: "conv-ide",
        cwd: workspaceDir,
        toolCall: {
          name: "call_mcp_tool",
          args: { ServerName: "rolebox_rolebox", ToolName: "browse_open", Arguments: { url: "https://example.com" } },
        },
      },
      { stateStore: store, loadRoles },
    );
    expect(lazyDeniedBrowse).toMatchObject({ decision: "deny" });
    expect((lazyDeniedBrowse as { reason?: string }).reason).toContain("browse_open");

    // Non-rolebox call_mcp_tool does not pollute rolebox's pending attribution queue.
    const otherMcp = await handleAntigravityHook(
      {
        hookEventName: "PreToolUse",
        conversationId: "conv-ide",
        cwd: workspaceDir,
        toolCall: {
          name: "call_mcp_tool",
          args: { ServerName: "other_server", ToolName: "role_switch", Arguments: {} },
        },
      },
      { stateStore: store, loadRoles },
    );
    expect(otherMcp).toEqual({ decision: "allow" });
    expect(store.consumePendingToolCall(workspaceDir, "role_switch")).toBeNull();

    // Denied rolebox MCP calls MUST NOT enqueue pending attribution, and PostToolUse clears stale entries.
    expect(store.consumePendingToolCall(workspaceDir, "browse_open")).toBeNull();
    await handleAntigravityHook(
      {
        hookEventName: "PreToolUse",
        conversationId: "conv-ide",
        cwd: workspaceDir,
        toolCall: {
          name: "call_mcp_tool",
          args: { ServerName: "rolebox_rolebox", ToolName: "graph_status", Arguments: {} },
        },
      },
      { stateStore: store, loadRoles },
    );
    await handleAntigravityHook(
      {
        hookEventName: "PostToolUse",
        conversationId: "conv-ide",
        cwd: workspaceDir,
        toolCall: {
          name: "call_mcp_tool",
          args: { ServerName: "rolebox_rolebox", ToolName: "graph_status", Arguments: {} },
        },
        error: "cancelled",
      },
      { stateStore: store, loadRoles },
    );
    expect(store.consumePendingToolCall(workspaceDir, "graph_status")).toBeNull();
  });

  it("guards worker Stop terminal recording against intermediate/duplicate Stops and fails closed on expired launch tokens", async () => {
    mkdirSync(join(workspaceDir, ".rolebox"), { recursive: true });
    writeFileSync(
      join(workspaceDir, ".rolebox", "config.json"),
      JSON.stringify({ defaultRole: "reviewer" }),
      "utf-8",
    );

    // 1. Expired launch token fails closed: defaultRole cannot hijack it, PreInvocation terminates, PreToolUse denies.
    const expiredToken = store.registerWorkerLaunch(
      "builder",
      workspaceDir,
      1,
      Date.now() - 10_000,
      { graphId: "g-exp", nodeId: "n1", attemptId: "n1#1", effectId: "dispatch:n1#1" },
    );
    await handleAntigravityHook(
      {
        hookEventName: "SessionStart",
        conversationId: "conv-expired-worker",
        cwd: workspaceDir,
        lastUserInput: `${formatWorkerLaunchMarker(expiredToken)}\nDo work.`,
      },
      { stateStore: store, loadRoles },
    );
    const expiredState = store.read("conv-expired-worker");
    expect(expiredState?.isWorker).toBe(true);
    expect(expiredState?.activeRoleId).toBeNull();
    expect(expiredState?.launchRejectedReason).toContain("expired");

    const preInvRejected = await handleAntigravityHook(
      { hookEventName: "PreInvocation", conversationId: "conv-expired-worker", cwd: workspaceDir },
      { stateStore: store, loadRoles },
    );
    expect(preInvRejected).toMatchObject({ terminationBehavior: "terminate" });

    const preToolRejected = await handleAntigravityHook(
      {
        hookEventName: "PreToolUse",
        conversationId: "conv-expired-worker",
        cwd: workspaceDir,
        toolCall: { name: "read_file" },
      },
      { stateStore: store, loadRoles },
    );
    expect(preToolRejected).toMatchObject({ decision: "deny" });

    // 2. Intermediate Stops (pendingContinuation, continuationActive: true, fullyIdle: false) do not record terminal.
    const validToken = store.registerWorkerLaunch(
      "builder",
      workspaceDir,
      60_000,
      Date.now(),
      { graphId: "g-stop", nodeId: "n1", attemptId: "n1#1", effectId: "dispatch:n1#1" },
    );
    await handleAntigravityHook(
      {
        hookEventName: "SessionStart",
        conversationId: "conv-stop-worker",
        cwd: workspaceDir,
        lastUserInput: `${formatWorkerLaunchMarker(validToken)}\nWork.`,
      },
      { stateStore: store, loadRoles },
    );
    store.update("conv-stop-worker", { pendingContinuation: "Keep going" });

    const contOut = await handleAntigravityHook(
      {
        hookEventName: "Stop",
        conversationId: "conv-stop-worker",
        terminationReason: "NO_TOOL_CALL",
        fullyIdle: true,
        continuationActive: false,
      },
      { stateStore: store, loadRoles },
    );
    expect(contOut).toEqual({ decision: "continue", reason: "Keep going" });
    expect(store.readWorkerTerminal("g-stop", "n1#1")).toBeNull();

    // continuationActive: true guard must not prematurely finalize.
    await handleAntigravityHook(
      {
        hookEventName: "Stop",
        conversationId: "conv-stop-worker",
        terminationReason: "NO_TOOL_CALL",
        fullyIdle: true,
        continuationActive: true,
      },
      { stateStore: store, loadRoles },
    );
    expect(store.readWorkerTerminal("g-stop", "n1#1")).toBeNull();

    // fullyIdle: false must not prematurely finalize.
    await handleAntigravityHook(
      {
        hookEventName: "Stop",
        conversationId: "conv-stop-worker",
        terminationReason: "NO_TOOL_CALL",
        fullyIdle: false,
        continuationActive: false,
      },
      { stateStore: store, loadRoles },
    );
    expect(store.readWorkerTerminal("g-stop", "n1#1")).toBeNull();

    // Final normal Stop records completed once; duplicate Stop is idempotent.
    await handleAntigravityHook(
      {
        hookEventName: "Stop",
        conversationId: "conv-stop-worker",
        terminationReason: "NO_TOOL_CALL",
        fullyIdle: true,
        continuationActive: false,
      },
      { stateStore: store, loadRoles },
    );
    const recorded = store.readWorkerTerminal("g-stop", "n1#1");
    expect(recorded).toMatchObject({ outcome: "completed", conversationId: "conv-stop-worker" });

    await handleAntigravityHook(
      {
        hookEventName: "Stop",
        conversationId: "conv-stop-worker",
        terminationReason: "ERROR",
        error: "late duplicate stop",
        fullyIdle: true,
        continuationActive: false,
      },
      { stateStore: store, loadRoles },
    );
    expect(store.readWorkerTerminal("g-stop", "n1#1")?.outcome).toBe("completed");
  });
});
