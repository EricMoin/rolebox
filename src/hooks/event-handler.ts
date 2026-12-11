import type { CanonicalEvent } from "../platform/types.ts";
import { functionSessionState } from "../function/session-state.ts";
import { functionRuntime } from "../function/runtime-state.ts";
import { ArtifactStore } from "../function/artifact-store.ts";
import { loadHandlers, safeCall } from "../function/handlers-loader.ts";
import { FunctionContext } from "../function/context.ts";
import { runTextCapture } from "../function/observe.ts";
import { runTurnEndPipeline } from "../copilot/pipeline.ts";
import { collectAllFunctions, fetchLastAssistantText, appendCorrection } from "./context.ts";
import { drainHandlerContext } from "./drain-handler.ts";
import { createSubLogger } from "../logger.ts";
import type { LoopCoordinator } from "../loop/coordinator.ts";
import type { HookState } from "./state.ts";
import type { HookDeps } from "./deps.ts";
import type { HookContext } from "./custom/types.ts";

const log = createSubLogger("hook-event");

type EventProperties = Record<string, unknown> | undefined;

function hookContext(
  props: EventProperties,
  state: HookState,
  name: string,
  logName: string,
): HookContext {
  return {
    hookName: name,
    config: undefined,
    sessionID: typeof props?.sessionID === "string" ? props.sessionID : undefined,
    inject: (text: string) => {
      const sid = typeof props?.sessionID === "string" ? props.sessionID : undefined;
      if (sid) appendCorrection(state.pendingCorrections, sid, text);
    },
    log: createSubLogger(logName),
  };
}

async function runEventHooks(
  event: CanonicalEvent,
  props: EventProperties,
  state: HookState,
  deps: HookDeps,
  phase: "before" | "after",
): Promise<void> {
  if (phase === "before") {
    // Built-in hooks: before phase (runs before custom hooks)
    await deps.builtInHooks?.runHooks(
      "event",
      "before",
      () => hookContext(props, state, "[builtin.before]", "hook:builtin-before"),
      { type: event.type, properties: props },
      deps.builtinConfig ?? {},
    );
    // Custom hooks: before phase
    await deps.customHooks.runHooks(
      "event",
      "before",
      () => hookContext(props, state, "[custom.before]", "hook:custom-before"),
      { type: event.type, properties: props },
    );
    return;
  }
  // Custom hooks: after phase
  await deps.customHooks.runHooks(
    "event",
    "after",
    () => hookContext(props, state, "[custom.after]", "hook:custom-after"),
    { type: event.type, properties: props },
  );
  // Built-in hooks: after phase (runs after custom hooks)
  await deps.builtInHooks?.runHooks(
    "event",
    "after",
    () => hookContext(props, state, "[builtin.after]", "hook:builtin-after"),
    { type: event.type, properties: props },
    deps.builtinConfig ?? {},
  );
}

async function runIdleHandlers(
  sid: string,
  state: HookState,
  deps: HookDeps,
  activeFns: ReturnType<typeof collectAllFunctions>,
  allFns: ReturnType<typeof collectAllFunctions>,
  artifacts: ArtifactStore,
  lastText: string | null,
): Promise<void> {
  for (const fn of activeFns) {
    if (!fn.handlers) continue;
    const mod = await loadHandlers(fn.filePath, fn.handlers);
    if (!mod?.onIdle) continue;
    const ctx = new FunctionContext(
      sid, fn.name, functionRuntime, artifacts,
      lastText, fn.state_schema_version ?? 1,
    );
    await safeCall(() => mod.onIdle!(ctx));
    drainHandlerContext(ctx, sid, fn.name, state.pendingCorrections, functionSessionState, functionRuntime, allFns);
  }
  functionRuntime.markDirty();
}

async function handleSessionIdle(sid: string, state: HookState, deps: HookDeps): Promise<void> {
  await deps.dispatchManager.handleSessionIdle(sid);
  // --- function CONTINUE ---
  // Skip continuation for sync dispatch sessions: promptAsync would
  // prevent session.prompt() from resolving, causing an infinite hang.
  if (deps.dispatchManager.isSyncSession(sid)) {
    log.debug("skipping function continuation for sync session", { sessionID: sid });
    return;
  }

  // Invariant: while awaiting in-flight dispatches, the completion
  // <system-reminder> wakes the parent — auto-continue must NOT (it would
  // spin-poll an unsatisfiable continue_until until results arrive).
  const inflight = deps.dispatchManager.getInflightCount(sid);
  if (inflight > 0) {
    log.debug("suppressing auto-continue: parent awaiting in-flight dispatch", {
      sessionID: sid,
      inflight,
    });
    return;
  }
  // Suppress function continuation for active loop origins during loop-owned
  // phases (summarizing, activating, finalizing). Worker continuation is
  // unaffected.
  if (deps.loopManager?.isActiveLoopOrigin(sid)) {
    const loopState = deps.loopManager.getLoopState(sid);
    if (loopState && (loopState.phase === "summarizing" || loopState.phase === "activating" || loopState.phase === "finalizing")) {
      log.debug("suppressing auto-continue: origin session in loop-owned phase", {
        sessionID: sid, phase: loopState.phase,
      });
      return;
    }
  }
  const activeSet = functionSessionState.getActive(sid);
  if (activeSet.size === 0) return;

  const allFns = collectAllFunctions(deps.roleFunctionsMap);
  const artifacts = new ArtifactStore(deps.dir);
  const activeFns = allFns.filter((f) => activeSet.has(f.name));

  // Fetch last assistant text (needed for text capture + handler context)
  const hasCapture = activeFns.some((f) =>
    (f.observe ?? []).some((s) => s.on === "tool_after" && s.capture_artifact),
  );
  const hasHandlers = activeFns.some((f) => !!f.handlers);
  const lastText = (hasCapture || hasHandlers)
    ? await fetchLastAssistantText(deps.session, sid)
    : null;
  if (hasCapture && lastText) {
    runTextCapture({ sessionID: sid, activeFns, artifacts, assistantText: lastText });
  }

  // --- Tier-2 handlers: onIdle (Phase 1 — side-effects for all handler fns) ---
  if (hasHandlers) {
    await runIdleHandlers(sid, state, deps, activeFns, allFns, artifacts, lastText);
  }

  // --- Turn-end continuation (Phase 2 — ONE injection per idle) ---
  // The pipeline runs the builtin function-continuation source
  // (src/copilot/sources/builtin.ts) and nothing else.
  await runTurnEndPipeline(
    {
      session: deps.session,
      dir: deps.dir,
    },
    sid,
    {
      activeSet,
      allFns,
      hasHandlers,
      lastText,
      artifacts,
      sessionAgentRegistry: state.sessionAgentRegistry,
    },
  );
}

function statusTypeOf(props: EventProperties): string {
  // NOTE: status field shape varies by SDK version. Using raw property access.
  const statusVal = props?.status;
  return typeof statusVal === "object" && statusVal !== null
    ? ((statusVal as { type?: string }).type ?? String(statusVal))
    : String(statusVal ?? "");
}

async function handleSessionError(sid: string, props: EventProperties, deps: HookDeps): Promise<void> {
  await deps.dispatchManager.handleSessionError(sid, props?.error);
  const coord = deps.loopManager as LoopCoordinator | undefined;
  if (!coord?.isLoopSession(sid)) return;
  const loopState = coord.getLoopState(sid);
  if (!loopState || loopState.phase === "error" || loopState.phase === "complete" || loopState.phase === "cancelled") return;
  await coord.failSession(sid, typeof props?.error === "string" ? props.error : "Session error");
}

async function handleSessionDeleted(props: EventProperties, state: HookState, deps: HookDeps): Promise<void> {
  const info = props?.info as { id?: string } | undefined;
  const did = info?.id;
  if (!did) return;
  await deps.dispatchManager.handleSessionDeleted(did);
  state.clearSession(did);
  functionSessionState.clear(did);
  functionRuntime.clearSession(did);
}

function handleMessageUpdated(props: EventProperties, deps: HookDeps): void {
  const info = props?.info as { sessionID?: string } | undefined;
  const msid = info?.sessionID;
  if (msid) deps.dispatchManager.handleMessageUpdated(msid);
}

export async function handleEvent(
  event: CanonicalEvent,
  state: HookState,
  deps: HookDeps,
): Promise<void> {
  const props = event.properties as EventProperties;

  await runEventHooks(event, props, state, deps, "before");

  switch (event.type) {
    case "session.idle": {
      const sid = (props as { sessionID?: string } | undefined)?.sessionID;
      if (sid) await handleSessionIdle(sid, state, deps);
      break;
    }
    case "session.status": {
      const sid = (props as { sessionID?: string } | undefined)?.sessionID;
      if (sid) deps.dispatchManager.handleSessionStatus(sid, statusTypeOf(props));
      break;
    }
    case "session.error": {
      const sid = (props as { sessionID?: string } | undefined)?.sessionID;
      if (sid) await handleSessionError(sid, props, deps);
      break;
    }
    case "session.deleted":
      await handleSessionDeleted(props, state, deps);
      break;
    case "message.updated":
      handleMessageUpdated(props, deps);
      break;
  }

  await runEventHooks(event, props, state, deps, "after");
}
