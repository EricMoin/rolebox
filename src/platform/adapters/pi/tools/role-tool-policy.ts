/**
 * Pi general role tool-policy enforcement — `src/platform/adapters/pi/tools/role-tool-policy.ts`
 *
 * Pi's built-in tools (`bash`, `read`, `write`, `edit`, `grep`, `find`, `ls`,
 * ...) execute inside the host and never reach `PiToolFactory`, so the host
 * `tool_call` event is the only place their calls can be refused before
 * execution. Compiled rolebox tools are additionally wrapped by the
 * tool-execution interceptor (`tool-interceptor.ts`), and worker-channel calls
 * carry their own known agent. This module owns the ONE evaluator both paths
 * share so they cannot drift:
 *
 *   - the base agent (no active role) is unrestricted;
 *   - a role id that does not resolve fails closed;
 *   - child subagent roles are skipped (spawned children run under their own
 *     tool allowlist / worker grant, matching DSH);
 *   - role tool-discovery entries are not blocked;
 *   - computer-use and browse-use family tools, when their family seam is
 *     enabled, stay owned by that family's own grant decision;
 *   - every other tool is checked against the role's `tools:` map with the
 *     shared exact/alias/longest-wildcard rule (`roleToolRule`);
 *   - a throwing lookup fails closed.
 *
 * @module
 */

import type { ResolvedRole } from "../../../../types.ts";
import { appendCorrection } from "../../../../hooks/context.ts";
import type { HookState } from "../../../../hooks/state.ts";
import { isBrowseToolName } from "../../../../loader/browse-grants.ts";
import { isComputerToolName } from "../../../../loader/computer-grants.ts";
import { createSubLogger } from "../../../../logger.ts";
import { findRoleAgent } from "../../../../utils/role-visibility.ts";
import { roleToolRule } from "../../../role-tool-rule.ts";
import {
  extensionEventAgent,
  extensionEventSessionId,
  extensionNonEmptyString,
  isExtensionRecord,
  subscribeExtensionEvent,
  type PiExtensionEventHost,
} from "../extension-api.ts";
import type { PiEventType } from "../hooks/event-bridge.ts";

const log = createSubLogger("pi-role-tool-policy");

/** Call-time lookup of the acting role and the currently resolved roles. */
export interface PiRoleToolPolicy {
  /**
   * The role id acting in a session, or `null` for the base agent. An
   * explicit event/context `agent` wins over the session-scoped selection
   * when the host supplies one.
   */
  activeRoleFor(sessionID: string, agent?: string): string | null | undefined;
  /** The CURRENT resolved roles (read at call time so a role reload is seen). */
  roles(): readonly ResolvedRole[];
}

/** Which family policy seams are enabled on this Pi host instance. */
export interface PiRoleToolFamilySeams {
  readonly browseUseEnabled: boolean;
  readonly computerUseEnabled: boolean;
}

/** Outcome of enforcing the acting role's `tools:` map for one call. */
export type PiRoleToolPolicyDecision =
  | { readonly denied: false }
  | { readonly denied: true; readonly reason: string };

/** Role tool-discovery entries describe the role's own authorized surface. */
function isRoleDiscoveryTool(name: string): boolean {
  return name === "role_tools" || name === "rb_role_tools" || name === "graph_worker_tools";
}

/** A resolved subagent id (child role) is governed by its own tool grant. */
function isChildRole(role: ResolvedRole | { parentId?: unknown }): boolean {
  return typeof (role as { parentId?: unknown }).parentId === "string";
}

function deny(tool: string, sessionID: string, reason: string): PiRoleToolPolicyDecision {
  log.warn("role tool denied", { tool, sessionID, reason });
  return { denied: true, reason };
}

/**
 * Evaluate the acting top-level role's `tools:` map for one tool name.
 * Never throws: lookup failures are logged and returned as a fail-closed
 * denial so no caller can accidentally turn an exception into an allow.
 */
export function evaluatePiRoleToolPolicy(
  tool: string,
  sessionID: string,
  policy: PiRoleToolPolicy,
  familySeams: PiRoleToolFamilySeams,
  explicitAgent?: string,
): PiRoleToolPolicyDecision {
  if (isRoleDiscoveryTool(tool)) return { denied: false };
  try {
    const roleId = policy.activeRoleFor(sessionID, explicitAgent);
    if (typeof roleId !== "string" || roleId.length === 0) return { denied: false };
    const role = findRoleAgent(policy.roles(), roleId);
    if (role === undefined) {
      return deny(
        tool,
        sessionID,
        `Tool ${JSON.stringify(tool)} was refused because the active role ` +
          `${JSON.stringify(roleId)} is not in the resolved role set (fail closed).`,
      );
    }
    if (isChildRole(role)) return { denied: false };
    // An enabled family seam owns its family's rule (including
    // collision-safe reasons); every other tool uses the general rule.
    const familyOwned =
      (isBrowseToolName(tool) && familySeams.browseUseEnabled) ||
      (isComputerToolName(tool) && familySeams.computerUseEnabled);
    if (!familyOwned && roleToolRule(role.config.tools, tool) === false) {
      return deny(
        tool,
        sessionID,
        `Tool ${JSON.stringify(tool)} is disabled for the active role ` +
          `${JSON.stringify(role.id)} — remove the disabling rule or set ` +
          `${JSON.stringify(tool)}: true in the role's role.yaml tools: map.`,
      );
    }
    return { denied: false };
  } catch (error) {
    log.warn("role tool policy lookup failed; refusing the call (fail closed)", {
      tool,
      sessionID,
      error: error instanceof Error ? error.message : String(error),
    });
    return {
      denied: true,
      reason:
        `Tool ${JSON.stringify(tool)} was refused because the active role policy ` +
        "could not be resolved (fail closed).",
    };
  }
}

/** Pi `tool_call` handler result: only a block is ever returned. */
export interface PiToolCallBlock {
  readonly block: true;
  readonly reason: string;
}

export interface PiRoleToolCallOptions {
  roleToolPolicy: PiRoleToolPolicy;
  familySeams: PiRoleToolFamilySeams;
  /** Hook-owned state — a denial is appended to `pendingCorrections`. */
  state?: HookState;
}

/**
 * Enforce the acting top-level role's `tools:` map on one Pi host `tool_call`
 * event. Returns `{ block: true, reason }` on denial (injecting the reason
 * into `state.pendingCorrections` when the session id and state are known)
 * and `undefined` when allowed. Never throws into Pi.
 */
export function runPiToolCallPolicy(
  event: unknown,
  ctx: unknown,
  options: PiRoleToolCallOptions,
): PiToolCallBlock | undefined {
  let tool = "unknown";
  try {
    if (!isExtensionRecord(event)) return undefined;
    const toolName = extensionNonEmptyString(event, "toolName");
    if (toolName === undefined) return undefined;
    tool = toolName;
    const context = isExtensionRecord(ctx) ? ctx : undefined;
    const sessionID = extensionEventSessionId(event, context);
    // Explicit event/ctx `agent` wins over the session-scoped active role.
    const explicitAgent = extensionEventAgent(event, undefined, context);
    const decision = evaluatePiRoleToolPolicy(
      toolName,
      sessionID ?? "",
      options.roleToolPolicy,
      options.familySeams,
      explicitAgent,
    );
    if (!decision.denied) return undefined;
    if (sessionID !== undefined && options.state !== undefined) {
      try {
        appendCorrection(options.state.pendingCorrections, sessionID, decision.reason);
      } catch (error) {
        log.debug("Failed to append tool correction", {
          tool: toolName,
          sessionID,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    return { block: true, reason: decision.reason };
  } catch (error) {
    // Event-adapter failures fail closed rather than letting the host run the
    // tool; Pi's runner would otherwise turn a thrown handler into a generic
    // extension error without the role policy reason.
    log.warn("Pi tool_call role policy failed; refusing the call (fail closed)", {
      tool,
      error: error instanceof Error ? error.message : String(error),
    });
    return {
      block: true,
      reason:
        `Tool ${JSON.stringify(tool)} was refused because the active role policy ` +
        "could not be resolved (fail closed).",
    };
  }
}

export interface WirePiRoleToolCallPolicyOptions {
  /** Structural Pi extension host surface (optional peer dependency). */
  pi: PiExtensionEventHost;
  roleToolPolicy: PiRoleToolPolicy;
  familySeams: PiRoleToolFamilySeams;
  state?: HookState;
  /** When false, subscribe nothing (default true). */
  enabled?: boolean;
}

export interface PiRoleToolCallPolicyWiring {
  /** Remove the host `tool_call` subscription and make the handler inert. */
  unsubscribe: () => void;
  /** The registered handler (exposed for focused tests). */
  handler: (event: unknown, ctx: unknown) => PiToolCallBlock | undefined;
}

/**
 * Subscribe `pi.on("tool_call")` so Pi's own built-in tools are governed by
 * the acting role's `tools:` map before the host executes them. Returns
 * `undefined` for allowed calls; a denial never mutates the event.
 */
export function wirePiRoleToolCallPolicy(
  options: WirePiRoleToolCallPolicyOptions,
): PiRoleToolCallPolicyWiring {
  const { pi, roleToolPolicy, familySeams, state, enabled = true } = options;
  let active = true;
  const unsubscribers: Array<() => void> = [];
  const handler = (event: unknown, ctx: unknown): PiToolCallBlock | undefined => {
    if (!active) return undefined;
    const context = isExtensionRecord(ctx)
      ? ctx
      : isExtensionRecord(pi.ctx)
        ? pi.ctx
        : undefined;
    return runPiToolCallPolicy(event, context, { roleToolPolicy, familySeams, state });
  };
  if (enabled && typeof pi.on === "function") {
    const subscribed = subscribeExtensionEvent(pi, "tool_call" satisfies PiEventType, handler);
    if (!subscribed.ok) {
      log.debug("Pi tool_call role policy subscription failed", {
        error:
          subscribed.error instanceof Error
            ? subscribed.error.message
            : String(subscribed.error),
      });
    } else if (subscribed.unsubscribe !== undefined) {
      unsubscribers.push(subscribed.unsubscribe);
    }
  }
  return {
    unsubscribe: () => {
      if (!active) return;
      active = false;
      for (const unsubscribe of unsubscribers.splice(0)) {
        try {
          unsubscribe();
        } catch (error) {
          log.debug("Pi tool_call role policy unsubscribe failed", {
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
    },
    handler,
  };
}
