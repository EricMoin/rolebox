// ── Builtin policy source (source #1 of the unified turn-end pipeline) ──
//
// Extraction of the function-continuation phase that previously lived inline
// in src/hooks/event-handler.ts (session.idle, lines ~147-256).
//
// The unified turn-end decision pipeline evaluates policy sources in order;
// this builtin source is the incumbent continuation policy and must remain
// behaviorally equivalent to the code it replaced.
//
// Keep this module in sync with the caller contract in event-handler.ts.

import type { ISessionClient } from "../../platform/ports/session-client.ts";
import type { ResolvedFunction } from "../../types.ts";
import type { ArtifactStore } from "../../function/artifact-store.ts";
import { FunctionContext } from "../../function/context.ts";
import { evaluateCondition, type CondEnv } from "../../function/conditions.ts";
import { decideContinuation } from "../../function/continuation.ts";
import { loadHandlers, safeCall } from "../../function/handlers-loader.ts";
import { functionRuntime } from "../../function/runtime-state.ts";
import type { FnState } from "../../function/runtime-state.ts";
import { functionSessionState } from "../../function/session-state.ts";
import { createSubLogger } from "../../logger.ts";

const log = createSubLogger("copilot-source:builtin");

/** Inputs the builtin continuation source needs from the session.idle handler. */
export interface BuiltinContinuationContext {
  /** The session being evaluated. */
  sessionID: string;
  /**
   * Active function names to evaluate, iterated in insertion order — the SAME
   * Set the caller computed (iteration order decides which fn wins the ONE
   * continuation-per-idle race).
   */
  activeSet: Set<string>;
  /** All resolved functions for the session's roles — resolves each name. */
  allFns: ResolvedFunction[];
  /** Whether any active fn declares Tier-2 handlers (precomputed by caller). */
  hasHandlers: boolean;
  /** Last assistant text (precomputed by the caller; may be null). */
  lastText: string | null;
  artifacts: ArtifactStore;
  /** Workspace directory — feeds CondEnv.workspaceDir. */
  workspaceDir: string;
  /** Hook-owned session→agent registry (sessionAgentRegistry). */
  sessionAgentRegistry: Map<string, string>;
  /** Platform session client used to inject the continuation reminder. */
  session: ISessionClient;
  /**
   * Whether the current turn started with a genuine user message (not an
   * auto-continue or synthetic reminder) — feeds CondEnv.userMessagedThisTurn
   * so `continue_until: user_approval()` sees the real turn.
   */
  userMessagedThisTurn: boolean;
}

/** A declarative/handler evaluation outcome: complete means the function is done. */
type ContinuationVerdict =
  | { kind: "complete" }
  | { kind: "decide"; wantsContinue: boolean; reason: string };

/**
 * Release a gated function whose bounded wall-clock backstop expired. Returns
 * true when the gated phase was lifted (so continuation evaluation proceeds),
 * false while it remains gated.
 */
function releaseExpiredGate(sessionID: string, name: string, st: FnState): boolean {
  if (st.phase !== "gated") return true;
  if (st.blockedAt == null || Date.now() - st.blockedAt <= (st.blockedTimeoutMs ?? 120_000)) return false;
  st.phase = "active";
  st.evidenceObserved["paused"] = false;
  st.blockedAt = undefined;
  functionRuntime.markDirty();
  log.info("force-unblocked gated function (blocked timeout)", { sessionID, fnName: name });
  return true;
}

/** Whether every declared required-evidence marker has been observed. */
function evidenceSatisfied(fn: ResolvedFunction, st: FnState): boolean {
  const requiredEvidence = fn.requires_evidence ?? [];
  return requiredEvidence.every((token) => st.evidenceObserved[token] === true);
}

/** Evaluate declarative continue_until; recognizes completion conditions. */
function evaluateDeclarativeContinuation(
  ctx: BuiltinContinuationContext,
  fn: ResolvedFunction,
  st: FnState,
  name: string,
): ContinuationVerdict {
  if (!fn.continue_until) return { kind: "decide", wantsContinue: false, reason: "completion condition not yet met" };
  const env: CondEnv = {
    sessionID: ctx.sessionID,
    fnName: name,
    state: st,
    artifacts: ctx.artifacts,
    requiredEvidence: fn.requires_evidence ?? [],
    userMessagedThisTurn: ctx.userMessagedThisTurn,
    workspaceDir: ctx.workspaceDir,
  };
  if (evaluateCondition(fn.continue_until, env)) return { kind: "complete" };
  return { kind: "decide", wantsContinue: true, reason: "completion condition not yet met" };
}

/** Evaluate the optional imperative shouldContinue handler additively. */
async function evaluateHandlerContinuation(
  ctx: BuiltinContinuationContext,
  fn: ResolvedFunction,
  st: FnState,
  name: string,
): Promise<ContinuationVerdict> {
  if (!fn.handlers || !ctx.hasHandlers) return { kind: "decide", wantsContinue: false, reason: "completion condition not yet met" };
  const mod = await loadHandlers(fn.filePath, fn.handlers);
  if (!mod?.shouldContinue) return { kind: "decide", wantsContinue: false, reason: "completion condition not yet met" };
  const hctx = new FunctionContext(
    ctx.sessionID, fn.name, functionRuntime, ctx.artifacts,
    ctx.lastText, fn.state_schema_version ?? 1,
  );
  const handlerWants = await safeCall(() => mod.shouldContinue!(hctx));
  if (handlerWants === true) {
    const stashed = (st.kv.__pendingContinuationReasons as string[]) ?? [];
    return {
      kind: "decide",
      wantsContinue: true,
      reason: stashed.length > 0 ? stashed.join("; ") : "handler requested continuation",
    };
  }
  if (handlerWants === false && !fn.continue_until) return { kind: "complete" };
  return { kind: "decide", wantsContinue: false, reason: "completion condition not yet met" };
}

/** Send one continuation prompt and roll back the decision state on failure. */
async function sendContinuation(
  ctx: BuiltinContinuationContext,
  fn: ResolvedFunction,
  st: FnState,
  name: string,
  reason: string,
  burst: number,
): Promise<boolean> {
  // Snapshot cooldown before decideContinuation so a failed prompt send can
  // roll back BOTH of its mutations (continuationCount increment and a possible
  // cooldownUntilTurn arming) atomically.
  const cooldownBeforeDecision = st.cooldownUntilTurn;
  const decision = decideContinuation({
    fnName: name, st, reason,
    cfg: { globalMaxTurns: 25, perFnMax: fn.continue_max ?? 5 },
    totalContinuationsThisBurst: burst,
  });
  if (!decision.shouldContinue || !decision.reminder) return false;
  const sessionAgent = ctx.sessionAgentRegistry.get(ctx.sessionID);
  try {
    await ctx.session.prompt(ctx.sessionID, {
      parts: [{ type: "text", text: decision.reminder }],
      agent: sessionAgent || undefined,
    });
    functionRuntime.markDirty();
    return true;
  } catch (err) {
    log.warn("Failed to send continuation prompt", { sessionID: ctx.sessionID, err });
    st.continuationCount -= 1;
    st.cooldownUntilTurn = cooldownBeforeDecision;
    return false;
  }
}

/**
 * Builtin continuation policy — ONE continuation per idle event.
 *
 * Encapsulates the exact logic extracted from event-handler.ts session.idle:
 * per-function loop over `functionRuntime.all(sid)`, gated-unblock backstop
 * (120s default), requires_evidence gate, declarative continue_until + additive
 * shouldContinue, the unmodified decideContinuation call (cfg
 * `{ globalMaxTurns: 25, perFnMax: fn.continue_max ?? 5 }` — DEFAULT_COOLDOWN_RULES
 * applies inside decideContinuation when cfg.cooldownRules is absent), prompt
 * injection via `session.prompt` with the [auto-continue N/M for fn] reminder,
 * and prompt-failure rollback of continuationCount + cooldownUntilTurn.
 *
 * @returns true when a continuation prompt was successfully sent.
 */
export async function evaluateBuiltinContinuation(
  ctx: BuiltinContinuationContext,
): Promise<boolean> {
  const { sessionID: sid, activeSet, allFns } = ctx;
  let burst = 0;
  for (const st of functionRuntime.all(sid).values()) burst += st.continuationCount;

  for (const name of activeSet) {
    // Re-check active (onIdle may have deactivated)
    if (!functionSessionState.getActive(sid).has(name)) continue;
    const fn = allFns.find((candidate) => candidate.name === name);
    if (!fn) continue;
    const st = functionRuntime.get(sid, name);
    if (!st || st.phase === "complete") continue;
    if (st.phase === "gated" && !releaseExpiredGate(sid, name, st)) continue;

    // Skip continuation entirely if requires_evidence is declared but not yet
    // met. This prevents e.g. synthesize from auto-continuing on DIRECT-path
    // responses where dispatch_output was never called and evidence was never
    // observed.
    if (!evidenceSatisfied(fn, st)) continue;

    const declarative = evaluateDeclarativeContinuation(ctx, fn, st, name);
    if (declarative.kind === "complete") {
      st.phase = "complete";
      functionRuntime.markDirty();
      continue;
    }

    let wantsContinue = declarative.wantsContinue;
    let reason = declarative.reason;
    const handler = await evaluateHandlerContinuation(ctx, fn, st, name);
    if (handler.kind === "complete") {
      st.phase = "complete";
      functionRuntime.markDirty();
      continue;
    }
    if (handler.wantsContinue) {
      wantsContinue = true;
      reason = handler.reason;
    }

    delete st.kv.__pendingContinuationReasons;
    if (!wantsContinue) continue;
    if (await sendContinuation(ctx, fn, st, name, reason, burst)) return true;
  }
  return false;
}
