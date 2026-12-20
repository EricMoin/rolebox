/**
 * PiRoleSwitcher — in-session "switch active role" capability for the Pi platform.
 *
 * Pi is a minimal single-agent harness with no built-in agent picker. rolebox
 * already resolves every role into an {@link AgentDefinition} (id, name,
 * description, systemPrompt, model) and registers them on the
 * {@link PiAgentRegistrar}. This module turns that registry into an
 * opencode-style role switcher, implemented purely through Pi's extension API:
 *
 *   - `/role [name]`      — pick a top-level switchable role via arg or interactive selector
 *   - `/role none|off`    — clear the active role (back to the base agent)
 *   - `Ctrl+Shift+R`      — cycle to the next top-level switchable role
 *
 * Relation to Pi sessions: a Pi extension can observe multiple sessions
 * (session switches, resume, fork). The active role and the pre-role base
 * model are therefore keyed by the session id resolved from the command /
 * event / extension context (`sessionManager.getSessionId()`); consumers read
 * the same session-keyed store (`ActiveAgentRef`). When no session id is
 * available the store's legacy session-less slot is used. A child Pi process
 * seeded with `ROLEBOX_ACTIVE_AGENT` keeps that process default, and the
 * extension entry does not wire this switcher in child/graph-worker processes.
 *
 * Switching a role does three things:
 *   1. `pi.setModel()`               — adopt the role's model (alias already resolved)
 *   2. `before_agent_start` injection — append the role's system prompt each turn
 *   3. `pi.appendEntry()` + restore   — persist the choice across `/resume`
 *
 * Clearing the role restores the model that was active before the first switch
 * (the base model). Its provider/id is persisted with the role entry so a later
 * `/resume` followed by `/role none` can still restore the pre-role model.
 *
 * On `session_start` the switcher restores that session's own persisted
 * `rolebox-active-role` entry (including an explicit `null` clear). A fork
 * with no own selection inherits the parent session's selection from the
 * host-exposed `previousSessionFile` (or explicit previous entries). A
 * `new`/`startup` session with no persisted selection, no in-memory selection
 * and no env-seeded child role activates the configured `defaultRole` when it
 * names a registered top-level switchable role (`primary` or `all`). Restores
 * apply model, status and prompt state without re-persisting or announcing the
 * switch; a default-role activation or fork-inherited selection is persisted as
 * that session's own entry (without announcing it) so reload/resume and later
 * forks inherit it.
 *
 * A model that cannot be resolved or applied no longer fails silently: the
 * role still switches (or keeps the current model on restore) and the user is
 * warned through `ui.notify(..., "warning")` when UI exists, with a `warn` log
 * line either way. Non-UI/print/json hosts never throw.
 *
 * This lives in the Pi adapter only. opencode has its own native agent picker
 * and is unaffected. Gated by `PlatformCapabilities.hasRoleSwitch`.
 *
 * `pi` is typed through the minimal structural {@link PiExtensionRoleSwitcherHost}
 * surface: the host is an optional peer dependency, so only the methods/properties
 * this adapter touches are named, all optional for degraded hosts.
 *
 * @module
 */

import { readFileSync } from "node:fs";
import { RoleMode } from "../../../../constants.ts";
import { createSubLogger, formatError } from "../../../../logger.ts";
import { splitModel } from "../../../model-ref.ts";
import type { AgentDefinition } from "../../../types.ts";
import type { PiAgentRegistrar } from "./agent-registrar.ts";
import type { ActiveAgentRef } from "./active-agent.ts";
import { createActiveAgentRef } from "./active-agent.ts";
import type { PiEventType } from "../hooks/event-bridge.ts";
import {
  extensionContext,
  extensionEventSessionId,
  extensionField,
  extensionNonEmptyString,
  extensionSessionId,
  extensionString,
  isExtensionRecord,
  subscribeExtensionEvent,
  type PiExtensionContext,
  type PiExtensionRoleSwitcherHost,
} from "../extension-api.ts";
import {
  modelStateOf,
  persistedBaseModelOf,
  type BaseModelState,
} from "./role-model-state.ts";

/** Session entry customType used to persist the active role selection. */
const ACTIVE_ROLE_ENTRY = "rolebox-active-role";

/** Status bar / widget key used for the active-role indicator. */
const STATUS_KEY = "rolebox-role";

/** Default shortcut for cycling through top-level switchable roles. */
const CYCLE_SHORTCUT = "ctrl+shift+r";

/** A persisted selection read from a session entry (role id or explicit clear). */
interface PersistedSelection {
  readonly id: string | null;
  readonly baseModel?: BaseModelState;
}

/**
 * Options for {@link wireRoleSwitcher}.
 */
export interface RoleSwitcherWireResult {
  /** Remove the Pi-side event subscriptions owned by this wiring. */
  unsubscribe: () => void;
}

export interface RoleSwitcherOptions {
  /** Pi ExtensionAPI instance narrowed to the surface this adapter uses. */
  pi: PiExtensionRoleSwitcherHost;
  /** Registry holding all resolved agent definitions (roles + subagents). */
  registrar: PiAgentRegistrar;
  /** Keybinding for cycling roles. Defaults to {@link CYCLE_SHORTCUT}. */
  cycleShortcut?: string;
  /**
   * Shared session-aware active-agent ref bridging the switched role into
   * tools, memory, prompts and dispatch. When omitted, a private ref is
   * created (the switcher still works, but state is not shared).
   */
  activeAgent?: ActiveAgentRef;
  /**
   * Default top-level switchable role (`primary` or `all`) for `new`/`startup`
   * sessions that have no persisted selection, no in-memory selection and no
   * env-seeded child role. Must name a registered switchable role; an invalid
   * value is logged and ignored rather than overriding a selection.
   */
  defaultRoleId?: string;
}

/**
 * True when an agent definition is a top-level switchable role: mode `primary`
 * or `all`, with undefined mode defaulting to `primary`. `subagent`-mode roles
 * are excluded.
 */
function isSwitchableRole(role: AgentDefinition): boolean {
  const mode = role.mode ?? RoleMode.Primary;
  return mode === RoleMode.Primary || mode === RoleMode.All;
}

/**
 * Extract the most recent persisted active-role selection from session
 * entries. Returns `undefined` when no entry exists; `{ id: null }` is an
 * explicit base-agent clear.
 */
function extractPersistedSelection(
  entries: readonly unknown[],
): PersistedSelection | undefined {
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    const type = extensionField(entry, "customType") ?? extensionField(entry, "type");
    if (type !== ACTIVE_ROLE_ENTRY) continue;
    const data = extensionField(entry, "data");
    // `{ id: null }` is an explicit clear; do NOT fall back to the host
    // custom entry's own `id` (the session-entry id, not a role id).
    const hasDataId = isExtensionRecord(data) && "id" in data;
    const rawId = hasDataId
      ? extensionField(data, "id")
      : extensionField(entry, "id");
    if (rawId === null) {
      return { id: null };
    }
    if (typeof rawId === "string" && rawId.length > 0) {
      const baseModel = persistedBaseModelOf(data);
      return baseModel === undefined ? { id: rawId } : { id: rawId, baseModel };
    }
    return { id: null };
  }
  return undefined;
}

/** Safely read an extension context's session entries as an array. */
function safeSessionEntries(context: unknown): readonly unknown[] {
  try {
    const raw = extensionField(context, "sessionManager");
    const getEntries = extensionField(raw, "getEntries");
    if (typeof getEntries !== "function") return [];
    const entries = (getEntries as () => unknown).call(raw);
    return Array.isArray(entries) ? entries : [];
  } catch {
    return [];
  }
}

/** Snapshot of a native Pi JSONL session file: header id + entry lines. */
interface SessionFileSnapshot {
  readonly sessionId?: string;
  readonly entries: readonly unknown[];
}

/**
 * Read a previous Pi session file without loading the host SDK. The first
 * `{ type: "session" }` object is the header; every other parsed JSON object
 * is treated as a session entry (malformed/non-object lines are ignored).
 */
function readSessionFileSnapshot(filePath: string): SessionFileSnapshot | undefined {
  try {
    const raw = readFileSync(filePath, "utf-8");
    let sessionId: string | undefined;
    const entries: unknown[] = [];
    for (const line of raw.split(/\r?\n/)) {
      if (line.trim().length === 0) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        continue;
      }
      if (!isExtensionRecord(parsed)) continue;
      if (parsed.type === "session") {
        if (typeof parsed.id === "string" && parsed.id.length > 0) {
          sessionId = parsed.id;
        }
        continue;
      }
      entries.push(parsed);
    }
    return { ...(sessionId === undefined ? {} : { sessionId }), entries };
  } catch {
    return undefined;
  }
}

/**
 * Wire the role switcher into a Pi extension runtime.
 *
 * Registers the `/role` command, the cycle shortcut, the per-turn system-prompt
 * injection hook, and cross-session restore. All handlers are defensively
 * guarded so a missing/limited Pi API (e.g. print or JSON mode) degrades
 * gracefully instead of throwing into the Pi runtime.
 *
 * @param options - See {@link RoleSwitcherOptions}.
 */
export function wireRoleSwitcher(options: RoleSwitcherOptions): RoleSwitcherWireResult {
  const { pi, registrar } = options;
  const cycleShortcut = options.cycleShortcut ?? CYCLE_SHORTCUT;
  const activeAgent = options.activeAgent ?? createActiveAgentRef();
  const defaultRoleId = options.defaultRoleId;
  const log = createSubLogger("pi-role-switcher");

  if (typeof pi.on !== "function") {
    log.debug("Pi API lacks .on() — role switcher not wired");
    return { unsubscribe: () => {} };
  }
  const appendEntry = pi.appendEntry;
  const setModel = pi.setModel;

  const unsubscribers: Array<() => void> = [];
  let active = true;
  let shutdownUnsubscribe: (() => void) | undefined;
  /** Pre-role base model per session key ("" is the session-less slot). */
  const baseModels = new Map<string, BaseModelState>();

  const keyOf = (sessionId: string | undefined): string => sessionId ?? "";

  const cleanup = (): void => {
    if (!active) return;
    active = false;
    for (const unsubscribe of unsubscribers.splice(0)) {
      try {
        unsubscribe();
      } catch (err) {
        log.debug("Role switcher unsubscribe failed", { error: formatError(err) });
      }
    }
  };
  const subscribe = (
    eventName: PiEventType,
    handler: (event: unknown, ctx: unknown) => unknown,
  ): void => {
    const result = subscribeExtensionEvent(pi, eventName, handler);
    if (!result.ok) {
      log.debug("Role switcher subscription failed", {
        event: eventName,
        error: formatError(result.error),
      });
      return;
    }
    if (result.unsubscribe !== undefined) unsubscribers.push(result.unsubscribe);
  };

  /** Resolve the Pi session id from an event and/or extension context. */
  function resolveSessionId(event: unknown, ctx: unknown): string | undefined {
    const eventRecord = isExtensionRecord(event) ? event : {};
    return extensionEventSessionId(eventRecord, ctx) ?? extensionSessionId(pi.ctx);
  }

  /** List top-level switchable roles (`primary` or `all`) — excludes subagents. */
  function switchableRoles(): AgentDefinition[] {
    return registrar
      .getRegisteredAgents()
      .filter(isSwitchableRole)
      .sort((a, b) => a.id.localeCompare(b.id));
  }

  /** Look up a switchable role by exact id, then by case-insensitive name. */
  function findRole(query: string): AgentDefinition | undefined {
    const roles = switchableRoles();
    const q = query.trim();
    return (
      roles.find((r) => r.id === q) ??
      roles.find((r) => r.name.toLowerCase() === q.toLowerCase())
    );
  }

  /** Look up a registered role by id (restore/fork persistence paths). */
  function findRegisteredRole(id: string): AgentDefinition | undefined {
    return registrar.getRegisteredAgents().find((a) => a.id === id);
  }

  /** Look up a switchable top-level role for defaultRole. */
  function findDefaultRole(id: string): AgentDefinition | undefined {
    const role = findRegisteredRole(id);
    return role !== undefined && isSwitchableRole(role) ? role : undefined;
  }

  /** Handler context first, then the attached host context when distinct. */
  function uiContexts(ctx: unknown): PiExtensionContext[] {
    const contexts: PiExtensionContext[] = [];
    for (const candidate of [extensionContext(ctx), extensionContext(pi.ctx)]) {
      if (candidate !== undefined && !contexts.includes(candidate)) contexts.push(candidate);
    }
    return contexts;
  }

  /** Update the footer status indicator, if the UI supports it. */
  function setStatus(ctx: unknown, label: string | null): void {
    try {
      for (const context of uiContexts(ctx)) {
        if (context.hasUI && typeof context.ui?.setStatus === "function") {
          context.ui.setStatus(STATUS_KEY, label ?? "");
          return;
        }
      }
    } catch (err) {
      log.debug("setStatus failed", { error: formatError(err) });
    }
  }

  /** Resolve the host's live model value (context first, then attached pi ctx). */
  function currentModelValue(ctx: unknown): unknown {
    const fromCtx = extensionField(ctx, "model");
    if (fromCtx !== undefined) return fromCtx;
    return extensionField(pi.ctx, "model");
  }

  /** Resolve a provider/id pair through the host model registry (guarded). */
  function findRegisteredModel(
    ctx: unknown,
    provider: string,
    id: string,
  ): unknown {
    try {
      const registry =
        extensionField(ctx, "modelRegistry") ??
        extensionField(pi.ctx, "modelRegistry");
      if (!isExtensionRecord(registry)) return undefined;
      const find = registry.find;
      if (typeof find !== "function") return undefined;
      return (find as (provider: string, id: string) => unknown).call(
        registry,
        provider,
        id,
      );
    } catch (err) {
      log.debug("modelRegistry.find failed", {
        provider,
        id,
        error: formatError(err),
      });
      return undefined;
    }
  }

  /** Log and (when UI exists) surface a warning without throwing into Pi. */
  function warnModelFailure(
    ctx: unknown,
    message: string,
    details: Record<string, unknown>,
  ): void {
    log.warn(message, details);
    try {
      for (const context of uiContexts(ctx)) {
        if (context.hasUI === false) continue;
        if (typeof context.ui?.notify === "function") {
          context.ui.notify(message, "warning");
          return;
        }
      }
    } catch (err) {
      log.debug("model warning notification failed", {
        error: formatError(err),
      });
    }
  }

  /** Capture UI notify targets before any async host reload. */
  function captureNotifyTargets(
    ctx: unknown,
  ): Array<(message: string, type?: "info" | "warning" | "error") => void> {
    const targets: Array<{
      context: PiExtensionContext;
      notify: (message: string, type?: "info" | "warning" | "error") => void;
    }> = [];
    try {
      for (const context of uiContexts(ctx)) {
        if (context.hasUI === false) continue;
        const notify = context.ui?.notify;
        if (typeof notify === "function" && context.ui !== undefined) {
          targets.push({ context, notify: notify.bind(context.ui) });
        }
      }
    } catch (err) {
      log.debug("role switch reminder notification lookup failed", {
        error: formatError(err),
      });
    }
    return targets.map(({ notify }) => (message, type) => {
      try {
        notify(message, type ?? "info");
      } catch (err) {
        log.debug("role switch reminder notification failed", {
          error: formatError(err),
        });
      }
    });
  }

  /**
   * Refresh Pi's role-scoped resources after a user-initiated role switch.
   *
   * The host command-context `reload()` is invoked last and nothing after the
   * await touches `ctx` or `pi` (reload disposes this runtime). When the host
   * lacks `reload()` (or it rejects), the switch still succeeds and a concise
   * manual-reload reminder is logged/notified.
   */
  async function requestResourceRefresh(ctx: unknown): Promise<void> {
    const notifiers = captureNotifyTargets(ctx);
    const notify = (message: string, type: "info" | "warning" = "info"): void => {
      for (const target of notifiers) target(message, type);
    };
    const reload = extensionField(ctx, "reload");
    if (typeof reload === "function") {
      log.info("Role switch: requesting Pi host reload to refresh role-scoped resources");
      try {
        await (reload as (this: unknown) => Promise<void> | void).call(ctx);
      } catch (err) {
        log.warn("Role switch: Pi host reload failed", { error: formatError(err) });
        notify(
          "Rolebox: automatic reload failed — run /rolebox-reload or /reload to refresh role-scoped skills.",
          "warning",
        );
      }
      return;
    }
    log.info(
      "Role switch: host command context has no reload() — run /rolebox-reload or /reload to refresh role-scoped skills",
    );
    notify(
      "Rolebox: run /rolebox-reload or /reload to refresh role-scoped skills for the new role.",
    );
  }

  /** Remember the base model before the first role switch in a session. */
  function captureBaseModel(ctx: unknown, key: string): void {
    if (baseModels.has(key)) return;
    const state = modelStateOf(currentModelValue(ctx));
    if (state !== undefined) baseModels.set(key, state);
  }

  /**
   * Attempt to switch the active model to the role's model. Returns without
   * throwing; failures keep the current model and surface a visible warning.
   */
  async function applyModel(ctx: unknown, role: AgentDefinition): Promise<void> {
    const requested = role.model;
    if (requested === undefined || requested.length === 0 || requested === "default") {
      return;
    }
    const parsed = splitModel(requested);
    if (!parsed) {
      warnModelFailure(
        ctx,
        `Role "${role.name}" declares model "${requested}" which cannot be resolved — keeping the current model`,
        { role: role.id, model: requested, reason: "invalid-model-ref" },
      );
      return;
    }
    if (typeof setModel !== "function") {
      warnModelFailure(
        ctx,
        `Role "${role.name}" declares model "${requested}", but this Pi host cannot switch models — keeping the current model`,
        { role: role.id, model: requested, reason: "setModel-unavailable" },
      );
      return;
    }
    try {
      const model = findRegisteredModel(ctx, parsed.provider, parsed.id);
      if (!model) {
        warnModelFailure(
          ctx,
          `Role "${role.name}" model "${requested}" was not found in the Pi model registry — keeping the current model`,
          { role: role.id, model: requested, reason: "model-not-found" },
        );
        return;
      }
      const ok = await setModel.call(pi, model);
      if (!ok) {
        warnModelFailure(
          ctx,
          `Pi rejected the model switch to "${requested}" for role "${role.name}" — keeping the current model`,
          { role: role.id, model: requested, reason: "setModel-rejected" },
        );
      }
    } catch (err) {
      warnModelFailure(
        ctx,
        `Failed to switch to model "${requested}" for role "${role.name}" — keeping the current model`,
        { role: role.id, model: requested, error: formatError(err) },
      );
    }
  }

  /**
   * Restore the pre-role base model for one session and forget it. Safe when
   * no base model was captured, the model is already active, or the host
   * rejects the switch (a warning is surfaced instead of throwing).
   */
  async function restoreBaseModel(ctx: unknown, key: string): Promise<void> {
    const snapshot = baseModels.get(key);
    baseModels.delete(key);
    if (snapshot === undefined) return;
    const requested = `${snapshot.provider}/${snapshot.id}`;
    const current = modelStateOf(currentModelValue(ctx));
    if (
      current !== undefined &&
      current.provider === snapshot.provider &&
      current.id === snapshot.id
    ) {
      return;
    }
    if (typeof setModel !== "function") {
      warnModelFailure(
        ctx,
        `Could not restore the previous model "${requested}" — this Pi host cannot switch models; keeping the current model`,
        { model: requested, reason: "setModel-unavailable" },
      );
      return;
    }
    const model =
      snapshot.model ??
      findRegisteredModel(ctx, snapshot.provider, snapshot.id);
    if (!model) {
      warnModelFailure(
        ctx,
        `Could not restore the previous model "${requested}" — it was not found in the Pi model registry; keeping the current model`,
        { model: requested, reason: "model-not-found" },
      );
      return;
    }
    try {
      const ok = await setModel.call(pi, model);
      if (!ok) {
        warnModelFailure(
          ctx,
          `Pi rejected restoring the previous model "${requested}" — keeping the current model`,
          { model: requested, reason: "setModel-rejected" },
        );
      }
    } catch (err) {
      warnModelFailure(
        ctx,
        `Failed to restore the previous model "${requested}" — keeping the current model`,
        { model: requested, error: formatError(err) },
      );
    }
  }

  /** Persist the active-role selection into the session for cross-resume restore. */
  function persist(sessionId: string | undefined, id: string | null): void {
    try {
      if (typeof appendEntry === "function") {
        const data: Record<string, unknown> = { id };
        if (id !== null) {
          const baseModel = baseModels.get(keyOf(sessionId));
          if (baseModel !== undefined) {
            data.baseModel = { provider: baseModel.provider, id: baseModel.id };
          }
        }
        appendEntry.call(pi, ACTIVE_ROLE_ENTRY, data);
      }
    } catch (err) {
      log.debug("persist failed", { error: formatError(err) });
    }
  }

  /**
   * Activate a role by id (or clear when id is null) for one session. Sets
   * model, status, and optionally persists. The system prompt itself is
   * applied lazily in before_agent_start.
   */
  async function activate(
    ctx: unknown,
    id: string | null,
    opts: {
      sessionId?: string;
      persist?: boolean;
      announce?: boolean;
      captureBase?: boolean;
      /** Invoke host reload/reminder after a user-initiated switch (default true). */
      refresh?: boolean;
    } = {},
  ): Promise<boolean> {
    const sessionId = opts.sessionId;
    const key = keyOf(sessionId);
    const doPersist = opts.persist ?? true;
    const announce = opts.announce ?? true;
    const doRefresh = opts.refresh ?? true;

    if (id === null) {
      await restoreBaseModel(ctx, key);
      activeAgent.setForSession(sessionId, null);
      setStatus(ctx, null);
      if (doPersist) persist(sessionId, null);
      const context = extensionContext(ctx) ?? extensionContext(pi.ctx);
      if (announce && context?.hasUI) {
        context.ui?.notify?.("Role cleared — using base agent", "info");
      }
      if (doRefresh) await requestResourceRefresh(ctx);
      return true;
    }

    const role = findRegisteredRole(id);
    if (!role) {
      const context = extensionContext(ctx) ?? extensionContext(pi.ctx);
      if (announce && context?.hasUI) context.ui?.notify?.(`Unknown role: ${id}`, "warning");
      return false;
    }

    if ((opts.captureBase ?? true) && activeAgent.get(sessionId) === null) {
      captureBaseModel(ctx, key);
    }
    activeAgent.setForSession(sessionId, role.id);
    await applyModel(ctx, role);
    setStatus(ctx, `role: ${role.name}`);
    if (doPersist) persist(sessionId, role.id);
    const context = extensionContext(ctx) ?? extensionContext(pi.ctx);
    if (announce && context?.hasUI) {
      context.ui?.notify?.(`Switched to ${role.name} (${role.id})`, "info");
    }
    log.info("Active role switched", { role: role.id, model: role.model, ...(sessionId ? { sessionId } : {}) });
    if (doRefresh) await requestResourceRefresh(ctx);
    return true;
  }

  /**
   * Apply a persisted/inherited/default selection to a session without
   * announcing it. Own-session restores do not re-persist; a default-role or
   * fork-inherited selection is written as the session's own entry so later
   * reload/resume and forks inherit it. Model, status and prompt state stay
   * consistent; unknown persisted roles resolve to the base agent.
   */
  async function applySelection(
    ctx: unknown,
    sessionId: string | undefined,
    key: string,
    selection: PersistedSelection,
    meta: {
      readonly source: string;
      readonly parentSessionFile?: string;
      readonly persist?: boolean;
    },
  ): Promise<void> {
    const shouldPersist = meta.persist === true;
    if (selection.id === null) {
      baseModels.delete(key);
      activeAgent.setForSession(sessionId, null);
      setStatus(ctx, null);
      if (shouldPersist) persist(sessionId, null);
      log.info("Restored explicit base-agent selection", {
        ...(sessionId ? { sessionId } : {}),
        source: meta.source,
      });
      return;
    }
    const role = findRegisteredRole(selection.id);
    if (!role) {
      baseModels.delete(key);
      activeAgent.setForSession(sessionId, null);
      setStatus(ctx, null);
      log.warn("Persisted active role is no longer registered — keeping base agent", {
        role: selection.id,
        ...(sessionId ? { sessionId } : {}),
        source: meta.source,
      });
      return;
    }
    if (selection.baseModel !== undefined) {
      baseModels.set(key, selection.baseModel);
    } else {
      baseModels.delete(key);
    }
    const restored = await activate(ctx, role.id, {
      sessionId,
      persist: shouldPersist,
      announce: false,
      captureBase: false,
      refresh: false,
    });
    if (restored) {
      log.info(
        meta.source === "fork"
          ? "Inherited active role from parent session"
          : "Restored active role from session",
        {
          role: role.id,
          ...(sessionId ? { sessionId } : {}),
          ...(meta.parentSessionFile ? { parentSessionFile: meta.parentSessionFile } : {}),
        },
      );
    }
  }

  /**
   * Resolve a fork session's inherited selection from the host-exposed
   * `previousSessionFile` (or explicit previous entries). The parent's
   * in-memory selection takes precedence when the file header names a known
   * parent session; otherwise the parent's last persisted entry is used.
   */
  function resolveForkSelection(
    eventRecord: Record<string, unknown>,
  ): { readonly selection: PersistedSelection; readonly parentSessionFile: string } | undefined {
    const previousFile = extensionNonEmptyString(eventRecord, "previousSessionFile");
    const previousSessionId = extensionNonEmptyString(eventRecord, "previousSessionId");
    const rawEntries = extensionField(eventRecord, "previousSessionEntries");
    const snapshot = previousFile === undefined ? undefined : readSessionFileSnapshot(previousFile);
    const entries = Array.isArray(rawEntries)
      ? (rawEntries as readonly unknown[])
      : snapshot?.entries ?? [];
    const persisted = extractPersistedSelection(entries);
    const parentSessionId = previousSessionId ?? snapshot?.sessionId;
    if (parentSessionId !== undefined && activeAgent.has(parentSessionId)) {
      const parentRole = activeAgent.get(parentSessionId);
      const parentBase =
        baseModels.get(keyOf(parentSessionId)) ??
        (parentRole !== null ? persisted?.baseModel : undefined);
      const selection: PersistedSelection =
        parentRole === null
          ? { id: null }
          : parentBase === undefined
            ? { id: parentRole }
            : { id: parentRole, baseModel: parentBase };
      return { selection, parentSessionFile: previousFile ?? parentSessionId };
    }
    if (persisted === undefined) return undefined;
    return { selection: persisted, parentSessionFile: previousFile ?? "<previousSessionEntries>" };
  }

  // ── /role command ─────────────────────────────────────────────────────

  const registerCommand = pi.registerCommand;
  if (typeof registerCommand === "function") {
    registerCommand.call(pi, "role", {
      description: "Switch the active rolebox role (arg, selector, or 'none' to clear)",
      handler: async (args: string, ctx: unknown) => {
        const arg = (args ?? "").trim();
        const context = extensionContext(ctx) ?? extensionContext(pi.ctx);
        const sessionId = resolveSessionId(undefined, ctx);

        if (arg === "none" || arg === "off" || arg === "clear") {
          await activate(ctx, null, { sessionId });
          return;
        }

        if (arg) {
          const role = findRole(arg);
          if (!role) {
            context?.ui?.notify?.(`Unknown role: ${arg}`, "warning");
            return;
          }
          await activate(ctx, role.id, { sessionId });
          return;
        }

        // No arg — interactive selector.
        const roles = switchableRoles();
        if (roles.length === 0) {
          context?.ui?.notify?.("No roles available", "warning");
          return;
        }
        if (!context?.hasUI || typeof context.ui?.select !== "function") {
          context?.ui?.notify?.(
            `Available roles: ${roles.map((r) => r.id).join(", ")}`,
            "info",
          );
          return;
        }

        const labels = roles.map((r) => `${r.name} (${r.id}) — ${r.description}`);
        const choice = await context.ui.select("Switch to role:", [
          ...labels,
          "· clear active role ·",
        ]);
        if (!choice) return;
        const idx = labels.indexOf(choice);
        if (idx === -1) {
          await activate(ctx, null, { sessionId });
          return;
        }
        await activate(ctx, roles[idx].id, { sessionId });
      },
    });
    log.debug("/role command registered");
  }

  // ── Ctrl+Shift+R cycle shortcut ─────────────────────────────────────────

  const registerShortcut = pi.registerShortcut;
  if (typeof registerShortcut === "function") {
    registerShortcut.call(pi, cycleShortcut, {
      description: "Cycle to the next rolebox role",
      handler: async (ctx: unknown) => {
        const roles = switchableRoles();
        if (roles.length === 0) return;
        const sessionId = resolveSessionId(undefined, ctx);
        const currentId = activeAgent.get(sessionId);
        const current = currentId
          ? roles.findIndex((r) => r.id === currentId)
          : -1;
        const next = roles[(current + 1) % roles.length];
        await activate(ctx, next.id, { sessionId });
      },
    });
    log.debug("Role cycle shortcut registered", { shortcut: cycleShortcut });
  }

  // ── Per-turn system prompt injection ────────────────────────────────────

  // `satisfies PiEventType` keeps the hook name checked against the host's Extension API
  // union even though `pi` is a structural optional-peer surface (see the module doc).
  subscribe("before_agent_start" satisfies PiEventType, async (event: unknown, ctx: unknown) => {
    if (!active) return undefined;
    const sessionId = resolveSessionId(event, ctx);
    const activeRoleId = activeAgent.get(sessionId);
    if (!activeRoleId) return undefined;
    try {
      const role = findRegisteredRole(activeRoleId);
      if (!role) return undefined;
      const current = extensionString(event, "systemPrompt") ?? "";
      return { systemPrompt: `${current}\n\n${role.systemPrompt}` };
    } catch (err) {
      log.debug("before_agent_start injection failed", { error: formatError(err) });
      return undefined;
    }
  });

  // ── Cross-session restore ───────────────────────────────────────────────

  subscribe("session_start" satisfies PiEventType, async (event: unknown, ctx: unknown) => {
    if (!active) return;
    try {
      const eventRecord = isExtensionRecord(event) ? event : {};
      const context = extensionContext(ctx) ?? extensionContext(pi.ctx);
      const sessionId = resolveSessionId(eventRecord, ctx);
      const key = keyOf(sessionId);
      const reason = extensionString(eventRecord, "reason");

      const ownSelection = extractPersistedSelection(safeSessionEntries(context));
      if (ownSelection !== undefined) {
        await applySelection(ctx, sessionId, key, ownSelection, { source: "session" });
        return;
      }

      if (reason === "fork") {
        const inherited = resolveForkSelection(eventRecord);
        if (inherited !== undefined) {
          await applySelection(ctx, sessionId, key, inherited.selection, {
            source: "fork",
            parentSessionFile: inherited.parentSessionFile,
            persist: true,
          });
        }
        return;
      }

      if (reason === "new" || reason === "startup") {
        // A child Pi process is seeded through ROLEBOX_ACTIVE_AGENT; its role
        // is fixed for the process and must not be replaced by the project
        // default. An explicit in-memory selection/clear also wins.
        if (activeAgent.getDefault() !== null) return;
        if (activeAgent.has(sessionId)) return;
        if (defaultRoleId === undefined) return;
        const role = findDefaultRole(defaultRoleId);
        if (role === undefined) {
          log.warn("Configured defaultRole is not a registered switchable role — ignoring", {
            defaultRole: defaultRoleId,
            ...(sessionId ? { sessionId } : {}),
          });
          return;
        }
        const applied = await activate(ctx, role.id, {
          sessionId,
          persist: true,
          announce: false,
          captureBase: true,
          refresh: false,
        });
        if (applied) {
          log.info("Activated default role for new session", {
            role: role.id,
            ...(sessionId ? { sessionId } : {}),
          });
        }
      }
    } catch (err) {
      log.debug("session_start restore failed", { error: formatError(err) });
    }
  });

  // Release our own subscriptions when the host tears the extension runtime
  // down / reloads it (the entry point does not retain a switcher handle).
  const shutdownSubscription = subscribeExtensionEvent(
    pi,
    "session_shutdown" satisfies PiEventType,
    () => {
      cleanup();
    },
  );
  if (shutdownSubscription.ok) {
    shutdownUnsubscribe = shutdownSubscription.unsubscribe;
  } else {
    log.debug("Role switcher session_shutdown subscription failed", {
      error: formatError(shutdownSubscription.error),
    });
  }

  log.info("Role switcher wired", {
    roles: switchableRoles().length,
    cycleShortcut,
  });

  return {
    unsubscribe: () => {
      cleanup();
      const shutdown = shutdownUnsubscribe;
      shutdownUnsubscribe = undefined;
      if (shutdown !== undefined) {
        try {
          shutdown();
        } catch (err) {
          log.debug("Role switcher shutdown unsubscribe failed", {
            error: formatError(err),
          });
        }
      }
    },
  };
}
