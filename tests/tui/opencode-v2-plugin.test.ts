import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { RGBA } from "@opentui/core";

import { resolveProjectRoot } from "../../src/utils/project-root.ts";

const captured = vi.hoisted(() => ({
  rendererCalls: [] as Array<{ workspaceDir: string; hub: unknown }>,
  slotContexts: [] as unknown[],
  slotProps: [] as unknown[],
}));

vi.mock("../../src/tui/state.tsx", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/tui/state.tsx")>();
  return {
    ...actual,
    createSidebarRenderer: (workspaceDir: string, hub: unknown) => {
      captured.rendererCalls.push({ workspaceDir, hub });
      return (
        ctx: unknown,
        props: { readonly session_id?: string },
      ) => {
        captured.slotContexts.push(ctx);
        captured.slotProps.push(props);
        // The real renderer needs an OpenTUI renderer context; this stub keeps
        // the adapter contract testable while the TUI components keep their
        // own headless render tests.
        return { rendered: props.session_id };
      };
    },
  };
});

const mod = await import("../../src/tui/index.tsx");

interface FakeLayerCommand {
  readonly id?: string;
  readonly title?: string;
  readonly group?: string;
  readonly bind?: string;
  readonly run: () => unknown;
}

interface FakeLayer {
  readonly enabled?: () => boolean;
  readonly commands?: readonly FakeLayerCommand[];
}

interface FakeSlotClaim {
  readonly append: string;
  readonly render: (input: { readonly sessionID: string }) => unknown;
}

interface FakeContextOptions {
  directory?: string;
  location?: { directory?: string } | undefined;
  dataLocationDirectory?: string;
  dataLocationThrows?: boolean;
  theme?: unknown;
  keymapThrows?: boolean;
  dataOnThrows?: boolean;
  slotThrows?: boolean;
}

function makeContext(options: FakeContextOptions = {}) {
  const slotDisposer = vi.fn();
  const slotClaims: FakeSlotClaim[] = [];
  const layers: FakeLayer[] = [];
  const dataHandlers = new Map<string, (event: unknown) => void>();
  const dataOnTypes: string[] = [];
  const unsubscribes: Array<ReturnType<typeof vi.fn>> = [];
  const notify = vi.fn(async () => ({ ok: true, notification: true, sound: true }));
  const dataOn = vi.fn((type: string, handler: (event: unknown) => void) => {
    dataOnTypes.push(type);
    if (options.dataOnThrows) throw new Error("data.on unavailable");
    dataHandlers.set(type, handler);
    const unsubscribe = vi.fn();
    unsubscribes.push(unsubscribe);
    return unsubscribe;
  });
  const dataLocation = options.dataLocationThrows
    ? {
        default() {
          throw new Error("default location unavailable");
        },
      }
    : options.dataLocationDirectory !== undefined
      ? { default: () => ({ directory: options.dataLocationDirectory }) }
      : undefined;
  const ctx = {
    location: "location" in options ? options.location : { directory: options.directory ?? "" },
    data: { on: dataOn, location: dataLocation },
    theme: options.theme,
    ui: {
      slot: vi.fn((claim: FakeSlotClaim) => {
        if (options.slotThrows) throw new Error("ui.slot unavailable");
        slotClaims.push(claim);
        return slotDisposer;
      }),
    },
    keymap: {
      layer: vi.fn((factory: () => FakeLayer) => {
        if (options.keymapThrows) throw new Error("keymap.layer unavailable");
        layers.push(factory());
      }),
    },
    attention: { notify },
  };
  return {
    ctx,
    slotDisposer,
    slotClaims,
    layers,
    dataOn,
    dataOnTypes,
    dataHandlers,
    unsubscribes,
    notify,
  };
}

async function setup(context: unknown): Promise<() => Promise<void> | void> {
  const cleanup = await mod.default.setup(context as never);
  expect(typeof cleanup).toBe("function");
  return cleanup as () => Promise<void> | void;
}

function rgba(r: number, g: number, b: number): RGBA {
  return RGBA.fromValues(r / 255, g / 255, b / 255, 1);
}

const palette = {
  text: rgba(230, 230, 240),
  textMuted: rgba(140, 140, 160),
  selection: rgba(60, 80, 120),
  primary: rgba(255, 120, 200),
  secondary: rgba(180, 180, 200),
  error: rgba(255, 80, 80),
  warning: rgba(255, 200, 80),
  success: rgba(80, 200, 120),
  info: rgba(80, 160, 255),
  border: rgba(90, 90, 110),
  background: rgba(16, 16, 24),
  backgroundPanel: rgba(24, 24, 32),
  backgroundElement: rgba(32, 32, 42),
  backgroundMenu: rgba(40, 40, 52),
};

function makeV2Theme() {
  return {
    text: {
      base: palette.text,
      muted: palette.textMuted,
      selection: palette.selection,
      action: {
        primary: { base: palette.primary },
        secondary: { base: palette.secondary },
      },
      feedback: {
        error: { base: palette.error },
        warning: { base: palette.warning },
        success: { base: palette.success },
        info: { base: palette.info },
      },
    },
    background: {
      base: palette.background,
      raised: {
        base: palette.backgroundPanel,
        high: palette.backgroundElement,
        max: palette.backgroundMenu,
      },
    },
    border: { base: palette.border },
  };
}

function expectSameColor(actual: unknown, expected: RGBA): void {
  expect(actual).toBeInstanceOf(RGBA);
  const color = actual as RGBA;
  expect(color.r).toBeCloseTo(expected.r, 5);
  expect(color.g).toBeCloseTo(expected.g, 5);
  expect(color.b).toBeCloseTo(expected.b, 5);
  expect(color.a).toBeCloseTo(expected.a, 5);
}

function mappedTheme(): Record<string, unknown> {
  const context = captured.slotContexts[0] as {
    theme: { current: Record<string, unknown> };
  };
  return context.theme.current;
}

function bridgeOfHub(hub: unknown) {
  return (hub as {
    eventBridge(): {
      buffer: { drain(): Array<Record<string, unknown>> };
    } | null;
  }).eventBridge();
}

let workspaceDir: string | undefined;
let originalLogDir: string | undefined;

beforeEach(() => {
  vi.useFakeTimers();
  captured.rendererCalls.length = 0;
  captured.slotContexts.length = 0;
  captured.slotProps.length = 0;
  originalLogDir = process.env.ROLEBOX_LOG_DIR;
  workspaceDir = mkdtempSync(join(tmpdir(), "rolebox-tui-v2-"));
  // Keep the renderer's log watcher away from the repository's own log dir.
  process.env.ROLEBOX_LOG_DIR = join(workspaceDir, ".rolebox", "logs");
});

afterEach(() => {
  vi.useRealTimers();
  if (originalLogDir === undefined) delete process.env.ROLEBOX_LOG_DIR;
  else process.env.ROLEBOX_LOG_DIR = originalLogDir;
  if (workspaceDir !== undefined) rmSync(workspaceDir, { recursive: true, force: true });
  workspaceDir = undefined;
});

describe("OpenCode v2 TUI plugin adapter", () => {
  it("exports only the v2 { id, setup } module", () => {
    expect(mod.default.id).toBe("rolebox-tui");
    expect(typeof mod.default.setup).toBe("function");
    expect("tui" in mod.default).toBe(false);
    expect("server" in mod.default).toBe(false);
  });

  it("maps the v2 workspace, theme, slot and keymap layer, then cleans up", async () => {
    const projectDir = workspaceDir!;
    mkdirSync(join(projectDir, ".rolebox", "state"), { recursive: true });
    const nestedDir = join(projectDir, "packages", "app");
    mkdirSync(nestedDir, { recursive: true });
    const host = makeContext({ location: { directory: nestedDir }, theme: makeV2Theme() });
    const cleanup = await setup(host.ctx);

    // Workspace resolves through the shared project-root rule.
    expect(captured.rendererCalls).toHaveLength(1);
    expect(captured.rendererCalls[0]?.workspaceDir).toBe(resolveProjectRoot(nestedDir));
    expect(captured.rendererCalls[0]?.workspaceDir).toBe(resolveProjectRoot(projectDir));

    // v2 slot claim and the adapted render input.
    expect(host.slotClaims).toHaveLength(1);
    const claim = host.slotClaims[0]!;
    expect(claim.append).toBe("sidebar.content");
    expect("prepend" in claim).toBe(false);
    expect(typeof claim.render).toBe("function");
    expect(() => {
      claim.render({ sessionID: "ses_sidebar" });
    }).not.toThrow();
    expect(captured.slotProps[0]).toEqual({ session_id: "ses_sidebar" });

    // Nested v2 theme tokens map onto the renderer's flat palette.
    const colors = mappedTheme();
    for (const key of [
      "text",
      "textMuted",
      "primary",
      "secondary",
      "error",
      "warning",
      "success",
      "info",
      "borderSubtle",
      "background",
      "backgroundPanel",
      "backgroundElement",
      "backgroundMenu",
    ]) {
      expect(colors[key], key).toBeDefined();
    }
    expectSameColor(colors.text, palette.text);
    expectSameColor(colors.textMuted, palette.textMuted);
    expectSameColor(colors.primary, palette.primary);
    expectSameColor(colors.secondary, palette.secondary);
    expectSameColor(colors.error, palette.error);
    expectSameColor(colors.warning, palette.warning);
    expectSameColor(colors.success, palette.success);
    expectSameColor(colors.info, palette.info);
    expectSameColor(colors.borderSubtle, palette.border);
    expectSameColor(colors.background, palette.background);
    expectSameColor(colors.backgroundPanel, palette.backgroundPanel);
    expectSameColor(colors.backgroundElement, palette.backgroundElement);
    expectSameColor(colors.backgroundMenu, palette.backgroundMenu);

    // One v2 keymap layer carries the same six Logs bindings/commands.
    expect(host.layers).toHaveLength(1);
    const layer = host.layers[0]!;
    expect(layer.enabled).toBeTypeOf("function");
    expect(layer.enabled?.()).toBe(true);
    expect(layer.commands).toHaveLength(6);
    expect(layer.commands?.map((command) => [command.bind, command.id])).toEqual(
      mod.LOGS_KEY_BINDINGS,
    );
    for (const command of layer.commands ?? []) {
      expect(typeof command.run).toBe("function");
    }

    // Dispatch through the registered v2 layer commands: each command must
    // reach the mounted panel's hub action (toggle/pause/level/channel/follow),
    // and the follow command refreshes the panel through the same hub.
    const hub = captured.rendererCalls[0]!.hub;
    const actions = {
      refresh: vi.fn(),
      toggleLogs: vi.fn(),
      pauseLogs: vi.fn(),
      levelLogs: vi.fn(),
      channelLogs: vi.fn(),
      followLogs: vi.fn(),
    };
    (hub as { register(input: unknown): () => void }).register(actions);
    const commandById = new Map((layer.commands ?? []).map((command) => [command.id, command]));
    commandById.get("rolebox.logs.toggle")?.run();
    commandById.get("rolebox.logs.pause")?.run();
    commandById.get("rolebox.logs.level-stricter")?.run();
    commandById.get("rolebox.logs.level-looser")?.run();
    commandById.get("rolebox.logs.channel-next")?.run();
    commandById.get("rolebox.logs.follow")?.run();
    expect(actions.toggleLogs).toHaveBeenCalledTimes(1);
    expect(actions.pauseLogs).toHaveBeenCalledTimes(1);
    expect(actions.levelLogs).toHaveBeenNthCalledWith(1, 1);
    expect(actions.levelLogs).toHaveBeenNthCalledWith(2, -1);
    expect(actions.channelLogs).toHaveBeenCalledTimes(1);
    expect(actions.followLogs).toHaveBeenCalledTimes(1);
    expect(actions.refresh).toHaveBeenCalledTimes(1);

    // Cleanup runs the bridge's registered dispose (subscriptions), the slot
    // disposer, keymap disable and hub disposal, idempotently.
    expect(bridgeOfHub(hub)).not.toBeNull();
    await cleanup();
    expect(host.slotDisposer).toHaveBeenCalledTimes(1);
    expect(layer.enabled?.()).toBe(false);
    expect(host.unsubscribes).toHaveLength(2);
    for (const unsubscribe of host.unsubscribes) {
      expect(unsubscribe).toHaveBeenCalledTimes(1);
    }
    expect(bridgeOfHub(hub)).toBeNull();

    // A disabled layer command is a no-op after cleanup.
    commandById.get("rolebox.logs.toggle")?.run();
    expect(actions.toggleLogs).toHaveBeenCalledTimes(1);

    await cleanup();
    expect(host.slotDisposer).toHaveBeenCalledTimes(1);
    for (const unsubscribe of host.unsubscribes) {
      expect(unsubscribe).toHaveBeenCalledTimes(1);
    }
  });

  it("maps v2 session.status and session.execution.failed into the bridge shape", async () => {
    const host = makeContext({
      location: { directory: workspaceDir! },
      theme: makeV2Theme(),
    });
    const cleanup = await setup(host.ctx);

    expect(host.dataOnTypes).toEqual(["session.status", "session.execution.failed"]);
    expect(host.dataOnTypes).not.toContain("session.error");
    const statusHandler = host.dataHandlers.get("session.status");
    const failedHandler = host.dataHandlers.get("session.execution.failed");
    expect(typeof statusHandler).toBe("function");
    expect(typeof failedHandler).toBe("function");

    const bridge = bridgeOfHub(captured.rendererCalls[0]!.hub);
    expect(bridge).not.toBeNull();

    statusHandler?.({
      type: "session.status",
      data: { sessionID: "ses_status", status: { type: "busy" } },
    });
    failedHandler?.({
      type: "session.execution.failed",
      data: { sessionID: "ses_failed", error: { type: "provider_error", message: "boom" } },
    });
    const events = bridge!.buffer.drain();
    expect(events).toContainEqual(expect.objectContaining({
      type: "session_status",
      sessionId: "ses_status",
      opencodeStatus: "busy",
    }));
    expect(events).toContainEqual(expect.objectContaining({
      type: "session_error",
      sessionId: "ses_failed",
      errorMessage: "provider_error",
    }));

    // Malformed envelopes are ignored without throwing into the host.
    expect(() => statusHandler?.({ type: "session.status", data: null })).not.toThrow();
    expect(() => failedHandler?.({ data: { sessionID: "ses_bad", error: "not-an-object" } })).not.toThrow();
    expect(bridge!.buffer.drain()).toEqual([]);

    await cleanup();
  });

  it("keeps every renderer color defined when v2 theme tokens are missing", async () => {
    const host = makeContext({
      location: { directory: workspaceDir! },
      theme: { text: { base: palette.text, muted: palette.textMuted } },
    });
    const cleanup = await setup(host.ctx);
    const claim = host.slotClaims[0]!;
    expect(() => {
      claim.render({ sessionID: "ses_minimal" });
    }).not.toThrow();
    const colors = mappedTheme();
    for (const key of [
      "text",
      "textMuted",
      "primary",
      "secondary",
      "error",
      "warning",
      "success",
      "info",
      "borderSubtle",
      "background",
      "backgroundPanel",
      "backgroundElement",
      "backgroundMenu",
    ]) {
      expect(colors[key], key).toBeDefined();
    }
    expectSameColor(colors.text, palette.text);
    expectSameColor(colors.textMuted, palette.textMuted);
    expectSameColor(colors.primary, palette.text);
    expectSameColor(colors.secondary, palette.textMuted);
    expectSameColor(colors.error, palette.text);
    expectSameColor(colors.warning, palette.text);
    expectSameColor(colors.success, palette.text);
    expectSameColor(colors.info, palette.text);
    expectSameColor(colors.borderSubtle, palette.textMuted);
    await cleanup();
  });

  it("parses color-string theme tokens into global RGBA values", async () => {
    const host = makeContext({
      location: { directory: workspaceDir! },
      theme: {
        text: {
          base: "#e6e6f0",
          muted: "#8c8ca0",
          feedback: { error: { base: "#ff5050" } },
        },
      },
    });
    const cleanup = await setup(host.ctx);
    const claim = host.slotClaims[0]!;
    expect(() => {
      claim.render({ sessionID: "ses_hex" });
    }).not.toThrow();
    const colors = mappedTheme();
    expectSameColor(colors.error, rgba(255, 80, 80));
    expectSameColor(colors.text, rgba(230, 230, 240));
    await cleanup();
  });

  it("falls back to data.location.default and then process.cwd for the workspace", async () => {
    const dataHost = makeContext({
      location: undefined,
      dataLocationDirectory: workspaceDir!,
      theme: makeV2Theme(),
    });
    const cleanupData = await setup(dataHost.ctx);
    expect(captured.rendererCalls.at(-1)?.workspaceDir).toBe(resolveProjectRoot(workspaceDir!));
    await cleanupData();

    const cwdHost = makeContext({
      location: undefined,
      dataLocationThrows: true,
      theme: makeV2Theme(),
    });
    const cleanupCwd = await setup(cwdHost.ctx);
    expect(captured.rendererCalls.at(-1)?.workspaceDir).toBe(resolveProjectRoot(process.cwd()));
    await cleanupCwd();
  });

  it("passes v2 attention.notify through with tuiConfig defaults enabled", async () => {
    const host = makeContext({
      location: { directory: workspaceDir! },
      theme: makeV2Theme(),
    });
    const cleanup = await setup(host.ctx);
    const stateDir = join(workspaceDir!, ".rolebox", "state");
    mkdirSync(stateDir, { recursive: true });
    const dispatchPath = join(stateDir, "dispatch-attention.json");
    writeFileSync(dispatchPath, JSON.stringify({
      tasks: [{
        id: "task-attention",
        status: "running",
        agent: "reviewer",
        startedAt: new Date(0).toISOString(),
        sessionId: "ses_attention",
      }],
    }));
    await vi.advanceTimersByTimeAsync(250);
    writeFileSync(dispatchPath, JSON.stringify({
      tasks: [{
        id: "task-attention",
        status: "error",
        agent: "reviewer",
        startedAt: new Date(0).toISOString(),
        completedAt: new Date(1_000).toISOString(),
        error: "boom",
        sessionId: "ses_attention",
      }],
    }));
    await vi.advanceTimersByTimeAsync(250);
    expect(host.notify).toHaveBeenCalledWith({
      title: "Task error: reviewer",
      message: "boom",
      notification: { when: "always" },
      sound: { name: "error" },
    });
    await cleanup();
  });

  it("mounts the panel when keymap registration or event subscription throws", async () => {
    const keymapHost = makeContext({
      location: { directory: workspaceDir! },
      theme: makeV2Theme(),
      keymapThrows: true,
    });
    const cleanupKeymap = await setup(keymapHost.ctx);
    expect(keymapHost.slotClaims).toHaveLength(1);
    expect(keymapHost.layers).toHaveLength(0);
    await cleanupKeymap();
    expect(keymapHost.slotDisposer).toHaveBeenCalledTimes(1);

    const dataHost = makeContext({
      location: { directory: workspaceDir! },
      theme: makeV2Theme(),
      dataOnThrows: true,
    });
    const cleanupData = await setup(dataHost.ctx);
    expect(dataHost.slotClaims).toHaveLength(1);
    await cleanupData();
    expect(dataHost.slotDisposer).toHaveBeenCalledTimes(1);
  });

  it("contains a throwing sidebar slot claim and still returns an idempotent cleanup", async () => {
    const host = makeContext({
      location: { directory: workspaceDir! },
      theme: makeV2Theme(),
      slotThrows: true,
    });
    const cleanup = await setup(host.ctx);

    expect(host.slotClaims).toHaveLength(0);
    expect(captured.rendererCalls).toHaveLength(1);
    expect(host.layers).toHaveLength(1);
    const layer = host.layers[0]!;
    expect(layer.enabled?.()).toBe(true);
    const hub = captured.rendererCalls[0]!.hub;
    expect(bridgeOfHub(hub)).not.toBeNull();

    await cleanup();
    expect(layer.enabled?.()).toBe(false);
    expect(bridgeOfHub(hub)).toBeNull();
    expect(host.unsubscribes).toHaveLength(2);
    for (const unsubscribe of host.unsubscribes) {
      expect(unsubscribe).toHaveBeenCalledTimes(1);
    }

    await cleanup();
    expect(host.unsubscribes).toHaveLength(2);
    for (const unsubscribe of host.unsubscribes) {
      expect(unsubscribe).toHaveBeenCalledTimes(1);
    }
  });
});
