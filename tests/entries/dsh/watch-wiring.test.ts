/**
 * Entry-level wiring test for DH-06: the state watcher is armed only when the
 * optional host `webServer` service is mounted (it exists solely to feed the
 * web console's SSE channel).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const hoisted = vi.hoisted(() => {
  const disposeWatcher = vi.fn();
  return {
    disposeWatcher,
    watchRoleboxState: vi.fn(() => disposeWatcher),
  };
});
vi.mock("../../../src/platform/adapters/dsh/web/watch-rolebox-state.ts", () => ({
  watchRoleboxState: hoisted.watchRoleboxState,
}));

import { apply } from "../../../src/entries/dsh.ts";
import type { DshPluginContext } from "../../../src/entries/dsh.ts";

function createMinimalCtx(options: { webServer?: boolean } = {}): {
  ctx: DshPluginContext;
  registered: unknown[];
} {
  const registeredTools: unknown[] = [];
  const registeredProviders = new Map<string, unknown>();
  const registeredRoutes: unknown[] = [];
  const tools = {
    register(def: unknown) {
      registeredTools.push(def);
      return () => {
        const index = registeredTools.indexOf(def);
        if (index >= 0) registeredTools.splice(index, 1);
      };
    },
    guard: () => () => {},
  };
  const sessions = {
    create(id?: string) {
      return {
        id: id ?? "session-1",
        seq: 0,
        snapshotEvents: () => [],
        header: { cwd: process.cwd() },
        append: () => ({ type: "turn/start", seq: 0, time: 0, data: {} }),
        deriveMessages: () => [],
      };
    },
    get: () => undefined,
    list: () => [],
    fork: () => {
      throw new Error("unused fork in wiring test");
    },
    flush: async () => true,
  };
  const subagents = {
    registerProvider(provider: { name: string }) {
      registeredProviders.set(provider.name, provider);
      return () => {
        registeredProviders.delete(provider.name);
      };
    },
    getProvider: (name: string) => registeredProviders.get(name),
    list: () => [...registeredProviders.keys()],
    startActivation: async () => {
      throw new Error("unused startActivation in wiring test");
    },
  };
  const webServer = {
    register(route: unknown) {
      registeredRoutes.push(route);
      return () => {
        const index = registeredRoutes.indexOf(route);
        if (index >= 0) registeredRoutes.splice(index, 1);
      };
    },
  };
  const ctx = {
    tools,
    sessions,
    subagents,
    get(name: string) {
      if (name === "webServer") return options.webServer ? webServer : undefined;
      return undefined;
    },
    on: () => () => {},
    emit: () => {},
  } as unknown as DshPluginContext;
  return { ctx, registered: registeredRoutes };
}

const originalCwd = process.cwd();

describe("dsh state watcher webServer gate", () => {
  let root: string;
  let roleboxDir: string;
  let skillsDir: string;
  let dataDir: string;
  let previousDataDir: string | undefined;

  beforeEach(() => {
    previousDataDir = process.env.ROLEBOX_DATA_DIR;
    hoisted.watchRoleboxState.mockClear();
    hoisted.disposeWatcher.mockClear();
    root = mkdtempSync(join(tmpdir(), "dsh-watch-wiring-"));
    // The plugin roots workspace state (active-role sidecar, watchers) at
    // process.cwd(); isolate it in root so nothing writes into the repository.
    process.chdir(root);
    roleboxDir = join(root, "rolebox");
    skillsDir = join(root, "skills");
    dataDir = join(root, "data");
    mkdirSync(join(roleboxDir, "tester"), { recursive: true });
    mkdirSync(skillsDir, { recursive: true });
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(
      join(roleboxDir, "tester", "role.yaml"),
      "name: Tester\ndescription: Test role\nprompt: You are a test role.\n",
    );
    process.env.ROLEBOX_DATA_DIR = dataDir;
  });

  afterEach(() => {
    process.chdir(originalCwd);
    if (previousDataDir === undefined) delete process.env.ROLEBOX_DATA_DIR;
    else process.env.ROLEBOX_DATA_DIR = previousDataDir;
    rmSync(root, { recursive: true, force: true });
  });

  it("does not arm the state watcher on a headless host without webServer", async () => {
    const { ctx } = createMinimalCtx({ webServer: false });
    const disposer = await apply(ctx, { roleboxDir, skillsDir });
    try {
      expect(hoisted.watchRoleboxState).not.toHaveBeenCalled();
    } finally {
      disposer();
      await disposer.whenDisposed();
    }
  });

  it("arms the state watcher when webServer is present and disposes it on unload", async () => {
    const { ctx } = createMinimalCtx({ webServer: true });
    const disposer = await apply(ctx, { roleboxDir, skillsDir });
    try {
      expect(hoisted.watchRoleboxState).toHaveBeenCalledTimes(1);
      expect(hoisted.watchRoleboxState).toHaveBeenCalledWith(process.cwd(), expect.any(Function));
    } finally {
      disposer();
      await disposer.whenDisposed();
    }
    expect(hoisted.watchRoleboxState).toHaveBeenCalledTimes(1);
    expect(hoisted.disposeWatcher).toHaveBeenCalledTimes(1);
  });
});
