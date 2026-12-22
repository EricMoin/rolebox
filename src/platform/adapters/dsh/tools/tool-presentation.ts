/**
 * Native DSH presentation projections and the rolebox tool presentation table.
 *
 * dsh's optional presentation surface lets a tool declare how a call renders in
 * a UI without the client special-casing tool names (dsh
 * `packages/core/tools/src/presentation.ts`). Every projection here is PURE and
 * replay-safe — dsh may invoke a presenter during live streaming AND when
 * replaying a session log (`index.ts:265-279`), so each depends only on its
 * arguments and mutates nothing.
 *
 * Honesty rule: an optional member is emitted ONLY where rolebox has truthful
 * data. Absent members are dsh's own generic fallback (title = tool name, raw
 * args), which is strictly better than a fabricated placeholder.
 *
 * `timeoutMs` is deliberately absent from every entry: rolebox's canonical tool
 * contract carries no fixed, tool-wide deadline, and the tools' per-call timeout
 * arguments (e.g. `web_fetch.timeout`, `interactive_terminal.timeout_ms`) are
 * not a fixed cooperative budget — advertising one would abort legitimate long
 * calls. `isConcurrencySafe` is declared ONLY where the tool body provably reads
 * and mutates no parent-owned state.
 *
 * @module
 */

import type {
  DshPresentResult,
  DshToolCallView,
  DshToolResultView,
} from "./tool-types.ts";
import { extractAssetLoadMeta } from "./asset-load-observation.ts";

/** dsh requires lossless JSON even when a result has no display metadata. */
function displayMetaFromValue(
  value: unknown,
): { title?: string; metadata?: Record<string, unknown> } | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const v = value as { title?: unknown; metadata?: unknown };
  const out: { title?: string; metadata?: Record<string, unknown> } = {};
  if (typeof v.title === "string" && v.title.length > 0) out.title = v.title;
  if (
    v.metadata !== null &&
    typeof v.metadata === "object" &&
    !Array.isArray(v.metadata) &&
    Object.keys(v.metadata).length > 0
  ) {
    out.metadata = v.metadata as Record<string, unknown>;
  }
  return out.title !== undefined || out.metadata !== undefined ? out : null;
}

/** Pure narrowing of the durable presentation meta into a generic result card. */
function genericResultFromMeta(meta: unknown): DshToolResultView | undefined {
  if (meta === null || typeof meta !== "object" || Array.isArray(meta)) return undefined;
  const title = (meta as { title?: unknown }).title;
  return typeof title === "string" && title.length > 0 ? { card: "generic", title } : undefined;
}

/** Treat non-record projection inputs as empty args (pure and fail-safe). */
function argsRecord(args: unknown): Readonly<Record<string, unknown>> {
  return args !== null && typeof args === "object" && !Array.isArray(args)
    ? args as Record<string, unknown>
    : {};
}

/** Pure `presentCall` for a file read (`Read <path>` + follow-along location). */
function presentReadCall(args: unknown): DshToolCallView | undefined {
  const a = argsRecord(args);
  const filePath = typeof a.filePath === "string" ? a.filePath : undefined;
  if (filePath === undefined || filePath.length === 0) return undefined;
  const offset = typeof a.offset === "number" ? a.offset : undefined;
  const limit = typeof a.limit === "number" ? a.limit : undefined;
  const window =
    limit !== undefined && limit > 0
      ? ` (${offset ?? 1} - ${(offset ?? 1) + limit - 1})`
      : offset !== undefined
        ? ` (from line ${offset})`
        : "";
  return {
    card: "generic",
    title: `Read ${filePath}${window}`,
    kind: "read",
    locations: [{ path: filePath, line: offset ?? 1 }],
  };
}

/** Pure `presentCall` for a query-shaped search tool. */
function presentSearchCall(args: unknown): DshToolCallView | undefined {
  const query = argsRecord(args).query;
  if (typeof query !== "string" || query.length === 0) return undefined;
  return { card: "generic", title: query, kind: "search", rawInput: query };
}

/** Pure `presentCall` for a URL-shaped fetch/read tool. */
function presentFetchCall(args: unknown): DshToolCallView | undefined {
  const url = argsRecord(args).url;
  if (typeof url !== "string" || url.length === 0) return undefined;
  return { card: "generic", title: url, kind: "fetch", rawInput: url };
}

/** Pure `presentCall` for the interactive-terminal action tool. */
function presentTerminalCall(args: unknown): DshToolCallView | undefined {
  const a = argsRecord(args);
  const action = typeof a.action === "string" && a.action.length > 0 ? a.action : "call";
  const id = typeof a.id === "string" && a.id.length > 0 ? a.id : undefined;
  const command =
    typeof a.command === "string" && a.command.length > 0 ? a.command : undefined;
  const key = typeof a.reuse_key === "string" && a.reuse_key.length > 0 ? a.reuse_key : undefined;
  const title =
    action === "open" || action === "run"
      ? `Terminal: ${key ?? command ?? "$SHELL"}`
      : `Terminal ${action}${id !== undefined ? ` ${id}` : ""}`;
  const rawInput = action === "open" || action === "run" ? command ?? key : id;
  return rawInput !== undefined
    ? { card: "generic", title, kind: "execute", rawInput }
    : { card: "generic", title, kind: "execute" };
}

/**
 * Pure `presentCall` for the screenshot tool: a generic card titled with the
 * capture target — the explicit `path` when one is given (plus a follow-along
 * location on that file), otherwise the window id, otherwise the whole screen.
 */
function presentScreenshotCall(args: unknown): DshToolCallView {
  const a = argsRecord(args);
  if (typeof a.path === "string" && a.path.length > 0) {
    return { card: "generic", title: `Screenshot ${a.path}`, locations: [{ path: a.path }] };
  }
  if (typeof a.window_id === "number") {
    return { card: "generic", title: `Screenshot window ${a.window_id}` };
  }
  return { card: "generic", title: "Screenshot the screen" };
}

/**
 * Pure `presentCall` for `browse_open`: the URL the page will load when one is
 * given, otherwise the named page (or the browser itself) it opens.
 */
function presentBrowseOpenCall(args: unknown): DshToolCallView {
  const a = argsRecord(args);
  if (typeof a.url === "string" && a.url.length > 0) {
    return { card: "generic", title: a.url, kind: "fetch", rawInput: a.url };
  }
  if (typeof a.page === "string" && a.page.length > 0) {
    return { card: "generic", title: `Open page ${a.page}`, kind: "fetch" };
  }
  return { card: "generic", title: "Open the browser", kind: "fetch" };
}

/**
 * Pure `presentCall` for `browse_screenshot`: the file it will write when a
 * path is given (plus a follow-along location), otherwise the element, the page
 * or the viewport it captures.
 */
function presentBrowseScreenshotCall(args: unknown): DshToolCallView {
  const a = argsRecord(args);
  if (typeof a.path === "string" && a.path.length > 0) {
    return { card: "generic", title: `Screenshot ${a.path}`, locations: [{ path: a.path }] };
  }
  if (typeof a.selector === "string" && a.selector.length > 0) {
    return { card: "generic", title: `Screenshot ${a.selector}` };
  }
  if (typeof a.page === "string" && a.page.length > 0) {
    return { card: "generic", title: `Screenshot page ${a.page}` };
  }
  return { card: "generic", title: "Screenshot the page" };
}

/** One tool's optional native-presentation / execution-classifier surface. */
export interface DshToolPresentation {
  presentCall?(args: unknown): DshToolCallView | undefined;
  presentationMeta?(args: unknown, value: unknown): unknown;
  presentResult?(args: unknown, result: DshPresentResult): DshToolResultView | undefined;
  isConcurrencySafe?(args: unknown): boolean;
}

/**
 * The rolebox tools that render natively in the dsh client. Exported so tests
 * and the contract drift detector can assert the surface. Tools absent here
 * fall back to dsh's generic presentation — the honest fallback when rolebox
 * has no truthful view to declare.
 */
export const DSH_TOOL_PRESENTATION: Readonly<Record<string, DshToolPresentation>> = {
  memory_recall: { presentCall: presentSearchCall },
  memory_list: { presentCall: () => ({ card: "generic", title: "Browse memories", kind: "read" }) },
  memory_read: { presentCall: args => ({ card: "generic", title: `Read memory ${(args as { id?: string } | undefined)?.id ?? ""}`, kind: "read" }) },
  memory_write: { presentCall: args => ({ card: "generic", title: `Remember: ${(args as { title?: string } | undefined)?.title ?? ""}`, kind: "edit" }) },
  memory_update: { presentCall: args => ({ card: "generic", title: `Update memory ${(args as { id?: string } | undefined)?.id ?? ""}`, kind: "edit" }) },
  // File read: a `read` generic card (dsh analogue:
  // fs/tool-fs/src/read.ts `presentCall`). The body only reads the file and
  // formats it, so it may join a parallel group.
  hashline_read: { presentCall: presentReadCall, isConcurrencySafe: () => true },
  // Discovery tools: a `search` / `fetch` generic card derived from real args.
  web_search: { presentCall: presentSearchCall, isConcurrencySafe: () => true },
  web_read: { presentCall: presentFetchCall, isConcurrencySafe: () => true },
  asset_search: { presentCall: presentSearchCall, isConcurrencySafe: () => true },
  reference_search: { presentCall: presentSearchCall, isConcurrencySafe: () => true },
  // Asset loaders project ONLY the whitelisted structured load outcome
  // (`{ assetLoad: { kind, name, ok, error? } }`) into durable tool metadata;
  // the model-visible result text and the canonical result value are unchanged.
  load_reference: {
    presentCall: args => ({ card: "generic", title: `Load reference ${(args as { name?: string } | undefined)?.name ?? ""}`, kind: "read" }),
    presentationMeta: (_args, value) => extractAssetLoadMeta(value),
    isConcurrencySafe: () => true,
  },
  load_role_skill: {
    presentationMeta: (_args, value) => extractAssetLoadMeta(value),
    isConcurrencySafe: () => true,
  },
  // These two already attach their own display metadata (`title`/`metadata`) to
  // the canonical ToolResult, so their result projections mirror it faithfully
  // (dsh analogue: web/tool-web/src/fetch.ts). Their pending card is generic.
  web_fetch: {
    presentCall: presentFetchCall,
    presentationMeta: (_args, value) => displayMetaFromValue(value),
    presentResult: (_args, result) => genericResultFromMeta(result.meta),
    isConcurrencySafe: () => true,
  },
  interactive_terminal: {
    presentCall: presentTerminalCall,
    presentationMeta: (_args, value) => displayMetaFromValue(value),
    presentResult: (_args, result) => genericResultFromMeta(result.meta),
  },
  // Pure local reads over the resolved role set — no parent-owned state is
  // mutated, so overlap is safe even though they carry no custom card.
  asset_inspect: { isConcurrencySafe: () => true },
  asset_validate: { isConcurrencySafe: () => true },
  // Computer use (src/computer/tools.ts, merged only when the host sets
  // `computerUse: true`). `computer_screenshot` writes a PNG and returns it as
  // an image attachment, so its pending card names the target it will capture.
  // Read-only probes touch no rolebox-owned state, so they may join a parallel
  // group. Permission requests may open OS dialogs; input tools mutate shared
  // pointer, keyboard or window state. Those actions must not overlap.
  computer_screenshot: { presentCall: presentScreenshotCall },
  computer_windows: { isConcurrencySafe: () => true },
  computer_permissions: {
    isConcurrencySafe: args => args !== null && typeof args === "object" &&
      (!("request" in args) || args.request !== true),
  },
  computer_click: {},
  computer_move: {},
  computer_type: {},
  computer_key: {},
  computer_scroll: {},
  computer_drag: {},
  computer_focus: {},
  computer_displays: { isConcurrencySafe: () => true },
  computer_status: { isConcurrencySafe: () => true },
  computer_record: {},
  computer_virtual: {
    isConcurrencySafe: args => args !== null && typeof args === "object" &&
      ("action" in args && (args.action === "list" || args.action === "status")),
  },
  // Browse (src/browse/tools.ts, merged only when the host's browse gate
  // resolved on). One browser session is parent-owned state shared by every
  // page, so ONLY the read-only dependency/session probe may join a parallel
  // group: navigation, snapshotting, observation and interaction all touch the
  // same session and the same page's ref map. `browse_open` names the URL it
  // will load and `browse_screenshot` the file or element it will capture.
  browse_open: { presentCall: presentBrowseOpenCall },
  browse_screenshot: { presentCall: presentBrowseScreenshotCall },
  browse_status: { isConcurrencySafe: () => true },
  browse_record: {},
  browse_snapshot: {},
  browse_read: {},
  browse_click: {},
  browse_drag: {},
  browse_type: {},
  browse_press: {},
  browse_select: {},
  browse_hover: {},
  browse_scroll: {},
  browse_wait: {},
  browse_eval: {},
  browse_upload: {},
  browse_downloads: {},
  browse_dialog: {},
  browse_tabs: {},
  browse_history: {},
  browse_console: {},
  browse_network: {},
  browse_cookies: {},
  browse_close: {},
};
