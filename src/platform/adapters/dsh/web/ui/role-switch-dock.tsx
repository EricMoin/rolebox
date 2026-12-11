/**
 * RoleSwitchDock — the rolebox role-switch chip in the dsh composer tool row
 * (browser half).
 *
 * The component contributes to the `'conversation.input.right'` slot, the
 * list/session-scoped seat between the composer's left controls and the model
 * selector (declared by `@deepseek-ai/dsh-client-ui-conversation` as
 * `{ kind: 'list', scope: 'session' }` with no owner share, rendered with `{}`
 * by the default composer body immediately before `conversation.input.model`).
 * It is a 28px chip — lead glyph, the FULL active role display name, an `Active`
 * marker only while a role is active, and a chevron — whose role list opens
 * UPWARD in a popover anchored to the chip. Nothing renders above the composer
 * card any more.
 *
 * The chip answers a STATUS question — "which role is running?" — so the VALUE
 * is the title. The shipped static label ("Role") is gone; the trigger renders
 * the active role's display NAME (never its id, which the list does not show).
 *
 *   - the popover is the existing `.rolebox-dock-disclosure`
 *     ({@link DOCK_DISCLOSURE_ID}) and is ABSOLUTELY positioned above the chip
 *     (`bottom: calc(100% + 8px)`, right-aligned to the seat). An upward
 *     popover anchored in the bottom tool row necessarily overlays part of
 *     the editor area — that is expected — so it must not be clipped by any
 *     ancestor, and the host menu material blurs the content behind it.
 *     While open the root carries `data-trigger-menu`, which the host uses to
 *     raise the sticky composer seat above the transcript
 *     (`:has([data-trigger-menu])` in ConversationRoot.module.css);
 *   - the active role is carried by FIVE redundant channels and never by a
 *     coloured side border (a banned anti-slop tell): the spelled-out `Active`
 *     chip in the trigger (which survives total loss of hue perception), a
 *     reserved 20px trailing mark seat on every row holding a check glyph, an
 *     inherited font-weight step (400 -> 500) on the active row, the host
 *     active-nav fill, and `aria-current`. The shipped 6px dot is gone;
 *   - the status seat is a SIBLING of the trigger, not a descendant: a live
 *     region nested inside an interactive control rewrites the control's
 *     accessible name on every status change. It is rendered UNCONDITIONALLY so
 *     the region stays mounted (mounting a live region together with its text is
 *     unreliable across screen readers), it is visually hidden — the chip and
 *     the list carry the visual state — and it is empty and silent at rest. A
 *     successful mutation writes a confirmation into it, so closing the popover
 *     is still announced. A failed mutation's message is ALSO rendered inside
 *     the popover as visible text marked `aria-hidden="true"`: it is already in
 *     the live region, and announcing it twice is worse than not repeating it
 *     visually;
 *   - the disclosure is ALWAYS MOUNTED and animated via
 *     `grid-template-rows: 0fr -> 1fr` plus `visibility`, so closing can
 *     animate and closed content is neither focusable nor exposed to the
 *     accessibility tree. The trigger carries `aria-expanded` and
 *     `aria-controls`;
 *   - Escape on the trigger (or anywhere in the root, bubbling up from the
 *     filter) closes the popover and returns focus to the trigger; the filter's
 *     own Escape first clears a non-empty query. A pointerdown outside the root
 *     closes the popover (that listener exists only while open);
 *   - a filter row (shown while roles exist) narrows the list client-side by
 *     name and description as the user types, with a clear affordance, a live
 *     `n of N` count, and an explicit no-match row. The query survives
 *     open/close and resets on session change;
 *   - on mount (and on every `sessionId` change) the session's persisted
 *     active role is hydrated from `GET /rolebox/roles/active?session=…`. A
 *     tri-state (`loading` | `ready` | `unknown`) prevents the chip from
 *     claiming "Base agent" before the probe has answered;
 *   - a successful switch or clear closes the popover — the close IS the
 *     confirmation (no toast, no checkmark flash, no colour pulse) — and a
 *     FAILED mutation keeps the list open so the error and the Retry row stay
 *     reachable;
 *   - a clear-to-base row (visible only while a role is active) issues
 *     `DELETE /rolebox/roles/active?session=…`;
 *   - a failed LOAD is recoverable: the empty state offers a Reload action
 *     that preserves the open list and the typed query.
 *
 * The slot contract (dsh-client-ui-slots' `SlotCore.register` +
 * `PropsRuntime` / `InjectFace` / `PropsLocale`) is consumed STRUCTURALLY:
 * `@deepseek-ai/dsh-client-ui-slots` is not installed yet, so
 * `RoleSwitchDockProps` duck-types the composed four-share intersection
 * against the observed `.d.ts` shapes — see the module docstring of
 * `client.ts` for the citation map. The only external module this file
 * imports is `react`, whose type surface is supplied by the temporary
 * `react.stub.d.ts` in this directory — which declares `useState`,
 * `useEffect`, `useRef`, `createElement` and `Fragment`. No hook beyond
 * those five may be used.
 *
 * This module is BROWSER code: it must not import node builtins, and it uses
 * the browser `fetch` global with relative (same-origin) paths. It touches the
 * DOM in exactly TWO places, by design: the trigger `useRef` restores focus
 * after a successful switch/clear (closing the popover hides the row the user
 * just activated, so without that call focus falls to `<body>` and the keyboard
 * user's next keystroke goes nowhere), and the root `useRef` backs the
 * outside-pointerdown listener that is installed only while the popover is
 * open. No scroll listeners, no measurement, no other DOM reads.
 *
 * @module
 */

import { useState, useEffect, useRef } from "react";
import { dockClass } from "./role-switch-dock.css.ts";
import { renderLoadingSpinner } from "./loading-indicator.tsx";
import { dockCopy, type DockKey } from "./dock-locales.ts";

/**
 * Structural role DTO — the `GET /rolebox/roles` list item. Mirrors the
 * route's `RoleSwitchRoleDto` (`web-role-switch-route.ts`): all five
 * keys are always present; `model` / `mode` are `null` when the definition
 * carries no override.
 */
export interface RoleSwitchRoleDto {
  id: string;
  name: string;
  description: string;
  model: string | null;
  mode: string | null;
}

/** Structural success body of `POST /rolebox/roles/switch`. */
export interface RoleSwitchOkBody {
  ok: true;
  session: string;
  role: string;
}

/** Structural success body of `GET /rolebox/roles/active` (`role` is `null` for the base agent). */
export interface RoleSwitchActiveBody {
  session: string;
  role: string | null;
}

/** Structural success body of `DELETE /rolebox/roles/active` (`role` is always `null`). */
export interface RoleSwitchClearOkBody {
  ok: true;
  session: string;
  role: null;
}

/** Structural error body of `POST /rolebox/roles/switch` (non-2xx). */
export interface RoleSwitchErrorBody {
  ok: false;
  error: string;
}

/**
 * Minimal subset of DSH's `SessionSnapshot` read by the role chip to distinguish
 * a blank new-session flow from an existing conversation or subagent.
 */
export interface RoleSwitchSessionState {
  blank?: boolean;
  openState?: string;
  subagent?: unknown;
}

/** Minimal subset of DSH's global `useSessions` store read as workspace/blank fallback. */
export interface RoleSwitchSessionsSnapshot {
  byId?: Readonly<Record<string, { blank?: boolean; cwd?: string } | undefined>>;
}

/** Minimal subset of DSH's global `useWorkspaces` store used to identify the owning workspace. */
export interface RoleSwitchWorkspacesSnapshot {
  items?: ReadonlyArray<{
    workspaceId?: string;
    sessionIds?: readonly string[];
  }>;
}

/**
 * Composed props of the role chip entry — a duck-type of the slot framework's
 * `PropsRuntime<'conversation.input.right'> & InjectFace<...> & PropsLocale<'conversation'>`
 * intersection:
 *
 *   - `sessionId` — the framework-resolved session id, delivered through the
 *     entry's inject factory (`client.ts` passes `inject: (sessionId) =>
 *     ({ sessionId })`, per the InjectParams of a `scope: 'session'` slot).
 *   - `useSession` / `useSessions` / `useWorkspaces` — optional standard DSH
 *     slot hooks used to preserve a staged role selection when the user
 *     switches workspaces on a blank new-session screen (where DSH moves the
 *     composer to the target workspace's blank session id).
 *   - `t` — the locale seat promised by declaring `locale: 'conversation'`.
 *     Declared (optional) so the component satisfies the four-share
 *     composition, but the chip renders hardcoded English text: the
 *     'conversation' dictionary keys are not known at this layer, and unknown
 *     keys must not be routed through `t`.
 */
export interface RoleSwitchDockProps {
  /** Framework-resolved session id, delivered via the entry's inject factory. */
  sessionId: string;
  /** Session snapshot selector (standard DSH session seat; optional in standalone tests). */
  useSession?: <T>(selector: (state: RoleSwitchSessionState | undefined) => T) => T;
  /** Global sessions selector (standard DSH global seat; optional in standalone tests). */
  useSessions?: <T>(selector: (snapshot: RoleSwitchSessionsSnapshot | undefined) => T) => T;
  /** Global workspaces selector (standard DSH global seat; optional in standalone tests). */
  useWorkspaces?: <T>(selector: (snapshot: RoleSwitchWorkspacesSnapshot | undefined) => T) => T;
  /** Locale seat of the registered `rolebox.dock` namespace. */
  t?: (key: string, params?: Record<string, unknown>) => string;
}

/** `GET /rolebox/roles` — same-origin relative path on the dsh web server. */
export const ROLES_ENDPOINT = "/rolebox/roles";

/** `GET /rolebox/roles/active` — the session's persisted active role. */
export const ACTIVE_ENDPOINT = "/rolebox/roles/active";

/** `DELETE /rolebox/roles/active` — clear the session's active role (same path as `ACTIVE_ENDPOINT`, method `DELETE`). */
export const CLEAR_ENDPOINT = "/rolebox/roles/active";

/** `POST /rolebox/roles/switch` — same-origin relative path. */
export const SWITCH_ENDPOINT = "/rolebox/roles/switch";

/**
 * The id wiring the header's `aria-controls` to the animated disclosure
 * region. Exported so the tests can assert the pair without duplicating the
 * literal.
 */
export const DOCK_DISCLOSURE_ID = "rolebox-dock-disclosure";

/**
 * `ROLE_DATALIST_ID` (`"rolebox-role-list"`) — retained as an exported
 * contract constant. The pre-restyle picker fed a `<datalist>` with this id
 * into the role-id input; the picker restyle dropped the input/datalist
 * pair from the render tree, but the export stays (value unchanged) for
 * consumers that wire the old surface.
 */
export const ROLE_DATALIST_ID = "rolebox-role-list";

/** Status-seat state: the rendered text plus whether it is an error. */
interface DockStatus {
  text: string;
  error: boolean;
  /**
   * Mark the success confirmation. The seat itself is visually hidden at all
   * times (the chip carries the steady state, and an error is additionally
   * repeated inside the popover); this flag is retained because it is the
   * success path's own marker and the tests pin its modifier class. A screen
   * reader gets nothing from a collapse or a chip flip, so the confirmation is
   * announced through the live region instead (WCAG 2.1 AA SC 4.1.3). No
   * visible banner.
   */
  srOnly?: boolean;
}

/**
 * Hydration state of the chip's data.
 *
 *   - `loading` — the roles/active probes are in flight; the value seat reads
 *     "Loading…", the trigger shows the shared loading indicator in place of
 *     its chevron, and no chip is shown, so the trigger never claims "Base
 *     agent" before the active-role probe has answered.
 *   - `ready` — both probes settled; the value seat and the `Active` marker
 *     are truthful.
 *   - `unknown` — the roles probe failed; the empty state offers Reload.
 */
type DockRoleState = "loading" | "ready" | "unknown";

/** Render an error/status message as a string (browser-safe, no node builtins). */
function toMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Structural guard for the `GET /rolebox/roles/active` success body
 * (`{ session: string, role: string | null }`). A malformed or non-object
 * payload fails the guard so the caller can treat the probe as absent.
 */
function isActiveBody(value: unknown): value is RoleSwitchActiveBody {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const record = value as Record<string, unknown>;
  return (
    typeof record.session === "string" &&
    (record.role === null || typeof record.role === "string")
  );
}

/**
 * Normalized result of a rolebox mutation (`POST /rolebox/roles/switch` or
 * `DELETE /rolebox/roles/active`). Non-2xx responses carry the stable error
 * shape `{ ok: false, error: string }`; 2xx mutations carry
 * `{ ok: true, session, role }` — `role` is `null` for a clear. Malformed
 * bodies fall back to a status-derived error so the caller always has a
 * displayable message.
 */
interface RoleboxMutation {
  ok: boolean;
  session: string | null;
  role: string | null;
  error: string;
}

/** Parse a rolebox mutation response into a normalized {@link RoleboxMutation}. */
async function readMutation(
  res: Response,
  invalidResponse = "Invalid server response",
): Promise<RoleboxMutation> {
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  return {
    ok: res.ok && data.ok === true,
    session: typeof data.session === "string" ? data.session : null,
    role: typeof data.role === "string" ? data.role : null,
    error:
      typeof data.error === "string"
        ? data.error
        : res.ok
          ? invalidResponse
          : "HTTP " + res.status,
  };
}

/**
 * Lead glyph — a 14x14 "role" mark (person silhouette) stroked with
 * `currentColor`, following the shipped composer-row glyph convention
 * (14x14 artboard, `fill: none`, `aria-hidden`). Inline local SVG:
 * the dsh primitives icon set is deliberately not imported.
 */
function RoleGlyph() {
  return (
    <svg
      width={14}
      height={14}
      viewBox="0 0 14 14"
      fill="none"
      aria-hidden="true"
    >
      <circle cx="7" cy="5" r="2.8" stroke="currentColor" strokeWidth="1.2" />
      <path
        d="M2.6 12c.9-2.4 2.5-3.6 4.4-3.6s3.5 1.2 4.4 3.6"
        stroke="currentColor"
        strokeWidth="1.2"
        strokeLinecap="round"
      />
    </svg>
  );
}

/**
 * Filter lead glyph — a 14x14 magnifier marking the search field, following
 * the same stroke convention as {@link RoleGlyph} (inline local SVG,
 * `fill: none`, `aria-hidden`).
 */
function SearchGlyph() {
  return (
    <svg
      width={14}
      height={14}
      viewBox="0 0 14 14"
      fill="none"
      aria-hidden="true"
    >
      <circle cx="6" cy="6" r="3.4" stroke="currentColor" strokeWidth="1.2" />
      <path
        d="M8.7 8.7 12 12"
        stroke="currentColor"
        strokeWidth="1.2"
        strokeLinecap="round"
      />
    </svg>
  );
}

/**
 * Filter clear glyph — a 12x12 cross centered in the 24x24 clear-button hit
 * area (see `.rolebox-dock-filter-clear`), same stroke convention.
 */
function ClearGlyph() {
  return (
    <svg
      width={12}
      height={12}
      viewBox="0 0 12 12"
      fill="none"
      aria-hidden="true"
    >
      <path
        d="m2.5 2.5 7 7M9.5 2.5l-7 7"
        stroke="currentColor"
        strokeWidth="1.2"
        strokeLinecap="round"
      />
    </svg>
  );
}

/**
 * Disclosure chevron — a 14x14 caret that rotates 180 degrees when the list
 * is open. It communicates WHICH DIRECTION the control will move the surface,
 * so it is paired with the same 200ms/160ms curve as the disclosure itself.
 */
function ChevronGlyph() {
  return (
    <svg
      width={14}
      height={14}
      viewBox="0 0 14 14"
      fill="none"
      aria-hidden="true"
    >
      <path
        d="m3.5 5.75 3.5 3.5 3.5-3.5"
        stroke="currentColor"
        strokeWidth={1.4}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/**
 * Active-row mark — a 14x14 check. It lives in the reserved 20px trailing
 * seat that EVERY row carries, so switching the active role never reflows a
 * row. This is the non-colour channel that survives total loss of hue
 * perception, and it replaces the shipped 6px dot.
 */
function CheckGlyph() {
  return (
    <svg
      width={14}
      height={14}
      viewBox="0 0 14 14"
      fill="none"
      aria-hidden="true"
    >
      <path
        d="m3.25 7.5 2.75 2.75 4.75-6"
        stroke="currentColor"
        strokeWidth={1.5}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/**
 * Alert glyph — a 14x14 circled exclamation marking the error seat. State is
 * never carried by colour alone, so every error surface pairs its tint with
 * this glyph and the message text.
 */
function AlertGlyph() {
  return (
    <svg
      width={14}
      height={14}
      viewBox="0 0 14 14"
      fill="none"
      aria-hidden="true"
    >
      <circle cx="7" cy="7" r="5.4" stroke="currentColor" strokeWidth="1.2" />
      <path
        d="M7 4.3v3.7"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinecap="round"
      />
      <circle cx="7" cy="10.1" r=".75" fill="currentColor" />
    </svg>
  );
}

/**
 * The role-switch chip: a 28px trigger + an upward popover.
 *
 * Behavior:
 *   - starts closed (and re-closes on every `sessionId` change, and after a
 *     successful switch/clear). The trigger's VALUE seat reports the active
 *     role's display name while the list is hidden, and one click opens the
 *     popover above the chip;
 *   - Escape closes the open popover and returns focus to the trigger; a
 *     pointerdown outside the root closes it too;
 *   - on mount (and on every `sessionId` change), fetches the switchable
 *     roles from `GET /rolebox/roles` and the session's persisted active
 *     role from `GET /rolebox/roles/active?session=…` — the active probe is
 *     best-effort (a failure just leaves the seat showing the base agent);
 *   - the opened popover is preceded by a filter row: a keystroke filter
 *     narrows the rows by name and description (case-insensitive substring),
 *     the clear button (visible only while a query is typed) restores the
 *     full list, and an explicit no-match row reports an empty result set;
 *   - a row click posts `{ role, session: sessionId }` to
 *     `POST /rolebox/roles/switch`, then closes the popover on success (the
 *     close is the confirmation: the chip re-mounts with the new name). On
 *     failure the previous active role is preserved, the list stays open, the
 *     server error is shown, and a Retry row re-runs the failed switch;
 *   - the clear-to-base row (visible only while a role is active) issues
 *     `DELETE /rolebox/roles/active?session=…`, closing on success; a
 *     failed clear keeps the previous active role and shows the error with a
 *     Retry row;
 *   - rows and the clear/retry controls are disabled while a mutation is
 *     in flight (the filter stays usable — filtering is not a mutation).
 *
 * @param props - composed slot props (see {@link RoleSwitchDockProps}).
 */
/**
 * Staged role selection on a blank new-session screen. Module-scoped because
 * DSH's `InputBar` can briefly unmount `conversation.input.right` while
 * `sessionId` swaps to the target workspace's blank session.
 */
interface StagedBlankRole {
  sessionId: string;
  workspaceId: string | null;
  cwd: string | null;
  role: string | null;
}

type BlankStatus = "blank" | "non-blank" | "unknown";

let stagedBlankRole: StagedBlankRole | null = null;

/** Reset module-scoped blank-session handoff state between unit tests. */
export function resetStagedBlankRoleForTests(): void {
  stagedBlankRole = null;
}

/** Snapshot the staged blank-session handoff state for unit tests. */
export function getStagedBlankRoleForTests(): StagedBlankRole | null {
  return stagedBlankRole === null ? null : { ...stagedBlankRole };
}

const NOOP_USE_SESSION: NonNullable<RoleSwitchDockProps["useSession"]> = (selector) =>
  selector(undefined);
const NOOP_USE_SESSIONS: NonNullable<RoleSwitchDockProps["useSessions"]> = (selector) =>
  selector(undefined);
const NOOP_USE_WORKSPACES: NonNullable<RoleSwitchDockProps["useWorkspaces"]> = (selector) =>
  selector(undefined);

function resolveBlankStatus(
  sessionBlank: boolean | undefined,
  sessionOpenState: string | undefined,
  summaryBlank: boolean | undefined,
): BlankStatus {
  if (summaryBlank === false || sessionBlank === false) return "non-blank";
  if (summaryBlank === true) return "blank";
  if (sessionBlank === true && (sessionOpenState === "open" || sessionOpenState === undefined)) {
    return "blank";
  }
  return "unknown";
}

function hasKnownWorkspace(
  staged: StagedBlankRole,
  workspaceId: string | null,
  cwd: string | null,
): boolean {
  return (
    (staged.workspaceId !== null && workspaceId !== null) ||
    (staged.cwd !== null && cwd !== null)
  );
}

function isDifferentWorkspace(
  staged: StagedBlankRole,
  workspaceId: string | null,
  cwd: string | null,
): boolean {
  if (staged.workspaceId !== null && workspaceId !== null) {
    return staged.workspaceId !== workspaceId;
  }
  if (staged.cwd !== null && cwd !== null) {
    return staged.cwd !== cwd;
  }
  return false;
}

/**
 * Carry a blank-session role selection onto the target workspace's blank
 * session, mirroring how DSH moves the composer draft across workspace picks.
 * Clears the vacated blank session best-effort so switching back later does
 * not resurrect a stale selection.
 */
async function applyWorkspaceRoleCarryover(
  staged: StagedBlankRole,
  targetSessionId: string,
  targetWorkspaceId: string | null,
  targetCwd: string | null,
  roles: readonly RoleSwitchRoleDto[],
  currentActive: string | null,
  isCancelled: () => boolean,
): Promise<string | null> {
  if (isCancelled() || stagedBlankRole !== staged) return currentActive;
  const desired = staged.role;
  if (desired !== null && !roles.some((item) => item.id === desired)) {
    stagedBlankRole =
      currentActive !== null
        ? {
            sessionId: targetSessionId,
            workspaceId: targetWorkspaceId,
            cwd: targetCwd,
            role: currentActive,
          }
        : null;
    return currentActive;
  }

  let resolved = currentActive;
  if (desired !== currentActive) {
    try {
      const res =
        desired === null
          ? await fetch(CLEAR_ENDPOINT + "?session=" + encodeURIComponent(targetSessionId), {
              method: "DELETE",
            })
          : await fetch(SWITCH_ENDPOINT, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ role: desired, session: targetSessionId }),
            });
      const mutation = await readMutation(res);
      if (isCancelled() || stagedBlankRole !== staged) return currentActive;
      if (mutation.ok) resolved = mutation.role;
    } catch {
      if (isCancelled() || stagedBlankRole !== staged) return currentActive;
    }
  }

  if (staged.role !== null) {
    void fetch(CLEAR_ENDPOINT + "?session=" + encodeURIComponent(staged.sessionId), {
      method: "DELETE",
    }).catch(() => {});
  }

  stagedBlankRole = {
    sessionId: targetSessionId,
    workspaceId: targetWorkspaceId,
    cwd: targetCwd,
    role: resolved,
  };
  return resolved;
}

export function RoleSwitchDock({
  sessionId,
  useSession,
  useSessions,
  useWorkspaces,
  t,
}: RoleSwitchDockProps) {
  const copy = (key: DockKey, params?: Record<string, unknown>): string => dockCopy(t, key, params);
  const readSession = useSession ?? NOOP_USE_SESSION;
  const readSessions = useSessions ?? NOOP_USE_SESSIONS;
  const readWorkspaces = useWorkspaces ?? NOOP_USE_WORKSPACES;
  const sessionBlank = readSession((state) => state?.blank);
  const sessionOpenState = readSession((state) => state?.openState);
  const subagent = readSession((state) => state?.subagent ?? null);
  const summaryBlank = readSessions((snapshot) => snapshot?.byId?.[sessionId]?.blank);
  const cwd = readSessions((snapshot) => snapshot?.byId?.[sessionId]?.cwd ?? null);
  const workspaceId = readWorkspaces(
    (snapshot) =>
      snapshot?.items?.find((item) => item.sessionIds?.includes(sessionId))?.workspaceId ?? null,
  );
  const blankStatus = resolveBlankStatus(sessionBlank, sessionOpenState, summaryBlank);

  const [roles, setRoles] = useState<RoleSwitchRoleDto[]>([]);
  const [busy, setBusy] = useState(false);
  /**
   * Closed by default: the chip is a compact composer control, not a view.
   * Every session change re-closes it and a successful switch/clear closes it
   * again.
   */
  const [collapsed, setCollapsed] = useState(true);
  /**
   * The keystroke filter over the role list (name + description,
   * case-insensitive). Transient chrome state: it survives open/close
   * (the field stays visible and self-explanatory — no hidden state) and is
   * preserved across a Reload, but is reset by a session change.
   */
  const [query, setQuery] = useState("");
  const [activeRole, setActiveRole] = useState<string | null>(null);
  /**
   * The last failed mutation (switch/clear), retained so the Retry row can
   * re-run it. Cleared by a successful mutation or by a fresh session load.
   */
  const [failedAction, setFailedAction] = useState<
    { kind: "switch"; role: string } | { kind: "clear" } | null
  >(null);
  const [status, setStatus] = useState<DockStatus>({
    text: copy("dock.status.loading"),
    error: false,
  });
  /**
   * Bumped by `reload()`. It is a dependency of the LOAD effect only, so a
   * retry re-fetches without re-running the session reset — which is what
   * lets Reload preserve the open list and the typed query.
   */
  const [loadToken, setLoadToken] = useState(0);
  /** Hydration tri-state; see {@link DockRoleState}. */
  const [roleState, setRoleState] = useState<DockRoleState>("loading");
  /** The session id that `roles` and `activeRole` were actually loaded for. */
  const [loadedSessionId, setLoadedSessionId] = useState<string | null>(null);
  /**
   * The trigger. Used only to restore focus after a successful switch/clear
   * closes the popover out from under the activated row, and by the Escape
   * handler.
   */
  const headerRef = useRef<{ focus?: () => void } | null>(null);
  /**
   * The root element. Backs the outside-pointerdown close: a click anywhere
   * else dismisses the popover, like every other menu in the composer.
   */
  const rootRef = useRef<HTMLElement | null>(null);
  /** Latest session/workspace snapshot for async load completion without extra reloads. */
  const sessionMetaRef = useRef({ blankStatus, subagent, workspaceId, cwd });
  sessionMetaRef.current = { blankStatus, subagent, workspaceId, cwd };
  /** Latest session id, read by in-flight mutation continuation guards. */
  const sessionIdRef = useRef(sessionId);
  sessionIdRef.current = sessionId;
  /**
   * Monotonic mutation token. Incremented on every session change and every
   * new switch/clear request so a stale response can never write into the
   * current session's state or staged blank-session handoff.
   */
  const mutationTokenRef = useRef(0);

  /** Popover openness — derived from `collapsed` and read by both handlers. */
  const open = !collapsed;

  // Keep staged blank-session metadata aligned as stores hydrate, and clear it
  // as soon as the user commits a message or navigates into a non-blank/subagent
  // conversation.
  useEffect(() => {
    if (subagent !== null || blankStatus === "non-blank") {
      stagedBlankRole = null;
      return;
    }
    if (stagedBlankRole?.sessionId === sessionId) {
      if (workspaceId !== null && stagedBlankRole.workspaceId === null) {
        stagedBlankRole = { ...stagedBlankRole, workspaceId };
      }
      if (cwd !== null && stagedBlankRole.cwd === null) {
        stagedBlankRole = { ...stagedBlankRole, cwd };
      }
    }
  }, [sessionId, blankStatus, subagent, workspaceId, cwd]);

  // Session-scoped reset. Deliberately does NOT depend on `loadToken`: a
  // session switch must never render stale state, but a Reload must not throw
  // away the user's filter or the open list.
  useEffect(() => {
    mutationTokenRef.current += 1;
    setBusy(false);
    setLoadedSessionId(null);
    setRoleState("loading");
    setRoles([]);
    setActiveRole(null);
    setFailedAction(null);
    setCollapsed(true);
    setQuery("");
    setStatus({ text: copy("dock.status.loading"), error: false });
  }, [sessionId]);

  // Load the role list and the session's persisted active role. Re-runs on a
  // session change and on an explicit reload. `cancelled` guards against a
  // state update after unmount or after a superseding run (the fetches
  // resolve asynchronously).
  useEffect(() => {
    let cancelled = false;
    setRoleState("loading");
    setStatus({ text: copy("dock.status.loading"), error: false });

    /** Best-effort active-role probe: never rejects, malformed/error -> base. */
    async function probeActiveRole(targetSessionId: string): Promise<string | null> {
      try {
        const res = await fetch(ACTIVE_ENDPOINT + "?session=" + encodeURIComponent(targetSessionId));
        if (!res.ok) return null;
        const data = (await res.json()) as unknown;
        return isActiveBody(data) ? data.role : null;
      } catch {
        return null;
      }
    }

    async function loadDockState(): Promise<void> {
      const [rolesRes, probeActive] = await Promise.all([
        fetch(ROLES_ENDPOINT),
        probeActiveRole(sessionId),
      ]);
      if (cancelled) return;
      if (!rolesRes.ok) throw new Error("HTTP " + rolesRes.status);

      const rolesData = (await rolesRes.json()) as unknown;
      const list = Array.isArray(rolesData)
        ? (rolesData as RoleSwitchRoleDto[])
        : [];

      // Best-effort active-role probe: a non-ok, malformed or network-failed
      // response just leaves the seat unhighlighted — it must not fail the
      // whole dock or discard a good role list.
      let active: string | null = probeActive;

      const live = sessionMetaRef.current;
      const staged = stagedBlankRole;
      if (
        staged !== null &&
        staged.sessionId !== sessionId &&
        live.subagent === null &&
        live.blankStatus === "blank"
      ) {
        if (isDifferentWorkspace(staged, live.workspaceId, live.cwd)) {
          active = await applyWorkspaceRoleCarryover(
            staged,
            sessionId,
            live.workspaceId,
            live.cwd,
            list,
            active,
            () => cancelled,
          );
          if (cancelled) return;
        } else if (hasKnownWorkspace(staged, live.workspaceId, live.cwd)) {
          stagedBlankRole =
            active !== null
              ? { sessionId, workspaceId: live.workspaceId, cwd: live.cwd, role: active }
              : null;
        }
      } else if (live.subagent === null && live.blankStatus === "blank") {
        if (staged?.sessionId !== sessionId) {
          stagedBlankRole =
            active !== null
              ? { sessionId, workspaceId: live.workspaceId, cwd: live.cwd, role: active }
              : null;
        }
      }

      if (cancelled) return;
      setRoles(list);
      setActiveRole(active);
      setLoadedSessionId(sessionId);
      setRoleState("ready");
      // The value seat and the Active marker carry the steady state; the seat
      // stays empty until there is something to report (progress or failure).
      setStatus({ text: "", error: false });
    }

    loadDockState().catch((err: unknown) => {
      if (cancelled) return;
      setRoleState("unknown");
      setStatus({
        text: copy("dock.status.loadFailed", { error: toMessage(err) }),
        error: true,
      });
    });

    return () => {
      cancelled = true;
    };
  }, [sessionId, loadToken]);

  // Deferred workspace carryover: if the workspace or blank-session metadata
  // hydrated one tick after `loadDockState` settled, complete the transfer now.
  useEffect(() => {
    if (
      roleState !== "ready" ||
      loadedSessionId !== sessionId ||
      subagent !== null ||
      blankStatus !== "blank"
    ) {
      return;
    }
    const staged = stagedBlankRole;
    if (staged === null) {
      if (activeRole !== null) {
        stagedBlankRole = { sessionId, workspaceId, cwd, role: activeRole };
      }
      return;
    }
    if (staged.sessionId === sessionId) return;
    if (!hasKnownWorkspace(staged, workspaceId, cwd)) return;
    if (!isDifferentWorkspace(staged, workspaceId, cwd)) {
      stagedBlankRole =
        activeRole !== null
          ? { sessionId, workspaceId, cwd, role: activeRole }
          : null;
      return;
    }
    let cancelled = false;
    void applyWorkspaceRoleCarryover(
      staged,
      sessionId,
      workspaceId,
      cwd,
      roles,
      activeRole,
      () => cancelled,
    ).then((transferred) => {
      if (cancelled) return;
      setActiveRole(transferred);
    });
    return () => {
      cancelled = true;
    };
  }, [sessionId, roleState, loadedSessionId, blankStatus, subagent, workspaceId, cwd, roles, activeRole]);

  // Dismiss the open popover on a pointerdown outside the root. The listener
  // exists only while the popover is open, and only when there is a document
  // at all (the unit-test harness renders this tree without a DOM).
  useEffect(() => {
    if (!open) return;
    if (typeof document === "undefined") return;
    const onPointerDown = (event: PointerEvent): void => {
      const root = rootRef.current;
      if (root === null) return;
      const target = event.target;
      if (target instanceof Node && root.contains(target)) return;
      setCollapsed(true);
    };
    document.addEventListener("pointerdown", onPointerDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
    };
  }, [open]);

  /** Re-fetch the role list and the active role without losing the filter. */
  function reload(): void {
    setLoadToken((n) => n + 1);
  }

  /**
   * Switch to a role. The session id for the POST body is the
   * framework-resolved one from the inject face, not a client-supplied
   * value. On failure the previous active role is preserved (state is only
   * written on success) and `failedAction` retains the role for the Retry
   * row.
   */
  async function switchRole(role: string): Promise<void> {
    if (busy || sessionIdRef.current !== sessionId) return;
    const requestSessionId = sessionId;
    const requestToken = ++mutationTokenRef.current;
    const isCurrent = (): boolean =>
      mutationTokenRef.current === requestToken && sessionIdRef.current === requestSessionId;
    const switchedName = roles.find((item) => item.id === role)?.name ?? role;
    setBusy(true);
    setStatus({ text: copy("dock.status.switching", { name: switchedName }), error: false });
    try {
      const res = await fetch(SWITCH_ENDPOINT, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ role, session: requestSessionId }),
      });
      const result = await readMutation(res, copy("dock.error.invalidResponse"));
      if (!isCurrent()) return;
      if (!result.ok) {
        setFailedAction({ kind: "switch", role });
        setStatus({
          text: copy("dock.status.switchFailed", { error: result.error }),
          error: true,
        });
        return;
      }
      setFailedAction(null);
      setActiveRole(result.role);
      const live = sessionMetaRef.current;
      if (live.subagent === null && live.blankStatus === "blank") {
        stagedBlankRole = {
          sessionId: requestSessionId,
          workspaceId: live.workspaceId,
          cwd: live.cwd,
          role: result.role,
        };
      }
      // The popover closes on success and that close IS the visible
      // confirmation: the value seat re-mounts with the new name, the Active
      // chip appears, and the chip returns to its 28px rest posture instead of
      // covering the composer. No toast, no checkmark flash, no colour pulse —
      // but the live region still announces the change for assistive
      // technology.
      setStatus({
        text: copy("dock.status.switched", { name: switchedName }),
        error: false,
        srOnly: true,
      });
      setCollapsed(true);
      // The row this was clicked from is about to be hidden, which would drop
      // focus to <body>; return it to the toggle the user came from.
      headerRef.current?.focus?.();
    } catch (err) {
      if (!isCurrent()) return;
      setFailedAction({ kind: "switch", role });
      setStatus({
        text: copy("dock.status.switchFailed", { error: toMessage(err) }),
        error: true,
      });
    } finally {
      if (isCurrent()) setBusy(false);
    }
  }

  /**
   * Clear the active role back to the base agent
   * (`DELETE /rolebox/roles/active?session=…` — the session param is sent
   * the same way the active-role probe passes it). Success resets the
   * `aria-current` highlight and the value seat; failure preserves the
   * previous active role and leaves `failedAction` set for the Retry row.
   */
  async function clearRole(): Promise<void> {
    if (busy || sessionIdRef.current !== sessionId) return;
    const requestSessionId = sessionId;
    const requestToken = ++mutationTokenRef.current;
    const isCurrent = (): boolean =>
      mutationTokenRef.current === requestToken && sessionIdRef.current === requestSessionId;
    setBusy(true);
    setStatus({ text: copy("dock.status.clearing"), error: false });
    try {
      const res = await fetch(
        CLEAR_ENDPOINT + "?session=" + encodeURIComponent(requestSessionId),
        { method: "DELETE" },
      );
      const result = await readMutation(res, copy("dock.error.invalidResponse"));
      if (!isCurrent()) return;
      if (!result.ok) {
        setFailedAction({ kind: "clear" });
        setStatus({
          text: copy("dock.status.clearFailed", { error: result.error }),
          error: true,
        });
        return;
      }
      setFailedAction(null);
      setActiveRole(null);
      const live = sessionMetaRef.current;
      if (live.subagent === null && live.blankStatus === "blank") {
        stagedBlankRole = {
          sessionId: requestSessionId,
          workspaceId: live.workspaceId,
          cwd: live.cwd,
          role: null,
        };
      }
      setStatus({
        text: copy("dock.status.cleared"),
        error: false,
        srOnly: true,
      });
      setCollapsed(true);
      headerRef.current?.focus?.();
    } catch (err) {
      if (!isCurrent()) return;
      setFailedAction({ kind: "clear" });
      setStatus({
        text: copy("dock.status.clearFailed", { error: toMessage(err) }),
        error: true,
      });
    } finally {
      if (isCurrent()) setBusy(false);
    }
  }

  /** Re-run the last failed mutation — the Retry row's action. */
  function retryLastAction(): void {
    if (busy || failedAction === null) return;
    if (failedAction.kind === "clear") void clearRole();
    else void switchRole(failedAction.role);
  }

  /**
   * Client-side filter: case-insensitive substring over name + description
   * (the model/mode overrides stay out of the match surface — they are
   * display meta, not identity). The trimmed needle is also what the
   * no-match row echoes back, so a whitespace-only query reads as "no
   * filter".
   */
  const needle = query.trim().toLowerCase();
  const visibleRoles =
    needle === ""
      ? roles
      : roles.filter(
          (role) =>
            role.name.toLowerCase().includes(needle) ||
            role.description.toLowerCase().includes(needle),
        );

  // Recognition over recall: the header names the DISPLAY NAME of the active
  // role. The shipped design named the role *id*, which the picker never
  // displays — so the header named a string the user could not find anywhere
  // in the list. Falls back to the id only if the role is not in the list.
  const activeName =
    activeRole === null
      ? null
      : (roles.find((role) => role.id === activeRole)?.name ?? activeRole);
  const valueLabel =
    roleState === "loading"
      ? copy("dock.value.loading")
      : roleState === "unknown"
        ? copy("dock.value.unknown")
        : (activeName ?? copy("dock.value.base"));
  const chipKind: "active" | "base" | null =
    roleState === "ready" ? (activeRole === null ? "base" : "active") : null;
  const spokenValue = chipKind === "base" ? copy("dock.value.baseSpoken") : valueLabel;
  const headerLabel =
    copy("dock.header.picker", { value: spokenValue }) +
    (chipKind === "active" ? copy("dock.header.activeSuffix") : "") +
    (collapsed ? copy("dock.header.expand") : copy("dock.header.collapse"));

  const countText =
    needle === ""
      ? String(roles.length)
      : copy("dock.count.filtered", { shown: visibleRoles.length, total: roles.length });

  return (
    <div
      ref={rootRef}
      className="rolebox-dock"
      data-rolebox-dock
      data-trigger-menu={open ? "true" : undefined}
      onKeyDown={(event: { key: string }) => {
        if (event.key !== "Escape" || !open) return;
        setCollapsed(true);
        headerRef.current?.focus?.();
      }}
    >
      <div className={dockClass.panel}>
        <div className={dockClass.headerRow}>
          <button
            ref={headerRef}
            type="button"
            className={dockClass.header}
            aria-expanded={open}
            aria-controls={DOCK_DISCLOSURE_ID}
            aria-label={headerLabel}
            onClick={() => setCollapsed((value) => !value)}
          >
            <span className={dockClass.lead} aria-hidden="true">
              <RoleGlyph />
            </span>
            <span
              key={roleState + ":" + (activeRole ?? "none")}
              className={dockClass.value}
              title={valueLabel}
            >
              {valueLabel}
            </span>
            {chipKind === "active" && (
              <span
                className={dockClass.chip + " " + dockClass.chipActive}
                aria-hidden="true"
              >
                {copy("dock.chip.active")}
              </span>
            )}
            {roleState === "loading" ? renderLoadingSpinner() : (
              <span
                className={dockClass.chevron}
                data-open={String(open)}
                aria-hidden="true"
              >
                <ChevronGlyph />
              </span>
            )}
          </button>
          {/* The ONE live region. A SIBLING of the trigger (never inside it),
              always mounted and visually hidden: the chip and the list carry
              the visual state, and a collapse/flip is inaudible without it. */}
          <span
            role="status"
            className={
              dockClass.status +
              (status.srOnly === true ? " " + dockClass.statusSr : "")
            }
          >
            {status.text}
          </span>
        </div>
        <div
          className={dockClass.disclosure}
          id={DOCK_DISCLOSURE_ID}
          data-open={String(open)}
        >
          <div className={dockClass.disclosureInner}>
            {status.error && (
              // The visible copy of the error. aria-hidden: the live region
              // above already announced it, and a second announcement is worse
              // than not repeating the text visually inside the popover.
              <div className={dockClass.statusError} aria-hidden="true">
                <span className={dockClass.statusGlyph}>
                  <AlertGlyph />
                </span>
                <span className={dockClass.errorText}>{status.text}</span>
              </div>
            )}
            {roles.length > 0 && (
              <div className={dockClass.filter}>
                <span className={dockClass.filterLead} aria-hidden="true">
                  <SearchGlyph />
                </span>
                <input
                  type="text"
                  className={dockClass.filterInput}
                  value={query}
                  placeholder={copy("dock.filter.placeholder")}
                  aria-label={copy("dock.filter.placeholder")}
                  autoComplete="off"
                  spellCheck={false}
                  onChange={(event: { target: { value: string } }) =>
                    setQuery(event.target.value)
                  }
                  onKeyDown={(event: {
                    key: string;
                    stopPropagation?: () => void;
                  }) => {
                    if (event.key !== "Escape" || query === "") return;
                    setQuery("");
                    // The filter's Escape clears the query; the root's
                    // Escape closes the popover. Stop here so one keypress
                    // never does both.
                    event.stopPropagation?.();
                  }}
                />
                <span className={dockClass.count} role="status">
                  {countText}
                </span>
                {query !== "" && (
                  <button
                    type="button"
                    className={dockClass.filterClear}
                    aria-label={copy("dock.filter.clear")}
                    onClick={() => setQuery("")}
                  >
                    <ClearGlyph />
                  </button>
                )}
              </div>
            )}
            <div
              className={dockClass.list}
              role="group"
              aria-label={copy("dock.list.label")}
            >
              {visibleRoles.map((role) => {
                const meta = [role.description, role.model, role.mode]
                  .filter((part): part is string => Boolean(part))
                  .join(" · ");
                const isActive = role.id === activeRole;
                return (
                  <button
                    key={role.id}
                    type="button"
                    className={dockClass.row}
                    aria-disabled={busy ? true : undefined}
                    aria-current={isActive ? "true" : undefined}
                    onClick={() => {
                      void switchRole(role.id);
                    }}
                  >
                    <span className={dockClass.name} title={role.name}>
                      {role.name}
                    </span>
                    {meta !== "" && (
                      <span className={dockClass.meta} title={meta}>
                        {meta}
                      </span>
                    )}
                    <span
                      className={
                        isActive
                          ? dockClass.mark + " " + dockClass.markActive
                          : dockClass.mark
                      }
                      aria-hidden="true"
                    >
                      {isActive && <CheckGlyph />}
                    </span>
                  </button>
                );
              })}
              {needle !== "" && visibleRoles.length === 0 && (
                <div className={dockClass.empty} role="status">
                  {copy("dock.empty.noMatch", { query: query.trim() })}
                </div>
              )}
              {roles.length === 0 && needle === "" && roleState === "loading" && (
                // Content-shaped skeleton rows instead of a bare loading line.
                // Not a live region: the header seat already announces the
                // load, and the wrapper keeps the retry/empty seat's anchor.
                <div className={dockClass.empty} aria-hidden="true">
                  <div className={dockClass.skeleton}>
                    {[0, 1, 2].map((index) => (
                      <div className={dockClass.skeletonRow} key={index}>
                        <span className={dockClass.skeletonName} />
                        <span className={dockClass.skeletonMeta} />
                        <span className={dockClass.skeletonMark} />
                      </div>
                    ))}
                  </div>
                </div>
              )}
              {roles.length === 0 &&
                needle === "" &&
                roleState !== "loading" &&
                (roleState === "unknown" ? (
                  <div className={dockClass.empty}>
                    <span className={dockClass.emptyTitle}>
                      {copy("dock.empty.loadFailedTitle")}
                    </span>
                    <span className={dockClass.emptyBody}>{status.text}</span>
                    <button
                      type="button"
                      className={dockClass.emptyAction}
                      onClick={reload}
                    >
                      {copy("dock.action.reload")}
                    </button>
                  </div>
                ) : (
                  <div className={dockClass.empty}>
                    <span className={dockClass.emptyBody}>
                      {copy("dock.empty.none")}
                    </span>
                    <button
                      type="button"
                      className={dockClass.emptyAction}
                      onClick={reload}
                    >
                      {copy("dock.action.reload")}
                    </button>
                  </div>
                ))}
              {failedAction !== null && (
                <button
                  type="button"
                  className={dockClass.row}
                aria-disabled={busy ? true : undefined}
                onClick={retryLastAction}
                >
                  <span className={dockClass.name}>{copy("dock.action.retry")}</span>
                  <span className={dockClass.meta}>
                    {failedAction.kind === "clear"
                      ? copy("dock.action.clear")
                      : copy("dock.action.switchTo", {
                          name:
                            roles.find((item) => item.id === failedAction.role)?.name ??
                            failedAction.role,
                        })}
                  </span>
                </button>
              )}
              {activeRole !== null && (
                <button
                  type="button"
                  className={dockClass.row}
                  aria-disabled={busy ? true : undefined}
                  onClick={() => {
                    void clearRole();
                  }}
                >
                  <span className={dockClass.name}>{copy("dock.action.clear")}</span>
                  <span className={dockClass.meta} aria-hidden="true">
                    {copy("dock.action.clearMeta")}
                  </span>
                </button>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
