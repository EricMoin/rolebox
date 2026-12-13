import type { ResolvedFunction } from "../types.ts";
import type { FunctionSessionState } from "../function/session-state.ts";
import type { FunctionRuntimeManager } from "../function/runtime-state.ts";
import type { FunctionContext } from "../function/context.ts";
import { appendCorrection, applySelfDeactivation } from "./context.ts";
import { logEvent, withLogScope } from "../log/index.ts";
import { createSubLogger } from "../logger.ts";

const log = createSubLogger("handler-drain");

const INJECT_CAP_BYTES = 4096;
const ACTIVATION_CAP = 3;

export function drainHandlerContext(
  ctx: FunctionContext,
  sessionID: string,
  fnName: string,
  pendingCorrections: Map<string, string>,
  sessionState: FunctionSessionState,
  runtime: FunctionRuntimeManager,
  allFns: ResolvedFunction[],
): void {
  let injBytes = 0;
  for (const inj of ctx.injects) {
    injBytes += Buffer.byteLength(inj, "utf8");
    if (injBytes > INJECT_CAP_BYTES) {
      withLogScope({ sessionId: sessionID }, () => logEvent("handler-drain.inject-cap-reached", { fn: fnName }));
      break;
    }
    appendCorrection(pendingCorrections, sessionID, inj);
  }

  let actCount = 0;
  const activated = new Set<string>();
  for (const name of ctx.pendingActivations.activate) {
    const resolved = allFns.find((f) => f.name === name);
    if (!resolved) continue;
    if (activated.has(name)) continue;
    if (actCount >= ACTIVATION_CAP) {
      withLogScope({ sessionId: sessionID }, () => logEvent("handler-drain.activation-cap-reached", { fn: fnName }));
      break;
    }
    actCount += 1;
    activated.add(name);
    const alreadyActive = sessionState.getActive(sessionID).has(name);
    sessionState.activate(sessionID, [name]);
    const st = runtime.init(sessionID, name, resolved.state_schema_version ?? 1);
    if (!alreadyActive && typeof st.currentTurn === "number") {
      st.activatedAtTurn = st.currentTurn;
    }
  }

  applySelfDeactivation(sessionState, sessionID, fnName, ctx.pendingActivations.deactivate);

  if (ctx.continuationReasons.length > 0) {
    const st = runtime.get(sessionID, fnName);
    if (st) {
      const rawExisting = st.kv.__pendingContinuationReasons;
      const existing = Array.isArray(rawExisting)
        ? rawExisting.filter((reason): reason is string => typeof reason === "string")
        : [];
      st.kv.__pendingContinuationReasons = [...existing, ...ctx.continuationReasons];
      runtime.markDirty();
    } else {
      log.warn("continuation reasons dropped: missing runtime state", { sessionID, fn: fnName });
    }
  }
}
