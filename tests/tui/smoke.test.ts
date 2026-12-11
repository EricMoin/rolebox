import { afterEach, describe, it, expect, vi } from "vitest";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import ts from "typescript";

import * as tuiLogic from "../../src/tui/logic.ts";
import { createTuiPanelHub, type SidebarPanelActions } from "../../src/tui/controller.ts";

const mod = await import("../../src/tui/index.tsx");

let workspaceDir: string | undefined;

afterEach(() => {
  if (workspaceDir !== undefined) {
    rmSync(workspaceDir, { recursive: true, force: true });
    workspaceDir = undefined;
  }
});

/** Parse runtime/type import specifiers through TypeScript, so comments never match. */
function importSpecifiers(source: string, fileName: string): string[] {
  const file = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true);
  const specifiers: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      const specifier = node.moduleSpecifier;
      if (specifier !== undefined && ts.isStringLiteral(specifier)) specifiers.push(specifier.text);
    }
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const first = node.arguments[0];
      if (first !== undefined && ts.isStringLiteral(first)) specifiers.push(first.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return specifiers;
}

describe("TUI plugin module (real module contract)", () => {
  it("exports the TuiPluginModule shape without a server field", () => {
    expect(mod.default).toBeDefined();
    expect(mod.default.id).toBe("rolebox-tui");
    expect(typeof mod.default.tui).toBe("function");
    expect("server" in mod.default).toBe(false);
  });

  it("registers its sidebar slot and one keymap layer, then disposes through lifecycle", async () => {
    workspaceDir = mkdtempSync(join(tmpdir(), "rolebox-tui-smoke-"));
    mkdirSync(join(workspaceDir, ".rolebox", "state"), { recursive: true });

    const disposeCallbacks: Array<() => void> = [];
    let layer: { bindings?: unknown[]; commands?: unknown[] } | undefined;
    let slotRegistration: unknown;
    const unregisterKeymap = vi.fn();
    const eventCleanup = vi.fn();
    const api = {
      state: { path: { directory: workspaceDir } },
      keymap: {
        registerLayer: vi.fn((registered: { bindings?: unknown[]; commands?: unknown[] }) => {
          layer = registered;
          return unregisterKeymap;
        }),
      },
      lifecycle: {
        onDispose: vi.fn((callback: () => void) => {
          disposeCallbacks.push(callback);
        }),
        signal: new AbortController().signal,
      },
      slots: {
        register: vi.fn((options: unknown) => {
          slotRegistration = options;
          return () => {};
        }),
      },
      event: { on: vi.fn(() => eventCleanup) },
      attention: { notify: vi.fn(async () => {}) },
      tuiConfig: {},
    };

    try {
      await mod.default.tui(api as never, undefined as never, undefined as never);

      expect(api.slots.register).toHaveBeenCalledTimes(1);
      expect(slotRegistration).toMatchObject({
        slots: { sidebar_content: expect.any(Function) },
      });
      expect(layer?.bindings).toHaveLength(mod.LOGS_KEY_BINDINGS.length);
      expect(layer?.commands).toHaveLength(mod.LOGS_COMMANDS.length);

      // Execute one registered command through its real handler targets.
      const calls: string[] = [];
      const targets = {
        toggle() { calls.push("toggle"); },
        pause() { calls.push("pause"); },
        level(direction: number) { calls.push(`level:${direction}`); },
        channel() { calls.push("channel"); },
        follow() { calls.push("follow"); },
      };
      const keymap = {
        registerLayer(registered: {
          commands?: Array<{ name: string; run: () => void }>;
        }) {
          const command = registered.commands?.find((entry) => entry.name === "rolebox.logs.pause");
          command?.run();
          return () => {};
        },
      };
      mod.registerLogsKeymap(keymap as never, () => {}, targets);
      expect(calls).toEqual(["pause"]);
    } finally {
      for (const callback of disposeCallbacks) callback();
    }
    expect(unregisterKeymap).toHaveBeenCalledTimes(1);
    expect(eventCleanup).toHaveBeenCalledTimes(2);
  });
});

describe("TUI module boundaries and runtime behavior", () => {
  it("keeps logic.ts free of UI-framework imports (AST scan ignores comments)", async () => {
    const { readFileSync } = await import("node:fs");
    const source = readFileSync(join(import.meta.dirname, "../../src/tui/logic.ts"), "utf-8");
    const forbidden = importSpecifiers(source, "logic.ts").filter(
      (specifier) => specifier === "solid-js" || specifier.startsWith("solid-js/") ||
        specifier.startsWith("@opentui/") || specifier === "react" || specifier.startsWith("react/"),
    );
    expect(forbidden).toEqual([]);

    // A comment that looks like an import does not affect the architecture scan.
    expect(importSpecifiers('// import x from "solid-js"\nconst y = 1;', "synthetic.ts")).toEqual([]);
  });

  it("executes real pure logic and panel-hub behavior", () => {
    expect(tuiLogic.nextView("activity")).toBe("logs");
    expect(tuiLogic.nextView("logs")).toBe("activity");

    const hub = createTuiPanelHub();
    const calls: string[] = [];
    const actions: SidebarPanelActions = {
      refresh() { calls.push("refresh"); },
      toggleLogs() { calls.push("toggle"); },
      pauseLogs() { calls.push("pause"); },
      levelLogs(direction) { calls.push(`level:${direction}`); },
      channelLogs() { calls.push("channel"); },
      followLogs() { calls.push("follow"); },
    };
    const unregister = hub.register(actions);
    hub.refresh();
    hub.levelLogs(-1);
    unregister();
    hub.refresh();
    hub.dispose();
    expect(calls).toEqual(["refresh", "level:-1"]);
  });
});
