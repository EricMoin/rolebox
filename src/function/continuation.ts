import type { FnState } from "./runtime-state.ts";
import { buildReminder } from "../prompt/reminder.ts";

export interface CooldownRule {
  atCount: number;
  cooldownTurns: number;
}

export interface SafetyConfig {
  globalMaxTurns: number;
  perFnMax: number;
  /**
   * When `continuationCount` reaches `atCount`, force a cooldown of
   * `cooldownTurns` turns. Defaults to {@link DEFAULT_COOLDOWN_RULES}.
   */
  cooldownRules?: readonly CooldownRule[];
}

export const DEFAULT_COOLDOWN_RULES: readonly CooldownRule[] = Object.freeze([
  Object.freeze({ atCount: 3, cooldownTurns: 1 }),
  Object.freeze({ atCount: 5, cooldownTurns: 3 }),
]);

export interface ContinuationDecision {
  shouldContinue: boolean;
  reminder?: string;
  reason: string;
}

export interface ContinuationInput {
  fnName: string;
  st: FnState;
  reason: string;
  cfg: SafetyConfig;
  totalContinuationsThisBurst: number;
  lastTwoOutputsIdentical?: boolean;
  modelAskedQuestion?: boolean;
}

function blockingReason(opts: ContinuationInput): string | null {
  const { st, cfg } = opts;
  if (opts.totalContinuationsThisBurst >= cfg.globalMaxTurns) return "global cap";
  if (st.continuationCount >= cfg.perFnMax) return "per-fn cap";
  if (opts.lastTwoOutputsIdentical) return "loop detected";
  if (opts.modelAskedQuestion) return "model asked a question";
  if (st.currentTurn < st.cooldownUntilTurn) return "cooldown";
  return null;
}

/**
 * SIDE EFFECT: when continuation is allowed this mutates `opts.st`
 * (increments `continuationCount` and may set `cooldownUntilTurn`). Call
 * exactly once per decision point — a second call counts as another turn.
 */
export function decideContinuation(opts: ContinuationInput): ContinuationDecision {
  const blocked = blockingReason(opts);
  if (blocked) return { shouldContinue: false, reason: blocked };

  const { st, cfg } = opts;
  st.continuationCount += 1;
  for (const rule of cfg.cooldownRules ?? DEFAULT_COOLDOWN_RULES) {
    if (st.continuationCount === rule.atCount) {
      st.cooldownUntilTurn = st.currentTurn + rule.cooldownTurns;
    }
  }

  const finalWarning =
    st.continuationCount >= cfg.perFnMax
      ? " This is your FINAL continuation — produce your output NOW, even if incomplete."
      : "";

  const actionLines = [
    "After non-blocking dispatch or awaiting external result with no new results → signal(type=\"blocked\"), end turn. Do not narrate/poll.",
    "Concrete step executable now → continue. Can you do real work? No=blocked, Yes=continue.",
  ];
  if (finalWarning) actionLines.push(finalWarning.trim());

  const reminder = buildReminder({
    marker: `[auto-continue ${st.continuationCount}/${cfg.perFnMax} for ${opts.fnName}]`,
    fields: [{ label: "reason", value: opts.reason }],
    action: actionLines.join("\n"),
  });

  return { shouldContinue: true, reminder, reason: opts.reason };
}
