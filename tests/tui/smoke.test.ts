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
  it("exports only the v2 { id, setup } module shape", () => {
    expect(mod.default).toBeDefined();
    expect(mod.default.id).toBe("rolebox-tui");
    expect(typeof mod.default.setup).toBe("function");
    expect("tui" in mod.default).toBe(false);
    expect("server" in mod.default).toBe(false);
  });

  it("registers its sidebar slot and one keymap layer, then cleans up", async () => {
    workspaceDir = mkdtempSync(join(tmpdir(), "rolebox-tui-smoke-"));
    mkdirSync(join(workspaceDir, ".rolebox", "state"), { recursive: true });

    const slotDisposer = vi.fn();
    let layer: { enabled?: () => boolean; commands?: Array<{ id: string; bind: string; run: () => void }> } | undefined;
    let slotClaim: { append?: string; render?: unknown } | undefined;
    const unsubscribes = [vi.fn(), vi.fn()];
    let unsubscribeIndex = 0;
    const api = {
      location: { directory: workspaceDir },
      keymap: {
        layer: vi.fn((factory: () => typeof layer) => {
          layer = factory();
        }),
      },
      ui: {
        slot: vi.fn((claim: { append?: string; render?: unknown }) => {
          slotClaim = claim;
          return slotDisposer;
        }),
      },
      data: {
        on: vi.fn(() => unsubscribes[unsubscribeIndex++] ?? vi.fn()),
      },
      theme: undefined,
      attention: { notify: vi.fn(async () => {}) },
    };

    let cleanup: (() => Promise<void> | void) | undefined;
    try {
      cleanup = await mod.default.setup(api as never);

      expect(api.ui.slot).toHaveBeenCalledTimes(1);
      expect(slotClaim?.append).toBe("sidebar.content");
      expect(typeof slotClaim?.render).toBe("function");
      expect(api.keymap.layer).toHaveBeenCalledTimes(1);
      expect(layer?.commands).toHaveLength(mod.LOGS_COMMANDS.length);
      expect(layer?.commands?.map((command) => [command.bind, command.id])).toEqual(mod.LOGS_KEY_BINDINGS);

      // Execute one registered v2 command through its real handler targets.
      const calls: string[] = [];
      const targets = {
        toggle() { calls.push("toggle"); },
        pause() { calls.push("pause"); },
        level(direction: number) { calls.push(`level:${direction}`); },
        channel() { calls.push("channel"); },
        follow() { calls.push("follow"); },
      };
      let registered: { enabled?: () => boolean; commands?: Array<{ id: string; run: () => void }> } | undefined;
      const keymap = {
        layer(factory: () => typeof registered) {
          registered = factory();
        },
      };
      const disable = mod.registerLogsKeymap(keymap as never, () => {}, targets);
      const command = registered?.commands?.find((entry) => entry.id === "rolebox.logs.pause");
      command?.run();
      disable();
      expect(calls).toEqual(["pause"]);
      expect(registered?.enabled?.()).toBe(false);
    } finally {
      await cleanup?.();
    }
    expect(slotDisposer).toHaveBeenCalledTimes(1);
    expect(layer?.enabled?.()).toBe(false);
    for (const unsubscribe of unsubscribes) expect(unsubscribe).toHaveBeenCalledTimes(1);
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
