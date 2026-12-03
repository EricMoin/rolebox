import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it } from "vitest";
import { inheritedWorkerTaskTools } from "../../../../../src/graph/domain/worker-tools.ts";
import { installDshGraphWorkerBoundary, readDshToolCatalog, type DshWorkerAgent } from "../../../../../src/platform/adapters/dsh/execution/graph-worker.ts";
import { loadDshWorkerExecutorFactory } from "../../../../../src/platform/adapters/dsh/execution/worker-executor.ts";

// The locked SDK predates scoped root registries. A built alpha.3 checkout
// supplies the real registry, model-step admission, and execution pipeline.
const source = process.env.DSH_SOURCE_DIR;
const hasRegistry = source && existsSync(resolve(source, "packages/core/tool-registry-native/lib/index.js"));

function sourceHost() {
  const anchor = resolve(source!, "packages/preset/agent-preset-registry/package.json");
  const resolver = createRequire(anchor);
  const host = (name: string) => import(pathToFileURL(resolver.resolve(`@deepseek-ai/${name}`)).href);
  return { host, baseUrl: new URL(".", pathToFileURL(anchor)).href };
}

it.skipIf(!hasRegistry)("keeps a Workbench child's custom root when its parent can access more tools", async () => {
  const { host, baseUrl } = sourceHost();
  const { Context } = await host("cordis");
  const ctx = new Context();
  ctx.baseUrl = baseUrl;
  let stop: (() => void) | undefined;
  try {
    await ctx.plugin((await host("cordis-plugin-loader")).default);
    for (const name of ["dsh-session-projection", "dsh-system-prompt", "dsh-tools"]) {
      await ctx.plugin((await ctx.loader.import("@deepseek-ai/" + name)).default);
    }
    const { createScope } = await ctx.loader.import("@deepseek-ai/dsh-scope");
    const { NativeToolRegistry } = await ctx.loader.import("@deepseek-ai/dsh-tools/pipeline");
    ctx.provide("agentPresets", { composedPreset: () => "rolebox-workbench" });
    ctx.tools.setRoot(new NativeToolRegistry());
    for (const name of ["read", "write", "graph_submit_outcome"]) {
      ctx.tools.register({ name, description: name, parameters: { type: "object", properties: {} },
        output: { schema: {}, render: () => [] }, execute: async () => name });
    }
    const worker = { id: "worker", ctx: undefined as DshWorkerAgent["ctx"] };
    await ctx.plugin({ inject: ["tools", "agentPresets"], apply(owner: unknown) {
      const preset = {};
      const scoped = createScope(owner, preset).ctx;
      class ReadOnlyRegistry extends NativeToolRegistry {
        get(name: string, scope?: object) { return name === "write" ? undefined : super.get(name, scope); }
        getAll(scope?: object) { return super.getAll(scope).filter((tool: { name: string }) => tool.name !== "write"); }
      }
      scoped.tools.setRoot(new ReadOnlyRegistry());
      worker.ctx = createScope(owner, worker, { parent: preset }).ctx;
    } });
    const grant = { inheritedTools: ["read", "write"], toolPresentation: { mode: "discover" as const } };
    const boundary = installDshGraphWorkerBoundary({
      workerPrincipalOf: () => undefined,
    }, ctx.tools, (event, listener) => ctx.on(event, listener), await loadDshWorkerExecutorFactory(ctx, "registry"));
    stop = boundary.dispose;
    expect(ctx.tools.get("write", { id: "parent" })).toBeDefined();
    expect(() => boundary.prepare(worker, true, grant)).toThrow(/native DSH tool backend/);
    expect(ctx.tools.get("write", worker)).toBeUndefined();
    expect(ctx.tools.getAll(worker).map((tool: { name: string }) => tool.name).sort()).toEqual(["graph_submit_outcome", "read"]);
  } finally {
    stop?.();
    await ctx.fiber.dispose();
  }
});

it.skipIf(!hasRegistry).each([
  ["native", "custom"], ["discover", "standard"], ["discover", "rolebox-workbench"], ["code", "custom"],
] as const)(
  "shows and executes the parent's authorized tools through a %s worker root on %s", async (mode, preset) => {
    const { host, baseUrl } = sourceHost();
    const { Context } = await host("cordis");
    const ctx = new Context();
    ctx.baseUrl = baseUrl;
    let stop: (() => void) | undefined;
    try {
      await ctx.plugin((await host("cordis-plugin-loader")).default);
      for (const name of ["dsh-session-projection", "dsh-system-prompt", "dsh-tools"]) {
        await ctx.plugin((await ctx.loader.import("@deepseek-ai/" + name)).default);
      }
      const { createScope } = await ctx.loader.import("@deepseek-ai/dsh-scope");
      const { ToolStep, NativeToolRegistry } = await ctx.loader.import("@deepseek-ai/dsh-tools/pipeline");
      ctx.provide("agentPresets", { composedPreset: () => preset });
      ctx.tools.setRoot(new NativeToolRegistry());
      const parent = { id: "parent" };
      const worker = { id: "worker", ctx: undefined as DshWorkerAgent["ctx"] };
      let disposeScope!: () => Promise<void>;
      await ctx.plugin({ inject: ["tools", "systemPrompt", "agentPresets"], apply(owner: unknown) {
        const scope = createScope(owner, worker);
        worker.ctx = scope.ctx;
        disposeScope = () => scope.dispose();
      } });
      let ran = 0;
      function register(name: string) {
        return ctx.tools.register({ name, description: name, parameters: { type: "object", properties: {} },
          output: { schema: { type: "string" }, render: (_args: unknown, value: string) => [{ type: "text", text: value }] },
          execute: async () => { ran++; return "fixture result"; },
        });
      }
      let removeRead = register("read_file");
      register("graph_status");
      register("graph_submit_outcome");
      register("ungranted");
      let allowRead = true;
      let grantReads = 0;
      const grant = () => {
        grantReads++;
        return { toolPresentation: { mode },
          inheritedTools: inheritedWorkerTaskTools(readDshToolCatalog(ctx.tools, parent)!.map(tool => tool.name),
            { read_file: allowRead, ungranted: false }),
        };
      };
      const factory = await loadDshWorkerExecutorFactory(ctx, "registry");
      const install = () => installDshGraphWorkerBoundary({
        workerPrincipalOf: id => id === worker.id
          ? { graphId: "g", attemptId: "a", workerSessionId: id, executionId: id } : undefined,
        workerToolGrantOf: grant,
      }, ctx.tools, (event, listener) => ctx.on(event, listener), factory);
      const boundary = install();
      stop = boundary.dispose;
      boundary.prepare(worker, true, grant());
      const capture = async () => {
        const step = ToolStep.capture(ctx.tools, worker);
        const assembly = await ctx.systemPrompt.assemble({ scope: worker, toolStep: step });
        return { step, names: assembly.tools.map((tool: { name: string }) => tool.name) };
      };
      async function call(name: string, args: object, step: object) {
        const batch = await ctx.tools.execute({ calls: [{ type: "tool-call", id: "call", name, arguments: JSON.stringify(args) }],
          signal: new AbortController().signal, toolStep: step, agent: worker });
        return batch.results[0].result;
      }
      const first = await capture();
      let taskStep = first.step;
      const results: string[] = [];
      ctx.on("tools/result", (execution: { name: string }) => { results.push(execution.name); });
      const taskCatalog = boundary.catalogOf(worker)?.map(tool => tool.name);
      expect(taskCatalog).toContain("read_file");
      expect(taskCatalog).not.toContain("ungranted");
      expect(first.names).not.toContain("graph_status");
      expect(first.names).not.toContain("ungranted");
      expect(first.names).toContain("graph_submit_outcome");
      expect(readDshToolCatalog(ctx.tools, parent)?.map(tool => tool.name)).toContain("graph_status");
      if (mode === "native") {
        expect(first.names).toContain("read_file");
        expect((await call("read_file", {}, first.step)).value).toBe("fixture result");
        allowRead = false;
        ctx.emit("tools/change");
        expect((await capture()).names).not.toContain("read_file");
        allowRead = true;
        ctx.emit("tools/change");
        expect((await capture()).names).toContain("read_file");
      } else {
        expect(first.names).not.toContain("read_file");
        expect(first.names).toContain("graph_worker_tools");
        if (mode === "discover") {
          await call("graph_worker_tools", { action: "describe", name: "read_file" }, first.step);
          const next = await capture();
          expect(next.names).toContain("read_file");
          taskStep = next.step;
        }
        const run = mode === "code" ? () => call("graph_worker_code", { source: 'return await tools.call("read_file", {})' }, taskStep)
          : () => call("read_file", {}, taskStep);
        expect(JSON.stringify(await run())).toContain("fixture result");
        if (mode === "discover") expect(results).toEqual(["graph_worker_tools", "read_file"]);
        expect(boundary.selectedToolsOf(worker)).toContain("read_file");
        const unguard = ctx.tools.guard(({ name }: { name: string }) => name === "read_file" ? "host policy refusal" : undefined);
        expect(JSON.stringify(await run())).toContain("host policy refusal");
        unguard();
        removeRead();
        removeRead = register("read_file");
        await ctx.systemPrompt.assemble({ scope: worker, toolStep: taskStep });
        await run();
        expect(ran).toBe(1);
      }
      // A role change can revoke a task between step admission and execution.
      allowRead = false;
      const lateCall = mode === "code"
        ? await call("graph_worker_tools", { action: "call", name: "read_file", arguments: {} }, taskStep)
        : await call("read_file", {}, taskStep);
      expect(JSON.stringify(lateCall)).toContain("read_file");
      expect(ran).toBe(1);
      expect((await capture()).names).not.toContain("read_file");
      expect(boundary.catalogOf(worker)?.map(tool => tool.name)).not.toContain("read_file");
      if (mode === "discover") {
        boundary.dispose();
        expect(() => ctx.tools.getAll(worker)).toThrow(/registry/i);
        const reloaded = install();
        stop = reloaded.dispose;
        reloaded.prepare(worker, true, grant());
        expect((await capture()).names.sort()).toEqual(["graph_submit_outcome", "graph_worker_tools"]);
      }
      removeRead();
      await disposeScope();
      const readsAfterDisposal = grantReads;
      ctx.emit("tools/change");
      expect(grantReads).toBe(readsAfterDisposal);
    } finally {
      stop?.();
      await ctx.fiber.dispose();
    }
  },
);

it.skipIf(!hasRegistry)("keeps first-party shell and file guidance aligned with the native worker grant", async () => {
  const { host, baseUrl } = sourceHost();
  const { Context } = await host("cordis");
  const { createScope } = await host("dsh-scope");
  const { ToolStep, NativeToolRegistry } = await host("dsh-tools/pipeline");
  const ctx = new Context();
  ctx.baseUrl = baseUrl;
  let stop: (() => void) | undefined;
  try {
    for (const name of ["cordis-plugin-loader", "dsh-session-projection", "dsh-system-prompt", "dsh-tools"]) {
      await ctx.plugin((await host(name)).default);
    }
    ctx.tools.setRoot(new NativeToolRegistry());
    // The host plugins contribute their real tool definitions and prompt sections.
    // No request executes a command or touches a file.
    for (const name of ["shell", "shellEnv", "fs", "workingDirectory"]) ctx.provide(name, {});
    const bash = await import(pathToFileURL(resolve(source!, "packages/shell/tool-bash/lib/index.js")).href);
    const fs = await import(pathToFileURL(resolve(source!, "packages/fs/tool-fs/lib/index.js")).href);
    await ctx.plugin(bash, { enableRunInBackground: false });
    await ctx.plugin(fs, { readImage: false, applyPatch: false });
    const { Session, SessionId } = await host("dsh-session");
    const session = Session.create(SessionId("worker"));
    session.append("turn/start", { turn: 1 });
    session.append("step/start", { turn: 1, step: 1 });
    const parent = { id: "parent" };
    const worker = { id: "worker", session, ctx: undefined as DshWorkerAgent["ctx"] };
    await ctx.plugin({ inject: ["tools", "systemPrompt"], apply(owner: unknown) {
      worker.ctx = createScope(owner, worker).ctx;
    } });
    let allowChanges = false;
    const grant = () => ({
      toolPresentation: { mode: "native" as const },
      inheritedTools: inheritedWorkerTaskTools(readDshToolCatalog(ctx.tools, parent)!.map(tool => tool.name),
        { bash: allowChanges, write: allowChanges, edit: allowChanges }),
    });
    const boundary = installDshGraphWorkerBoundary({
      workerPrincipalOf: id => id === worker.id
        ? { graphId: "g", attemptId: "a", workerSessionId: id, executionId: id } : undefined,
      workerToolGrantOf: grant,
    }, ctx.tools, (event, listener) => ctx.on(event, listener), await loadDshWorkerExecutorFactory(ctx, "registry"));
    stop = boundary.dispose;
    boundary.prepare(worker, true, grant());
    function assemble(agent: DshWorkerAgent) {
      const step = ToolStep.capture(ctx.tools, agent);
      return ctx.systemPrompt.assemble({ scope: agent, toolStep: step, session: agent.session });
    }
    async function surface(agent: DshWorkerAgent) {
      const { tools, sections } = await assemble(agent);
      return {
        tools: tools.map((tool: { name: string }) => tool.name).sort(),
        guidance: sections.filter((section: { name: string; text: string }) => section.name.startsWith("tool:") && section.text)
          .map((section: { name: string }) => section.name).sort(),
      };
    }
    async function admitWorker() {
      const notices: string[] = [];
      const assembly = await assemble(worker);
      for (const { message, intent } of assembly.systemUpdates(false)) {
        session.append("system/message", { turn: 1, step: 1, message }, intent);
        for (const block of message.content) if (block.type === "text") notices.push(block.text);
      }
      return notices.join("\n");
    }
    const allTools = ["bash", "edit", "read", "write"];
    const parentSurface = { tools: allTools, guidance: allTools.map(name => "tool:" + name) };
    expect(await surface(parent)).toEqual(parentSurface);
    expect(await surface(worker)).toEqual({ tools: ["read"], guidance: ["tool:read"] });
    const bashGuidance = "Check the [exit code: N] marker on every bash result";
    expect(await admitWorker()).not.toContain(bashGuidance);
    allowChanges = true;
    ctx.emit("tools/change");
    expect(await surface(worker)).toEqual(parentSurface);
    expect(await admitWorker()).toContain(bashGuidance);
    allowChanges = false;
    ctx.emit("tools/change");
    expect(await admitWorker()).toContain("The earlier instructions from tool:bash no longer apply.");
    expect(await admitWorker()).toBe("");
    allowChanges = true;
    ctx.emit("tools/change");
    expect(await admitWorker()).toContain(bashGuidance);
    expect(await surface(parent)).toEqual(parentSurface);
  } finally {
    stop?.();
    await ctx.fiber.dispose();
  }
});
