import { parseFunctionActivation, type FunctionCall } from "../function/parser.ts";
import { functionSessionState } from "../function/session-state.ts";
import { functionRuntime } from "../function/runtime-state.ts";
import { runActivateObserve, runMessageObserve } from "../function/observe.ts";
import { collectRoleFunctions, appendCorrection, createHookContext } from "./context.ts";
import { isDispatchNotification } from "../dispatch/notification.ts";
import { parseLoopParams } from "../loop/params.ts";
import { LOOP_PROGRESS_MARKER, LOOP_FUNCTION_NAME } from "../loop/constants.ts";
import { COPILOT_MARKER } from "../copilot/constants.ts";
import { createSubLogger } from "../logger.ts";
import type { HookState } from "./state.ts";
import type { HookDeps } from "./deps.ts";

const log = createSubLogger("hook-chat-msg");

type ChatInput = { agent?: string; sessionID: string };
type ChatOutput = { parts: Array<{ type: string; text?: string }> };
type TextPart = { type: string; text?: string };

async function runChatHooks(
  input: ChatInput,
  state: HookState,
  deps: HookDeps,
  text: string,
  phase: "before" | "after",
): Promise<void> {
  const contextFor = (hookName: string, logName: string) =>
    createHookContext(state, {
      hookName,
      logName,
      sessionID: input.sessionID,
      agent: input.agent,
      includeAgent: true,
    });
  if (phase === "before") {
    // Built-in hooks: before phase (runs before custom hooks)
    await deps.builtInHooks?.runHooks(
      "chat.message",
      "before",
      () => contextFor("[builtin.before]", "hook:builtin-before"),
      { text },
      deps.builtinConfig ?? {},
    );
    // Custom hooks: before phase
    await deps.customHooks.runHooks(
      "chat.message",
      "before",
      () => contextFor("[custom.before]", "hook:custom-before"),
      { text },
    );
    return;
  }
  // Custom hooks: after phase
  await deps.customHooks.runHooks(
    "chat.message",
    "after",
    () => contextFor("[custom.after]", "hook:custom-after"),
    { text },
  );
  // Built-in hooks: after phase (runs after custom hooks)
  await deps.builtInHooks?.runHooks(
    "chat.message",
    "after",
    () => contextFor("[builtin.after]", "hook:builtin-after"),
    { text },
    deps.builtinConfig ?? {},
  );
}

function classifySyntheticInjection(text: string): boolean {
  return text.includes("[auto-continue") ||
    text.includes(LOOP_PROGRESS_MARKER) ||
    // Retained for history: legacy copilot injections stay synthetic on replay.
    text.includes(COPILOT_MARKER) ||
    isDispatchNotification(text);
}

async function handleGenuineUserTurn(
  input: ChatInput,
  state: HookState,
  deps: HookDeps,
  text: string,
  synthetic: boolean,
): Promise<void> {
  if (!input.sessionID) return;
  if (synthetic) {
    state.userMessagedSessions.delete(input.sessionID);
    state.userMessagedThisTurn.delete(input.sessionID);
    return;
  }
  state.userMessagedSessions.add(input.sessionID);
  state.userMessagedThisTurn.add(input.sessionID);
  deps.notificationManager?.handleChatMessage(input.sessionID, input.agent);
  if (state.activeLoopManager?.shouldCancelOnUserMessage(input.sessionID, text)) {
    await state.activeLoopManager.cancelNow(input.sessionID);
  }
}

function clearWakeGatedFunctions(input: ChatInput, text: string): void {
  // Wake-event clear: dispatch notifications and HITL approvals unblock
  // gated functions so the next session.idle re-evaluates continue_until.
  const isWakeEvent =
    isDispatchNotification(text) ||
    text.includes("[HITL APPROVAL REQUIRED]");
  if (!input.sessionID || !isWakeEvent) return;
  for (const [, st] of functionRuntime.all(input.sessionID)) {
    if (st.phase === "gated" && st.evidenceObserved["paused"] === true) {
      st.phase = "active";
      st.evidenceObserved["paused"] = false;
      st.blockedAt = undefined;
    }
  }
  functionRuntime.markDirty();
}

function registerAgentAndAutoActivate(
  input: ChatInput,
  state: HookState,
  deps: HookDeps,
  agentId: string | undefined,
  synthetic: boolean,
): void {
  // Register the session→agent mapping only on GENUINE user turns. A synthetic
  // injection (`<system-reminder>` re-entering after a graph/dispatch/loop
  // notification) resumes with the platform default agent when the notifier
  // does not forward the role — overwriting here would pollute the registry,
  // and system.transform later resolves the wrong role from it. `synthetic`
  // covers every dispatch/graph/loop/copilot marker.
  if (agentId && input.sessionID && !synthetic) {
    state.sessionAgentRegistry.set(input.sessionID, agentId);
  }

  if (!agentId || !input.sessionID || state.autoActivatedSessions.has(input.sessionID)) return;
  const autoFns = state.roleAutoActivateMap.get(agentId);
  if (!autoFns || autoFns.length === 0) return;
  const lockedNames = state.roleLockedMap.get(agentId) ? autoFns : undefined;
  functionSessionState.activateDefaults(input.sessionID, autoFns, lockedNames);
  state.autoActivatedSessions.add(input.sessionID);

  const autoActiveFns = collectRoleFunctions(deps.roleFunctionsMap, agentId).filter((f) => autoFns.includes(f.name));
  // Init runtime state for auto-activated functions before firing on:activate
  for (const fn of autoActiveFns) {
    functionRuntime.init(input.sessionID, fn.name, fn.state_schema_version ?? 1);
  }
  if (autoActiveFns.length === 0) return;
  const activateInjects = runActivateObserve({
    sessionID: input.sessionID,
    activeFns: autoActiveFns,
    workspaceDir: deps.dir,
    userMessagedThisTurn: state.userMessagedThisTurn.has(input.sessionID),
  });
  for (const inj of activateInjects) {
    appendCorrection(state.pendingCorrections, input.sessionID, inj);
  }
}

function applyParsedActivation(
  part: { type: string; text: string },
  input: ChatInput,
  state: HookState,
  deps: HookDeps,
): { parsedFunctions: string[]; calls: FunctionCall[]; cleanedText: string } {
  const { functions: parsedFunctions, calls, cleanedText } = parseFunctionActivation(part.text);
  if (parsedFunctions.length > 0) {
    part.text = cleanedText;
    const roleId = input.agent;
    const roleFunctions = roleId ? deps.roleFunctionsMap.get(roleId) : null;

    if (roleFunctions) {
      const validNames = new Set(roleFunctions.map((f) => f.name));
      const validFunctions = parsedFunctions.filter((fn) => validNames.has(fn));
      const validCalls = calls.filter((c) => validNames.has(c.name));
      functionSessionState.activate(input.sessionID, validFunctions, validCalls);
    } else {
      functionSessionState.activate(input.sessionID, parsedFunctions, calls);
    }
  }
  return { parsedFunctions, calls, cleanedText };
}

function activateLoopFromParsed(
  input: ChatInput,
  state: HookState,
  agentId: string | undefined,
  parsedFunctions: string[],
  calls: FunctionCall[],
  cleanedText: string,
): void {
  if (!parsedFunctions.includes(LOOP_FUNCTION_NAME) || !agentId) return;
  const loopActive = functionSessionState.isActive(input.sessionID, LOOP_FUNCTION_NAME);
  const loopCall = calls.find(c => c.name === LOOP_FUNCTION_NAME);
  if (!loopActive) {
    appendCorrection(state.pendingCorrections, input.sessionID, "Loop function is not enabled for this role");
    return;
  }
  if (!state.activeLoopManager) {
    appendCorrection(state.pendingCorrections, input.sessionID, "Loop manager is not available — loop cannot be started");
    return;
  }
  if (!loopCall) {
    appendCorrection(state.pendingCorrections, input.sessionID, "Loop call not found in parsed functions");
    return;
  }
  const result = parseLoopParams(loopCall);
  if (!result.ok) {
    appendCorrection(state.pendingCorrections, input.sessionID, `Invalid loop params: ${result.error}`);
    return;
  }
  const params = result.value;
  const clamped = params.clamped ? ` (clamped to ${params.iterations})` : "";
  const warn = params.warning ? ` (${params.warning})` : "";
  if (params.clamped || params.warning) {
    appendCorrection(state.pendingCorrections, input.sessionID, `Loop: ${params.iterations} iterations${clamped}${warn}`);
  }
  // Forward the optional objective from |loop| key=value args.
  const objective: string | undefined = loopCall.args.objective;
  const registerResult = state.activeLoopManager.register({
    originSessionId: input.sessionID,
    agent: agentId,
    prompt: cleanedText,
    mode: params.mode,
    iterations: params.iterations,
    objective,
  });
  if (!registerResult.ok) {
    appendCorrection(state.pendingCorrections, input.sessionID, `Loop not started: ${registerResult.error}`);
  }
  // Successful registration needs no correction; the orchestrator prompt drives the loop.
}

function initializeActiveFunctionRuntime(
  input: ChatInput,
  state: HookState,
  deps: HookDeps,
  newlyActivated: ReadonlySet<string>,
): void {
  // --- function kernel: init runtime state for newly activated functions ---
  const roleId = input.agent ?? state.sessionAgentRegistry.get(input.sessionID);
  const roleFns = collectRoleFunctions(deps.roleFunctionsMap, roleId);
  const activeFnNames = functionSessionState.getActive(input.sessionID);
  for (const fnName of activeFnNames) {
    const resolvedFn = roleFns.find((f) => f.name === fnName);
    const sv = resolvedFn?.state_schema_version ?? 1;
    const existing = functionRuntime.get(input.sessionID, fnName);
    const st = functionRuntime.init(input.sessionID, fnName, sv);
    // Only newly activated functions start their turn_count clock now; a
    // long-lived active function keeps its original activation turn.
    if (newlyActivated.has(fnName) || existing === undefined || existing.schemaVersion !== sv) {
      st.activatedAtTurn = st.currentTurn;
    }
  }
  functionRuntime.markDirty();
}

function resetContinuationCounters(input: ChatInput, synthetic: boolean): void {
  // Reset only on genuine user turns. Auto-continue, loop-progress, and
  // dispatch-completion reminders all re-enter through this hook; resetting
  // on them pins the counter at "1/N" so the caps never fire (unbounded
  // auto-continue spin).
  if (synthetic) return;
  for (const [, st] of functionRuntime.all(input.sessionID)) {
    st.continuationCount = 0;
    st.cooldownUntilTurn = 0;
  }
}

function recoverInterruptedLoop(input: ChatInput, state: HookState, synthetic: boolean): void {
  // Loop recovery notification on restart: detect interrupted loops
  if (!input.sessionID || !state.activeLoopManager || synthetic) return;
  const loopState = state.activeLoopManager.getLoopState(input.sessionID);
  if (!loopState) return;
  const interrupted = loopState.phase === "interrupted" || (loopState as { status?: unknown }).status === "interrupted";
  if (!interrupted) return;
  loopState.phase = "cancelled";
  appendCorrection(state.pendingCorrections, input.sessionID,
    `${LOOP_PROGRESS_MARKER} loop interrupted by restart at round ${loopState.current}/${loopState.total}]`);
}

function runMessageObserveForActive(
  input: ChatInput,
  state: HookState,
  deps: HookDeps,
  agentId: string | undefined,
  isAutoContinue: boolean,
): void {
  const roleId = agentId ?? state.sessionAgentRegistry.get(input.sessionID);
  if (isAutoContinue || !roleId) return;
  try {
    const activeNames = functionSessionState.getActive(input.sessionID);
    if (activeNames.size === 0) return;
    const activeFns = collectRoleFunctions(deps.roleFunctionsMap, roleId).filter((f) => activeNames.has(f.name));
    if (activeFns.length === 0) return;
    const messageInjects = runMessageObserve({
      sessionID: input.sessionID,
      activeFns,
      workspaceDir: deps.dir,
      userMessagedThisTurn: state.userMessagedThisTurn.has(input.sessionID),
    });
    for (const inj of messageInjects) {
      appendCorrection(state.pendingCorrections, input.sessionID, inj);
    }
  } catch (err) {
    log.debug("chat.message observe error", { error: err instanceof Error ? err.message : String(err) });
  }
}

export async function handleChatMessage(
  input: ChatInput,
  output: ChatOutput,
  state: HookState,
  deps: HookDeps,
): Promise<void> {
  if (deps.isGraphWorker?.(input.sessionID)) {
    if (input.agent) state.sessionAgentRegistry.set(input.sessionID, input.agent);
    return;
  }
  const firstText = output.parts.find(
    (p: TextPart) => p.type === "text" && typeof p.text === "string",
  );
  const firstTextStr = firstText?.text ?? "";
  const synthetic = classifySyntheticInjection(firstTextStr);

  await runChatHooks(input, state, deps, firstTextStr, "before");
  await handleGenuineUserTurn(input, state, deps, firstTextStr, synthetic);
  clearWakeGatedFunctions(input, firstTextStr);

  const textPartIndex = output.parts.findIndex(
    (p: TextPart) => p.type === "text" && typeof p.text === "string",
  );
  if (textPartIndex === -1) return;

  const part = output.parts[textPartIndex] as { type: string; text: string };
  const agentId = input.agent;
  const previouslyActive = new Set(functionSessionState.getActive(input.sessionID));
  registerAgentAndAutoActivate(input, state, deps, agentId, synthetic);

  const { parsedFunctions, calls, cleanedText } = applyParsedActivation(part, input, state, deps);
  activateLoopFromParsed(input, state, agentId, parsedFunctions, calls, cleanedText);
  const newlyActivated = new Set(
    [...functionSessionState.getActive(input.sessionID)].filter((name) => !previouslyActive.has(name)),
  );
  initializeActiveFunctionRuntime(input, state, deps, newlyActivated);

  const isAutoContinue = (firstText?.text ?? "").includes("[auto-continue");
  resetContinuationCounters(input, synthetic);
  recoverInterruptedLoop(input, state, synthetic);
  runMessageObserveForActive(input, state, deps, agentId, isAutoContinue);
  await runChatHooks(input, state, deps, firstTextStr, "after");
}
