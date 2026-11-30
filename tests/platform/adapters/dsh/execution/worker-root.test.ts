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

it.skipIf(!hasRegistry).each(["native", "discover", "code"] as const)(
  "shows and executes the parent's authorized tools through a %s worker root", async mode => {
    const anchor = resolve(source!, "packages/preset/agent-preset-registry/package.json");
    const resolver = createRequire(anchor);
    const host = (name: string) => import(pathToFileURL(resolver.resolve(`@deepseek-ai/${name}`)).href);
    const { Context } = await host("cordis");
    const { createScope } = await host("dsh-scope");
    const { ToolStep, NativeToolRegistry } = await host("dsh-tools/pipeline");
    const ctx = new Context();
    ctx.baseUrl = new URL(".", pathToFileURL(anchor)).href;
    let stop: (() => void) | undefined;
    try {
      for (const name of ["cordis-plugin-loader", "dsh-session-projection", "dsh-system-prompt", "dsh-tools"]) {
        await ctx.plugin((await host(name)).default);
      }
      ctx.tools.setRoot(new NativeToolRegistry());
      const parent = { id: "parent" };
      const worker = { id: "worker", ctx: undefined as DshWorkerAgent["ctx"] };
      let disposeScope!: () => Promise<void>;
      await ctx.plugin({ inject: ["tools", "systemPrompt"], apply(owner: unknown) {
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
      const boundary = installDshGraphWorkerBoundary({
        workerPrincipalOf: id => id === worker.id
          ? { graphId: "g", attemptId: "a", workerSessionId: id, executionId: id } : undefined,
        workerToolGrantOf: grant,
      }, ctx.tools, (event, listener) => ctx.on(event, listener), await loadDshWorkerExecutorFactory(ctx, "registry"));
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
        const broker = mode === "code" ? "graph_worker_code" : "graph_worker_tools";
        const args = mode === "code" ? { source: 'return await tools.call("read_file", {})' }
          : { action: "call", name: "read_file", arguments: {} };
        expect(JSON.stringify(await call(broker, args, first.step))).toContain("fixture result");
        const unguard = ctx.tools.guard(({ name }: { name: string }) => name === "read_file" ? "host policy refusal" : undefined);
        expect(JSON.stringify(await call(broker, args, first.step))).toContain("host policy refusal");
        unguard();
        if (mode === "discover") {
          await call("graph_worker_tools", { action: "describe", name: "read_file" }, first.step);
          expect((await capture()).names).toContain("read_file");
        }
        removeRead();
        removeRead = register("read_file");
        await ctx.systemPrompt.assemble({ scope: worker, toolStep: first.step });
        await call(broker, args, first.step);
        expect(ran).toBe(1);
      }
      // A role change can revoke a task between step admission and execution.
      allowRead = false;
      const lateCall = mode === "native" ? await call("read_file", {}, first.step)
        : await call("graph_worker_tools", { action: "call", name: "read_file", arguments: {} }, first.step);
      expect(JSON.stringify(lateCall)).toContain("read_file");
      expect(ran).toBe(1);
      expect((await capture()).names).not.toContain("read_file");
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
