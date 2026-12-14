import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSubLogger } from "../../../../../src/logger.ts";
import { clearHookModuleCache } from "../../../../../src/hooks/custom/loader.ts";
import { createRoleCustomHooks } from "../../../../../src/platform/adapters/dsh/hooks/custom-hooks.ts";
import type { CustomHookConfig } from "../../../../../src/hooks/custom/types.ts";
import type { ResolvedRole } from "../../../../../src/types.ts";

const dirs: string[] = [];
afterEach(() => {
  clearHookModuleCache();
  for (const key of ["__customHookCalls", "__customHookDisposed", "__customHookFailure"]) {
    delete (globalThis as Record<string, unknown>)[key];
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "bench-custom-hooks-"));
  dirs.push(dir);
  return dir;
}

function role(dir: string, custom: CustomHookConfig[] | undefined): ResolvedRole {
  return {
    id: "role-a",
    directory: dir,
    config: { name: "Role", description: "Role", prompt: "Prompt", hooks: custom ? { custom } : undefined },
    prompt: "Prompt",
    skills: [],
    functions: [],
    references: [],
    subagents: [],
  };
}

const ctxFactory = () => ({
  hookName: "test",
  config: undefined,
  sessionID: "session-a",
  inject: () => {},
  log: createSubLogger("bench-custom-hook"),
});

describe("per-role custom hook registries", () => {
  it("counts invocations and exposes bounded per-role evidence", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, "count.mjs"), [
      "export function onToolAfter(ctx){",
      "  globalThis.__customHookCalls = (globalThis.__customHookCalls ?? 0) + 1;",
      "  ctx.inject('hook correction');",
      "}",
      "export function onEvent(){ globalThis.__customHookCalls = (globalThis.__customHookCalls ?? 0) + 1 }",
      "export function onDispose(){ globalThis.__customHookDisposed = (globalThis.__customHookDisposed ?? 0) + 1 }",
    ].join("\n"));
    const hooks = await createRoleCustomHooks({
      role: role(dir, [{ name: "count", events: ["tool.execute.after", "event"], module: "count.mjs" }]),
      workspace: dir,
      log: createSubLogger("bench-custom-hooks"),
    });
    await hooks.run("tool.execute.after", "after", ctxFactory, { tool: "read", args: {}, output: "x" });
    await hooks.run("event", "after", ctxFactory, { type: "session.idle" });
    expect((globalThis as Record<string, unknown>).__customHookCalls).toBe(2);
    expect(hooks.observation()).toEqual({
      roleId: "role-a",
      hooks: [{ name: "count", events: ["tool.execute.after", "event"], invocations: 2, failures: 0 }],
    });
    await hooks.dispose();
    expect((globalThis as Record<string, unknown>).__customHookDisposed).toBe(1);
  });

  it("counts a throwing hook as a failure and keeps dispatching other hooks", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, "broken.mjs"), "export function onToolAfter(){ throw new Error('hook boom') }");
    writeFileSync(join(dir, "good.mjs"), "export function onToolAfter(){ globalThis.__customHookCalls = (globalThis.__customHookCalls ?? 0) + 1 }");
    const hooks = await createRoleCustomHooks({
      role: role(dir, [
        { name: "broken", events: ["tool.execute.after"], module: "broken.mjs" },
        { name: "good", events: ["tool.execute.after"], module: "good.mjs" },
      ]),
      workspace: dir,
      log: createSubLogger("bench-custom-hooks"),
    });
    await expect(hooks.run("tool.execute.after", "after", ctxFactory, { tool: "read", args: {} })).resolves.toBeUndefined();
    expect((globalThis as Record<string, unknown>).__customHookCalls).toBe(1);
    expect(hooks.observation()?.hooks).toEqual([
      { name: "broken", events: ["tool.execute.after"], invocations: 1, failures: 1 },
      { name: "good", events: ["tool.execute.after"], invocations: 1, failures: 0 },
    ]);
    await hooks.dispose();
  });

  it("fails open when a hook module cannot be loaded and reports no evidence", async () => {
    const dir = tempDir();
    const hooks = await createRoleCustomHooks({
      role: role(dir, [{ name: "missing", events: ["event"], module: "missing.mjs" }]),
      workspace: dir,
      log: createSubLogger("bench-custom-hooks"),
    });
    expect(hooks.observation()).toBeUndefined();
    await expect(hooks.run("event", "after", ctxFactory, { type: "session.idle" })).resolves.toBeUndefined();
    await expect(hooks.dispose()).resolves.toBeUndefined();
  });

  it("runs no hooks for a role with no custom declarations", async () => {
    const dir = tempDir();
    const hooks = await createRoleCustomHooks({
      role: role(dir, undefined), workspace: dir, log: createSubLogger("bench-custom-hooks"),
    });
    expect(hooks.observation()).toBeUndefined();
    await hooks.run("event", "after", ctxFactory, { type: "session.idle" });
    await hooks.dispose();
  });

  it("applies tool filters so a filtered hook never builds a context or runs", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, "filtered.mjs"), "export function onToolAfter(){ globalThis.__customHookCalls = 1 }");
    let factories = 0;
    const hooks = await createRoleCustomHooks({
      role: role(dir, [{ name: "filtered", events: ["tool.execute.after"], module: "filtered.mjs", filter: { tools: ["edit"] } }]),
      workspace: dir,
      log: createSubLogger("bench-custom-hooks"),
    });
    const factory = () => { factories++; return ctxFactory(); };
    await hooks.run("tool.execute.after", "after", factory, { tool: "read", args: {} });
    expect(factories).toBe(0);
    expect((globalThis as Record<string, unknown>).__customHookCalls).toBeUndefined();
    await hooks.run("tool.execute.after", "after", factory, { tool: "edit", args: {} });
    expect(factories).toBe(1);
    expect((globalThis as Record<string, unknown>).__customHookCalls).toBe(1);
    expect(hooks.observation()?.hooks[0]!.invocations).toBe(1);
    await hooks.dispose();
  });
});
