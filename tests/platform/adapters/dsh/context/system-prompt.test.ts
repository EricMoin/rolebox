
/**
 * DshSystemPromptAdapter tests — the session-level system-prompt contribution
 * adapter (`src/platform/adapters/dsh/context/system-prompt.ts`) exercised against a
 * fake dsh system-prompt registry double that records every section()/
 * context() registration and returns disposers that record their invocation.
 *
 * Verifies:
 *   - register() registers a section named `rolebox:role` (order 50) and a
 *     context entry named `rolebox:context` (order 0)
 *   - the registered section text provider returns `''` before any role is
 *     active (no session id AND no active role both short-circuit to `''`)
 *   - after `activeRole.set('s1','tester')` against a registered `tester`
 *     AgentDefinition carrying a systemPrompt, the same provider call returns
 *     that full systemPrompt (and the rolebox `sessionId` spelling works too)
 *   - clearing the active role returns `''` again — live re-evaluation with
 *     no re-registration
 *   - the context provider returns the `## Available functions` block for the
 *     active role's function map, and `''` when no role is active or the role
 *     has no resolved functions
 *   - dispose() invokes every recorded registry disposer (and is idempotent)
 *   - register() is idempotent under re-registration: a second call on the
 *     same adapter disposes its prior entries first, so the duplicate-name-
 *     throwing registry never sees a duplicate and exactly one entry per
 *     contribution name survives
 *   - the adapter source stays free of @opencode-ai / @deepseek-ai imports
 *
 * @module
 */

import { describe, it, expect } from "vitest";
import { resolve } from "node:path";
import {
  forbiddenImports,
  hasImport,
  parseSourceText,
  readSource,
} from "../../../../helpers/ast-inspect.ts";
import { FunctionSource } from "../../../../../src/constants.ts";
import { DshSystemPromptAdapter } from "../../../../../src/platform/adapters/dsh/context/system-prompt.ts";
import type {
  DshSystemPromptContext,
  DshSystemPromptContextEntry,
  DshSystemPromptRegistry,
  DshSystemPromptSection,
} from "../../../../../src/platform/adapters/dsh/context/system-prompt.ts";
import { DshAgentRegistrar } from "../../../../../src/platform/adapters/dsh/roles/agent-registrar.ts";
import type {
  DshSubagentProvider,
  DshSubagentRuntime,
} from "../../../../../src/platform/adapters/dsh/roles/agent-registrar.ts";
import { createActiveRoleRef } from "../../../../../src/platform/adapters/dsh/roles/role-switcher.ts";
import type { AgentDefinition } from "../../../../../src/platform/types.ts";
import type { ResolvedFunction, ResolvedRole } from "../../../../../src/types.ts";

// ── Fakes (platform-test convention) ────────────────────────────────────────

/** Fake dsh subagent runtime for the registrar (registerProvider/getProvider/list). */
function createFakeSubagents(): DshSubagentRuntime {
  const providers = new Map<string, DshSubagentProvider>();
  return {
    registerProvider(provider: DshSubagentProvider): () => void {
      providers.set(provider.name, provider);
      return () => {
        providers.delete(provider.name);
      };
    },
    getProvider: (name: string) => providers.get(name),
    list: () => [...providers.keys()],
  };
}

/** Minimal AgentDefinition factory for the registrar catalog. */
function makeAgent(id: string, overrides: Partial<AgentDefinition> = {}): AgentDefinition {
  return {
    id,
    name: id,
    description: `description for ${id}`,
    systemPrompt: `You are ${id}.`,
    ...overrides,
  };
}

/** Minimal ResolvedFunction factory for the role function map. */
function makeFunction(name: string, description: string, source: FunctionSource = FunctionSource.RoleLocal): ResolvedFunction {
  return {
    name,
    description,
    content: `content for ${name}`,
    filePath: `/fake/functions/${name}.ts`,
    source,
  };
}

/**
 * Fake dsh system-prompt registry — records every `section()`/`context()`
 * registration (so tests can inspect the registered entries and invoke their
 * `text` providers) and returns disposers that record their invocation AND
 * remove the entry, making `dispose()` verifiable. Mirrors the real
 * `@deepseek-ai/dsh-system-prompt` rc.6 registry: `section(entry) -> disposer`,
 * `context(entry) -> disposer`, and a duplicate name in the same layer THROWS
 * (`prompt section "<name>" is already registered`) rather than replacing —
 * `@deepseek-ai/dsh-system-prompt/lib/index.js:142-144,188,198`.
 */
function createFakeRegistry() {
  const sections: DshSystemPromptSection[] = [];
  const contexts: DshSystemPromptContextEntry[] = [];
  const disposed: Array<{ kind: "section" | "context"; name: string }> = [];
  const registry: DshSystemPromptRegistry = {
    section(entry: DshSystemPromptSection): () => void {
      if (sections.some((s) => s.name === entry.name)) {
        throw new Error(`prompt section "${entry.name}" is already registered`);
      }
      sections.push(entry);
      return () => {
        const i = sections.indexOf(entry);
        if (i >= 0) sections.splice(i, 1);
        disposed.push({ kind: "section", name: entry.name });
      };
    },
    context(entry: DshSystemPromptContextEntry): () => void {
      if (contexts.some((c) => c.name === entry.name)) {
        throw new Error(`prompt context "${entry.name}" is already registered`);
      }
      contexts.push(entry);
      return () => {
        const i = contexts.indexOf(entry);
        if (i >= 0) contexts.splice(i, 1);
        disposed.push({ kind: "context", name: entry.name });
      };
    },
  };
  return { registry, sections, contexts, disposed };
}

/**
 * Full fixture: a real DshAgentRegistrar (fake subagents seam) with the given
 * catalog, a real per-session ActiveRoleRef, a shared role-functions map, and
 * a DshSystemPromptAdapter wired to all of it. The roleFunctionsMap is
 * returned so tests can populate the active role's functions.
 */
function createFixture(agents: AgentDefinition[], isGraphWorker?: (context: DshSystemPromptContext) => boolean,
  discoveryRolePrompt?: (roleId: string) => string | undefined) {
  const subagents = createFakeSubagents();
  const registrar = new DshAgentRegistrar({ subagents });
  const roleFunctionsMap = new Map<string, ResolvedFunction[]>();
  const roles: ResolvedRole[] = [];
  const activeRole = createActiveRoleRef();
  return {
    subagents,
    registrar,
    roleFunctionsMap,
    roles,
    activeRole,
    async build() {
      await registrar.register(agents);
      return {
        activeRole,
        adapter: new DshSystemPromptAdapter({
          registrar,
          activeRole,
          roleFunctionsMap,
          roles: () => roles,
          isGraphWorker,
          discoveryRolePrompt,
        }),
      };
    },
  };
}

// ── register(): registrations ───────────────────────────────────────────────

describe("DshSystemPromptAdapter.register", () => {
  it("does not inject a restored parent role into a graph worker's system prompt", async () => {
    const fixture = createFixture([makeAgent("coordinator")], context => context.agent?.id === "worker");
    fixture.roleFunctionsMap.set("coordinator", [makeFunction("triage", "Route work")]);
    const { activeRole, adapter } = await fixture.build();
    const { registry, sections, contexts } = createFakeRegistry();
    activeRole.set("parent", "coordinator");
    activeRole.set("worker", "coordinator");
    adapter.register(registry);
    expect(sections[0].text({ agent: { id: "worker" } })).toBe("");
    expect(contexts[0].text({ agent: { id: "worker" } })).toBe("");
    expect(sections[0].text({ agent: { id: "parent" } })).toBe("You are coordinator.");
    expect(contexts[0].text({ agent: { id: "parent" } })).toContain("triage");
    adapter.dispose();
  });

  it("registers a 'rolebox:role' section and a 'rolebox:context' context entry", async () => {
    const fixture = createFixture([makeAgent("tester")]);
    const { activeRole, adapter } = await fixture.build();
    const { registry, sections, contexts } = createFakeRegistry();

    adapter.register(registry);

    // (a) the section registration.
    expect(sections).toHaveLength(1);
    expect(sections[0].name).toBe("rolebox:role");
    expect(sections[0].order).toBe(50);
    expect(typeof sections[0].text).toBe("function");

    // (a) the context registration.
    expect(contexts).toHaveLength(1);
    expect(contexts[0].name).toBe("rolebox:context");
    expect(contexts[0].order).toBe(0);
    expect(typeof contexts[0].text).toBe("function");
  });

  it("registers supplied optional context providers in declared order", async () => {
    const fixture = createFixture([makeAgent("tester")]);
    await fixture.registrar.register([makeAgent("tester")]);
    const adapter = new DshSystemPromptAdapter({
      registrar: fixture.registrar,
      activeRole: fixture.activeRole,
      roleFunctionsMap: fixture.roleFunctionsMap,
      roles: () => fixture.roles,
      recallContext: () => "recall",
      memoryContext: () => "memory",
      focusContext: () => "focus",
      computerContext: () => "computer",
      browseContext: () => "browse",
    });
    const { registry, contexts } = createFakeRegistry();
    adapter.register(registry);
    expect(contexts.map(context => [context.name, context.order, context.interpolate]))
      .toEqual([
        ["rolebox:context", 0, undefined],
        ["rolebox:recall", 5, false],
        ["rolebox:memory", 10, false],
        ["rolebox:focus", 15, false],
        ["rolebox:computer", 20, false],
        ["rolebox:browse", 30, false],
      ]);
    adapter.dispose();
    expect(contexts).toHaveLength(0);
  });

  it("registers the functions context at order 4 before recall and only when provided", async () => {
    const fixture = createFixture([makeAgent("tester")]);
    await fixture.registrar.register([makeAgent("tester")]);
    const rendered: Array<string | undefined> = [];
    const adapter = new DshSystemPromptAdapter({
      registrar: fixture.registrar,
      activeRole: fixture.activeRole,
      roleFunctionsMap: fixture.roleFunctionsMap,
      roles: () => fixture.roles,
      functionsContext: context => {
        rendered.push(context.sessionID);
        return "FUNCTIONS_BLOCK";
      },
      recallContext: () => "recall",
    });
    const { registry, contexts } = createFakeRegistry();
    adapter.register(registry);
    expect(contexts.map(context => [context.name, context.order, context.interpolate])).toEqual([
      ["rolebox:context", 0, undefined],
      ["rolebox:functions", 4, false],
      ["rolebox:recall", 5, false],
    ]);
    const functions = contexts.find(context => context.name === "rolebox:functions")!;
    expect(functions.text({ sessionID: "s1", agent: { id: "s1" } })).toBe("FUNCTIONS_BLOCK");
    expect(rendered).toEqual(["s1"]);
    // A provider returning '' is dropped by the registry's own renderer; the
    // adapter itself keeps the entry registered.
    expect(functions.text({ agent: { id: "s2" } })).toBe("FUNCTIONS_BLOCK");
    adapter.dispose();
    expect(contexts).toHaveLength(0);

    const without = new DshSystemPromptAdapter({
      registrar: fixture.registrar,
      activeRole: fixture.activeRole,
      roleFunctionsMap: fixture.roleFunctionsMap,
      roles: () => fixture.roles,
    });
    const second = createFakeRegistry();
    without.register(second.registry);
    expect(second.contexts.map(context => context.name)).toEqual(["rolebox:context"]);
    without.dispose();
  });

  it("register() twice on the same adapter is idempotent — no throw, one entry per name", async () => {
    const fixture = createFixture([makeAgent("tester")]);
    const { activeRole, adapter } = await fixture.build();
    const { registry, sections, contexts } = createFakeRegistry();

    adapter.register(registry);
    // The fake THROWS on a duplicate name (mirroring rc.6), so a naive
    // second register would throw — the adapter disposes its prior entries
    // first.
    expect(() => adapter.register(registry)).not.toThrow();

    // Exactly one contribution per name survives the re-register.
    expect(sections).toHaveLength(1);
    expect(sections[0].name).toBe("rolebox:role");
    expect(contexts).toHaveLength(1);
    expect(contexts[0].name).toBe("rolebox:context");

    // The re-registered section provider is still live (the second
    // registration replaced the first, not merely cleared it).
    activeRole.set("s1", "tester");
    expect(sections[0].text({ agent: { id: "s1" }, sessionID: "s1" })).toBe(
      "You are tester.",
    );
  });

  it("rolls back an earlier contribution when a later registration throws, allowing a retry", async () => {
    const fixture = createFixture([makeAgent("tester")]);
    const { adapter } = await fixture.build();
    const { registry, sections, contexts, disposed } = createFakeRegistry();
    const blocker = registry.context({ name: "rolebox:context", order: 0, text: () => "" });

    expect(() => adapter.register(registry)).toThrow(/rolebox:context.*already registered/);
    // The section registered before the throwing context call was rolled back.
    expect(sections).toHaveLength(0);
    expect(disposed).toContainEqual({ kind: "section", name: "rolebox:role" });

    blocker();
    expect(() => adapter.register(registry)).not.toThrow();
    expect(sections.map(section => section.name)).toEqual(["rolebox:role"]);
    expect(contexts.map(context => context.name)).toEqual(["rolebox:context"]);
    adapter.dispose();
  });

});

// ── Section text provider ───────────────────────────────────────────────────

describe("DshSystemPromptAdapter section provider", () => {
  const SECTION_CTX: DshSystemPromptContext = { agent: { id: "s1" }, sessionID: "s1" };

  it("returns '' before any role is active", async () => {
    const fixture = createFixture([makeAgent("tester", { systemPrompt: "You are the TESTER." })]);
    const { adapter } = await fixture.build();
    const { registry, sections } = createFakeRegistry();
    adapter.register(registry);

    // (b) the exact context shape from the acceptance criteria — no explicit
    //     session id: the provider falls back to `agent.id` as the session
    //     (the real harness context `{ agent, scope }` carries no separate
    //     session field), and with no role active it short-circuits to ''.
    expect(sections[0].text({ agent: { id: "s1" } })).toBe("");
    // (b) with a session id but no active role — the meaningful "no role" path.
    expect(sections[0].text(SECTION_CTX)).toBe("");
  });

  it("returns the active role's full systemPrompt once activeRole.set is applied", async () => {
    const fixture = createFixture([makeAgent("tester", { systemPrompt: "You are the TESTER." })]);
    const { activeRole, adapter } = await fixture.build();
    const { registry, sections } = createFakeRegistry();
    adapter.register(registry);

    // (c) the same provider call now resolves through the active role.
    activeRole.set("s1", "tester");
    expect(sections[0].text(SECTION_CTX)).toBe("You are the TESTER.");
  });

  it("accepts the rolebox sessionId spelling on the context", async () => {
    const fixture = createFixture([makeAgent("tester", { systemPrompt: "You are the TESTER." })]);
    const { activeRole, adapter } = await fixture.build();
    const { registry, sections } = createFakeRegistry();
    adapter.register(registry);

    activeRole.set("s1", "tester");
    expect(sections[0].text({ agent: { id: "s1" }, sessionId: "s1" })).toBe(
      "You are the TESTER.",
    );
  });

  it("resolves explicit session ids without an agent and skips empty sessionID", async () => {
    const fixture = createFixture([makeAgent("tester", { systemPrompt: "You are the TESTER." })]);
    const { activeRole, adapter } = await fixture.build();
    fixture.roleFunctionsMap.set("tester", [makeFunction("fn-a", "first function")]);
    activeRole.set("s1", "tester");
    const { registry, sections, contexts } = createFakeRegistry();
    adapter.register(registry);

    // Same session-id rule as rolebox:context: an explicit id renders even
    // when the context carries no agent.id.
    expect(sections[0].text({ sessionID: "s1" })).toBe("You are the TESTER.");
    expect(contexts[0].text({ sessionID: "s1" })).toContain("### fn-a");
    // An empty sessionID no longer shadows a later spelling.
    expect(sections[0].text({ sessionID: "", sessionId: "s1" })).toBe("You are the TESTER.");
    expect(contexts[0].text({ sessionID: "", sessionId: "s1" })).toContain("### fn-a");
  });

  it("re-evaluates live: clearing the active role returns '' again, no re-registration", async () => {
    const fixture = createFixture([makeAgent("tester", { systemPrompt: "You are the TESTER." })]);
    const { activeRole, adapter } = await fixture.build();
    const { registry, sections } = createFakeRegistry();
    adapter.register(registry);

    activeRole.set("s1", "tester");
    expect(sections[0].text(SECTION_CTX)).toBe("You are the TESTER.");

    // (d) clear the active role — the SAME registered provider must now yield ''.
    activeRole.set("s1", null);
    expect(sections[0].text(SECTION_CTX)).toBe("");

    // The registry saw exactly ONE section registration — the provider was
    // re-evaluated in place, never re-registered.
    expect(sections).toHaveLength(1);
  });

  it("returns '' when the active id is not in the registrar catalog", async () => {
    const fixture = createFixture([makeAgent("tester")]);
    const { activeRole, adapter } = await fixture.build();
    const { registry, sections } = createFakeRegistry();
    adapter.register(registry);

    // An active role that no longer resolves (stale switch) degrades to ''.
    activeRole.set("s1", "vanished");
    expect(sections[0].text(SECTION_CTX)).toBe("");
  });
});

// ── Context provider ────────────────────────────────────────────────────────

describe("DshSystemPromptAdapter context provider", () => {
  const CTX: DshSystemPromptContext = { agent: { id: "s1" }, sessionID: "s1" };

  it.each(["standard", "rolebox-workbench"])("renders the compact role and omits only implicit built-in defaults in %s", async preset => {
    const fixture = createFixture([makeAgent("tester", { systemPrompt: "role and full public catalog" })],
      undefined, id => id === "tester" ? "role and discovery hint" : undefined);
    const { activeRole, adapter } = await fixture.build();
    const role: ResolvedRole = {
      id: "tester", config: { name: "tester", description: "", prompt: "", functions: [] },
      prompt: "", functions: [], references: [], skills: [], subagents: [],
    };
    fixture.roles.push(role);
    fixture.roleFunctionsMap.set("tester", ["plan", "execute", "loop"].map(name =>
      makeFunction(name, name, FunctionSource.BuiltIn)));
    activeRole.set("s1", "tester");
    const { registry, sections, contexts } = createFakeRegistry();
    adapter.register(registry);
    const agent = { id: "s1", ctx: { get: () => ({ composedPreset: () => preset }) } };
    expect(sections[0].text({ agent })).toBe("role and discovery hint");
    expect(contexts[0].text({ agent })).toBe("");
    expect(sections[0].text(CTX)).toBe("role and full public catalog");
    expect(contexts[0].text(CTX)).toContain("### plan");

    role.config.functions = ["plan"];
    role.config.auto_activate = ["execute"];
    const configured = contexts[0].text({ agent });
    expect(configured).toContain("content for plan");
    expect(configured).toContain("content for execute");
    expect(configured).not.toContain("content for loop");
    expect(configured).not.toContain("|function_name|");

    role.subagents.push({
      ...role, config: { name: "Worker", description: "", prompt: "" }, id: "tester--worker",
      subagents: [], parentId: "tester", inheritedFrom: {},
    });
    fixture.roleFunctionsMap.set("tester--worker", [
      makeFunction("plan", "Project planning"), makeFunction("execute", "Shared execution", FunctionSource.Global),
      makeFunction("loop", "Repeat steps", FunctionSource.BuiltIn), makeFunction("triage", "Route requests"),
    ]);
    activeRole.set("s1", "tester--worker");
    const child = contexts[0].text({ agent });
    for (const name of ["plan", "execute", "triage"]) expect(child).toContain(`content for ${name}`);
    expect(child).not.toContain("content for loop");
  });

  it("returns the available-functions block for the active role's function map", async () => {
    const fixture = createFixture([makeAgent("tester")]);
    const { activeRole, adapter } = await fixture.build();
    const { registry, contexts } = createFakeRegistry();
    adapter.register(registry);

    fixture.roleFunctionsMap.set("tester", [
      makeFunction("fn-a", "first function"),
      makeFunction("fn-b", "second function"),
    ]);
    activeRole.set("s1", "tester");
    const block = contexts[0].text(CTX);
    expect(block).toContain("## Available functions");
    expect(block).toContain("### fn-a");
    expect(block).toContain("### fn-b");
  });

  it("returns '' when no role is active", async () => {
    const fixture = createFixture([makeAgent("tester")]);
    const { adapter } = await fixture.build();
    const { registry, contexts } = createFakeRegistry();
    adapter.register(registry);

    fixture.roleFunctionsMap.set("tester", [makeFunction("fn-a", "first function")]);

    // (e) no active role → '' (the registry drops empty contributions).
    expect(contexts[0].text(CTX)).toBe("");
  });

  it("returns '' when the active role has no resolved functions", async () => {
    const fixture = createFixture([makeAgent("tester")]);
    const { activeRole, adapter } = await fixture.build();
    const { registry, contexts } = createFakeRegistry();
    adapter.register(registry);

    activeRole.set("s1", "tester");

    // (e) active role but no function-map entry → ''.
    expect(contexts[0].text(CTX)).toBe("");
  });
});

// ── dispose() ───────────────────────────────────────────────────────────────

describe("DshSystemPromptAdapter.dispose", () => {
  it("invokes every recorded registry disposer", async () => {
    const fixture = createFixture([makeAgent("tester")]);
    const { adapter } = await fixture.build();
    const { registry, disposed } = createFakeRegistry();
    adapter.register(registry);
    expect(disposed).toHaveLength(0);

    // (f) dispose releases both contributions (section first, then context,
    //     matching the register() order).
    adapter.dispose();
    expect(disposed).toEqual([
      { kind: "section", name: "rolebox:role" },
      { kind: "context", name: "rolebox:context" },
    ]);
  });

  it("is idempotent — a second dispose() invokes no further disposers", async () => {
    const fixture = createFixture([makeAgent("tester")]);
    const { adapter } = await fixture.build();
    const { registry, disposed } = createFakeRegistry();
    adapter.register(registry);

    adapter.dispose();
    const first = disposed.length;
    expect(first).toBe(2);

    adapter.dispose();
    expect(disposed).toHaveLength(first);
  });
});

// ── Import hygiene ─────────────────────────────────────────────────────────

describe("dsh-system-prompt import hygiene", () => {
  const FILE = resolve(import.meta.dirname, "../../../../../src/platform/adapters/dsh/context/system-prompt.ts");
  const isPlatformSdk = (specifier: string): boolean =>
    specifier.includes("@opencode-ai/") || specifier.includes("@deepseek-ai/");

  it("contains no @opencode-ai or @deepseek-ai imports", () => {
    const source = readSource(FILE);
    // Positive control: the AST scan observes real imports in this module.
    expect(hasImport(source, "./prompt-context-helpers.ts")).toBe(true);
    expect(forbiddenImports(source, isPlatformSdk), `${FILE} imports platform SDK packages`).toEqual([]);
  });

  it("flags platform SDK references in imports, re-exports, dynamic imports and requires", () => {
    const probe = parseSourceText(`
      // import type {} from "@deepseek-ai/decoy";
      import type {} from "@deepseek-ai/dsh-tools";
      export { thing } from "@opencode-ai/sdk";
      const lazy = import("@opencode-ai/dynamic");
      const req = require("@deepseek-ai/require");
    `, "probe.ts");
    expect(forbiddenImports(probe, isPlatformSdk).map((ref) => `${ref.kind}:${ref.specifier}`)).toEqual([
      "import:@deepseek-ai/dsh-tools",
      "re-export:@opencode-ai/sdk",
      "dynamic-import:@opencode-ai/dynamic",
      "require:@deepseek-ai/require",
    ]);
  });
});
