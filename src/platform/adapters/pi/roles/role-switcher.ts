/**
 * PiRoleSwitcher — in-session "switch active role" capability for the Pi platform.
 *
 * Pi is a minimal single-agent harness with no built-in agent picker. rolebox
 * already resolves every role into an {@link AgentDefinition} (id, name,
 * description, systemPrompt, model) and registers them on the
 * {@link PiAgentRegistrar}. This module turns that registry into an
 * opencode-style role switcher, implemented purely through Pi's extension API:
 *
 *   - `/role [name]`      — pick a primary role via arg or interactive selector
 *   - `/role none|off`    — clear the active role (back to the base agent)
 *   - `Ctrl+Shift+R`      — cycle to the next primary role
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
 * This lives in the Pi adapter only. opencode has its own native agent picker
 * and is unaffected. Gated by `PlatformCapabilities.hasRoleSwitch`.
 *
 * `pi` is typed through the minimal structural {@link PiExtensionRoleSwitcherHost}
 * surface: the host is an optional peer dependency, so only the methods/properties
 * this adapter touches are named, all optional for degraded hosts.
 *
 * @module
 */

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
  extensionField,
  extensionString,
  isExtensionRecord,
  subscribeExtensionEvent,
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

/** Default shortcut for cycling through primary roles. */
const CYCLE_SHORTCUT = "ctrl+shift+r";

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
   * Shared active-agent ref bridging the switched role into the dispatch
   * tool's "direct child" gate. When omitted, a private ref is created (the
   * switcher still works, but dispatch scoping is not shared).
   */
  activeAgent?: ActiveAgentRef;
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
  /** Model active before the first role switch; undefined in base state. */
  let baseModel: BaseModelState | undefined;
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

  /** List primary (top-level) roles — the only switchable targets. */
  function primaryRoles(): AgentDefinition[] {
    return registrar
      .getRegisteredAgents()
      .filter((a) => (a.mode ?? RoleMode.Primary) === RoleMode.Primary)
      .sort((a, b) => a.id.localeCompare(b.id));
  }

  /** Look up a primary role by exact id, then by case-insensitive name. */
  function findRole(query: string): AgentDefinition | undefined {
    const roles = primaryRoles();
    const q = query.trim();
    return (
      roles.find((r) => r.id === q) ??
      roles.find((r) => r.name.toLowerCase() === q.toLowerCase())
    );
  }

  /** Update the footer status indicator, if the UI supports it. */
  function setStatus(ctx: unknown, label: string | null): void {
    try {
      const context = extensionContext(ctx) ?? extensionContext(pi.ctx);
      if (context?.hasUI && typeof context.ui?.setStatus === "function") {
        context.ui.setStatus(STATUS_KEY, label ?? "");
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

  /** Remember the base model before the first role switch. */
  function captureBaseModel(ctx: unknown): void {
    if (baseModel !== undefined) return;
    const state = modelStateOf(currentModelValue(ctx));
    if (state !== undefined) baseModel = state;
  }

  /** Attempt to switch the active model to the role's model. */
  async function applyModel(ctx: unknown, role: AgentDefinition): Promise<void> {
    const parsed = splitModel(role.model);
    if (!parsed) return;
    try {
      const model = findRegisteredModel(ctx, parsed.provider, parsed.id);
      if (model && typeof setModel === "function") {
        const ok = await setModel.call(pi, model);
        if (!ok) {
          log.debug("setModel returned false", { role: role.id, model: role.model });
        }
      } else {
        log.debug("Model not found in registry — keeping current model", {
          role: role.id,
          model: role.model,
        });
      }
    } catch (err) {
      log.debug("applyModel failed", { role: role.id, error: formatError(err) });
    }
  }

  /**
   * Restore the pre-role base model and forget it. Safe when no base model was
   * captured, the model is already active, or the host rejects the switch.
   */
  async function restoreBaseModel(ctx: unknown): Promise<void> {
    const snapshot = baseModel;
    baseModel = undefined;
    if (snapshot === undefined) return;
    if (typeof setModel !== "function") return;
    const current = modelStateOf(currentModelValue(ctx));
    if (
      current !== undefined &&
      current.provider === snapshot.provider &&
      current.id === snapshot.id
    ) {
      return;
    }
    const model =
      snapshot.model ??
      findRegisteredModel(ctx, snapshot.provider, snapshot.id);
    if (!model) {
      log.debug("Base model not found in registry — keeping current model", {
        model: `${snapshot.provider}/${snapshot.id}`,
      });
      return;
    }
    try {
      const ok = await setModel.call(pi, model);
      if (!ok) {
        log.debug("setModel returned false while restoring base model", {
          model: `${snapshot.provider}/${snapshot.id}`,
        });
      }
    } catch (err) {
      log.debug("restoreBaseModel failed", {
        model: `${snapshot.provider}/${snapshot.id}`,
        error: formatError(err),
      });
    }
  }

  /** Persist the active-role selection into the session for cross-resume restore. */
  function persist(id: string | null): void {
    try {
      if (typeof appendEntry === "function") {
        const data: Record<string, unknown> = { id };
        if (id !== null && baseModel !== undefined) {
          data.baseModel = { provider: baseModel.provider, id: baseModel.id };
        }
        appendEntry.call(pi, ACTIVE_ROLE_ENTRY, data);
      }
    } catch (err) {
      log.debug("persist failed", { error: formatError(err) });
    }
  }

  /**
   * Activate a role by id (or clear when id is null). Sets model, status, and
   * persists. The system prompt itself is applied lazily in before_agent_start.
   */
  async function activate(
    ctx: unknown,
    id: string | null,
    opts: { persist?: boolean; announce?: boolean; captureBase?: boolean } = {},
  ): Promise<boolean> {
    const doPersist = opts.persist ?? true;
    const announce = opts.announce ?? true;

    if (id === null) {
      await restoreBaseModel(ctx);
      activeAgent.set(null);
      setStatus(ctx, null);
      if (doPersist) persist(null);
      const context = extensionContext(ctx);
      if (announce && context?.hasUI) {
        context.ui?.notify?.("Role cleared — using base agent", "info");
      }
      return true;
    }

    const role = registrar.getRegisteredAgents().find((a) => a.id === id);
    if (!role) {
      const context = extensionContext(ctx);
      if (announce && context?.hasUI) context.ui?.notify?.(`Unknown role: ${id}`, "warning");
      return false;
    }

    if ((opts.captureBase ?? true) && activeAgent.get() === null) {
      captureBaseModel(ctx);
    }
    activeAgent.set(role.id);
    await applyModel(ctx, role);
    setStatus(ctx, `role: ${role.name}`);
    if (doPersist) persist(role.id);
    const context = extensionContext(ctx);
    if (announce && context?.hasUI) {
      context.ui?.notify?.(`Switched to ${role.name} (${role.id})`, "info");
    }
    log.info("Active role switched", { role: role.id, model: role.model });
    return true;
  }

  // ── /role command ─────────────────────────────────────────────────────

  const registerCommand = pi.registerCommand;
  if (typeof registerCommand === "function") {
    registerCommand.call(pi, "role", {
      description: "Switch the active rolebox role (arg, selector, or 'none' to clear)",
      handler: async (args: string, ctx: unknown) => {
        const arg = (args ?? "").trim();
        const context = extensionContext(ctx);

        if (arg === "none" || arg === "off" || arg === "clear") {
          await activate(ctx, null);
          return;
        }

        if (arg) {
          const role = findRole(arg);
          if (!role) {
            context?.ui?.notify?.(`Unknown role: ${arg}`, "warning");
            return;
          }
          await activate(ctx, role.id);
          return;
        }

        // No arg — interactive selector.
        const roles = primaryRoles();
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
          await activate(ctx, null);
          return;
        }
        await activate(ctx, roles[idx].id);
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
        const roles = primaryRoles();
        if (roles.length === 0) return;
        const current = activeAgent.get()
          ? roles.findIndex((r) => r.id === activeAgent.get())
          : -1;
        const next = roles[(current + 1) % roles.length];
        await activate(ctx, next.id);
      },
    });
    log.debug("Role cycle shortcut registered", { shortcut: cycleShortcut });
  }

  // ── Per-turn system prompt injection ────────────────────────────────────

  // `satisfies PiEventType` keeps the hook name checked against the host's Extension API
  // union even though `pi` is a structural optional-peer surface (see the module doc).
  subscribe("before_agent_start" satisfies PiEventType, async (event: unknown) => {
    if (!active) return undefined;
    const activeRoleId = activeAgent.get();
    if (!activeRoleId) return undefined;
    try {
      const role = registrar.getRegisteredAgents().find((a) => a.id === activeRoleId);
      if (!role) return undefined;
      const current = extensionString(event, "systemPrompt") ?? "";
      return { systemPrompt: `${current}\n\n${role.systemPrompt}` };
    } catch (err) {
      log.debug("before_agent_start injection failed", { error: formatError(err) });
      return undefined;
    }
  });

  // ── Cross-session restore ───────────────────────────────────────────────

  subscribe("session_start" satisfies PiEventType, async (_event: unknown, ctx: unknown) => {
    if (!active) return;
    try {
      const context = extensionContext(ctx) ?? extensionContext(pi.ctx);
      const rawEntries = context?.sessionManager?.getEntries?.();
      const entries: readonly unknown[] = Array.isArray(rawEntries) ? rawEntries : [];
      // Find the most recent persisted active-role entry.
      let restoredId: string | null | undefined;
      let restoredBase: BaseModelState | undefined;
      for (let i = entries.length - 1; i >= 0; i--) {
        const e = entries[i];
        const type = extensionField(e, "customType") ?? extensionField(e, "type");
        if (type !== ACTIVE_ROLE_ENTRY) continue;
        const data = extensionField(e, "data");
        // `{ id: null }` is an explicit clear; do NOT fall back to the host
        // custom entry's own `id` (the session-entry id, not a role id).
        const hasDataId = isExtensionRecord(data) && "id" in data;
        const rawId = hasDataId
          ? extensionField(data, "id")
          : extensionField(e, "id");
        if (rawId === null) {
          restoredId = null;
        } else if (typeof rawId === "string" && rawId.length > 0) {
          restoredId = rawId;
        } else {
          restoredId = null;
        }
        restoredBase =
          restoredId === null ? undefined : persistedBaseModelOf(data);
        break;
      }
      if (restoredId === undefined) return;
      if (restoredId === null) {
        baseModel = undefined;
        activeAgent.set(null);
        setStatus(ctx, null);
        return;
      }
      // Restore the recorded base model ref (if any) without capturing the
      // role's already-active model as the base, then activate without
      // re-persisting or re-announcing.
      baseModel = restoredBase;
      const restored = await activate(ctx, restoredId, {
        persist: false,
        announce: false,
        captureBase: false,
      });
      if (restored) {
        log.info("Restored active role from session", { role: restoredId });
      } else {
        log.warn("Persisted active role is no longer registered — keeping base agent", {
          role: restoredId,
        });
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
    roles: primaryRoles().length,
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
