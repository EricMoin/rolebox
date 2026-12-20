/**
 * PlatformCapabilities — declares what the host platform supports.
 *
 * Used for graceful degradation: features check capabilities before
 * attempting operations the platform may not support.
 */

export interface PlatformCapabilities {
  /** Platform supports background/async task dispatch. */
  hasBackgroundTasks: boolean;
  /** Platform supports session forking/branching. */
  hasSessionFork: boolean;
  /** Platform supports session creation (spawning new sessions). */
  hasSessionCreate: boolean;
  /** Platform supports session abort. */
  hasSessionAbort: boolean;
  /** Platform supports persistent agent file registration. */
  hasAgentFileSync: boolean;
  /** Platform supports multi-step tool execution (tool chaining). */
  hasMultiStepTools: boolean;
  /** Platform supports event streaming. */
  hasEventStream: boolean;
  /** Platform supports session status polling. */
  hasSessionStatus: boolean;
  /** Platform supports in-session active-role switching (Pi role switcher). */
  hasRoleSwitch: boolean;
  /** Platform identifier for logging and diagnostics. */
  platformId: string;
}

/**
 * Full-reference capability set for tests and compatibility planning: every
 * host-integration feature except in-session role switching is declared
 * available.
 *
 * This is NOT a production host declaration. The shipped OpenCode host is
 * OpenCode 2.x, whose real limits are declared by {@link opencodeCapabilities}.
 * Tests that exercise a host-independent feature gate against a permissive
 * platform use this helper explicitly instead of inheriting a capability set
 * by omission.
 */
export function fullCapabilities(platformId = "opencode"): PlatformCapabilities {
  return {
    hasBackgroundTasks: true,
    hasSessionFork: true,
    hasSessionCreate: true,
    hasSessionAbort: true,
    hasAgentFileSync: true,
    hasMultiStepTools: true,
    hasEventStream: true,
    hasSessionStatus: true,
    hasRoleSwitch: false,
    platformId,
  };
}

/**
 * Minimal capabilities for platforms with limited support.
 * Use as a starting point for new platform adapters.
 */
export function minimalCapabilities(platformId: string): PlatformCapabilities {
  return {
    hasBackgroundTasks: false,
    hasSessionFork: false,
    hasSessionCreate: false,
    hasSessionAbort: false,
    hasAgentFileSync: false,
    hasMultiStepTools: true,
    hasEventStream: false,
    hasSessionStatus: false,
    hasRoleSwitch: false,
    platformId,
  };
}

/**
 * Capabilities for the Pi coding agent platform (pi.dev).
 *
 * Session create/abort run through `PiProcessSessionAdapter` (spawned Pi
 * child processes) and session fork/list/read run through the native Pi JSONL
 * session adapter; in-session role switching is the extension's `/role`
 * switcher. Background dispatch, event streaming and multi-step tools are
 * supported; only persistent host agent-file sync is absent (Pi agents are
 * registered in memory by `PiAgentRegistrar`).
 */
export function piCapabilities(): PlatformCapabilities {
  return {
    hasBackgroundTasks: true,
    hasSessionFork: true,
    hasSessionCreate: true,
    hasSessionAbort: true,
    hasAgentFileSync: false,
    hasMultiStepTools: true,
    hasEventStream: true,
    hasSessionStatus: true,
    hasRoleSwitch: true,
    platformId: "pi",
  };
}

/**
 * Capabilities declared for the dsh platform. Values reflect what the dsh
 * adapters actually support (session fork/create/status via the SessionStore
 * adapter; event streaming via the event bus; in-session active-role
 * switching via the DshRoleSwitcher + the `/rolebox` host routes). Currently
 * advisory — `buildCanonicalTools` documents that capabilities are "not
 * consulted in Phase 1 tool assembly" — but kept honest for future consumers.
 */
export function dshCapabilities(): PlatformCapabilities {
  return {
    platformId: "dsh",
    hasBackgroundTasks: false,
    hasSessionFork: true,
    hasSessionCreate: true,
    hasSessionAbort: false,
    hasAgentFileSync: false,
    hasMultiStepTools: true,
    hasEventStream: true,
    hasSessionStatus: true,
    hasRoleSwitch: true,
  };
}

/**
 * Capabilities for the Codex platform.
 *
 * Session execution and event observation use the app-server adapter. Native
 * UI conversations remain owned by Codex; these flags do not imply UI hooks
 * or an in-session role switcher.
 */
export function codexCapabilities(): PlatformCapabilities {
  return {
    platformId: "codex", hasBackgroundTasks: true, hasSessionFork: true,
    hasSessionCreate: true, hasSessionAbort: true, hasAgentFileSync: true,
    hasMultiStepTools: true, hasEventStream: true, hasSessionStatus: true,
    hasRoleSwitch: false,
  };
}

/**
 * Capabilities for the Antigravity platform.
 *
 * Antigravity integrates through a native plugin bundle (MCP server, lifecycle
 * hooks, custom agent Markdown files, skills and rules) plus the local
 * `ConversationService` Connect API for session listing, status, creation and
 * declared-graph workers. `ConversationService` does not expose a native fork
 * or abort RPC, and MCP/hooks have no streaming event bus, so those three flags
 * stay `false`. In-session role switching is supported via `role_switch` and
 * the `SessionStart` / `PreInvocation` / `PreToolUse` lifecycle hooks.
 */
export function antigravityCapabilities(): PlatformCapabilities {
  return {
    platformId: "antigravity",
    hasBackgroundTasks: true,
    hasSessionFork: false,
    hasSessionCreate: true,
    hasSessionAbort: false,
    hasAgentFileSync: true,
    hasMultiStepTools: true,
    hasEventStream: false,
    hasSessionStatus: true,
    hasRoleSwitch: true,
  };
}

/**
 * Capabilities declared for the OpenCode 2.x plugin surface
 * (`@opencode/plugin@2.0.18`, consumed by `src/entries/opencode2.ts`).
 *
 * `platformId` stays `"opencode"` on purpose: the config directory
 * (`~/.config/opencode`), the global skills directory and the model catalog
 * keep their established paths. The capability set is declared here instead of
 * inherited from a generic fallback.
 *
 * Every flag is set from the published 2.0.18 declarations:
 *
 *  - `hasSessionFork: false` — the plugin session domain is a `Pick` of the
 *    HTTP client and does not include `fork`; it lists create/get/switchAgent/
 *    switchModel/prompt/generate/command/synthetic/interrupt/update/move/wait/
 *    context only (node_modules/@opencode/plugin/dist/promise/session.d.ts:143-145).
 *  - `hasSessionStatus: false` — the same `Pick` exposes no `status` call, so a
 *    session's busy/idle state cannot be polled; `session.status` still arrives
 *    on the event stream (`hasEventStream`).
 *  - `hasAgentFileSync: false` — agents are registered in-process through
 *    `ctx.agent.transform` → `AgentEditor.update(id, fn)`, and the editor has no
 *    `add` (…/promise/agent.d.ts:5-11): there is no agent file to write or read
 *    back.
 *  - `hasRoleSwitch: false` — the host exposes no in-session role switcher
 *    surface (no host routes; `ctx.session.switchAgent` switches the running
 *    agent programmatically, it does not offer the user a role picker), so
 *    rolebox's Pi-only role switcher stays off.
 *
 * The `true` flags: `hasSessionCreate` (`session.create`, which
 * DispatchService gates on — src/core/services/dispatch-service.ts:79-86),
 * `hasSessionAbort` (`session.interrupt`), `hasBackgroundTasks` (dispatch runs
 * on rolebox's own background tasks over `session.prompt`),
 * `hasMultiStepTools` (`ctx.tool.transform` registers tools with a promise
 * `execute` — src/platform/adapters/opencode2/tool-factory.ts:120-169) and
 * `hasEventStream` (`ctx.event.subscribe()` yields an `AsyncIterable` of
 * events — …/promise/event.d.ts:2-3).
 */
export function opencodeCapabilities(): PlatformCapabilities {
  return {
    platformId: "opencode",
    hasSessionCreate: true,
    hasSessionAbort: true,
    hasBackgroundTasks: true,
    hasMultiStepTools: true,
    hasEventStream: true,
    hasSessionFork: false,
    hasSessionStatus: false,
    hasAgentFileSync: false,
    hasRoleSwitch: false,
  };
}

/**
 * Build the message shown by degraded dispatch stub tools.
 *
 * The platform is named so an operator knows which host could not create
 * sessions; a host that did not declare an id (resolving to the minimal
 * capability set) is described as "this host" rather than being told it is
 * some other platform.
 */
export function sessionCreateUnavailableMessage(platformId: string): string {
  const where = platformId && platformId !== "unknown" ? `on ${platformId}` : "on this host";
  return `Dispatch is not available ${where} — session create is not supported.`;
}
