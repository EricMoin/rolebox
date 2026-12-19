/**
 * Pi host tool_call role-policy tests: the shared evaluator behind the compiled
 * tool interceptor and the host `tool_call` hook that covers Pi's own built-in
 * tools (bash/read/write/edit/grep/find/ls).
 */

import { describe, expect, it, vi } from "vitest";
import { HookState } from "../../../../../src/hooks/state.ts";
import {
  evaluatePiRoleToolPolicy,
  runPiToolCallPolicy,
  wirePiRoleToolCallPolicy,
  type PiRoleToolFamilySeams,
  type PiRoleToolPolicy,
} from "../../../../../src/platform/adapters/pi/tools/role-tool-policy.ts";
import type { ResolvedRole } from "../../../../../src/types.ts";

const emptyRole: ResolvedRole = {
  id: "test-role",
  config: {
    name: "Test Role",
    description: "A test role for Pi role tool policy tests",
    prompt: "You are a test role.",
  },
  prompt: "You are a test role.",
  skills: [],
  functions: [],
  references: [],
  subagents: [],
};

function roleWithTools(
  id: string,
  tools?: Record<string, boolean>,
  extra?: Partial<ResolvedRole>,
): ResolvedRole {
  return {
    ...emptyRole,
    id,
    ...extra,
    config: {
      ...emptyRole.config,
      ...(tools === undefined ? {} : { tools }),
    },
  };
}

function policyFor(
  roleId: string | null | (() => string | null | undefined),
  roles: readonly ResolvedRole[],
): PiRoleToolPolicy {
  return {
    activeRoleFor: typeof roleId === "function" ? roleId : () => roleId,
    roles: () => roles,
  };
}

const noFamilySeams: PiRoleToolFamilySeams = {
  browseUseEnabled: false,
  computerUseEnabled: false,
};

function sessionCtx(sessionID = "sess-pi-host-policy") {
  return { sessionManager: { getSessionId: () => sessionID } };
}

describe("Pi shared role tool-policy evaluator", () => {
  it("allows the base agent and a role with no rules, and skips discovery tools and child roles", () => {
    const role = roleWithTools("tester", { "*": false });
    expect(evaluatePiRoleToolPolicy("bash", "sess", policyFor(null, [role]), noFamilySeams).denied).toBe(false);
    expect(
      evaluatePiRoleToolPolicy("bash", "sess", policyFor("plain", [roleWithTools("plain")]), noFamilySeams).denied,
    ).toBe(false);
    expect(
      evaluatePiRoleToolPolicy("graph_worker_tools", "sess", policyFor("tester", [role]), noFamilySeams).denied,
    ).toBe(false);

    const child = roleWithTools("parent--child", { "*": false }, { parentId: "parent" } as never);
    const parent = roleWithTools("parent", undefined, { subagents: [child as never] });
    expect(
      evaluatePiRoleToolPolicy("bash", "sess", policyFor("parent--child", [parent]), noFamilySeams).denied,
    ).toBe(false);
  });

  it("applies registered names, host aliases and exact-over-longest-wildcard precedence", () => {
    const cases: Array<{ tools: Record<string, boolean>; tool: string; denied: boolean }> = [
      { tools: { Bash: false }, tool: "bash", denied: true },
      { tools: { bash: false }, tool: "bash", denied: true },
      { tools: { Read: false }, tool: "read", denied: true },
      { tools: { Write: false }, tool: "write", denied: true },
      { tools: { Edit: false }, tool: "edit", denied: true },
      { tools: { Grep: false }, tool: "grep", denied: true },
      { tools: { "*": false }, tool: "find", denied: true },
      { tools: { "*": false }, tool: "ls", denied: true },
      { tools: { "*": false, read: true }, tool: "read", denied: false },
      { tools: { "*": false, "grep_*": true }, tool: "grep_search", denied: false },
      { tools: { "*": false, "custom_*": true, custom_probe: false }, tool: "custom_probe", denied: true },
      {
        tools: { "*": false, "custom_*": false, "custom_probe*": true },
        tool: "custom_probe_two",
        denied: false,
      },
    ];
    for (const testCase of cases) {
      const role = roleWithTools("tester", testCase.tools);
      const decision = evaluatePiRoleToolPolicy(
        testCase.tool,
        "sess",
        policyFor("tester", [role]),
        noFamilySeams,
      );
      expect(decision.denied, JSON.stringify(testCase)).toBe(testCase.denied);
      if (decision.denied) {
        expect(decision.reason).toContain(`"${testCase.tool}"`);
        expect(decision.reason).toContain("disabled for the active role");
      }
    }
  });

  it("fails closed when the lookup throws or names an unknown role", () => {
    const unknown = evaluatePiRoleToolPolicy(
      "bash",
      "sess",
      policyFor("ghost-role", [roleWithTools("tester")]),
      noFamilySeams,
    );
    expect(unknown.denied).toBe(true);
    if (!unknown.denied) throw new Error("unreachable");
    expect(unknown.reason).toContain('"ghost-role"');
    expect(unknown.reason).toContain("fail closed");

    const throwingActiveRole = evaluatePiRoleToolPolicy(
      "bash",
      "sess",
      policyFor(() => {
        throw new Error("role lookup exploded");
      }, []),
      noFamilySeams,
    );
    expect(throwingActiveRole.denied).toBe(true);
    if (!throwingActiveRole.denied) throw new Error("unreachable");
    expect(throwingActiveRole.reason).toContain("fail closed");

    const throwingRoles: PiRoleToolPolicy = {
      activeRoleFor: () => "tester",
      roles: () => {
        throw new Error("roles lookup exploded");
      },
    };
    const rolesFailure = evaluatePiRoleToolPolicy("bash", "sess", throwingRoles, noFamilySeams);
    expect(rolesFailure.denied).toBe(true);
    if (!rolesFailure.denied) throw new Error("unreachable");
    expect(rolesFailure.reason).toContain("fail closed");
  });

  it("leaves enabled family seams to their own grant while enforcing disabled seams", () => {
    const role = roleWithTools("tester", { "browse_*": false, "computer_*": false });
    const enabled = { browseUseEnabled: true, computerUseEnabled: true };
    expect(
      evaluatePiRoleToolPolicy("browse_open", "sess", policyFor("tester", [role]), enabled).denied,
    ).toBe(false);
    expect(
      evaluatePiRoleToolPolicy("computer_screenshot", "sess", policyFor("tester", [role]), enabled).denied,
    ).toBe(false);
    expect(
      evaluatePiRoleToolPolicy("browse_open", "sess", policyFor("tester", [role]), noFamilySeams).denied,
    ).toBe(true);
    expect(
      evaluatePiRoleToolPolicy("computer_screenshot", "sess", policyFor("tester", [role]), noFamilySeams).denied,
    ).toBe(true);
  });
});

describe("Pi host tool_call role policy", () => {
  it("blocks host built-ins with alias/wildcard rules, injects a correction and never mutates the event", () => {
    const state = new HookState();
    const role = roleWithTools("tester", { Bash: false, Read: false });
    const options = {
      state,
      roleToolPolicy: policyFor("tester", [role]),
      familySeams: noFamilySeams,
    };
    const bashEvent = {
      type: "tool_call",
      toolCallId: "call-1",
      toolName: "bash",
      input: { command: "echo hi" },
    };
    const snapshot = JSON.stringify(bashEvent);
    const blocked = runPiToolCallPolicy(bashEvent, sessionCtx("sess-bash"), options);
    expect(blocked).toMatchObject({ block: true });
    expect(blocked?.reason).toContain('"bash"');
    expect(blocked?.reason).toContain('"tester"');
    expect(blocked?.reason).toContain("disabled for the active role");
    expect(JSON.stringify(bashEvent)).toBe(snapshot);
    expect(state.pendingCorrections.get("sess-bash")).toContain("disabled for the active role");

    const readEvent = { type: "tool_call", toolCallId: "call-2", toolName: "read", input: { path: "a.ts" } };
    const readBlocked = runPiToolCallPolicy(readEvent, sessionCtx("sess-read"), options);
    expect(readBlocked?.block).toBe(true);
    expect(state.pendingCorrections.get("sess-read")).toContain('"read"');

    const allowed = runPiToolCallPolicy(
      { type: "tool_call", toolCallId: "call-3", toolName: "grep", input: { pattern: "x" } },
      sessionCtx("sess-grep"),
      options,
    );
    expect(allowed).toBeUndefined();
    expect(state.pendingCorrections.get("sess-grep")).toBeUndefined();

    const wildcardRole = roleWithTools("wild", { "*": false, read: true });
    const wildcardOptions = {
      state,
      roleToolPolicy: policyFor("wild", [wildcardRole]),
      familySeams: noFamilySeams,
    };
    expect(
      runPiToolCallPolicy(
        { type: "tool_call", toolCallId: "call-4", toolName: "read", input: {} },
        sessionCtx("sess-wild"),
        wildcardOptions,
      ),
    ).toBeUndefined();
    const writeBlocked = runPiToolCallPolicy(
      { type: "tool_call", toolCallId: "call-5", toolName: "write", input: { path: "a.ts", content: "x" } },
      sessionCtx("sess-wild"),
      wildcardOptions,
    );
    expect(writeBlocked?.block).toBe(true);
    expect(state.pendingCorrections.get("sess-wild")).toContain('"write"');
  });

  it("fails closed on unknown roles and throwing lookups and still blocks without a session id", () => {
    const state = new HookState();
    const unknown = runPiToolCallPolicy(
      { type: "tool_call", toolName: "bash", input: {} },
      sessionCtx("sess-unknown"),
      { state, roleToolPolicy: policyFor("ghost", []), familySeams: noFamilySeams },
    );
    expect(unknown?.block).toBe(true);
    expect(unknown?.reason).toContain('"ghost"');
    expect(unknown?.reason).toContain("fail closed");
    expect(state.pendingCorrections.get("sess-unknown")).toContain("fail closed");

    const throwing = runPiToolCallPolicy(
      { type: "tool_call", toolName: "read", input: {} },
      sessionCtx("sess-throw"),
      {
        state,
        roleToolPolicy: policyFor(() => {
          throw new Error("policy exploded");
        }, []),
        familySeams: noFamilySeams,
      },
    );
    expect(throwing?.block).toBe(true);
    expect(throwing?.reason).toContain("fail closed");
    expect(state.pendingCorrections.get("sess-throw")).toContain("fail closed");

    // Even without a resolvable session id the role guard must refuse, with no
    // malformed empty-key correction appended.
    const noSession = runPiToolCallPolicy(
      { type: "tool_call", toolName: "bash", input: {} },
      {},
      { state, roleToolPolicy: policyFor("tester", [roleWithTools("tester", { Bash: false })]), familySeams: noFamilySeams },
    );
    expect(noSession?.block).toBe(true);
    expect(state.pendingCorrections.size).toBe(2);
  });

  it("wires the handler on tool_call, honors the fallback ctx and becomes inert after unsubscribe", () => {
    const state = new HookState();
    const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
    const unsubscribe = vi.fn();
    const pi = {
      ctx: sessionCtx("sess-fallback"),
      on(event: string, handler: (event: unknown, ctx: unknown) => unknown) {
        handlers.set(event, handler);
        return unsubscribe;
      },
    };
    const wiring = wirePiRoleToolCallPolicy({
      pi,
      state,
      roleToolPolicy: policyFor("tester", [roleWithTools("tester", { Bash: false })]),
      familySeams: noFamilySeams,
    });
    const handler = handlers.get("tool_call");
    expect(handler).toBeFunction();
    const event = { type: "tool_call", toolName: "bash", input: {} };
    const blocked = handler!(event, undefined);
    expect(blocked).toMatchObject({ block: true });
    expect(state.pendingCorrections.get("sess-fallback")).toContain("disabled for the active role");
    // Without a session id the call still fails closed; only the correction
    // injection is skipped.
    expect(wiring.handler(event, {})).toMatchObject({ block: true });
    wiring.unsubscribe();
    expect(unsubscribe).toHaveBeenCalledOnce();
    expect(handler!(event, sessionCtx("sess-fallback"))).toBeUndefined();
  });

  it("prefers an explicit event/ctx agent over the session-scoped role", () => {
    const restricted = roleWithTools("restricted", { Bash: false });
    const open = roleWithTools("open", { Bash: true });
    const policy: PiRoleToolPolicy = {
      activeRoleFor: (_sessionID, agent) => agent ?? "restricted",
      roles: () => [restricted, open],
    };
    const options = { roleToolPolicy: policy, familySeams: noFamilySeams };
    const eventBlocked = runPiToolCallPolicy(
      { type: "tool_call", toolName: "bash", input: {}, agent: "restricted" },
      sessionCtx("sess-role-explicit"),
      options,
    );
    expect(eventBlocked?.block).toBe(true);

    const eventAllowed = runPiToolCallPolicy(
      { type: "tool_call", toolName: "bash", input: {}, agent: "open" },
      sessionCtx("sess-role-explicit"),
      options,
    );
    expect(eventAllowed).toBeUndefined();

    const ctxAllowed = runPiToolCallPolicy(
      { type: "tool_call", toolName: "bash", input: {} },
      { ...sessionCtx("sess-role-explicit"), agent: "open" },
      options,
    );
    expect(ctxAllowed).toBeUndefined();
  });
});
