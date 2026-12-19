/**
 * Pi system-prompt transform tests (subtask S7).
 *
 * Verifies `src/platform/adapters/pi/hooks/system-transform.ts`:
 *   1. With a mocked roleFunctionsMap containing a function AND an active
 *      functionSessionState entry, the augmented system prompt contains the
 *      function's name block (`## Active functions`) and the gate/transition
 *      kernel ran (runtime turn incremented).
 *   2. The `## Available memory` block is injected when the role's memory
 *      config enables injection and memories exist in the store.
 *   3. A pending correction is prepended to (and consumed from) the prompt.
 *   4. The static baseSection (available roles / loop tool guidance) is
 *      preserved verbatim after the base prompt.
 *   5. Session/agent resolution fallbacks (ctx.sessionManager, activeAgent)
 *      and the no-session-id early return.
 *
 * @module
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { runPiSystemTransform } from "../../../../../src/platform/adapters/pi/hooks/system-transform.ts";
import { createActiveAgentRef } from "../../../../../src/platform/adapters/pi/roles/active-agent.ts";
import { HookState } from "../../../../../src/hooks/state.ts";
import type { HookDeps } from "../../../../../src/hooks/deps.ts";
import type {
  ResolvedFunction,
  ResolvedRole,
} from "../../../../../src/types.ts";
import { functionSessionState } from "../../../../../src/function/session-state.ts";
import { functionRuntime } from "../../../../../src/function/runtime-state.ts";
import { MemoryStore } from "../../../../../src/memory/store.ts";

// ── Fixtures ────────────────────────────────────────────────────────────────

function makeFn(
  name: string,
  overrides?: Partial<ResolvedFunction>,
): ResolvedFunction {
  return {
    name,
    description: `${name} description`,
    content: `${name} content`,
    filePath: `/tmp/${name}.ts`,
    source: "role-local",
    ...overrides,
  };
}

function makeRole(overrides?: Partial<ResolvedRole>): ResolvedRole {
  return {
    id: "agent-a",
    config: { name: "Agent A", description: "A", prompt: "You are A." },
    prompt: "You are A.",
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

const SIDS = ["sess-fn", "sess-mem", "sess-cor", "sess-graph", "sess-static", "sess-ctx"];

let tmpDir: string;

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), "pi-system-transform-"));
  for (const sid of SIDS) {
    functionSessionState.clear(sid);
  }
});

afterEach(() => {
  functionRuntime.resetAll();
  rmSync(tmpDir, { recursive: true, force: true });
});

// ── 1. Active function block ────────────────────────────────────────────────

describe("runPiSystemTransform — active function blocks", () => {
  it("injects the active function's name block when the session has an active entry", async () => {
    const sid = "sess-fn";
    const fnName = "inspect-fn";
    const roleFunctionsMap = new Map([
      ["agent-a", [makeFn(fnName, { priority: 5 })]],
    ]);
    const state = new HookState();
    functionSessionState.activate(sid, [fnName]);
    functionRuntime.init(sid, fnName, 1); // phase "active"

    const result = await runPiSystemTransform(
      {
        event: { systemPrompt: "<base>static</base>", sessionID: sid },
        activeAgent: { get: () => "agent-a" },
      },
      state,
      makeDeps(tmpDir, {
        roleFunctionsMap,
        roleMap: new Map([["agent-a", makeRole()]]),
      }),
    );

    expect(result).toBeDefined();
    // Base prompt preserved.
    expect(result!).toContain("<base>static</base>");
    // Available functions block lists the function.
    expect(result!).toContain("## Available functions");
    // Active function block carries the function's name.
    expect(result!).toContain("## Active functions");
    expect(result!).toContain(`### ${fnName}`);
    // The function kernel ran: runtime turn was incremented by the transform.
    expect(functionRuntime.get(sid, fnName)!.currentTurn).toBe(1);
  });

  it("still emits the available-functions block (but no active block) without an active session entry", async () => {
    const sid = "sess-fn";
    const fnName = "idle-fn";
    const roleFunctionsMap = new Map([["agent-a", [makeFn(fnName)]]]);

    const result = await runPiSystemTransform(
      {
        event: { systemPrompt: "base", sessionID: sid },
        activeAgent: { get: () => "agent-a" },
      },
      new HookState(),
      makeDeps(tmpDir, { roleFunctionsMap }),
    );

    expect(result).toContain("## Available functions");
    expect(result).toContain(fnName);
    expect(result).not.toContain("## Active functions");
  });
});

// ── 2. Memory block ─────────────────────────────────────────────────────────

describe("runPiSystemTransform — memory injection", () => {
  it("injects the memory block when the role memory config enables injection", async () => {
    const sid = "sess-mem";

    // Seed a memory into the store under deps.dir (tmpDir).
    const store = await MemoryStore.create(tmpDir);
    store.write({
      scope: "role",
      role_id: "agent-a",
      category: "fact",
      title: "Pi runs on Node.js",
      content: "Pi uses the Node.js runtime",
      relevance: "high",
      tags: [],
      session_id: null,
      source_sessions: [],
    });
    store.close();

    const role = makeRole({
      config: {
        name: "Agent A",
        description: "A",
        prompt: "You are A.",
        memory: {
          inject: true,
          max_inject: 5,
          min_relevance: "medium",
          scope: "both",
        },
      },
    });

    const result = await runPiSystemTransform(
      {
        event: { systemPrompt: "base", sessionID: sid },
        activeAgent: { get: () => "agent-a" },
      },
      new HookState(),
      makeDeps(tmpDir, { roleMap: new Map([["agent-a", role]]) }),
    );

    expect(result).toContain("## Available memory");
    expect(result).toContain("Pi runs on Node.js");
  });

  it("teaches memory use without injecting summaries when the store is empty", async () => {
    const sid = "sess-mem";
    const role = makeRole(); // no config.memory → defaults (inject: true), empty store

    const result = await runPiSystemTransform(
      {
        event: { systemPrompt: "base", sessionID: sid },
        activeAgent: { get: () => "agent-a" },
      },
      new HookState(),
      makeDeps(tmpDir, { roleMap: new Map([["agent-a", role]]) }),
    );

    expect(result).toStartWith("base");
    expect(result).toContain("## Memory workflow");
    expect(result).not.toContain("## Available memory");
  });
});

// ── 3. Pending correction ───────────────────────────────────────────────────

describe("runPiSystemTransform — pending correction", () => {
  it("prepends the pending correction and consumes it from state", async () => {
    const sid = "sess-cor";
    const state = new HookState();
    state.pendingCorrections.set(sid, "IMPORTANT: verify before proceeding");

    const result = await runPiSystemTransform(
      { event: { systemPrompt: "<base>static</base>", sessionID: sid } },
      state,
      makeDeps(tmpDir, {}),
    );

    expect(result).toBeDefined();
    expect(result!).toContain("IMPORTANT: verify before proceeding");
    expect(state.pendingCorrections.has(sid)).toBe(false);
    // Correction is appended after the base prompt, not before it.
    expect(result!.indexOf("IMPORTANT: verify before proceeding")).toBeGreaterThan(
      result!.indexOf("<base>static</base>"),
    );
  });
});

// ── 4. Static guidance preservation ─────────────────────────────────────────

describe("runPiSystemTransform — static guidance preservation", () => {
  it("preserves the public-agents baseSection after the base prompt", async () => {
    const sid = "sess-static";
    const baseSection = [
      "",
      "## Available public agents",
      "",
      "- `agent-a` — does things",
      "",
    ].join("\n");

    const result = await runPiSystemTransform(
      { event: { systemPrompt: "base prompt", sessionID: sid }, baseSection },
      new HookState(),
      makeDeps(tmpDir, {}),
    );

    expect(result).toContain("## Available public agents");
    expect(result!.indexOf("## Available public agents")).toBeGreaterThan(
      result!.indexOf("base prompt"),
    );
    // Withheld loop tools must not be re-introduced by the transform.
    expect(result).not.toContain("Loop tool");
    expect(result).not.toContain("loop_start");
  });
});

// ── 6. Session / agent resolution + early return ────────────────────────────

describe("runPiSystemTransform — resolution and early return", () => {
  it("returns undefined when no session id can be resolved", async () => {
    const result = await runPiSystemTransform(
      { event: { systemPrompt: "base" }, activeAgent: { get: () => "agent-a" } },
      new HookState(),
      makeDeps(tmpDir, {}),
    );
    expect(result).toBeUndefined();
  });

  it("resolves the session id from the extension ctx sessionManager", async () => {
    const sid = "sess-ctx";
    const result = await runPiSystemTransform(
      {
        event: { systemPrompt: "base" },
        ctx: { sessionManager: { getSessionId: () => sid } },
      },
      new HookState(),
      makeDeps(tmpDir, {}),
    );
    expect(result).toBe("base");
  });

  it("resolves the acting role per session from a session-aware active-agent lookup", async () => {
    const activeAgent = createActiveAgentRef();
    activeAgent.setForSession("sess-role-a", "role-a");
    activeAgent.setForSession("sess-role-b", "role-b");
    const roleFunctionsMap = new Map([
      ["role-a", [makeFn("fn-a")]],
      ["role-b", [makeFn("fn-b")]],
    ]);
    const deps = makeDeps(tmpDir, {
      roleFunctionsMap,
      roleMap: new Map([
        ["role-a", makeRole({ id: "role-a" })],
        ["role-b", makeRole({ id: "role-b" })],
      ]),
    });

    const resultA = await runPiSystemTransform(
      { event: { systemPrompt: "base", sessionID: "sess-role-a" }, activeAgent },
      new HookState(),
      deps,
    );
    expect(resultA).toContain("fn-a");
    expect(resultA).not.toContain("fn-b");

    const resultB = await runPiSystemTransform(
      { event: { systemPrompt: "base", sessionID: "sess-role-b" }, activeAgent },
      new HookState(),
      deps,
    );
    expect(resultB).toContain("fn-b");
    expect(resultB).not.toContain("fn-a");
  });

  it("prefers the event agent field over the active-agent ref", async () => {
    const sid = "sess-ctx";
    const fnName = "evt-agent-fn";
    const roleFunctionsMap = new Map([["event-agent", [makeFn(fnName)]]]);

    const result = await runPiSystemTransform(
      {
        event: { systemPrompt: "base", sessionID: sid, agent: "event-agent" },
        activeAgent: { get: () => "other-agent" },
      },
      new HookState(),
      makeDeps(tmpDir, { roleFunctionsMap }),
    );

    expect(result).toContain("## Available functions");
    expect(result).toContain(fnName);
  });
});

describe("runPiSystemTransform — guarded degradation (P2-12)", () => {
  it("degrades without throwing when sessionManager.getSessionId throws", async () => {
    const result = await runPiSystemTransform(
      {
        event: { systemPrompt: "BASE" },
        baseSection: "\nSECTION",
        ctx: {
          sessionManager: {
            getSessionId: () => {
              throw new Error("host session manager exploded");
            },
          },
        },
      },
      new HookState(),
      makeDeps(tmpDir, {}),
    );
    // No session id could be resolved, so the caller keeps its static prompt
    // (the transform resolves to undefined instead of throwing into Pi).
    expect(result).toBeUndefined();
  });

  it("degrades to the base prompt when the active-agent ref throws", async () => {
    const result = await runPiSystemTransform(
      {
        event: { systemPrompt: "BASE", sessionID: "sess-throw" },
        activeAgent: {
          get: () => {
            throw new Error("active agent read failed");
          },
        },
      },
      new HookState(),
      makeDeps(tmpDir, {}),
    );
    expect(result).toBe("BASE");
  });

  it("skips empty session ids and falls back to the extension context session id", async () => {
    const result = await runPiSystemTransform(
      {
        event: { systemPrompt: "BASE", sessionID: "" },
        ctx: { sessionManager: { getSessionId: () => "sess-fallback" } },
      },
      new HookState(),
      makeDeps(tmpDir, {}),
    );
    expect(result).toBe("BASE");
  });

  it("discards partially built prompt sections when the pipeline throws", async () => {
    const sid = "sess-partial";
    const state = new HookState();
    state.pendingCorrections.set(sid, "SHOULD NOT LEAK");
    const result = await runPiSystemTransform(
      {
        event: { systemPrompt: "BASE", sessionID: sid },
        baseSection: "\nSTATIC",
      },
      state,
      makeDeps(tmpDir, {
        availableTools: () => {
          throw new Error("tool list exploded");
        },
      }),
    );
    expect(result).toBe("BASE\nSTATIC");
    expect(result).not.toContain("SHOULD NOT LEAK");
  });
});
