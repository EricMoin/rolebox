/**
 * Pi tool-execution interceptor — `src/platform/adapters/pi/tools/tool-interceptor.ts`
 *
 * Wraps each Pi-compiled tool's `execute` so that before invoking the
 * canonical def it runs the shared handleToolBefore pipeline
 * (`src/hooks/tool-before.ts`) — the same logic the opencode platform runs
 * in its `tool.execute.before` hook:
 *
 *   - zod strict validation against the shared toolSchemaRegistry
 *     (populated by `registerToolSchema` in
 *     `PiLightweightServiceStack.init`, mirroring tool-service.ts:109-112)
 *   - deprecated-tool warnings (`registerDeprecatedTool`)
 *   - custom-hook before/after phases from the S6 CustomHookRegistry
 *     (reached through `HookDeps.customHooks`)
 *   - correction injection into the session's `pendingCorrections` on
 *     validation failure, so the next system transform surfaces the
 *     rejection in the prompt
 *
 * Validation failures are RETURNED as an error string (listing the unknown
 * key(s) and the valid parameter list) instead of being thrown into Pi —
 * the model receives the correction as a normal tool result and can
 * self-correct on the next turn without polluting the session with a
 * thrown error.
 *
 * Computer-use, browse-use and every other role-scoped tool follow the acting
 * role's optional `tools:` restrictions through the shared evaluator
 * (`role-tool-policy.ts`, also used by the host `tool_call` hook that covers
 * Pi built-ins). Missing role rules allow the tools; explicit denials return
 * an error and enter pendingCorrections when hook state is wired. The policy
 * checks run BEFORE `handleToolBefore` so a tool that is not (or no longer) in
 * the schema registry cannot slip past them.
 *
 * @module
 */

import { handleToolBefore } from "../../../../hooks/tool-before.ts";
import { appendCorrection } from "../../../../hooks/context.ts";
import type { HookState } from "../../../../hooks/state.ts";
import type { HookDeps } from "../../../../hooks/deps.ts";
import type { CanonicalToolContext } from "../../../types.ts";
import type { ResolvedRole } from "../../../../types.ts";
import {
  decideComputerToolGrant,
  isComputerToolName,
} from "../../../../loader/computer-grants.ts";
import {
  decideBrowseToolGrant,
  isBrowseToolName,
} from "../../../../loader/browse-grants.ts";
import { createSubLogger } from "../../../../logger.ts";
import { err, ok, type Result } from "../../../../utils/result.ts";
import {
  evaluatePiRoleToolPolicy,
  type PiRoleToolPolicy,
} from "./role-tool-policy.ts";

const log = createSubLogger("pi-tool-interceptor");

/**
 * Optional hook wiring for the interceptor. When absent, validation and
 * deprecation warnings still run (both use module-scope registries); only
 * the custom-hook phases and correction injection are skipped.
 */
export interface ToolInterceptorHooks {
  /** Hook-owned session state — pendingCorrections receives failure corrections. */
  state?: HookState;
  /** Assembled HookDeps — customHooks drives the before/after phases. */
  deps?: HookDeps;
  /**
   * Computer-use enforcement seam. Absent → no computer-use policy runs (the
   * family is then not registered by this host either, so the two cannot
   * disagree). See {@link ToolInterceptorComputerUse}.
   */
  computerUse?: ToolInterceptorComputerUse;
  /**
   * Browse-use enforcement seam. Absent → no browse policy runs (the family is
   * then not registered by this host either, so the two cannot disagree). See
   * {@link ToolInterceptorBrowseUse}.
   */
  browseUse?: ToolInterceptorBrowseUse;
  /**
   * General per-role `tools:` policy seam. Absent → no general role policy
   * runs. See {@link ToolInterceptorRoleToolPolicy}.
   */
  roleToolPolicy?: ToolInterceptorRoleToolPolicy;
}

/**
 * Shared shape of a tool-family policy the Pi entry wires into the
 * interceptor (computer-use and browse-use). Pi carries the acting role in its
 * own active-agent ref rather than in the tool context, so the entry supplies
 * the call-time lookup instead of the interceptor reaching into the platform.
 */
export interface ToolInterceptorFamilyPolicy {
  /** The resolved global gate; `false` makes the seam inert. */
  enabled: boolean;
  /**
   * The role id acting in a session, or `null` for the base agent. An
   * explicit context `agent` wins over the session-scoped selection when
   * the host supplies one.
   */
  activeRoleFor(sessionID: string, agent?: string): string | null;
  /** The CURRENT resolved roles (read at call time so a role reload is seen). */
  roles(): readonly ResolvedRole[];
}

/** Browse-use policy seam (see {@link ToolInterceptorFamilyPolicy}). */
export type ToolInterceptorBrowseUse = ToolInterceptorFamilyPolicy;

/** Computer-use policy seam (see {@link ToolInterceptorFamilyPolicy}). */
export type ToolInterceptorComputerUse = ToolInterceptorFamilyPolicy;

/**
 * General role tool-policy seam. Pi carries the acting role in its shared
 * active-agent ref (normal tools) or in the worker-channel context (graph
 * worker tools), so the entry supplies the call-time lookup and the current
 * resolved roles instead of the interceptor reaching into the platform.
 *
 * A base agent (no active role) is unrestricted here, matching DSH. Child
 * subagent roles are skipped like DSH because spawned children run under their
 * own tool allowlist/worker grant. Family tools with an active family seam
 * (computer-use/browse-use) are left to that seam; every other tool, including
 * memory tools, is checked against the role's `tools:` map.
 */
export type ToolInterceptorRoleToolPolicy = PiRoleToolPolicy;

/** Outcome of running the tool-before pipeline against a Pi invocation.
 * `ok: false` carries the human-readable error to return to the model. */
export type ToolBeforeOutcome = Result<Record<string, unknown>, string>;

/** Surface one denial: the model gets the reason, the log gets the event. */
function denyFamilyTool(
  family: "computer" | "browse",
  reason: string,
  sessionID: string,
  tool: string,
  state?: HookState,
): ToolBeforeOutcome {
  log.warn(`${family} use denied`, { tool, sessionID, reason });
  // Correction injection: surface the rejection in the next system
  // transform, not only as a tool result.
  if (state) {
    appendCorrection(state.pendingCorrections, sessionID, reason);
  }
  return err(reason);
}

/** Surface one computer-use denial. */
export function denyComputerTool(
  reason: string,
  sessionID: string,
  tool: string,
  state?: HookState,
): ToolBeforeOutcome {
  return denyFamilyTool("computer", reason, sessionID, tool, state);
}

/** Surface one browse-use denial. */
export function denyBrowseTool(
  reason: string,
  sessionID: string,
  tool: string,
  state?: HookState,
): ToolBeforeOutcome {
  return denyFamilyTool("browse", reason, sessionID, tool, state);
}

/**
 * Run the shared handleToolBefore pipeline against a Pi tool invocation.
 *
 * On success returns the (possibly zod-normalized) args — defaults applied,
 * unknown keys stripped. On failure returns the error string built by
 * handleToolBefore (unknown key(s) + valid parameter list) and, when hook
 * state is wired, injects it into the session's pendingCorrections so the
 * next system transform carries the correction to the model.
 *
 * A computer_* or browse_* call explicitly denied by the acting role fails the
 * same way, with a reason naming the role and its restriction.
 *
 * Never throws into Pi.
 */
export async function interceptToolBefore(
  tool: string,
  callID: string,
  params: Record<string, unknown>,
  context: CanonicalToolContext,
  hooks?: ToolInterceptorHooks,
): Promise<ToolBeforeOutcome> {
  const injectCorrection = (message: string): void => {
    if (!hooks?.state) return;
    try {
      appendCorrection(hooks.state.pendingCorrections, context.sessionID, message);
    } catch (error) {
      log.debug("Failed to append tool correction", {
        tool,
        sessionID: context.sessionID,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  };

  try {
    // Explicit tool-context agent wins over the session-scoped active role.
    const explicitAgent = context.agent.length > 0 ? context.agent : undefined;
    // Family policies first: a denial must not depend on the tool being in the
    // schema registry (an unregistered name returns early below).
    const browseUse = hooks?.browseUse;
    if (browseUse?.enabled === true && isBrowseToolName(tool)) {
      const decision = decideBrowseToolGrant({
        toolName: tool,
        roleId: browseUse.activeRoleFor(context.sessionID, explicitAgent),
        roles: browseUse.roles(),
      });
      if (!decision.granted) {
        log.warn("browse use denied", {
          tool,
          sessionID: context.sessionID,
          reason: decision.reason,
        });
        injectCorrection(decision.reason);
        return err(decision.reason);
      }
    }
    const computerUse = hooks?.computerUse;
    if (computerUse?.enabled === true && isComputerToolName(tool)) {
      const decision = decideComputerToolGrant({
        toolName: tool,
        roleId: computerUse.activeRoleFor(context.sessionID, explicitAgent),
        roles: computerUse.roles(),
      });
      if (!decision.granted) {
        log.warn("computer use denied", {
          tool,
          sessionID: context.sessionID,
          reason: decision.reason,
        });
        injectCorrection(decision.reason);
        return err(decision.reason);
      }
    }

    const roleToolPolicy = hooks?.roleToolPolicy;
    if (roleToolPolicy !== undefined) {
      const decision = evaluatePiRoleToolPolicy(
        tool,
        context.sessionID,
        roleToolPolicy,
        {
          browseUseEnabled: hooks?.browseUse?.enabled === true,
          computerUseEnabled: hooks?.computerUse?.enabled === true,
        },
        explicitAgent,
      );
      if (decision.denied) {
        injectCorrection(decision.reason);
        return err(decision.reason);
      }
    }

    const output = { args: params };
    await handleToolBefore(
      { tool, sessionID: context.sessionID, callID },
      output,
      hooks?.state,
      hooks?.deps,
    );
    return ok(output.args);
  } catch (caught) {
    const error = caught instanceof Error ? caught.message : String(caught);
    // Correction injection: surface the rejection in the next system
    // transform, not only as a tool result.
    injectCorrection(error);
    return err(error);
  }
}
