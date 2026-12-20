/**
 * rolebox — TUI sidebar plugin (activity + logs)
 *
 * OpenCode v2 TUI plugin module. The default export is `{ id, setup }`:
 * `setup(context)` validates against the OpenCode v2 TUI contract and registers
 * the sidebar renderer, Logs keymap layer and event bridge adapted to that
 * contract: `append: "sidebar.content"` slot, nested theme tokens,
 * `context.keymap.layer`, `context.data.on` and a returned `Cleanup`.
 *
 * No runtime import of `@opencode/plugin` is added: the v2 contract is
 * described structurally in this file so the emitted public declaration stays
 * independent of the host plugin package.
 *
 * Cross-process state bridge: reads on-disk state (.rolebox/state/*.json,
 * role.yaml directories) via the synchronous `readMonitorSnapshot()` reader.
 *
 * Registers into the built-in sidebar host slot. The panel
 * auto-refreshes every 1s and shows one of TWO views:
 *
 *   - ACTIVITY (default) — which role has a function active (role | function
 *     turn N), which agents have been dispatched (• running, · queued, ✗ error),
 *     graph execution progress and loop round progress.
 *   - LOGS — a live tail of the platform's own log files, driven by the same
 *     1s refresh through `readLogView`'s cursor (src/log/view.ts): pausable,
 *     level-filtered, channel-filtered, with a bounded buffer whose dropped
 *     count is reported.
 *
 * No section headers for absent things. No abstract counts. Just the current
 * activity, agent-centric, triage-sorted. When idle, the panel collapses to the
 * pulse.
 *
 * Visual vocabulary adapted from the CLI dashboard (monitor.ts).
 *
 * ── Key bindings ───────────────────────────────────────────────────────────
 *
 * The Logs controls are registered as ONE keymap layer, so a host that
 * unmounts the plugin (or a later plugin that outranks this one)
 * removes them cleanly.
 * The layer claims the Logs keys and NOTHING else — `ctrl+l` (view toggle),
 * `ctrl+p` (pause), `ctrl+up` / `ctrl+down` (level), `ctrl+n` (channel),
 * `ctrl+g` (follow) — so the host's own navigation and bare-key bindings stay
 * exactly as they are: this plugin registers no other key layer, and every Logs
 * key is inert in the Activity view. `logic.ts` owns their spelling, and the
 * pane's own copy names the same constants.
 */

/** @jsxImportSource @opentui/solid */
import { RGBA } from "@opentui/core";
import { createSidebarRenderer } from "./state";
import { createTuiPanelHub, type TuiPanelHub } from "./controller.ts";
import { createEventBridge, type TuiEventBridgeApi } from "./events";
import { createLogger } from "../log/index.ts";
import { resolveProjectRoot } from "../utils/project-root.ts";
import {
  LOGS_CHANNEL_KEY,
  LOGS_FOLLOW_KEY,
  LOGS_LEVEL_LOOSER_KEY,
  LOGS_LEVEL_STRICTER_KEY,
  LOGS_PAUSE_KEY,
  LOGS_TOGGLE_KEY,
} from "./logic";

// ── Logs key bindings ───────────────────────────────────────────────────

/** The key that opens the Logs tab and returns to Activity. */
export const LOGS_TOGGLE_BINDING = LOGS_TOGGLE_KEY;

/**
 * Every Logs control, as `key → command`.
 *
 * Built from the constants in `logic.ts` — the same ones the pane's own copy
 * names — so the key a reader is told to press cannot drift from the key this
 * layer registers. Exported so the binding surface is a value a test can read
 * rather than a sequence of literals buried in a registration call: the set of
 * keys the plugin claims is part of its contract with the host.
 *
 * ONLY THESE KEYS ARE CLAIMED. Every other bare key belongs to the host; the
 * removed metrics/filter/help overlays registered nothing else, so this layer
 * cannot shadow a host action outside the Logs controls.
 */
export const LOGS_KEY_BINDINGS: ReadonlyArray<readonly [string, string]> = [
  [LOGS_TOGGLE_KEY, "rolebox.logs.toggle"],
  [LOGS_PAUSE_KEY, "rolebox.logs.pause"],
  [LOGS_LEVEL_STRICTER_KEY, "rolebox.logs.level-stricter"],
  [LOGS_LEVEL_LOOSER_KEY, "rolebox.logs.level-looser"],
  [LOGS_CHANNEL_KEY, "rolebox.logs.channel-next"],
  [LOGS_FOLLOW_KEY, "rolebox.logs.follow"],
];

/** The commands the bindings above dispatch, in the order they are declared. */
export const LOGS_COMMANDS: readonly string[] = LOGS_KEY_BINDINGS.map(([, command]) => command);

export interface LogsKeymapTargets {
  toggle(): void;
  pause(): void;
  level(direction: number): void;
  channel(): void;
  follow(): void;
}

const NOOP_TARGETS: LogsKeymapTargets = {
  toggle() {},
  pause() {},
  level() {},
  channel() {},
  follow() {},
};

function targetsOf(hub: TuiPanelHub): LogsKeymapTargets {
  return {
    toggle: () => hub.toggleLogs(),
    pause: () => hub.pauseLogs(),
    level: direction => hub.levelLogs(direction),
    channel: () => hub.channelLogs(),
    follow: () => hub.followLogs(),
  };
}

/** The command handlers dispatched by the v2 keymap layer. */
function logsKeymapHandlers(
  onRefresh: () => void,
  targets: LogsKeymapTargets,
): Readonly<Record<string, () => void>> {
  return {
    "rolebox.logs.toggle": () => targets.toggle(),
    "rolebox.logs.pause": () => targets.pause(),
    "rolebox.logs.level-stricter": () => targets.level(1),
    "rolebox.logs.level-looser": () => targets.level(-1),
    "rolebox.logs.channel-next": () => targets.channel(),
    "rolebox.logs.follow": () => {
      targets.follow();
      // A follow is a request to see the newest records NOW rather than at the
      // next tick, so it refreshes through the same path the refresh key uses
      // (the pane's poll rides the panel's own cycle).
      onRefresh();
    },
  };
}

// ── TUI Plugin (OpenCode v2 contract) ───────────────────────────────────

/**
 * Minimal structural view of the OpenCode v2 TUI plugin contract.
 *
 * These types are intentionally local (no import from `@opencode/plugin`), so
 * the emitted `dist/tui.d.ts` does not depend on the host plugin package.
 */
type RoleboxTuiCleanup = () => Promise<void> | void;

interface RoleboxTuiTheme {
  readonly text?: {
    readonly base?: unknown;
    readonly muted?: unknown;
    readonly selection?: unknown;
    readonly action?: {
      readonly primary?: { readonly base?: unknown };
      readonly secondary?: { readonly base?: unknown };
    };
    readonly feedback?: {
      readonly error?: { readonly base?: unknown };
      readonly warning?: { readonly base?: unknown };
      readonly success?: { readonly base?: unknown };
      readonly info?: { readonly base?: unknown };
    };
  };
  readonly background?: {
    readonly base?: unknown;
    readonly raised?: {
      readonly base?: unknown;
      readonly high?: unknown;
      readonly max?: unknown;
    };
  };
  readonly border?: { readonly base?: unknown };
}

interface RoleboxTuiContext {
  readonly location?: { readonly directory?: string };
  readonly data: {
    on(
      type: string,
      // The host event map is a large generated union; the adapter narrows
      // envelopes structurally at runtime.
      handler: (event: any) => void,
    ): (() => void) | void;
    readonly location?: {
      readonly default?: () => { readonly directory?: string } | undefined;
    };
  };
  readonly theme?: RoleboxTuiTheme;
  readonly ui: {
    slot(claim: {
      readonly append: "sidebar.content";
      // A host slot render answers the host's JSX element type.
      readonly render: (input: { readonly sessionID: string }) => any;
    }): (() => void) | void;
  };
  readonly keymap: {
    layer(factory: () => RoleboxTuiKeymapLayer): void;
  };
  readonly attention?: {
    notify?(options: any): any;
  };
}

interface RoleboxTuiKeymapCommand {
  readonly id: string;
  readonly title?: string;
  readonly group?: string;
  readonly bind: string;
  readonly run: () => void | Promise<void>;
}

interface RoleboxTuiKeymapLayer {
  readonly enabled?: () => boolean;
  readonly commands: readonly RoleboxTuiKeymapCommand[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/** Read a nested v2 theme token defensively; any missing hop is `undefined`. */
function readV2ThemeToken(root: unknown, path: readonly string[]): unknown {
  let current = root;
  for (const key of path) {
    if (!isRecord(current)) return undefined;
    current = current[key];
  }
  return current;
}

/**
 * Normalize one v2 theme/fallback token to an RGBA instance.
 *
 * The v2 host resolves theme tokens to colors; depending on the theme source
 * they can already be OpenTUI `RGBA` objects (passed through untouched, even
 * across package copies) or color strings (parsed through `@opentui/core`).
 * Anything unrecognized answers `undefined` so the caller can fall back.
 */
function toRgba(value: unknown): RGBA | undefined {
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed.length === 0) return undefined;
    if (trimmed.toLowerCase() === "transparent") return RGBA.fromValues(0, 0, 0, 0);
    const hex = trimmed.startsWith("#") ? trimmed.slice(1) : trimmed;
    if (!/^(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/.test(hex)) {
      return undefined;
    }
    try {
      return RGBA.fromHex(trimmed);
    } catch {
      return undefined;
    }
  }
  if (!isRecord(value)) return undefined;
  const r = value["r"];
  const g = value["g"];
  const b = value["b"];
  if (
    typeof r !== "number" || !Number.isFinite(r) ||
    typeof g !== "number" || !Number.isFinite(g) ||
    typeof b !== "number" || !Number.isFinite(b)
  ) {
    return undefined;
  }
  // A real OpenTUI RGBA carries its packed channels in `buffer`; the renderer
  // reads that buffer directly, so pass it through instead of rebuilding it.
  if (ArrayBuffer.isView(value["buffer"])) return value as unknown as RGBA;
  const aValue = value["a"];
  const a = typeof aValue === "number" && Number.isFinite(aValue) ? aValue : 1;
  if (Math.max(r, g, b) > 1) {
    return RGBA.fromInts(r, g, b, a <= 1 ? Math.round(a * 255) : a);
  }
  return RGBA.fromValues(r, g, b, a > 1 ? a / 255 : a);
}

/**
 * Map the v2 nested `ResolvedTheme` tokens onto the flat palette the existing
 * sidebar renderer reads. Missing tokens fall back through `text.base` /
 * `text.muted` (or a neutral literal) so no rendered color is ever undefined.
 */
function mapV2ThemeColors(theme: unknown): Record<string, RGBA> {
  const token = (...path: string[]): unknown => readV2ThemeToken(theme, path);
  const fallbackText = RGBA.fromValues(220 / 255, 220 / 255, 230 / 255, 1);
  const fallbackBackground = RGBA.fromValues(0, 0, 0, 1);
  const text = toRgba(token("text", "base")) ?? fallbackText;
  const textMuted = toRgba(token("text", "muted")) ?? text;
  const selectedListItemText = toRgba(token("text", "selection")) ?? text;
  const primary = toRgba(token("text", "action", "primary", "base")) ?? text;
  const secondary = toRgba(token("text", "action", "secondary", "base")) ?? textMuted;
  const error = toRgba(token("text", "feedback", "error", "base")) ?? text;
  const warning = toRgba(token("text", "feedback", "warning", "base")) ?? text;
  const success = toRgba(token("text", "feedback", "success", "base")) ?? text;
  const info = toRgba(token("text", "feedback", "info", "base")) ?? text;
  const border = toRgba(token("border", "base")) ?? textMuted;
  const background = toRgba(token("background", "base")) ?? fallbackBackground;
  const raisedBase = toRgba(token("background", "raised", "base")) ?? background;
  const raisedHigh = toRgba(token("background", "raised", "high")) ?? raisedBase;
  const raisedMax = toRgba(token("background", "raised", "max")) ?? raisedHigh;
  return {
    text,
    textMuted,
    selectedListItemText,
    primary,
    secondary,
    accent: primary,
    error,
    warning,
    success,
    info,
    border,
    borderActive: primary,
    borderSubtle: border,
    background,
    backgroundPanel: raisedBase,
    backgroundElement: raisedHigh,
    backgroundMenu: raisedMax,
  };
}

/** Resolve the v2 workspace directory, then apply the shared project-root rule. */
function resolveV2WorkspaceDirectory(context: RoleboxTuiContext): string {
  const direct = context.location?.directory;
  if (typeof direct === "string" && direct.length > 0) return direct;
  try {
    const fallback = context.data?.location?.default?.()?.directory;
    if (typeof fallback === "string" && fallback.length > 0) return fallback;
  } catch {
    // A host with no readable default location falls through to process.cwd().
  }
  return process.cwd();
}

/** AbortController-backed lifecycle shim for `createEventBridge`. */
function createV2LifecycleShim(): {
  readonly signal: AbortSignal;
  onDispose(fn: () => void): () => void;
  dispose(): void;
} {
  const controller = new AbortController();
  const callbacks = new Set<() => void>();
  let disposed = false;
  return {
    signal: controller.signal,
    onDispose(fn) {
      if (disposed) {
        try {
          fn();
        } catch {
          // A late dispose callback has no further cleanup owner.
        }
        return () => {};
      }
      callbacks.add(fn);
      return () => {
        callbacks.delete(fn);
      };
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      for (const fn of [...callbacks]) {
        callbacks.delete(fn);
        try {
          fn();
        } catch {
          // Keep disposing the remaining lifecycle callbacks.
        }
      }
      if (!controller.signal.aborted) controller.abort();
    },
  };
}

const log = createLogger("tui");

function describeError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Subscribe to one host event type and adapt the v2 envelope to the bridge shape. */
function subscribeV2Event(
  context: RoleboxTuiContext,
  type: string,
  hostType: string,
  map: (data: Record<string, unknown>) => Record<string, unknown> | undefined,
  handler: (event: unknown) => void,
): () => void {
  try {
    if (typeof context.data?.on !== "function") return () => {};
    const unsubscribe = context.data.on(hostType, (raw: unknown) => {
      if (!isRecord(raw) || !isRecord(raw["data"])) return;
      const properties = map(raw["data"]);
      if (properties === undefined) return;
      handler({ type, properties });
    });
    return typeof unsubscribe === "function" ? unsubscribe : () => {};
  } catch {
    return () => {};
  }
}

/**
 * Adapt the event bus the bridge uses (`api.event.on`) to the v2 TUI data API.
 *
 * v2 events put their payload in `.data` and name the failure carrier
 * `session.execution.failed`; the bridge reads canonical event `.properties` and
 * `session.error`, so the adapter restores that canonical shape (defensively skipping
 * malformed envelopes) and ignores types the panel does not subscribe to.
 */
function v2EventOn(
  context: RoleboxTuiContext,
  type: string,
  handler: (event: unknown) => void,
): () => void {
  if (type === "session.status") {
    return subscribeV2Event(context, "session.status", "session.status", (data) => {
      if (!isRecord(data["status"])) return undefined;
      return { sessionID: data["sessionID"], status: data["status"] };
    }, handler);
  }
  if (type === "session.error") {
    return subscribeV2Event(context, "session.error", "session.execution.failed", (data) => {
      const error = data["error"];
      if (error !== undefined && !isRecord(error)) return undefined;
      return { sessionID: data["sessionID"], error };
    }, handler);
  }
  return () => {};
}

/**
 * Register the Logs key controls through the v2 keymap layer API. The host
 * owns layer removal on plugin deactivation; this cleanup flips the layer's
 * `enabled` flag so a stale layer stops dispatching immediately. Keymap
 * trouble is contained: the sidebar panel still mounts without its shortcuts.
 */
export function registerLogsKeymap(
  keymap: RoleboxTuiContext["keymap"] | undefined,
  onRefresh: () => void = () => {},
  targets: LogsKeymapTargets = NOOP_TARGETS,
): () => void {
  let active = true;
  if (typeof keymap?.layer !== "function") {
    active = false;
    log.warn("rolebox TUI keymap is unavailable — Logs shortcuts are disabled", {
      reason: "context.keymap.layer is not a function",
    });
    return () => {
      active = false;
    };
  }
  try {
    const handlers = logsKeymapHandlers(onRefresh, targets);
    keymap.layer(() => ({
      enabled: () => active,
      commands: LOGS_KEY_BINDINGS.map(([key, id]) => ({
        id,
        bind: key,
        run: () => {
          if (!active) return;
          handlers[id]?.();
        },
      })),
    }));
  } catch (err) {
    active = false;
    log.warn("rolebox TUI keymap layer failed to register — Logs shortcuts are disabled", {
      reason: describeError(err),
    });
  }
  return () => {
    active = false;
  };
}

/**
 * OpenCode v2 TUI plugin setup. Reuses the shared sidebar renderer, keymap
 * targets and event bridge through the structural v2 context; returns the cleanup that
 * disposes subscriptions/bridge, the slot, keymap activation and the hub.
 */
const roleboxTuiPlugin = (context: RoleboxTuiContext): RoleboxTuiCleanup => {
  const workspaceDir = resolveProjectRoot(resolveV2WorkspaceDirectory(context));
  const hub = createTuiPanelHub();
  const themeColors = mapV2ThemeColors(context.theme);
  const lifecycle = createV2LifecycleShim();
  const bridgeApi = {
    attention: context.attention,
    tuiConfig: {},
    event: {
      on: (type: string, handler: (event: unknown) => void) => v2EventOn(context, type, handler),
    },
    lifecycle: {
      signal: lifecycle.signal,
      onDispose: lifecycle.onDispose,
    },
  } as unknown as TuiEventBridgeApi;
  const eventBridge = createEventBridge(bridgeApi, workspaceDir);
  hub.setEventBridge(eventBridge);
  const disableKeymap = registerLogsKeymap(context.keymap, () => hub.refresh(), targetsOf(hub));
  const renderSidebar = createSidebarRenderer(workspaceDir, hub);
  const themeShim = { theme: { current: themeColors } };
  let disposeSlot: (() => void) | void;
  try {
    disposeSlot = context.ui.slot({
      append: "sidebar.content",
      render: (input) => renderSidebar(
        themeShim as unknown as Parameters<typeof renderSidebar>[0],
        { session_id: typeof input?.sessionID === "string" ? input.sessionID : "" },
      ),
    });
  } catch (err) {
    disposeSlot = undefined;
    log.warn("rolebox TUI sidebar slot claim failed — the panel is not mounted", {
      reason: describeError(err),
    });
  }
  let cleaned = false;
  return () => {
    if (cleaned) return;
    cleaned = true;
    try {
      lifecycle.dispose();
    } catch {
      // Keep running the remaining teardown steps.
    }
    if (typeof disposeSlot === "function") {
      try {
        disposeSlot();
      } catch {
        // Keep running the remaining teardown steps.
      }
    }
    try {
      disableKeymap();
    } catch {
      // Keep running the remaining teardown steps.
    }
    try {
      hub.dispose();
    } catch {
      // Hub disposal is idempotent and best-effort during shutdown.
    }
  };
};

interface RoleboxTuiModule {
  readonly id: string;
  readonly setup: (context: RoleboxTuiContext) => RoleboxTuiCleanup;
}

const tuiPluginModule: RoleboxTuiModule = {
  id: "rolebox-tui",
  setup: roleboxTuiPlugin,
};

export default tuiPluginModule;
