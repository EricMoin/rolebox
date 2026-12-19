/**
 * Pi prompt-transform integration for memory awareness: `runPiSystemTransform`
 * and the child-process `runPiMemoryTransform` append bounded focus/recall
 * blocks, avoid duplicating an existing block heading, honor role opt-outs and
 * remain fail-soft.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  runPiMemoryTransform,
  runPiSystemTransform,
} from "../../../../../src/platform/adapters/pi/hooks/system-transform.ts";
import { createActiveAgentRef } from "../../../../../src/platform/adapters/pi/roles/active-agent.ts";
import { HookState } from "../../../../../src/hooks/state.ts";
import type { HookDeps } from "../../../../../src/hooks/deps.ts";
import { MemoryStore } from "../../../../../src/memory/store.ts";
import type { ResolvedRole } from "../../../../../src/types.ts";

const MEMORY_TOOLS = [
  "memory_read",
  "memory_recall",
  "memory_list",
  "memory_write",
  "memory_update",
];

function makeRole(id: string, overrides?: Partial<ResolvedRole>): ResolvedRole {
  return {
    id,
    config: { name: id, description: id, prompt: `You are ${id}.` },
    prompt: `You are ${id}.`,
    skills: [],
    functions: [],
    references: [],
    subagents: [],
    ...overrides,
  };
}

function makeDeps(dir: string, overrides?: Partial<HookDeps>): HookDeps {
  return {
    session: { messages: async () => [] } as never,
    roleFunctionsMap: new Map(),
    roleMap: new Map(),
    dir,
    dispatchManager: {} as never,
    loopManager: {} as never,
    customHooks: { runHooks: async () => {} } as never,
    ...overrides,
  };
}

describe("Pi memory prompt transform", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "rolebox-pi-memory-prompt-"));
  });
  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(root, { recursive: true, force: true });
  });

  function seed() {
    const store = MemoryStore.open(root);
    try {
      const memory = store.write({
        scope: "workspace",
        role_id: "shared",
        category: "fact",
        title: "Deployment migration",
        content: "Run the migration before restarting.",
        tags: [],
        relevance: "high",
        session_id: "seed",
        source_sessions: ["seed"],
      });
      const focus = store.write({
        scope: "workspace_role",
        role_id: "role-a",
        category: "note",
        title: "Session focus — sess-a",
        content: "Goal: ship Pi memory blocks.",
        tags: ["session-focus"],
        relevance: "high",
        session_id: "sess-a",
        source_sessions: ["sess-a"],
      });
      return { memory, focus };
    } finally {
      store.close();
    }
  }

  it("appends both relevant-memory and session-focus blocks in the prompt transform", async () => {
    const { memory, focus } = seed();
    const role = makeRole("role-a");
    const deps = makeDeps(root, {
      roleMap: new Map([["role-a", role]]),
      availableTools: () => MEMORY_TOOLS,
    });
    const event = {
      type: "before_agent_start",
      messageType: "user",
      prompt: "deployment migration",
      systemPrompt: "Base prompt",
      sessionID: "sess-a",
    };

    const result = await runPiSystemTransform(
      { event, activeAgent: { get: () => "role-a" } },
      new HookState(),
      deps,
    );

    expect(result).toContain("Base prompt");
    expect(result).toContain("## Relevant memory");
    expect(result).toContain(memory);
    expect(result).toContain("Run the migration before restarting.");
    expect(result).toContain("## Session focus");
    expect(result).toContain("Goal: ship Pi memory blocks.");
    expect(result).toContain(`memory_update(id=${focus})`);
    expect(result).not.toContain("Goal: ship Pi memory blocks.\n##");
  });

  it("does not duplicate a relevant-memory block already present in the prompt", async () => {
    seed();
    const deps = makeDeps(root, {
      roleMap: new Map([["role-a", makeRole("role-a")]]),
      availableTools: () => MEMORY_TOOLS,
    });
    const result = await runPiSystemTransform(
      {
        event: {
          type: "before_agent_start",
          messageType: "user",
          prompt: "deployment migration",
          systemPrompt: "Base prompt\n## Relevant memory\nExisting block",
          sessionID: "sess-a",
        },
        activeAgent: { get: () => "role-a" },
      },
      new HookState(),
      deps,
    );
    expect(result?.match(/## Relevant memory/g)).toHaveLength(1);
  });

  it("keeps session isolation and role opt-outs in the transform", async () => {
    const { memory } = seed();
    const restricted = makeRole("role-b", {
      config: {
        name: "role-b",
        description: "b",
        prompt: "You are role-b.",
        memory: { recall: false, session_focus: false },
      },
    });
    const active = createActiveAgentRef();
    active.setForSession("sess-a", "role-a");
    active.setForSession("sess-b", "role-b");
    const deps = makeDeps(root, {
      roleMap: new Map([
        ["role-a", makeRole("role-a")],
        ["role-b", restricted],
      ]),
      availableTools: () => MEMORY_TOOLS,
    });

    const resultA = await runPiSystemTransform(
      {
        event: {
          type: "before_agent_start",
          messageType: "user",
          prompt: "deployment migration",
          systemPrompt: "Base",
          sessionID: "sess-a",
        },
        activeAgent: active,
      },
      new HookState(),
      deps,
    );
    const resultB = await runPiSystemTransform(
      {
        event: {
          type: "before_agent_start",
          messageType: "user",
          prompt: "deployment migration",
          systemPrompt: "Base",
          sessionID: "sess-b",
        },
        activeAgent: active,
      },
      new HookState(),
      deps,
    );
    expect(resultA).toContain(memory);
    expect(resultA).toContain("## Session focus");
    expect(resultB).not.toContain("## Relevant memory");
    expect(resultB).not.toContain("## Session focus");
  });

  it("is fail-soft when the memory store cannot be opened", async () => {
    const deps = makeDeps(root, {
      roleMap: new Map([["role-a", makeRole("role-a")]]),
      availableTools: () => MEMORY_TOOLS,
    });
    const open = vi.spyOn(MemoryStore, "open").mockImplementation(() => {
      throw new Error("store unavailable");
    });
    try {
      const result = await runPiSystemTransform(
        {
          event: {
            type: "before_agent_start",
            messageType: "user",
            prompt: "deployment migration",
            systemPrompt: "Base prompt",
            sessionID: "sess-a",
          },
          activeAgent: { get: () => "role-a" },
        },
        new HookState(),
        deps,
      );
      expect(result).toContain("Base prompt");
      expect(result).not.toContain("## Relevant memory");
      expect(result).not.toContain("## Session focus");
    } finally {
      open.mockRestore();
    }
  });

  it("runs the memory-only child transform without parent prompt sections", async () => {
    const { memory, focus } = seed();
    const deps = makeDeps(root, {
      roleMap: new Map([["role-a", makeRole("role-a")]]),
      availableTools: () => MEMORY_TOOLS,
    });
    const result = await runPiMemoryTransform(
      {
        event: {
          type: "before_agent_start",
          messageType: "user",
          prompt: "deployment migration",
          systemPrompt: "Child base",
          sessionID: "sess-a",
        },
        activeAgent: { get: () => "role-a" },
      },
      new HookState(),
      deps,
    );
    expect(result).toContain("Child base");
    expect(result).toContain(memory);
    expect(result).toContain(focus);
    expect(result).not.toContain("## Available public agents");
    expect(result).not.toContain("## Available functions");
  });
});
