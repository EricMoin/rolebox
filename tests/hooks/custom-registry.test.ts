import { describe, it, expect, afterEach, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { CustomHookRegistry } from "../../src/hooks/custom/registry.ts";
import { clearHookModuleCache, loadHookModule } from "../../src/hooks/custom/loader.ts";
import { createSubLogger } from "../../src/logger.ts";

const dirs: string[] = [];
afterEach(() => {
  clearHookModuleCache();
  delete (globalThis as Record<string, unknown>).__disposeA;
  delete (globalThis as Record<string, unknown>).__disposeB;
  delete (globalThis as Record<string, unknown>).__hookCtxKeys;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function tmpDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "custom-hook-"));
  dirs.push(dir);
  return dir;
}
function writeModule(dir: string, name: string, content: string): string {
  const path = join(dir, name);
  writeFileSync(path, content, "utf-8");
  return path;
}
function ctxFactory() {
  return {
    hookName: "test",
    config: undefined,
    sessionID: "sess-1",
    inject: () => {},
    log: createSubLogger("hook:test"),
  };
}

describe("CustomHookRegistry lifecycle hardening", () => {
  it("disposes every hook even when names collide across roles", async () => {
    const dirA = tmpDir();
    const dirB = tmpDir();
    const a = writeModule(dirA, "a.ts",
      "export function onDispose(){ globalThis.__disposeA = (globalThis.__disposeA ?? 0) + 1 }");
    const b = writeModule(dirB, "b.ts",
      "export function onDispose(){ globalThis.__disposeB = (globalThis.__disposeB ?? 0) + 1 }");
    const registry = new CustomHookRegistry();
    await registry.register({ name: "same-name", events: ["event"], module: a }, dirA);
    await registry.register({ name: "same-name", events: ["event"], module: b }, dirB);
    await registry.dispose();
    expect((globalThis as Record<string, unknown>).__disposeA).toBe(1);
    expect((globalThis as Record<string, unknown>).__disposeB).toBe(1);
  });

  it("does not build a context for filtered-out hooks and exposes no dead skip/retry API", async () => {
    const dir = tmpDir();
    const mod = writeModule(dir, "ctx.ts",
      "export function onToolAfter(ctx){ globalThis.__hookCtxKeys = Object.keys(ctx) }");
    const registry = new CustomHookRegistry();
    registry.setDeps({
      pendingCorrections: new Map(),
      functionRuntime: { get: () => undefined },
      dispatchManager: {},
    });
    await registry.register(
      { name: "filtered", events: ["tool.execute.after"], module: mod, filter: { tools: ["edit"] } },
      dir,
    );
    const skippedFactory = vi.fn(ctxFactory);
    await registry.runHooks("tool.execute.after", "after", skippedFactory, { tool: "bash", args: {} });
    expect(skippedFactory).not.toHaveBeenCalled();

    await registry.runHooks("tool.execute.after", "after", ctxFactory, { tool: "edit", args: {} });
    const keys = (globalThis as Record<string, unknown>).__hookCtxKeys as string[];
    expect(keys).toContain("getFunctionState");
    expect(keys).not.toContain("skip");
    expect(keys).not.toContain("retry");
    await registry.dispose();
  });

  it("reloads hook module code after clearing the cache", async () => {
    const dir = tmpDir();
    const path = writeModule(dir, "reload.ts", "export const version = 1;");
    expect(((await loadHookModule(path, dir)) as { version: number }).version).toBe(1);
    writeFileSync(path, "export const version = 2;", "utf-8");
    clearHookModuleCache();
    expect(((await loadHookModule(path, dir)) as { version: number }).version).toBe(2);
  });
});
