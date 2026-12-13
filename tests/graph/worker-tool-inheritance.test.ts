import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OutcomeHost, type OutcomeHostOptions } from "../../src/graph/host/outcome-host.ts";
import { createGraphToolSet } from "../../src/graph/tools/graph-tools.ts";
import { createOutcomeGraphTools } from "../../src/graph/tools/index.ts";
import { createValidatorRegistry } from "../../src/graph/outcome/validators.ts";
import type { OutcomeDispatchRequest } from "../../src/graph/outcome/dispatch-effects.ts";
import type { CanonicalToolContext, CanonicalToolDef } from "../../src/platform/types.ts";
import { compileGraph } from "../../src/graph/compiler/compile.ts";
import { createPersistedCompiledPlan, declaredNodeTools } from "../../src/graph/compiler/plan.ts";
import { parseGraphDeclarationV3 } from "../../src/graph/compiler/parse-declaration-v3.ts";
import { inheritedWorkerTaskTools } from "../../src/graph/domain/worker-tools.ts";
import { GraphStore } from "../../src/graph/store/graph-store.ts";
import { removeTempTrees } from "./helpers/temp-dirs.ts";

const directories: string[] = [];
afterEach(() => removeTempTrees(directories));

async function fixture(roleTools?: (workerAgent: string) => readonly string[],
  presentationPolicy?: OutcomeHostOptions["workerToolPresentationOf"]) {
  const directory = mkdtempSync(join(tmpdir(), "worker-inheritance-"));
  directories.push(directory);
  const dispatched: OutcomeDispatchRequest[] = [];
  let inherited = ["docs_read", "docs_search", "hashline_read", "hashline_edit"];
  let unavailable = false;
  let host: OutcomeHost;
  const open = () => OutcomeHost.open({
    workspaceDir: directory, storeRoot: join(directory, "store"), declareInvocationIdentity: false,
    validators: createValidatorRegistry([]), workerSessionOf: execution => execution.executionId,
    defaultWorkerToolPresentation: { mode: "native" },
    workerToolPresentationOf: presentationPolicy,
    workerTaskToolsOf: (invocation, workerAgent) => {
      expect(invocation.sessionId).toBe("parent");
      if (unavailable) throw new Error("Parent authorization unavailable");
      return roleTools?.(workerAgent) ?? inherited;
    },
    deliver: (request, effect) => {
      dispatched.push(request);
      host.confirmExecution(effect, { executionId: request.attemptId });
    },
  });
  host = open();
  const context = (sessionID: string): CanonicalToolContext => ({
    sessionID, messageID: "message", agent: "worker", directory, worktree: directory,
    abort: new AbortController().signal, metadata: () => {}, ask: async () => {},
  });
  const tools = host.bindTools(createOutcomeGraphTools(createGraphToolSet({ stateDir: directory,
    credentialIsolation: host.credentialIsolation, hostIdentity: host.workerIdentity,
    outcomeDispatch: host.dispatch, outcomeValidators: createValidatorRegistry([]), outcomeArtifactRoot: directory,
  })));
  await tools.graph_declare.execute({ declaration: { version: 3, name: "inheritance", nodes: [
    { id: "inherit", agent: "worker", prompt: "Inspect", outcomes: [{ id: "done" }] },
    { id: "narrow", agent: "inspector", prompt: "Inspect", outcomes: [{ id: "done" }], tools: ["docs_read"] },
    { id: "empty", agent: "worker", prompt: "Inspect", outcomes: [{ id: "done" }], tools: [] },
    { id: "attempt-expand", agent: "worker", prompt: "Inspect", outcomes: [{ id: "done" }], tools: ["docs_*", "private_lookup", "rb_*", "dispatch"] },
    ...(presentationPolicy ? [
      { id: "legacy-code", agent: "inspector", prompt: "Inspect", outcomes: [{ id: "done" }], toolPresentation: { mode: "code" } },
    ] : []),
  ], edges: [] } }, context("parent"));
  expect((await host.startDeclaredGraph("inheritance", { sessionId: "parent", agent: "parent-role" })).kind).toBe("started");
  const names = ["docs_read", "docs_search", "hashline_read", "hashline_edit", "private_lookup", "graph_control", "rb_graph_control", "dispatch",
    "rb_dispatch", "dispatch_output", "loop_start", "team_create", "rb_team_create", "task", "task_retry", "session_fork"];
  const definitions: Record<string, CanonicalToolDef> = Object.fromEntries(names.map(name => [name, {
    description: name, args: {}, execute: async () => `${name} ran`,
  }]));
  const call = (node: string, name: string) => {
    const request = dispatched.find(request => request.nodeId === node)!;
    return host.bindTools(definitions)[name]!.execute({}, context(request.attemptId));
  };
  return { dispatched, call, names,
    grant: (node: string) => {
      const request = dispatched.find(request => request.nodeId === node)!;
      return host.workerToolGrantOf(host.workerPrincipalOf(request.attemptId)!);
    },
    revoke: () => { inherited = ["docs_read"]; },
    unavailable: () => { unavailable = true; },
    restart: () => { host.close(); host = open(); },
    close: () => host.close(),
  };
}

describe("inherited worker task tools", () => {
  it.each([true, false])("applies the declaring preset's worker presentation across restart (preset owns presentation: %s)", async ownsPresentation => {
    const f = await fixture(undefined, (origin, workerAgent, granted) => {
      expect(origin).toMatchObject({ sessionId: "parent", agent: "parent-role" });
      if (!ownsPresentation) return undefined;
      const preload = workerAgent === "inspector" ? ["docs_read"] : ["hashline_edit"];
      return { mode: "discover", preload: preload.filter(name => granted?.includes(name)) };
    });
    try {
      const expected = {
        inherit: ownsPresentation ? { mode: "discover", preload: ["hashline_edit"] } : { mode: "native" },
        "legacy-code": ownsPresentation ? { mode: "discover", preload: ["docs_read"] } : { mode: "code" },
      };
      for (const [node, presentation] of Object.entries(expected)) {
        expect(f.dispatched.find(request => request.nodeId === node)?.toolPresentation).toEqual(presentation);
        expect(f.grant(node).toolPresentation).toEqual(presentation);
      }
      f.restart();
      for (const [node, presentation] of Object.entries(expected)) {
        expect(f.grant(node).toolPresentation).toEqual(presentation);
      }
      f.revoke();
      expect(f.grant("inherit").inheritedTools).toEqual(["docs_read"]);
      if (ownsPresentation) expect(f.grant("inherit").toolPresentation).toEqual({ mode: "discover", preload: [] });
      const missingOrigin = vi.spyOn(GraphStore.prototype, "readInvocationOrigin").mockReturnValue(undefined);
      try {
        expect(f.grant("legacy-code")).toEqual({ inheritedTools: [] });
      } finally { missingOrigin.mockRestore(); }
    } finally { f.close(); }
  });

  it("gives the resolver each compiled role at dispatch and for its bound session across restart", async () => {
    const f = await fixture(agent => agent === "worker" ? ["hashline_edit"] : agent === "inspector" ? ["docs_read"] : []);
    try {
      expect(f.dispatched.find(row => row.nodeId === "inherit")?.inheritedTools).toEqual(["hashline_edit"]);
      expect(f.dispatched.find(row => row.nodeId === "narrow")?.inheritedTools).toEqual(["docs_read"]);
      for (let pass = 0; pass < 2; pass++) {
        // Both callers identify themselves as "worker"; the inspector still gets its own grant.
        expect(await f.call("narrow", "docs_read")).toBe("docs_read ran");
        expect(JSON.parse(String(await f.call("narrow", "hashline_edit")))).toMatchObject({ refused: true });
        expect(await f.call("inherit", "hashline_edit")).toBe("hashline_edit ran");
        if (pass === 0) f.restart();
      }
    } finally { f.close(); }
  });

  it("exposes every inherited task tool despite legacy node lists, including empty lists, after restart", async () => {
    const f = await fixture();
    try {
      expect(f.dispatched).toHaveLength(4);
      expect(f.dispatched.every(request => request.toolPresentation?.mode === "native")).toBe(true);
      expect(f.dispatched.every(request => request.inheritedTools?.join(",") === "docs_read,docs_search,hashline_read,hashline_edit")).toBe(true);
      for (let pass = 0; pass < 2; pass++) {
        expect(await f.call("inherit", "docs_search")).toBe("docs_search ran");
        expect(await f.call("narrow", "docs_read")).toBe("docs_read ran");
        expect(await f.call("narrow", "docs_search")).toBe("docs_search ran");
        expect(await f.call("empty", "docs_read")).toBe("docs_read ran");
        for (const node of ["inherit", "narrow", "empty", "attempt-expand"]) {
          expect(await f.call(node, "hashline_read")).toBe("hashline_read ran");
          expect(await f.call(node, "hashline_edit")).toBe("hashline_edit ran");
        }
        expect(JSON.parse(String(await f.call("attempt-expand", "private_lookup")))).toMatchObject({ refused: true });
        for (const name of f.names.slice(5)) {
          expect(JSON.parse(String(await f.call("attempt-expand", name)))).toMatchObject({ code: "worker-tool-forbidden" });
        }
        if (pass === 0) f.restart();
      }
    } finally { f.close(); }
  });

  it("rechecks parent authorization and refuses tools when its resolver fails", async () => {
    const f = await fixture();
    try {
      expect(await f.call("inherit", "docs_search")).toBe("docs_search ran");
      f.revoke();
      expect(JSON.parse(String(await f.call("inherit", "docs_search")))).toMatchObject({ refused: true });
      f.unavailable();
      expect(JSON.parse(String(await f.call("inherit", "docs_read")))).toMatchObject({ refused: true });
    } finally { f.close(); }
  });

  it("compiles and persists an empty restriction separately from inheritance", () => {
    const parsed = parseGraphDeclarationV3({ version: 3, name: "empty-tools", nodes: [
      { id: "worker", agent: "worker", prompt: "Inspect", tools: [], outcomes: [{ id: "done" }] },
    ], edges: [] });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) throw new Error("Fixture declaration must parse");
    const compiled = compileGraph(parsed.declaration);
    expect(compiled.ok).toBe(true);
    if (!compiled.ok) throw new Error("Fixture declaration must compile");
    expect(declaredNodeTools(createPersistedCompiledPlan(compiled.plan), "worker")).toEqual([]);
  });

  it("inherits exact role rules over prefix rules without inheriting dispatch capabilities", () => {
    expect(inheritedWorkerTaskTools(["docs_read", "docs_write", "browse_open", "rb_browse_open", "dispatch", "graph_control", "team_create"],
      { "docs_*": false, docs_read: true, "browse_*": false })).toEqual(["docs_read"]);
  });

  it("reads only own policy entries, not prototype members", () => {
    const polluted = Object.create({ docs_read: false }) as Record<string, boolean>;
    expect(inheritedWorkerTaskTools(["docs_read"], polluted)).toEqual(["docs_read"]);
  });
});
