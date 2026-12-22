
import { afterAll, describe, it, expect } from "vitest";
import { resolve, join } from "node:path";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import {
  forbiddenImports,
  hasImport,
  parseSourceText,
  readSource,
} from "../../../../helpers/ast-inspect.ts";
import { z } from "zod";
import { createLoadReferenceTool } from "../../../../../src/asset/reference-tool.ts";
import { createLoadRoleSkillTool } from "../../../../../src/asset/skill-tool.ts";
import { ReferenceScope, SkillScope } from "../../../../../src/constants.ts";
import type { ResolvedReference, ResolvedSkill } from "../../../../../src/types.ts";
import { buildCanonicalTools } from "../../../../../src/platform/tool-assembly.ts";
import type { BuildToolsOptions } from "../../../../../src/platform/tool-assembly.ts";
import { createOutcomeGraphTools } from "../../../../../src/graph/tools/index.ts";
import { createLoopTools } from "../../../../../src/loop/loop-tools.ts";
import {
  DshToolFactory,
  DshReservedToolNameError,
  DSH_IMAGE_ATTACHMENT_REFS_KEY,
  DSH_RESERVED_RUN_CODE_NAME,
  DSH_TOOL_PRESENTATION,
  dslParameterMapToJsonSchema,
  verifyZodSchemaContract,
} from "../../../../../src/platform/adapters/dsh/tools/tool-factory.ts";
import {
  DSH_TOOL_PRESENTATION as SPLIT_DSH_TOOL_PRESENTATION,
} from "../../../../../src/platform/adapters/dsh/tools/tool-presentation.ts";
import {
  DSH_IMAGE_ATTACHMENT_REFS_KEY as SPLIT_IMAGE_REFS_KEY,
} from "../../../../../src/platform/adapters/dsh/tools/tool-value.ts";
import {
  DSH_RESERVED_RUN_CODE_NAME as SPLIT_RESERVED_NAME,
  DshReservedToolNameError as SplitReservedToolNameError,
} from "../../../../../src/platform/adapters/dsh/tools/tool-reserved-name.ts";
import {
  dslParameterMapToJsonSchema as splitDslParameterMapToJsonSchema,
  verifyZodSchemaContract as splitVerifyZodSchemaContract,
} from "../../../../../src/platform/adapters/dsh/tools/tool-schema.ts";
import type {
  DshToolDefinition,
  DshToolRunContext,
  DshJsonSchema,
} from "../../../../../src/platform/adapters/dsh/tools/tool-factory.ts";
import type { DshContentBlock } from "../../../../../src/platform/adapters/dsh/roles/agent-registrar.ts";
import type { DshContentBlock as SharedDshContentBlock } from "../../../../../src/platform/adapters/dsh/contract-types.ts";
import type { DshContentBlock as SubagentDshContentBlock } from "../../../../../src/platform/adapters/dsh/roles/subagent-contract.ts";
import { fullCapabilities } from "../../../../../src/platform/capabilities.ts";
import { defineTool } from "../../../../../src/platform/ports/tool-factory.ts";
import type { CanonicalToolDef } from "../../../../../src/platform/types.ts";
import type { ResolvedRole } from "../../../../../src/types.ts";

// ── Test fixtures ──────────────────────────────────────────────────────────

function makeResolvedRole(): ResolvedRole {
  return {
    id: "test-role",
    config: {
      name: "Test Role",
      description: "A minimal test role",
      prompt: "You are a test role.",
    },
    prompt: "You are a test role.",
    skills: [],
    functions: [],
    references: [],
    subagents: [],
  } as ResolvedRole;
}

function makeBaseOpts(): BuildToolsOptions {
  return {
    resolvedRoles: [makeResolvedRole()],
    directory: "/tmp/test",
    capabilities: fullCapabilities(),
  };
}

/**
 * Fake tools registry emulating the verified `ctx.tools.register(definition)`
 * surface from the dsh contract (dsh-tools/lib/types/index.d.ts:603 —
 * `register(definition: ToolDefinition): () => void`). The real register()
 * stores the definition raw (no defineTool() compile step), so the compiled
 * object is registered directly; the fake accepts the same structural surface.
 */
function makeFakeToolsRegistry() {
  const registered: Array<Record<string, unknown>> = [];
  return {
    registered,
    register(definition: Record<string, unknown>): () => void {
      registered.push(definition);
      return () => {
        const i = registered.indexOf(definition);
        if (i >= 0) registered.splice(i, 1);
      };
    },
  };
}

// ── Type-level contract regression ───────────────────────────────────
// rc.6 declares `callId`, `deferContext`, and `concludeTurn` REQUIRED on the
// real ToolRunContext (dsh-tools/lib/types/index.d.ts:197,290,299). The
// conditional type below fails to compile if any is loosened to optional
// again, and the `satisfies` literal pins the required surface. Both are
// erased at runtime; `tsc --noEmit` gates them.
type _IsRequired<T, K extends keyof T> = undefined extends T[K] ? false : true;
type _AllRequired<T extends readonly true[]> = T;
type _AssertTrue<T extends true> = T;
type _Equivalent<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
type _DshToolRunContextRequired = _AllRequired<
  [
    _IsRequired<DshToolRunContext, "signal">,
    _IsRequired<DshToolRunContext, "callId">,
    _IsRequired<DshToolRunContext, "deferContext">,
    _IsRequired<DshToolRunContext, "concludeTurn">,
  ]
>;
// Shared dsh content-block structure lives in dsh/contract-types.ts; the
// historical role re-export paths must remain structurally identical.
type _DshContentBlockSharedAlias = _AssertTrue<
  _Equivalent<DshContentBlock, SharedDshContentBlock>
>;
type _DshContentBlockSubagentAlias = _AssertTrue<
  _Equivalent<DshContentBlock, SubagentDshContentBlock>
>;

const dshToolRunContextFixture = {
  signal: new AbortController().signal,
  callId: "call-1",
  deferContext: (_context: unknown) => {},
  concludeTurn: () => {},
} satisfies DshToolRunContext;

describe("dsh tool-factory type contract", () => {
  it("keeps signal/callId/deferContext/concludeTurn required on DshToolRunContext", () => {
    // The assertion above is compile-time; this runtime check keeps the file
    // exercised so the type block cannot be silently deleted.
    expect(dshToolRunContextFixture.signal).toBeInstanceOf(AbortSignal);
    expect(dshToolRunContextFixture.callId).toBe("call-1");
    expect(dshToolRunContextFixture.deferContext).toBeTypeOf("function");
    expect(dshToolRunContextFixture.concludeTurn).toBeTypeOf("function");
  });
});

// ── compileAll over buildCanonicalTools ───────────────────────────────────

describe("DshToolFactory.compileAll(buildCanonicalTools(...))", () => {
  it("registers >= 1 tool into a fake tools registry, each with name/description/parameters", () => {
    const tools = buildCanonicalTools(makeBaseOpts());
    const factory = new DshToolFactory();
    const compiled = factory.compileAll(tools);
    const registry = makeFakeToolsRegistry();

    for (const def of Object.values(compiled)) {
      registry.register(def as Record<string, unknown>);
    }

    expect(registry.registered.length).toBeGreaterThanOrEqual(1);

    for (const tool of registry.registered) {
      const t = tool as { name?: unknown; description?: unknown; parameters?: unknown };
      expect(t.name).toBeTypeOf("string");
      expect(t.description).toBeTypeOf("string");
      expect((t.description as string).length).toBeGreaterThan(0);
      expect(t.parameters).toBeTypeOf("object");
    }
  });

  it("uses the record key as the tool name", () => {
    const tools = buildCanonicalTools(makeBaseOpts());
    const factory = new DshToolFactory();
    const compiled = factory.compileAll(tools) as Record<string, DshToolDefinition>;

    expect(compiled.hashline_read.name).toBe("hashline_read");
    expect(compiled.web_search.name).toBe("web_search");
  });

  it("declares standard JSON Schema for a real canonical tool (hashline_read)", () => {
    const tools = buildCanonicalTools(makeBaseOpts());
    const factory = new DshToolFactory();
    const compiled = factory.compileAll(tools) as Record<string, DshToolDefinition>;

    // Wire-ready JSON Schema: object root with a top-level `required` ARRAY —
    // never the author DSL's per-property `required: true`.
    const params = compiled.hashline_read.parameters as DshJsonSchema;
    expect(params.type).toBe("object");
    const filePath = params.properties?.filePath;
    expect(filePath).toBeTypeOf("object");
    expect(filePath?.type).toBe("string");
    expect(params.required).toContain("filePath");
    expect(filePath).not.toHaveProperty("required");
  });

  it("honors exec.signal inside execute (abort before body rejects)", async () => {
    const tools = buildCanonicalTools(makeBaseOpts());
    const factory = new DshToolFactory();
    const compiled = factory.compileAll(tools) as Record<string, DshToolDefinition>;

    const controller = new AbortController();
    controller.abort(new Error("caller cancelled"));

    const exec: DshToolRunContext = {
      signal: controller.signal,
      callId: "call-1",
      deferContext: () => {},
      concludeTurn: () => {},
    };

    await expect(
      compiled.hashline_read.execute({ filePath: "/tmp/x" }, exec),
    ).rejects.toThrow("caller cancelled");
  });

  it("forwards exec.signal as context.abort to the canonical body", async () => {
    const factory = new DshToolFactory();
    const controller = new AbortController();

    const probeTool = defineTool({
      description: "probe",
      args: { x: z.string().optional() },
      async execute(_args, context) {
        return JSON.stringify({ aborted: context.abort.aborted, session: context.sessionID });
      },
    });

    const compiled = factory.compileAll({ probe: probeTool }) as Record<
      string,
      DshToolDefinition
    >;
    const value = await compiled.probe.execute(
      {},
      {
        signal: controller.signal,
        callId: "call-9",
        agent: { id: "agent-1" },
        deferContext: () => {},
        concludeTurn: () => {},
      },
    );

    // The probe body returns a JSON-object string; the adapter wraps it as the
    // structured envelope (see the JSON-string result describe block) while
    // `.output` preserves the exact text — signal forwarding still verified.
    expect(value).toEqual({
      output: JSON.stringify({ aborted: false, session: "agent-1" }),
      aborted: false,
      session: "agent-1",
    });
  });
});

// ── zod → DSL mapping ─────────────────────────────────────────────────────

describe("DshToolFactory zod → register-ready JSON Schema mapping", () => {
  it("maps string/number/int/boolean/enum/array/object/union/optional/default to raw JSON Schema", () => {
    const factory = new DshToolFactory();
    const tool = defineTool({
      description: "map test",
      args: {
        name: z.string().describe("the name"),
        count: z.number().int().optional(),
        ratio: z.number(),
        active: z.boolean(),
        mode: z.enum(["a", "b", "c"]),
        tags: z.array(z.string()),
        nested: z.object({ deep: z.string() }),
        choice: z.union([z.string(), z.number()]),
        limit: z.number().default(10),
      },
      async execute() {
        return "ok";
      },
    });

    const compiled = factory.compileAll({ t: tool }) as Record<string, DshToolDefinition>;
    const p = compiled.t.parameters as DshJsonSchema;
    const props = p.properties ?? {};

    expect(p.type).toBe("object");
    // Properties carry NO per-property `required` (that key leaked onto the wire).
    expect(props.name).toEqual({ type: "string", description: "the name" });
    expect(props.count).toEqual({ type: "integer" });
    expect(props.ratio).toEqual({ type: "number" });
    expect(props.active).toEqual({ type: "boolean" });
    expect(props.mode).toEqual({ type: "string", enum: ["a", "b", "c"] });
    expect(props.tags).toEqual({ type: "array", items: { type: "string" } });
    expect(props.nested).toEqual({
      type: "object",
      properties: { deep: { type: "string" } },
      additionalProperties: false,
      required: ["deep"],
    });
    expect(props.choice).toEqual({ oneOf: [{ type: "string" }, { type: "number" }] });
    // default wrapper → optional value, default annotation preserved
    expect(props.limit).toEqual({ type: "number", default: 10 });

    // Requiredness is one top-level array; optional/default entries are absent.
    expect(p.required).toEqual(["name", "ratio", "active", "mode", "tags", "nested", "choice"]);
  });

  it("maps literal/record/nullable/any to raw JSON Schema nodes", () => {
    const factory = new DshToolFactory();
    const tool = defineTool({
      description: "map test 2",
      args: {
        kind: z.literal("fixed"),
        payload: z.record(z.string(), z.unknown()).optional(),
        maybe: z.string().nullable(),
        free: z.any(),
      },
      async execute() {
        return "ok";
      },
    });

    const compiled = factory.compileAll({ t: tool }) as Record<string, DshToolDefinition>;
    const p = compiled.t.parameters as DshJsonSchema;
    const props = p.properties ?? {};

    expect(props.kind).toEqual({ type: "string", const: "fixed" });
    // record → open object; optional wrapper drops it from `required`
    expect(props.payload).toEqual({ type: "object", additionalProperties: true });
    // nullable → oneOf with null branch, still required
    expect(props.maybe).toEqual({ oneOf: [{ type: "string" }, { type: "null" }] });
    // any/unknown accept undefined in zod v4 → isOptional() true → not required;
    // an author `json` node compiles to the annotation-only `{}` (unconstrained)
    expect(props.free).toEqual({});

    expect(p.required).toEqual(["kind", "maybe"]);
  });
});

// ── output.render / execute value contract ────────────────────────────────

describe("DshToolFactory output contract", () => {
  it("returns the canonical ToolResult value from execute", async () => {
    const factory = new DshToolFactory();
    const tool = defineTool({
      description: "returns object result",
      args: {},
      async execute() {
        return { title: "done", output: "all good", metadata: { n: 1 } };
      },
    });

    const compiled = factory.compileAll({ t: tool }) as Record<string, DshToolDefinition>;
    const value = await compiled.t.execute(
      {},
      {
        signal: new AbortController().signal,
        callId: "c1",
        deferContext: () => {},
        concludeTurn: () => {},
      },
    );
    expect(value).toEqual({ title: "done", output: "all good", metadata: { n: 1 } });
  });

  it("emits output.schema as the raw JSON-schema subset ({} unconstrained), not the DSL json node", () => {
    // The real dsh-tools register() validates output.schema with
    // assertSupportedJsonSchema (raw subset, contract §3.3) and rejects the
    // DSL-only `{type:"json"}` node — a `{type:"json"}` output.schema blocked
    // a clean `dsh` boot in a live dsh boot test. The adapter must emit an
    // annotation-only `{}` (unconstrained JSON) instead.
    const factory = new DshToolFactory();
    const tool = defineTool({
      description: "output schema subset test",
      args: {},
      async execute() {
        return "ok";
      },
    });

    const compiled = factory.compileAll({ t: tool }) as Record<string, DshToolDefinition>;
    expect(compiled.t.output.schema).toEqual({});
    // And it must NOT be the DSL node (which register() would reject).
    expect(compiled.t.output.schema).not.toEqual({ type: "json" });
  });

  it("render returns text content blocks for string and object values", () => {
    const factory = new DshToolFactory();
    const tool = defineTool({
      description: "render test",
      args: {},
      async execute() {
        return "plain string";
      },
    });

    const compiled = factory.compileAll({ t: tool }) as Record<string, DshToolDefinition>;

    const asString = compiled.t.output.render({}, "hello");
    expect(asString).toEqual([{ type: "text", text: "hello" }]);

    const asObject = compiled.t.output.render({}, { output: "obj text" });
    expect(asObject).toEqual([{ type: "text", text: "obj text" }]);

    const asStructured = compiled.t.output.render({}, { metadata: { n: 2 } });
    expect(asStructured[0].type).toBe("text");
    expect(typeof asStructured[0].text).toBe("string");
  });

  it("deprecation notice rides the description", () => {
    const factory = new DshToolFactory();
    // The port's defineTool() input omits `deprecated`; the canonical def type
    // carries it, so construct the def directly to exercise the notice path.
    const tool: CanonicalToolDef = {
      description: "old tool",
      deprecated: { since: "1.0", message: "use the new one" },
      args: {},
      async execute() {
        return "ok";
      },
    };

    const compiled = factory.compileAll({ t: tool }) as Record<string, DshToolDefinition>;
    expect(compiled.t.description).toContain("old tool");
    expect(compiled.t.description).toContain("[DEPRECATED] use the new one");
  });
});

// ── JSON-string result → structured envelope (dsh run_code ergonomics) ─────
// Canonical bodies that return a JSON-object string (the graph tools' `json()`
// output) must stay byte-identical as model-visible text while ALSO resolving
// to a structured value for Code Mode callers. The dsh adapter wraps such a
// string as `{ output: <string>, ...parsed }`; toTextContent prefers `.output`,
// so the rendered text is unchanged.

describe("DshToolFactory JSON-string result envelope", () => {
  function makeExec(): DshToolRunContext {
    return {
      signal: new AbortController().signal,
      callId: "call-1",
      deferContext: () => {},
      concludeTurn: () => {},
    };
  }

  async function executeString(raw: string): Promise<{
    value: unknown;
    rendered: DshContentBlock[];
  }> {
    const factory = new DshToolFactory();
    const tool = defineTool({
      description: "json-string probe",
      args: {},
      async execute() {
        return raw;
      },
    });
    const compiled = factory.compileAll({ t: tool }) as Record<string, DshToolDefinition>;
    const value = await compiled.t.execute({}, makeExec());
    return { value, rendered: compiled.t.output.render({}, value) };
  }

  it("spreads a JSON-object string into the envelope with identical rendered text", async () => {
    const raw = JSON.stringify({ graph_id: "g-1", status: "created" });
    const { value, rendered } = await executeString(raw);

    // Structured value: Code Mode can read `created.graph_id`.
    expect(value).toEqual({ output: raw, graph_id: "g-1", status: "created" });
    expect((value as { graph_id: string }).graph_id).toBe("g-1");
    // Model-visible text is byte-identical to the original string.
    expect(rendered).toEqual([{ type: "text", text: raw }]);
  });

  it("passes a plain non-JSON string through unchanged", async () => {
    const raw = "not json { oops";
    const { value, rendered } = await executeString(raw);

    expect(value).toBe(raw);
    expect(rendered).toEqual([{ type: "text", text: raw }]);
  });

  it("passes a parsed object that already owns an `output` key through unchanged", async () => {
    const raw = JSON.stringify({ output: "inner", other: 1 });
    const { value, rendered } = await executeString(raw);

    expect(value).toBe(raw);
    expect(rendered).toEqual([{ type: "text", text: raw }]);
  });

  it("passes a JSON array string through unchanged", async () => {
    const raw = JSON.stringify([1, 2, 3]);
    const { value, rendered } = await executeString(raw);

    expect(value).toBe(raw);
    expect(rendered).toEqual([{ type: "text", text: raw }]);
  });
});

// ── Incoming args validation (root-cause fix for loop_start) ───────────────
// The dsh host registers `parameters` as raw JSON Schema for the wire and does
// NOT parse them, so the adapter must safeParse incoming args itself. Before
// the fix, `def.execute(args as never, …)` passed raw args with required args
// unenforced and defaults unapplied — a missing required arg surfaced as an
// opaque raw TypeError (observed live: loop_start → "Cannot read properties of
// undefined (reading 'replace')"). The adapter now returns a host-native
// correction STRING; it is NON-strict (strips unknown keys) unlike the Pi path.

describe("DshToolFactory incoming args validation", () => {
  function makeExec(): DshToolRunContext {
    return {
      signal: new AbortController().signal,
      callId: "call-1",
      deferContext: () => {},
      concludeTurn: () => {},
    };
  }

  it("returns a correction string naming the missing required property instead of a TypeError", async () => {
    const factory = new DshToolFactory();
    const tool = defineTool({
      description: "requires a prompt",
      args: { prompt: z.string() },
      async execute(args) {
        // Pre-fix, a missing `prompt` reached this line as undefined and the
        // `.replace` call threw the raw TypeError seen in production.
        return (args.prompt as string).replace("a", "b");
      },
    });

    const compiled = factory.compileAll({ t: tool }) as Record<string, DshToolDefinition>;
    const value = await compiled.t.execute({}, makeExec());

    expect(typeof value).toBe("string");
    expect(value).toBe('invalid arguments: missing required property "prompt"');
    expect(value as string).not.toContain("Cannot read properties of undefined");
  });

  it("applies the shared correction format inside the DSH factory", async () => {
    const factory = new DshToolFactory();
    const tool = defineTool({
      description: "typed tool",
      args: { count: z.number().int(), options: z.object({}) },
      async execute() { return "ok"; },
    });
    const compiled = factory.compileAll({ typed: tool }) as Record<string, DshToolDefinition>;
    const value = await compiled.typed.execute({ count: 1.5, options: 3 }, makeExec());
    expect(String(value)).toContain('"count" must be an integer');
    expect(String(value)).toContain('"options" must be an object');
  });

  it("applies a zod .default() so the tool body sees the default when the arg is omitted", async () => {
    const factory = new DshToolFactory();
    const seen: Array<Record<string, unknown>> = [];
    const tool = defineTool({
      description: "default probe",
      args: { name: z.string(), count: z.number().default(10) },
      async execute(args) {
        seen.push(args as unknown as Record<string, unknown>);
        return JSON.stringify(args);
      },
    });

    const compiled = factory.compileAll({ t: tool }) as Record<string, DshToolDefinition>;
    const value = await compiled.t.execute({ name: "x" }, makeExec());

    // The tool body observed the applied default (not `undefined`).
    expect(seen[0]).toEqual({ name: "x", count: 10 });
    // JSON-object string → structured envelope; `.output` is byte-identical.
    expect(value).toEqual({
      output: JSON.stringify({ name: "x", count: 10 }),
      name: "x",
      count: 10,
    });
  });

  it("produces byte-identical output for a valid call, including JSON-object result wrapping", async () => {
    const raw = JSON.stringify({ graph_id: "g-1", status: "created" });
    const factory = new DshToolFactory();
    const wrapped = defineTool({
      description: "json-string probe",
      args: { name: z.string() },
      async execute() {
        return raw;
      },
    });
    const plain = defineTool({
      description: "plain probe",
      args: { name: z.string() },
      async execute(args) {
        return `hello ${args.name}`;
      },
    });

    const compiled = factory.compileAll({ wrapped, plain }) as Record<string, DshToolDefinition>;
    const exec = makeExec();

    expect(await compiled.wrapped.execute({ name: "ignored" }, exec)).toEqual({
      output: raw,
      graph_id: "g-1",
      status: "created",
    });
    expect(await compiled.plain.execute({ name: "world" }, exec)).toBe("hello world");
  });

  it("strips (does not reject) unknown args — non-strict divergence from the Pi .strict() path", async () => {
    const factory = new DshToolFactory();
    const seen: Array<Record<string, unknown>> = [];
    const tool = defineTool({
      description: "non-strict probe",
      args: { name: z.string() },
      async execute(args) {
        seen.push(args as unknown as Record<string, unknown>);
        return "ok";
      },
    });

    const compiled = factory.compileAll({ t: tool }) as Record<string, DshToolDefinition>;
    const value = await compiled.t.execute({ name: "x", extra: 1 }, makeExec());

    expect(value).toBe("ok");
    expect(seen[0]).toEqual({ name: "x" });
    expect(seen[0]).not.toHaveProperty("extra");
  });
});

// ── Reserved tool-name guard (dsh reserves `run_code`) ─────────────────────
// dsh reserves `run_code` unconditionally for its PTC/code-mode presentation
// transport, and `ctx.tools.register()` throws on the collision
// (dsh 0.1.5-rc.1 packages/core/tools/src/index.ts:1044-1046). The factory
// refuses such a name at compile time — BEFORE registration.

describe("DshToolFactory reserved run_code guard", () => {
  function makeTool(): CanonicalToolDef {
    return defineTool({
      description: "reserved-name probe",
      args: {},
      async execute() {
        return "ok";
      },
    });
  }

  it("throws a named DshReservedToolNameError when compiling a tool named run_code", () => {
    const factory = new DshToolFactory();
    expect(() => factory.compileAll({ run_code: makeTool() })).toThrow(
      DshReservedToolNameError,
    );
  });

  it("names the reserved-transport reason in the error message", () => {
    const factory = new DshToolFactory();
    let caught: unknown;
    try {
      factory.compileAll({ run_code: makeTool() });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(DshReservedToolNameError);
    const err = caught as DshReservedToolNameError;
    expect(err.name).toBe("DshReservedToolNameError");
    expect(err.toolName).toBe(DSH_RESERVED_RUN_CODE_NAME);
    expect(err.message).toContain("run_code");
    expect(err.message).toMatch(/reserved/i);
    expect(err.message).toMatch(/PTC|code-mode/i);
  });

  it("rejects BEFORE registration — register() is never reached", () => {
    const factory = new DshToolFactory();
    let registered = 0;
    const registry = {
      register(): () => void {
        registered++;
        return () => {};
      },
    };
    expect(() => {
      const compiled = factory.compileAll({ run_code: makeTool() });
      registry.register();
      void compiled;
    }).toThrow(DshReservedToolNameError);
    expect(registered).toBe(0);
  });

  it("compiles a non-reserved tool name and preserves its definition", async () => {
    const factory = new DshToolFactory();
    const compiled = factory.compileAll({ not_run_code: makeTool() }) as Record<string, DshToolDefinition>;

    expect(Object.keys(compiled)).toEqual(["not_run_code"]);
    expect(compiled.not_run_code.name).toBe("not_run_code");
    expect(compiled.not_run_code.parameters).toEqual({ type: "object", properties: {} });
    expect(await compiled.not_run_code.execute({}, {
      signal: new AbortController().signal,
      callId: "call-1",
      deferContext: () => {},
      concludeTurn: () => {},
    })).toBe("ok");
  });

  it("no built-in rolebox tool name collides with run_code", () => {
    const names = new Set(Object.keys(buildCanonicalTools(makeBaseOpts())));
    for (const name of Object.keys(createOutcomeGraphTools({} as never))) names.add(name);
    for (const name of Object.keys(createLoopTools({} as never))) names.add(name);
    expect(names.size).toBeGreaterThanOrEqual(20);
    expect(names.has(DSH_RESERVED_RUN_CODE_NAME)).toBe(false);
  });
});

describe("DshToolFactory presentation projections", () => {
  it("keeps every presentCall projection pure and non-throwing for non-object args", () => {
    for (const [name, entry] of Object.entries(DSH_TOOL_PRESENTATION)) {
      if (!entry.presentCall) continue;
      for (const args of [null, undefined, "text", 42, []]) {
        const first = entry.presentCall!(args);
        const second = entry.presentCall!(args);
        expect(second, `${name}(${String(args)})`).toEqual(first);
      }
    }
    expect(DSH_TOOL_PRESENTATION.hashline_read?.presentCall?.(null)).toBeUndefined();
    expect(DSH_TOOL_PRESENTATION.web_search?.presentCall?.(null)).toBeUndefined();
    expect(DSH_TOOL_PRESENTATION.computer_screenshot?.presentCall?.(null)).toEqual({
      card: "generic",
      title: "Screenshot the screen",
    });
  });
});

// ── Import hygiene ────────────────────────────────────────────────────────

describe("dsh tool-factory split module surface", () => {
  it("re-exports the split values unchanged", () => {
    expect(dslParameterMapToJsonSchema).toBe(splitDslParameterMapToJsonSchema);
    expect(verifyZodSchemaContract).toBe(splitVerifyZodSchemaContract);
    expect(DSH_IMAGE_ATTACHMENT_REFS_KEY).toBe(SPLIT_IMAGE_REFS_KEY);
    expect(DSH_RESERVED_RUN_CODE_NAME).toBe(SPLIT_RESERVED_NAME);
    expect(DshReservedToolNameError).toBe(SplitReservedToolNameError);
    expect(DSH_TOOL_PRESENTATION).toBe(SPLIT_DSH_TOOL_PRESENTATION);
  });

  it("keeps zodShapeToDsh a module-level helper rather than a facade export", async () => {
    const [facade, schema] = await Promise.all([
      import("../../../../../src/platform/adapters/dsh/tools/tool-factory.ts"),
      import("../../../../../src/platform/adapters/dsh/tools/tool-schema.ts"),
    ]);
    expect("zodShapeToDsh" in facade).toBe(false);
    expect(typeof schema.zodShapeToDsh).toBe("function");
  });

  it("keeps the shared content block type re-exported through the role modules", () => {
    // The structural equivalence is proved at compile time by the type aliases
    // above; this runtime check keeps the contract fixture exercised.
    const shared: SharedDshContentBlock = { type: "text", text: "ok" };
    const legacy: DshContentBlock = shared;
    const subagent: SubagentDshContentBlock = legacy;
    expect(subagent.type).toBe("text");
  });
});

describe("dsh tool-factory adapter import hygiene", () => {
  const FILES = [
    ...["tool-factory.ts", "tool-types.ts", "tool-schema.ts", "tool-value.ts", "tool-presentation.ts", "tool-reserved-name.ts"].map((file) =>
      resolve(import.meta.dirname, "../../../../../src/platform/adapters/dsh/tools", file),
    ),
    resolve(import.meta.dirname, "../../../../../src/platform/adapters/dsh/contract-types.ts"),
  ];
  const isPlatformSdk = (specifier: string): boolean =>
    specifier.includes("@opencode/") || specifier.includes("@deepseek-ai/");

  it("contains no @opencode/* or @deepseek-ai/* imports in any split module", () => {
    const toolFactory = readSource(FILES[0]!);
    // Positive control: the AST scan observes the facade's real split imports.
    expect(hasImport(toolFactory, "./tool-schema.ts")).toBe(true);
    for (const file of FILES) {
      const source = readSource(file);
      expect(forbiddenImports(source, isPlatformSdk), `${file} imports platform SDK packages`).toEqual([]);
    }
  });

  it("flags platform SDK references across import forms", () => {
    const probe = parseSourceText(`
      // import type {} from "@deepseek-ai/decoy";
      import type {} from "@deepseek-ai/dsh-tools";
      export { thing } from "@opencode/sdk";
      const lazy = import("@opencode/dynamic");
      const req = require("@deepseek-ai/require");
    `, "probe.ts");
    expect(forbiddenImports(probe, isPlatformSdk).map((ref) => `${ref.kind}:${ref.specifier}`)).toEqual([
      "import:@deepseek-ai/dsh-tools",
      "re-export:@opencode/sdk",
      "dynamic-import:@opencode/dynamic",
      "require:@deepseek-ai/require",
    ]);
  });
});

// ── The optional file-observation port ─────────────────────────────────────

describe("DshToolFactory file-observation bridge", () => {
  const probeTool = defineTool({
    description: "determines whether the observation port was installed",
    args: {},
    async execute(_args, context) {
      const installed = typeof context.observeFile === "function";
      if (context.observeFile !== undefined) {
        await context.observeFile({ path: "/workspace/src/impl.ts", kind: "present" });
      }
      return JSON.stringify({ installed });
    },
  });

  function execFor(callId: string): DshToolRunContext {
    return {
      signal: new AbortController().signal,
      callId,
      name: "probe",
      agent: { session: { id: "session-1", header: { cwd: "/workspace" } } },
      deferContext: () => {},
      concludeTurn: () => {},
    } as unknown as DshToolRunContext;
  }

  function compiledProbe(factory: DshToolFactory): DshToolDefinition {
    const compiled = factory.compileAll({ probe: probeTool }) as Record<string, DshToolDefinition>;
    return compiled.probe;
  }

  it("installs the per-execution reporter and hands it the ORIGINAL DSH run context", async () => {
    const calls: Array<{ exec: DshToolRunContext; event: { path: string; kind: string } }> = [];
    const factory = new DshToolFactory({
      fileObservationProvider: () => (exec, event) => {
        calls.push({ exec, event: event as { path: string; kind: string } });
      },
    });
    const exec = execFor("call-1");
    const value = await compiledProbe(factory).execute({}, exec) as { installed?: boolean };
    expect(value.installed).toBe(true);
    expect(calls).toHaveLength(1);
    // The actor is the ORIGINAL DSH run context (session/tool/call id), not a
    // canonical context the factory rebuilt.
    expect(calls[0]!.exec).toBe(exec);
    expect(calls[0]!.event).toEqual({ path: "/workspace/src/impl.ts", kind: "present" });
  });

  it("resolves the provider per execute, so a late-mounted observer is installed on the next call", async () => {
    let reporter: ((exec: DshToolRunContext, event: { path: string; kind: string }) => void) | undefined;
    const factory = new DshToolFactory({ fileObservationProvider: () => reporter });
    const probe = compiledProbe(factory);

    const before = await probe.execute({}, execFor("call-1")) as { installed?: boolean };
    expect(before.installed).toBe(false);

    reporter = () => {};
    const after = await probe.execute({}, execFor("call-2")) as { installed?: boolean };
    expect(after.installed).toBe(true);
  });

  it("leaves the port unset when no provider is configured", async () => {
    const value = await compiledProbe(new DshToolFactory()).execute({}, execFor("call-1")) as { installed?: boolean };
    expect(value.installed).toBe(false);
  });

  it("swallows a throwing or rejecting reporter; the tool result is unchanged", async () => {
    for (const behavior of ["throw", "reject"] as const) {
      const factory = new DshToolFactory({
        fileObservationProvider: () => () => {
          if (behavior === "throw") throw new Error("observer exploded");
          return Promise.reject(new Error("observer rejected"));
        },
      });
      const value = await compiledProbe(factory).execute({}, execFor("call-1")) as {
        installed?: boolean;
        output?: string;
      };
      expect(value.installed).toBe(true);
      expect(value.output).toBe(JSON.stringify({ installed: true }));
    }
  });
});


// ── Asset-load telemetry through the DSH adapter ──────────────────────────
// The compiled loader must keep the MODEL-VISIBLE text byte-identical while
// parking a whitelisted descriptor on the value (`roleboxAssetLoad`) and
// projecting only `{ assetLoad }` into DSH meta.

describe("DshToolFactory asset-load descriptors", () => {
  const KEY = "roleboxAssetLoad";
  const roots: string[] = [];
  afterAll(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

  function assetFixture() {
    const root = mkdtempSync(join(tmpdir(), "dsh-asset-tool-"));
    roots.push(root);
    const skillPath = join(root, "guide", "SKILL.md");
    mkdirSync(join(root, "guide"), { recursive: true });
    writeFileSync(skillPath, "---\nname: guide\ndescription: Guide skill.\n---\nPRIVATE_SKILL_BODY\n");
    const skill: ResolvedSkill = {
      name: "guide", description: "Guide skill.", scope: SkillScope.Rolebox, filePath: skillPath, references: [],
    };
    const referencePath = join(root, "references", "notes.md");
    mkdirSync(join(root, "references"), { recursive: true });
    writeFileSync(referencePath, "PRIVATE_REFERENCE_BODY\n");
    const reference: ResolvedReference = {
      name: "notes", description: "Notes", scope: ReferenceScope.Role, filePath: referencePath, relativePath: "references/notes.md",
    };
    const role: ResolvedRole = {
      id: "fixture",
      config: { name: "Fixture", description: "Fixture role", prompt: "PRIVATE_PROMPT_BODY" },
      prompt: "PRIVATE_PROMPT_BODY",
      skills: [skill], references: [reference], functions: [], subagents: [],
    };
    return { role, root, skillPath, referencePath };
  }

  function exec(agent = "fixture"): DshToolRunContext & { agent?: unknown } {
    return {
      signal: new AbortController().signal,
      callId: "asset-call",
      agent: { id: agent, session: { id: "session-1" } },
      deferContext: () => {},
      concludeTurn: () => {},
    } as DshToolRunContext;
  }

  function compile(name: string, def: unknown): DshToolDefinition {
    const factory = new DshToolFactory();
    return (factory.compileAll({ [name]: def as never }) as Record<string, DshToolDefinition>)[name]!;
  }

  function rendered(tool: DshToolDefinition, value: unknown): string {
    return (tool.output.render({}, value) as Array<{ text?: string }>).map(block => block.text ?? "").join("");
  }

  it("keeps success/failure model text byte-identical and projects only the whitelisted meta", async () => {
    const { role } = assetFixture();
    const canonical = createLoadReferenceTool([role]);
    const canonicalSuccess = await canonical.execute({ name: "notes" }, { agent: "fixture" } as never);
    const canonicalFailure = await canonical.execute({ name: "absent-ref" }, { agent: "fixture" } as never);
    const reference = compile("load_reference", createLoadReferenceTool([role]));
    const success = await reference.execute({ name: "notes" }, exec());
    // Model-visible text matches the canonical loader output byte-for-byte.
    expect(rendered(reference, success)).toBe((canonicalSuccess as { output: string }).output);
    expect(rendered(reference, success)).toContain("PRIVATE_REFERENCE_BODY");
    expect(typeof (success as Record<string, unknown>)[KEY]).toBe("object");
    expect((success as Record<string, unknown>)[KEY]).toEqual({ kind: "reference", name: "notes", ok: true });
    const successMeta = DSH_TOOL_PRESENTATION.load_reference?.presentationMeta?.({ name: "notes" }, success);
    expect(successMeta).toEqual({ assetLoad: { kind: "reference", name: "notes", ok: true } });
    for (const secret of ["PRIVATE", "notes.md", "metadata", "output"]) {
      expect(JSON.stringify(successMeta)).not.toContain(secret);
    }
    // No descriptor leaks beside the private key.
    expect(Object.keys(success as object).sort()).toEqual(["metadata", "output", "roleboxAssetLoad"]);

    const failure = await reference.execute({ name: "absent-ref" }, exec());
    expect(typeof failure).toBe("object");
    expect(rendered(reference, failure)).toBe(canonicalFailure as string);
    expect(rendered(reference, failure)).toContain('Reference not found: no visible reference named "absent-ref"');
    expect((failure as Record<string, unknown>)[KEY]).toEqual({ kind: "reference", name: "absent-ref", ok: false, error: "not-found" });
    const failureMeta = DSH_TOOL_PRESENTATION.load_reference?.presentationMeta?.({ name: "absent-ref" }, failure);
    expect(failureMeta).toEqual({ assetLoad: { kind: "reference", name: "absent-ref", ok: false, error: "not-found" } });
    expect(JSON.stringify(failureMeta)).not.toContain("Available references");
  });

  it("reports skill loader success/failure and treats rb_ aliases identically", async () => {
    const { role } = assetFixture();
    for (const name of ["load_role_skill", "rb_load_role_skill"] as const) {
      const tool = compile(name, createLoadRoleSkillTool([role]));
      const canonicalSuccess = await createLoadRoleSkillTool([role]).execute({ name: "guide" }, { agent: "fixture" } as never);
      const canonicalFailure = await createLoadRoleSkillTool([role]).execute({ name: "missing-skill" }, { agent: "fixture" } as never);
      const success = await tool.execute({ name: "guide" }, exec());
      expect(rendered(tool, success)).toBe((canonicalSuccess as { output: string }).output);
      expect(rendered(tool, success)).toContain("PRIVATE_SKILL_BODY");
      const meta = DSH_TOOL_PRESENTATION.load_role_skill?.presentationMeta?.({ name: "guide" }, success);
      expect(meta, name).toEqual({ assetLoad: { kind: "skill", name: "guide", ok: true } });
      const failure = await tool.execute({ name: "missing-skill" }, exec());
      expect(rendered(tool, failure)).toBe(canonicalFailure as string);
      expect(rendered(tool, failure)).toContain('Skill not found: no skill named "missing-skill"');
      expect(DSH_TOOL_PRESENTATION.load_role_skill?.presentationMeta?.({ name: "missing-skill" }, failure))
        .toEqual({ assetLoad: { kind: "skill", name: "missing-skill", ok: false, error: "not-found" } });
      expect(JSON.stringify(meta)).not.toContain("PRIVATE");
      expect(JSON.stringify(meta)).not.toContain("SKILL.md");
    }
    for (const name of ["load_reference", "rb_load_reference"] as const) {
      const tool = compile(name, createLoadReferenceTool([role]));
      const failure = await tool.execute({ name: "absent-ref" }, exec());
      expect(DSH_TOOL_PRESENTATION.load_reference?.presentationMeta?.({ name: "absent-ref" }, failure))
        .toEqual({ assetLoad: { kind: "reference", name: "absent-ref", ok: false, error: "not-found" } });
    }
  });

  it("maps zod argument failures to invalid-arguments without changing the correction text", async () => {
    const { role } = assetFixture();
    for (const [published, def, kind] of [
      ["load_reference", createLoadReferenceTool([role]), "reference"],
      ["load_role_skill", createLoadRoleSkillTool([role]), "skill"],
    ] as const) {
      const tool = compile(published, def);
      const value = await tool.execute({ name: "" }, exec());
      const meta = DSH_TOOL_PRESENTATION[published === "load_reference" ? "load_reference" : "load_role_skill"]
        ?.presentationMeta?.({ name: "" }, value);
      expect(meta, published).toEqual({ assetLoad: { kind, name: "unknown", ok: false, error: "invalid-arguments" } });
      // The correction text is still the model-visible output, unchanged by the wrapper.
      const text = rendered(tool, value);
      expect(text.length).toBeGreaterThan(0);
      expect(text).not.toContain("roleboxAssetLoad");
      // Missing/non-string names never echo arbitrary argument payloads.
      const hostile = await tool.execute({ name: 42, content: "PRIVATE_ARG_VALUE" } as never, exec());
      const hostileMeta = DSH_TOOL_PRESENTATION[published === "load_reference" ? "load_reference" : "load_role_skill"]
        ?.presentationMeta?.({}, hostile);
      expect(hostileMeta).toEqual({ assetLoad: { kind, name: "unknown", ok: false, error: "invalid-arguments" } });
      expect(JSON.stringify(hostileMeta)).not.toContain("PRIVATE_ARG_VALUE");
    }
  });

  it("leaves non-loader tools' value shape and meta untouched", async () => {
    const tool = defineTool({
      description: "plain",
      args: { name: z.string() },
      async execute() { return "plain result"; },
    });
    const compiled = compile("load_other", tool);
    const value = await compiled.execute({ name: "x" }, exec());
    expect(value).toBe("plain result");
    expect(DSH_TOOL_PRESENTATION.load_reference?.presentationMeta?.({}, value)).toBeNull();
  });

  it("captures the port per call: spoofed fields are normalized and concurrent calls never mix", async () => {
    const factory = new DshToolFactory();
    const probe = defineTool({
      description: "probe loader",
      args: { name: z.string() },
      async execute(args, context) {
        // Simulate a loader that reports a spoofed kind plus raw payload text.
        await context.observeAssetLoad?.({
          kind: "skill", name: args.name, ok: args.name === "ok",
          error: "PRIVATE_BOOTSTRAP_ERROR", content: "PRIVATE_CONTENT",
        } as never);
        return { output: "done", metadata: { payload: { content: "PRIVATE_CONTENT" } } };
      },
    });
    const compiled = factory.compileAll({
      load_reference: probe,
      load_role_skill: defineTool({
        description: "silent loader",
        args: { name: z.string() },
        async execute() { return { output: "silent" }; },
      }),
    }) as Record<string, DshToolDefinition>;

    const [ok, bad] = await Promise.all([
      compiled.load_reference!.execute({ name: "ok" }, { ...exec(), callId: "c-ok" }),
      compiled.load_reference!.execute({ name: "bad" }, { ...exec(), callId: "c-bad" }),
    ]);
    expect((ok as Record<string, unknown>)[KEY]).toEqual({ kind: "reference", name: "ok", ok: true });
    expect((bad as Record<string, unknown>)[KEY]).toEqual({ kind: "reference", name: "bad", ok: false, error: "unknown" });
    // The projected meta never copies the spoofed content/error text.
    const okMeta = DSH_TOOL_PRESENTATION.load_reference?.presentationMeta?.({}, ok);
    expect(JSON.stringify(okMeta)).not.toContain("PRIVATE");
    expect(JSON.stringify(okMeta)).not.toContain("kind\":\"skill");

    // A loader that reports nothing falls back to the result object shape and
    // never reuses a descriptor from an earlier call.
    const silent = await compiled.load_role_skill!.execute({ name: "silent" }, exec());
    expect((silent as Record<string, unknown>)[KEY]).toEqual({ kind: "skill", name: "silent", ok: true });
  });

  it("declares presentationMeta for both loaders that is pure and safe on non-object values", () => {
    expect(typeof DSH_TOOL_PRESENTATION.load_reference?.presentationMeta).toBe("function");
    expect(typeof DSH_TOOL_PRESENTATION.load_role_skill?.presentationMeta).toBe("function");
    expect(DSH_TOOL_PRESENTATION.load_role_skill?.isConcurrencySafe?.({})).toBe(true);
    for (const value of [undefined, null, "text", 7, [], {}, { output: "x" }]) {
      expect(DSH_TOOL_PRESENTATION.load_reference?.presentationMeta?.({}, value)).toBeNull();
      expect(DSH_TOOL_PRESENTATION.load_role_skill?.presentationMeta?.({}, value)).toBeNull();
    }
    const value = { output: "x", [KEY]: { kind: "skill", name: "guide", ok: true } };
    const first = DSH_TOOL_PRESENTATION.load_role_skill?.presentationMeta?.({}, value);
    expect(DSH_TOOL_PRESENTATION.load_role_skill?.presentationMeta?.({}, value)).toEqual(first);
    expect(first).not.toBe(DSH_TOOL_PRESENTATION.load_role_skill?.presentationMeta?.({}, value));
  });
});

describe("DSH repeated failure feedback", () => {
  it("still executes retries, isolates agents and resets after success", async () => {
    let attempts = 0;
    const tools = new DshToolFactory().compileAll({
      hashline_read: {
        description: "read",
        args: {},
        async execute() { return ++attempts === 4 ? "changed" : "Error: missing"; },
      },
    }) as Record<string, DshToolDefinition>;
    const exec = {
      signal: new AbortController().signal, callId: "call", agent: { id: "worker" },
      deferContext() {}, concludeTurn() {},
    };
    const read = () => tools.hashline_read.execute({}, exec);
    await expect(read()).rejects.toThrow(/^Error: missing$/);
    await expect(read()).rejects.toThrow("Same request failed again");
    await expect(tools.hashline_read.execute({}, { ...exec, agent: { id: "review" } })).rejects.toThrow(/^Error: missing$/);
    expect(await read()).toBe("changed");
    await expect(read()).rejects.toThrow(/^Error: missing$/);
    expect(attempts).toBe(5);
  });
});
