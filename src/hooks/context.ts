import type { ISessionClient } from "../platform/ports/session-client.ts";
import type { ResolvedFunction } from "../types.ts";
import { withTimeout, DEFAULT_TIMEOUT_MS } from "../utils/timeout.ts";
import { errorText } from "../utils/error-text.ts";
import { createSubLogger } from "../logger.ts";
import type { FunctionSessionState } from "../function/session-state.ts";
import type { HookContext } from "./custom/types.ts";
import type { HookState } from "./state.ts";

const log = createSubLogger("hooks-context");

export function appendCorrection(
  corrections: Map<string, string>,
  sessionID: string,
  text: string,
): void {
  const existing = corrections.get(sessionID);
  corrections.set(sessionID, existing ? existing + "\n" + text : text);
}

export interface HookContextInit {
  hookName: string;
  logName: string;
  sessionID?: string;
  agent?: string;
  /** Whether the context object carries an explicit `agent` property. */
  includeAgent?: boolean;
  /** When set, an absent/empty sessionID makes `inject` a no-op. */
  injectRequiresSession?: boolean;
}

/** Build the shared context handed to built-in and custom hook implementations. */
export function createHookContext(
  state: Pick<HookState, "pendingCorrections">,
  init: HookContextInit,
): HookContext {
  const ctx: HookContext = {
    hookName: init.hookName,
    config: undefined,
    sessionID: init.sessionID,
    inject: (text: string) => {
      if (init.injectRequiresSession && !init.sessionID) return;
      if (init.sessionID !== undefined) {
        appendCorrection(state.pendingCorrections, init.sessionID, text);
      }
    },
    log: createSubLogger(init.logName),
  };
  if (init.includeAgent) ctx.agent = init.agent;
  return ctx;
}

/**
 * Apply the self-deactivation rule: a function may only deactivate itself.
 * Duplicate requests keep the same call multiplicity as the source lists.
 */
export function applySelfDeactivation(
  sessionState: Pick<FunctionSessionState, "deactivate">,
  sessionID: string,
  functionName: string,
  requested: readonly string[],
): void {
  for (const name of requested) {
    if (name === functionName) sessionState.deactivate(sessionID, name);
  }
}

/**
 * Return the function definitions owned by one role. Function names are scoped
 * per role, so hook paths must never flatten across roles: a same-named
 * function in another role must not contribute prompts, observers, handlers or
 * schema versions to this session.
 */
export function collectRoleFunctions(
  fnMap: ReadonlyMap<string, ResolvedFunction[]>,
  roleId: string | undefined,
): ResolvedFunction[] {
  if (roleId !== undefined && roleId !== "") return fnMap.get(roleId) ?? [];
  // Unknown acting role: only resolve when the namespace is unambiguous (one
  // role owns functions); with several roles fail closed instead of guessing.
  if (fnMap.size === 1) {
    const only = fnMap.values().next().value;
    return only ?? [];
  }
  return [];
}

/** Text of a visible `type: "text"` part, or undefined for other/hidden parts. */
function textOfPart(part: {
  type: string;
  text?: unknown;
  ignored?: unknown;
  synthetic?: unknown;
}): string | undefined {
  if (part.type !== "text" || typeof part.text !== "string") return undefined;
  if (part.ignored === true || part.synthetic === true) return undefined;
  return part.text;
}

export async function fetchLastAssistantText(
  client: ISessionClient,
  sessionID: string,
): Promise<string | null> {
  try {
    const msgs = await withTimeout(
      client.messages(sessionID),
      DEFAULT_TIMEOUT_MS,
      `fetchLastAssistantText:${sessionID}`,
      log,
    );
    if (msgs === null) return null;
    for (let i = msgs.length - 1; i >= 0; i--) {
      if (msgs[i].info.role !== "assistant") continue;
      const text = msgs[i].parts
        .map((part) => textOfPart(part))
        .filter((partText): partText is string => partText !== undefined)
        .join("");
      return text.length > 0 ? text : null;
    }
    return null;
  } catch (error) {
    log.warn("fetchLastAssistantText failed", {
      sessionID,
      error: errorText(error),
    });
    return null;
  }
}
