/**
 * Pi child-process memory-awareness test.
 *
 * A spawned Pi child (`ROLEBOX_ACTIVE_AGENT`) keeps the memory-only prompt
 * transform (no parent-side available-roles/functions machinery) and resolves
 * the child subagent's own `memory` configuration rather than the parent's.
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import initExtension from "../../../src/entries/pi.ts";
import { roleFunctionsMap } from "../../../src/resolver/registry.ts";
import { MemoryStore } from "../../../src/memory/store.ts";

const PARENT_YAML = `\
name: Parent
description: Parent role with opted-out memory
prompt: |
  You are parent.
memory:
  recall: false
  session_focus: false
subagents:
  - name: child
    description: Child role with its own memory options
    prompt: |
      You are child.
    memory:
      recall: true
      session_focus: true
`;

const SESSION = "child-memory-session";

function createMockPi(sessionDir: string) {
  const allHandlers = new Map<string, Array<(...args: any[]) => any>>();
  const pi: any = {
    on: (event: string, handler: (...args: any[]) => any) => {
      allHandlers.set(event, [...(allHandlers.get(event) ?? []), handler]);
    },
    registerTool: () => {},
    registerCommand: () => {},
    registerShortcut: () => {},
    appendEntry: () => {},
    setModel: async () => true,
    getAllTools: () => [],
    sendMessage: () => {},
    sendUserMessage: () => {},
    ctx: { sessionDir },
  };
  return { pi, allHandlers };
}

let workspace: string;
let handlers: Map<string, Array<(...args: any[]) => any>>;
let originalCwd: string;
let originalPiDir: string | undefined;
let originalEngineRecovery: string | undefined;
let originalDataDir: string | undefined;
let originalActiveAgent: string | undefined;

beforeAll(async () => {
  originalCwd = process.cwd();
  originalPiDir = process.env.PI_CODING_AGENT_DIR;
  originalEngineRecovery = process.env.ROLEBOX_ENGINE_RECOVERY;
  originalDataDir = process.env.ROLEBOX_DATA_DIR;
  originalActiveAgent = process.env.ROLEBOX_ACTIVE_AGENT;

  workspace = realpathSync(mkdtempSync(join(tmpdir(), "rolebox-pi-memory-child-")));
  const roleDir = join(workspace, "rolebox", "parent");
  mkdirSync(roleDir, { recursive: true });
  writeFileSync(join(roleDir, "role.yaml"), PARENT_YAML, "utf-8");

  process.env.PI_CODING_AGENT_DIR = join(workspace, "pi-agent");
  process.env.ROLEBOX_ENGINE_RECOVERY = "off";
  process.env.ROLEBOX_DATA_DIR = join(workspace, "rolebox-data");
  process.env.ROLEBOX_ACTIVE_AGENT = "parent--child";
  process.chdir(workspace);

  const store = MemoryStore.open(workspace);
  try {
    store.write({
      scope: "workspace_role",
      role_id: "parent--child",
      category: "fact",
      title: "Deployment migration",
      content: "Child role deployment migration context.",
      tags: [],
      relevance: "high",
      session_id: SESSION,
      source_sessions: [SESSION],
    });
    store.write({
      scope: "workspace_role",
      role_id: "parent--child",
      category: "note",
      title: "Session focus — child-me",
      content: "Goal: child focus entry.",
      tags: ["session-focus"],
      relevance: "high",
      session_id: SESSION,
      source_sessions: [SESSION],
    });
  } finally {
    store.close();
  }

  const mock = createMockPi(join(workspace, "sessions"));
  handlers = mock.allHandlers;
  await initExtension(mock.pi);
});

afterAll(async () => {
  try {
    for (const handler of handlers.get("session_shutdown") ?? []) {
      await handler({ type: "session_shutdown" }, {});
    }
  } catch {
    // Best-effort teardown.
  }
  roleFunctionsMap.delete("parent");
  if (originalPiDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = originalPiDir;
  if (originalEngineRecovery === undefined) delete process.env.ROLEBOX_ENGINE_RECOVERY;
  else process.env.ROLEBOX_ENGINE_RECOVERY = originalEngineRecovery;
  if (originalDataDir === undefined) delete process.env.ROLEBOX_DATA_DIR;
  else process.env.ROLEBOX_DATA_DIR = originalDataDir;
  if (originalActiveAgent === undefined) delete process.env.ROLEBOX_ACTIVE_AGENT;
  else process.env.ROLEBOX_ACTIVE_AGENT = originalActiveAgent;
  process.chdir(originalCwd);
  rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe("Pi entry — child process memory awareness", () => {
  it("uses the child subagent's memory options in the memory-only prompt transform", async () => {
    const ctx = {
      cwd: workspace,
      directory: workspace,
      hasUI: false,
      sessionManager: {
        getSessionId: () => SESSION,
        getEntries: () => [],
      },
    };
    let prompt = "Child base prompt";
    for (const handler of handlers.get("before_agent_start") ?? []) {
      const result = await handler(
        {
          type: "before_agent_start",
          messageType: "user",
          prompt: "deployment migration",
          systemPrompt: prompt,
        },
        ctx,
      );
      if (result && typeof result.systemPrompt === "string") prompt = result.systemPrompt;
    }

    expect(prompt).toContain("Child base prompt");
    expect(prompt).toContain("## Relevant memory");
    expect(prompt).toContain("Child role deployment migration context.");
    expect(prompt).toContain("## Session focus");
    expect(prompt).toContain("Goal: child focus entry.");
    // The child receives its role prompt via --append-system-prompt and must
    // not re-run the parent-side available-roles/functions prompt machinery.
    expect(prompt).not.toContain("## Available public agents");
    expect(prompt).not.toContain("## Available functions");
    expect(prompt).not.toContain("## Active functions");
  });
});
