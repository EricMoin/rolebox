/**
 * Pi tool-execution interceptor tests (subtask S9).
 *
 * Verifies `src/platform/adapters/pi/tools/tool-interceptor.ts` + its wiring in
 * `PiToolFactory` / `PiLightweightServiceStack`:
 *
 *   1. A wrapped tool whose invocation carries an unknown parameter returns
 *      an error string containing the unknown key and the valid parameter
 *      list — the canonical def is never invoked, and nothing throws into Pi.
 *   2. A deprecated registered tool logs a warning on invocation.
 *      - direct path: `registerDeprecatedTool(...)` then invoke
 *      - stack path: `def.deprecated` in the canonical def is registered by
 *        `PiLightweightServiceStack.init()` (mirroring tool-service.ts)
 *   3. A custom hook's `before` phase (S6 CustomHookRegistry) receives the
 *      tool call `{ tool, args }` with the session id.
 *   4. Validation failures are injected into the session's
 *      pendingCorrections so the next system transform surfaces them.
 *   5. Valid invocations pass zod-normalized args through and return the
 *      canonical result in Pi's `{ content, details }` format.
 *
 * @module
 */

import { describe, it, expect, afterEach, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { z } from "zod";
import type { HookDeps } from "../../../../../src/hooks/deps.ts";
import type { ResolvedRole } from "../../../../../src/types.ts";
import { subscribeLogRecords } from "../../../../../src/log/index.ts";
import type { LogRecord } from "../../../../../src/log/types.ts";

// ── Log capture: subscribe to the platform pipeline BEFORE any src module is
//    imported, so the dynamic imports below cannot miss a record produced
//    while they load. The subscription receives the REAL record — the
//    deprecated-tool warning is a registered event, so its tool name lives in
//    `scope.tool` and only the kernel's own record shape carries it (the
//    tslog-shaped attachTransport entry keeps just the message and the
//    fields). ──────────────────────────────────────────────────────────────

const logEntries: LogRecord[] = [];
subscribeLogRecords((record) => {
  logEntries.push(record);
});

// ── Lazy src module refs (dynamic imports — see note above) ────────────────

const {
  PiToolFactory,
} = await import("../../../../../src/platform/adapters/pi/tools/tool-factory.ts");
const {
  PiLightweightServiceStack,
} = await import("../../../../../src/platform/adapters/pi/service-stack.ts");
const { defineTool } = await import("../../../../../src/platform/ports/tool-factory.ts");
const { createHashlineReadTool } = await import("../../../../../src/hashline/hashline-read.ts");
const {
  registerToolSchema,
  registerDeprecatedTool,
} = await import("../../../../../src/hooks/tool-before.ts");
const { HookState } = await import("../../../../../src/hooks/state.ts");
const { CustomHookRegistry } = await import("../../../../../src/hooks/custom/registry.ts");
const { interceptToolBefore } = await import(
  "../../../../../src/platform/adapters/pi/tools/tool-interceptor.ts"
);

// ── Fixtures / helpers ──────────────────────────────────────────────────────

/** Minimal HookDeps — customHooks is the only surface the interceptor uses. */
function minimalDeps(overrides?: Partial<HookDeps>): HookDeps {
  return {
    session: {} as any,
    roleFunctionsMap: new Map(),
    roleMap: new Map(),
    dir: "/tmp/test",
    dispatchManager: {} as any,
    loopManager: {} as any,
    customHooks: { runHooks: vi.fn(() => Promise.resolve()) } as any,
    ...overrides,
  };
}

/** Compile a single named def with the factory, optionally with hook wiring. */
function compileTool(
  name: string,
  def: any,
  hooks?: { state?: InstanceType<typeof HookState>; deps?: HookDeps },
): any {
  const factory = new PiToolFactory(hooks);
  return factory.compileAll({ [name]: def })[name];
}

/** Invoke a Pi-compiled tool with the standard 5-arg execute signature. */
async function invoke(
  tool: any,
  params: Record<string, unknown>,
  sessionID = "sess-1",
): Promise<any> {
  return tool.execute(
    "call-1",
    params,
    new AbortController().signal,
    () => {},
    { sessionID },
  );
}

const emptyRole: ResolvedRole = {
  id: "test-role",
  config: {
    name: "Test Role",
    description: "A test role for Pi tool interceptor tests",
    prompt: "You are a test role.",
  },
  prompt: "You are a test role.",
  skills: [],
  functions: [],
  references: [],
  subagents: [],
};

const tmpDirs: string[] = [];

function makeTmpDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "pi-tool-interceptor-"));
  tmpDirs.push(dir);
  return dir;
}

function deprecatedEntries(): LogRecord[] {
  return logEntries.filter((record) => record.code === "tool-before.deprecated-tool");
}

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
  delete (globalThis as Record<string, unknown>).__piToolBefore;
});

// ── (a) strict validation — unknown parameter returns an error string ───────

describe("Pi tool interceptor — strict parameter validation", () => {
  it("returns an error containing the unknown key and the valid parameter list instead of throwing", async () => {
    const def = createHashlineReadTool();
    registerToolSchema("hashline_read", def.args);

    const tool = compileTool("hashline_read", def);
    const result = await invoke(tool, {
      filePath: "/tmp/x.ts",
      bogus: true,
    });

    // Must RESOLVE (never throw into Pi) with an error text result.
    expect(result.content[0].type).toBe("text");
    const text = result.content[0].text as string;
    expect(text).toContain("'bogus'");
    expect(text).toContain("Valid parameters for 'hashline_read'");
    expect(text).toContain("filePath");
    expect(text).toContain("offset");
    expect(text).toContain("limit");
  });

  it("does not invoke the canonical def when validation fails", async () => {
    const execute = vi.fn(async () => "ran");
    const def = defineTool({
      description: "spy tool",
      args: { filePath: z.string() },
      execute: execute as any,
    });
    registerToolSchema("spy_tool", def.args);

    const tool = compileTool("spy_tool", def);
    await invoke(tool, { filePath: "/tmp/x.ts", junk: 1 });

    expect(execute).not.toHaveBeenCalled();
  });

  it("injects the validation error into pendingCorrections for the session", async () => {
    const def = createHashlineReadTool();
    registerToolSchema("hashline_read", def.args);

    const state = new HookState();
    const tool = compileTool("hashline_read", def, { state, deps: minimalDeps() });
    await invoke(tool, { filePath: "/tmp/x.ts", bogus: true }, "sess-correct");

    const correction = state.pendingCorrections.get("sess-correct");
    expect(correction).toBeDefined();
    expect(correction!).toContain("'bogus'");
    expect(correction!).toContain("Valid parameters for 'hashline_read'");
  });

  it("passes zod-normalized args to the canonical def on a valid call", async () => {
    const def = createHashlineReadTool();
    registerToolSchema("hashline_read", def.args);

    const tmpDir = makeTmpDir();
    const filePath = join(tmpDir, "sample.txt");
    writeFileSync(filePath, "hello\nworld\n", "utf-8");

    const tool = compileTool("hashline_read", def);
    const result = await invoke(tool, { filePath });

    expect(result.content[0].text).toContain("version:");
    expect(result.content[0].text).toContain("totalLines: 2");
  });
});

// ── (b) deprecated-tool warnings ─────────────────────────────────────────────

describe("Pi tool interceptor — deprecated tool warnings", () => {
  it("logs a warning when a deprecated registered tool is invoked", async () => {
    logEntries.length = 0;
    registerDeprecatedTool("legacy_read", "use hashline_read instead");

    const def = defineTool({
      description: "legacy read tool",
      args: { path: z.string() },
      execute: async () => "ok",
    });
    const tool = compileTool("legacy_read", def);
    await invoke(tool, { path: "/tmp/x" });

    const warns = deprecatedEntries();
    expect(warns.length).toBeGreaterThan(0);
    expect(warns[0].scope.tool).toBe("legacy_read");
  });

  it("registers deprecation from def.deprecated via PiLightweightServiceStack.init and warns on invocation", async () => {
    logEntries.length = 0;
    const registered: any[] = [];
    const mockPi = {
      registerTool: (toolDef: any) => {
        registered.push(toolDef);
      },
      on: () => {},
    };

    const legacyDef = defineTool({
      description: "legacy stack tool",
      args: { path: z.string() },
      execute: async () => "ok",
    });
    // CanonicalToolDef carries `deprecated`; defineTool's input type does
    // not, so it is assigned after construction.
    legacyDef.deprecated = { since: "1.0", message: "use hashline_read instead" };

    const stack = new PiLightweightServiceStack({
      pi: mockPi,
      resolvedRoles: [emptyRole],
      extraTools: { legacy_stack_tool: legacyDef },
    });
    await stack.init();

    const tool = registered.find((t) => t.name === "legacy_stack_tool");
    expect(tool).toBeDefined();

    await invoke(tool, { path: "/tmp/x" });

    const warns = deprecatedEntries();
    expect(warns.length).toBeGreaterThan(0);
    expect(warns[0].scope.tool).toBe("legacy_stack_tool");
    expect(warns[0].fields?.deprecation).toBe("use hashline_read instead");
  });
});

// ── (c) custom-hook before phase from the S6 CustomHookRegistry ─────────────

describe("Pi tool interceptor — custom hook before phase", () => {
  it("passes the tool call to a custom hook's before phase", async () => {
    const tmpDir = makeTmpDir();
    writeFileSync(
      join(tmpDir, "before-hook.ts"),
      [
        `export const onToolBefore = (ctx: any, input: any): void => {`,
        `  const g = globalThis as any;`,
        `  g.__piToolBefore ??= [];`,
        `  g.__piToolBefore.push({ tool: input.tool, args: input.args, sessionID: ctx.sessionID });`,
        `};`,
      ].join("\n"),
    );

    const customHooks = new CustomHookRegistry();
    await customHooks.register(
      {
        name: "before-hook",
        events: ["tool.execute.before"],
        phase: "before",
        module: "./before-hook.ts",
      },
      tmpDir,
    );

    const def = createHashlineReadTool();
    registerToolSchema("hashline_read", def.args);

    const state = new HookState();
    const deps = minimalDeps({ customHooks });
    const tool = compileTool("hashline_read", def, { state, deps });

    (globalThis as Record<string, unknown>).__piToolBefore = [];
    const result = await invoke(tool, { filePath: "/tmp/x.ts" }, "sess-hook");

    const fired = (globalThis as Record<string, unknown>).__piToolBefore as
      | Array<{ tool: string; args: unknown; sessionID: string }>
      | undefined;
    expect(fired).toBeDefined();
    expect(fired!).toHaveLength(1);
    expect(fired![0]).toEqual({
      tool: "hashline_read",
      args: { filePath: "/tmp/x.ts" },
      sessionID: "sess-hook",
    });
    // The hook ran in the before phase — the canonical def still executed.
    expect(result.content[0].text).toContain("File not found");
  });

  it("executes a valid call normally when no hook wiring is provided", async () => {
    const def = createHashlineReadTool();
    registerToolSchema("hashline_read", def.args);
    const tmpDir = makeTmpDir();
    const filePath = join(tmpDir, "sample.txt");
    writeFileSync(filePath, "hello\nworld\n", "utf-8");

    const tool = compileTool("hashline_read", def);
    const result = await invoke(tool, { filePath });

    expect(result.content[0].text).toContain("version:");
    expect(result.content[0].text).toContain("totalLines: 2");
  });

  it("does not run custom hooks when hook state is not wired", async () => {
    const runHooks = vi.fn(() => Promise.resolve());
    const deps = minimalDeps({ customHooks: { runHooks } as any });
    const def = createHashlineReadTool();
    registerToolSchema("hashline_read", def.args);
    const tmpDir = makeTmpDir();
    const filePath = join(tmpDir, "sample.txt");
    writeFileSync(filePath, "hello\nworld\n", "utf-8");

    // Valid args + deps with a hook spy, but no state: validation/execution
    // still run while the custom-hook phases stay skipped.
    const tool = compileTool("hashline_read", def, { deps });
    const result = await invoke(tool, { filePath });

    expect(result.content[0].text).toContain("version:");
    expect(result.content[0].text).toContain("totalLines: 2");
    expect(runHooks).not.toHaveBeenCalled();
  });

  it("turns a throwing family-policy callback into an error result instead of throwing into Pi", async () => {
    const state = new HookState();
    const deps = minimalDeps();
    const def = defineTool({
      description: "browse test tool",
      args: {},
      async execute() {
        return "executed";
      },
    });
    const tool = compileTool("browse_open", def, {
      state,
      deps,
      browseUse: {
        enabled: true,
        activeRoleFor: () => {
          throw new Error("role lookup exploded");
        },
        roles: () => [],
      },
    } as never);

    const result = await invoke(tool, {}, "sess-policy");
    expect(result.content[0].text).toContain("role lookup exploded");
    expect(state.pendingCorrections.get("sess-policy")).toContain("role lookup exploded");
  });
});

// ── (d) general role tool policy (role.config.tools) ───────────────────────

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

function piToolContext(sessionID = "sess-role-policy") {
  return {
    sessionID,
    messageID: "msg-1",
    agent: "",
    directory: "/tmp/rolebox-workspace",
    worktree: "/tmp/rolebox-workspace",
    abort: new AbortController().signal,
    metadata() {},
    async ask() {},
  };
}

function rolePolicy(
  roleId: string | null,
  roles: readonly ResolvedRole[],
): { roleToolPolicy: { activeRoleFor: () => string | null; roles: () => readonly ResolvedRole[] } } {
  return {
    roleToolPolicy: {
      activeRoleFor: () => roleId,
      roles: () => roles,
    },
  };
}

describe("Pi tool interceptor — general role tool policy", () => {
  it("denies a tool disabled by the acting role (including host aliases) and never runs it", async () => {
    const execute = vi.fn(async () => "ran");
    const def = defineTool({
      description: "bash spy",
      args: { command: z.string() },
      execute: execute as any,
    });
    const state = new HookState();
    const deps = minimalDeps();
    const role = roleWithTools("tester", { Bash: false });
    const tool = compileTool("bash", def, {
      state,
      deps,
      ...rolePolicy("tester", [role]),
    } as never);

    const result = await invoke(tool, { command: "echo hi" }, "sess-deny");
    expect(execute).not.toHaveBeenCalled();
    const text = result.content[0].text as string;
    expect(text).toContain('"bash"');
    expect(text).toContain('"tester"');
    expect(text).toContain("disabled for the active role");
    // The denial is surfaced in the next system transform as well.
    expect(state.pendingCorrections.get("sess-deny")).toContain("disabled for the active role");
  });

  it("allows the base agent (no active role) and a role with no rules", async () => {
    for (const roleId of [null, "plain-role"]) {
      const roles = [roleWithTools("plain-role")];
      const outcome = await interceptToolBefore(
        "hashline_read",
        "call-allow",
        { filePath: "/tmp/x.ts" },
        piToolContext(),
        rolePolicy(roleId, roles) as never,
      );
      expect(outcome.ok).toBe(true);
      if (!outcome.ok) throw new Error("unreachable");
      expect(outcome.value).toEqual({ filePath: "/tmp/x.ts" });
    }
  });

  it("applies canonical names, aliases and exact-over-longest-wildcard precedence", async () => {
    const cases: Array<{
      policy: Record<string, boolean>;
      tool: string;
      expected: boolean;
    }> = [
      { policy: { Bash: false }, tool: "bash", expected: false },
      { policy: { bash: false }, tool: "bash", expected: false },
      { policy: { WebFetch: false }, tool: "web_fetch", expected: false },
      { policy: { web_fetch: true, WebFetch: false }, tool: "web_fetch", expected: true },
      { policy: { "*": false, WebFetch: true }, tool: "web_fetch", expected: true },
      { policy: { "*": false }, tool: "read", expected: false },
      { policy: { "*": false, "custom_*": true }, tool: "custom_probe", expected: true },
      {
        policy: { "*": false, "custom_*": true, custom_probe: false },
        tool: "custom_probe",
        expected: false,
      },
      {
        policy: { "*": false, "custom_*": false, "custom_probe*": true },
        tool: "custom_probe_two",
        expected: true,
      },
    ];
    for (const testCase of cases) {
      const role = roleWithTools("tester", testCase.policy);
      const params = testCase.tool === "web_fetch"
        ? { url: "https://example.com" }
        : {};
      const outcome = await interceptToolBefore(
        testCase.tool,
        "call-rule",
        params,
        piToolContext(),
        rolePolicy("tester", [role]) as never,
      );
      expect(outcome.ok, JSON.stringify(testCase)).toBe(testCase.expected);
      if (!outcome.ok) {
        expect(outcome.error).toContain("disabled for the active role");
      }
    }
  });

  it("fails closed when the role policy lookup throws or names an unknown role", async () => {
    const throwingRole = {
      roleToolPolicy: {
        activeRoleFor: () => {
          throw new Error("role lookup exploded");
        },
        roles: () => [],
      },
    };
    const throwingRoles = {
      roleToolPolicy: {
        activeRoleFor: () => "tester",
        roles: () => {
          throw new Error("roles lookup exploded");
        },
      },
    };
    for (const hooks of [throwingRole, throwingRoles]) {
      const state = new HookState();
      const outcome = await interceptToolBefore(
        "bash",
        "call-fail-closed",
        {},
        piToolContext("sess-fail-closed"),
        { ...hooks, state } as never,
      );
      expect(outcome.ok).toBe(false);
      if (outcome.ok) throw new Error("unreachable");
      expect(outcome.error).toContain('"bash"');
      expect(outcome.error).toContain("fail closed");
      expect(state.pendingCorrections.get("sess-fail-closed")).toContain("fail closed");
    }

    const unknown = await interceptToolBefore(
      "bash",
      "call-unknown",
      {},
      piToolContext(),
      rolePolicy("ghost-role", [roleWithTools("tester")]) as never,
    );
    expect(unknown.ok).toBe(false);
    if (unknown.ok) throw new Error("unreachable");
    expect(unknown.error).toContain('"ghost-role"');
    expect(unknown.error).toContain("fail closed");
  });

  it("preserves family policy behavior and enforces general rules on non-family tools", async () => {
    // Family seams keep owning their own denial wording when enabled.
    const state = new HookState();
    const role = roleWithTools("tester", { browse_open: false, "computer_*": true });
    const browseDenied = await interceptToolBefore(
      "browse_open",
      "call-browse",
      { url: "https://example.com" },
      piToolContext("sess-browse"),
      {
        ...rolePolicy("tester", [role]),
        state,
        browseUse: { enabled: true, activeRoleFor: () => "tester", roles: () => [role] },
      } as never,
    );
    expect(browseDenied.ok).toBe(false);
    if (browseDenied.ok) throw new Error("unreachable");
    expect(browseDenied.error).toContain("Browse use denied");

    const familyRole = roleWithTools("operator", { "*": false, "browse_*": true, "computer_*": true });
    const browseAllowed = await interceptToolBefore(
      "browse_status",
      "call-browse-ok",
      {},
      piToolContext(),
      {
        ...rolePolicy("operator", [familyRole]),
        browseUse: { enabled: true, activeRoleFor: () => "operator", roles: () => [familyRole] },
      } as never,
    );
    expect(browseAllowed.ok).toBe(true);
    const computerAllowed = await interceptToolBefore(
      "computer_screenshot",
      "call-computer-ok",
      {},
      piToolContext(),
      {
        ...rolePolicy("operator", [familyRole]),
        computerUse: { enabled: true, activeRoleFor: () => "operator", roles: () => [familyRole] },
      } as never,
    );
    expect(computerAllowed.ok).toBe(true);

    // Memory tools have no separate Pi family seam; the general rule enforces them.
    const memoryRole = roleWithTools("writer", { "*": false, memory_write: false, memory_read: true });
    const memoryDenied = await interceptToolBefore(
      "memory_write",
      "call-memory",
      {},
      piToolContext(),
      rolePolicy("writer", [memoryRole]) as never,
    );
    expect(memoryDenied.ok).toBe(false);
    if (memoryDenied.ok) throw new Error("unreachable");
    expect(memoryDenied.error).toContain("disabled for the active role");
    const memoryAllowed = await interceptToolBefore(
      "memory_read",
      "call-memory-ok",
      { id: "mem-1" },
      piToolContext(),
      rolePolicy("writer", [memoryRole]) as never,
    );
    expect(memoryAllowed.ok).toBe(true);

    // Without an active family seam the general rule still refuses a disabled
    // family tool (fail closed rather than silently bypassing the seam).
    const noSeam = await interceptToolBefore(
      "browse_status",
      "call-browse-no-seam",
      {},
      piToolContext(),
      rolePolicy("tester", [roleWithTools("tester", { "browse_*": false })]) as never,
    );
    expect(noSeam.ok).toBe(false);
  });

  it("skips child subagent roles (DSH parity) and discovery tools", async () => {
    const child = roleWithTools("parent--child", { "*": false }, {
      subagents: [],
      parentId: "parent",
    } as never);
    const parent = roleWithTools("parent", undefined, { subagents: [child as never] });
    const childCall = await interceptToolBefore(
      "hashline_read",
      "call-child",
      { filePath: "/tmp/x.ts" },
      piToolContext(),
      rolePolicy("parent--child", [parent]) as never,
    );
    expect(childCall.ok).toBe(true);

    const discovery = await interceptToolBefore(
      "role_tools",
      "call-discovery",
      {},
      piToolContext(),
      rolePolicy("tester", [roleWithTools("tester", { "*": false })]) as never,
    );
    expect(discovery.ok).toBe(true);
  });

  it("prefers an explicit tool-context agent over the session-scoped role", async () => {
    const restricted = roleWithTools("restricted", { Bash: false });
    const open = roleWithTools("open", { Bash: true });
    const policy = {
      roleToolPolicy: {
        activeRoleFor: (_sessionID: string, agent?: string) => agent ?? "restricted",
        roles: () => [restricted, open],
      },
    };
    const outcome = await interceptToolBefore(
      "bash",
      "call-explicit-agent",
      {},
      { ...piToolContext("sess-explicit"), agent: "open" },
      policy as never,
    );
    expect(outcome.ok).toBe(true);

    const familyRole = roleWithTools("operator", { "*": false, "browse_*": true });
    const seen: Array<{ sessionID: string; agent?: string }> = [];
    const family = await interceptToolBefore(
      "browse_open",
      "call-family-explicit",
      { url: "https://example.com" },
      { ...piToolContext("sess-family"), agent: "operator" },
      {
        roleToolPolicy: {
          activeRoleFor: () => "open",
          roles: () => [restricted, open],
        },
        browseUse: {
          enabled: true,
          activeRoleFor: (sessionID: string, agent?: string) => {
            seen.push({ sessionID, ...(agent === undefined ? {} : { agent }) });
            return agent ?? "restricted";
          },
          roles: () => [restricted, familyRole],
        },
      } as never,
    );
    expect(family.ok).toBe(true);
    expect(seen).toEqual([{ sessionID: "sess-family", agent: "operator" }]);
  });
});
