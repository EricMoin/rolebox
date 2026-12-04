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

  it("enforces PreToolUse denials for native and prefixed MCP tools without overriding native allows", async () => {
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

    // Prefixed MCP tool matching permission.deny wildcard -> denied.
    const deniedBrowse = await handleAntigravityHook(
      {
        hookEventName: "PreToolUse",
        conversationId: "conv-3",
        cwd: workspaceDir,
        toolCall: { id: "t3", name: "mcp_rolebox_browse_open" },
      },
      { stateStore: store, loadRoles },
    );
    expect(deniedBrowse).toMatchObject({ decision: "deny" });

    // Allowed native tool returns {} (never overrides native permission gates with "allow").
    const allowedRead = await handleAntigravityHook(
      {
        hookEventName: "PreToolUse",
        conversationId: "conv-3",
        cwd: workspaceDir,
        toolCall: { id: "t4", name: "read_file" },
      },
      { stateStore: store, loadRoles },
    );
    expect(allowedRead).toEqual({});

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
    expect(allowedSwitch).toEqual({});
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

    // Native tools do not queue pending MCP attribution.
    expect(store.consumePendingToolCall(workspaceDir, "write_to_file")).toBeNull();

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
    expect(switchHook).toEqual({});
    expect(store.consumePendingToolCall(workspaceDir, "role_switch")).toBe("conv-ide");
  });
});
