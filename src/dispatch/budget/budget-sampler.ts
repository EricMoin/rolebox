import type { CompletionOrchestratorDeps } from "../completion/completion-orchestrator.ts";
import { DEFAULT_BUDGET_SAMPLE_INTERVAL_MS, MATERIALIZE_TIMEOUT_MS } from "../config.ts";
import { debugLog, infoLog } from "../core/debug-log.ts";
import { metrics } from "../persistence/metrics.ts";
import { withTimeout } from "../core/with-timeout.ts";

interface UsageSnapshot {
  input: number;
  output: number;
  cost: number;
}

interface SamplerState {
  /** True while a sample pass is running — overlapping timer ticks are skipped. */
  inFlight: boolean;
  /** Last observed cumulative usage per dispatched session (not delta already recorded). */
  observed: Map<string, UsageSnapshot>;
}

const samplerStates = new WeakMap<CompletionOrchestratorDeps, SamplerState>();

function stateFor(deps: CompletionOrchestratorDeps): SamplerState {
  let state = samplerStates.get(deps);
  if (!state) {
    state = { inFlight: false, observed: new Map() };
    samplerStates.set(deps, state);
  }
  return state;
}

export function startBudgetSampler(deps: CompletionOrchestratorDeps): ReturnType<typeof setInterval> | undefined {
  const interval = deps.config.budgetSampleIntervalMs ?? DEFAULT_BUDGET_SAMPLE_INTERVAL_MS;

  const hasBudgetLimits =
    deps.config.maxInputTokensPerRequest !== undefined ||
    deps.config.maxOutputTokensPerRequest !== undefined ||
    deps.config.maxCostPerRequest !== undefined ||
    deps.config.maxInputTokensPerSession !== undefined ||
    deps.config.maxCostPerSession !== undefined;

  if (!hasBudgetLimits) return undefined;

  const handle = setInterval(() => {
    // sampleBudgetUsage serializes passes with its own in-flight guard.
    void sampleBudgetUsage(deps);
  }, interval);
  if (handle && typeof handle === "object" && "unref" in handle) (handle as any).unref();
  return handle;
}

/**
 * Sample each running session's cumulative transcript usage, record only the
 * delta since the previous sample, then enforce session- and request-level
 * budget limits.
 *
 * Overlapping calls for the same manager deps are skipped while a pass is in
 * flight: `client.messages()` may take longer than the sample interval.
 */
export async function sampleBudgetUsage(deps: CompletionOrchestratorDeps): Promise<void> {
  const state = stateFor(deps);
  if (state.inFlight) {
    debugLog("budget", "*", "sampler tick skipped — previous pass still in flight");
    return;
  }
  state.inFlight = true;
  const activeSessions = new Set<string>();
  try {
    for (const [sessionId, taskId] of [...deps.sessionToTask]) {
      const task = deps.tasks.get(taskId);
      if (!task || task.status !== "running") continue;

      try {
        const messages = await withTimeout(
          deps.client.messages(sessionId),
          deps.config.materializeTimeoutMs ?? MATERIALIZE_TIMEOUT_MS,
          "budgetSampler:session.messages",
        );

        // The task may have terminated while messages() was in flight.
        const current = deps.tasks.get(taskId);
        if (!current || current.status !== "running") continue;
        activeSessions.add(sessionId);
        if (!messages || messages.length === 0) continue;

        const cumulative: UsageSnapshot = { input: 0, output: 0, cost: 0 };
        for (const msg of messages) {
          const info = msg.info as { cost?: number; tokens?: { input?: number; output?: number; reasoning?: number; cache?: number } };
          if (info.tokens) {
            cumulative.input += info.tokens.input ?? 0;
            cumulative.output += info.tokens.output ?? 0;
          }
          if (info.cost !== undefined) {
            cumulative.cost += info.cost;
          }
        }

        let previous = state.observed.get(sessionId);
        if (!previous) {
          // Seed the baseline from previously recorded session usage so a
          // manager restart does not count the same transcript twice.
          const recorded = deps.budgetTracker.getSessionUsage(sessionId);
          previous = { input: recorded.inputTokens, output: recorded.outputTokens, cost: recorded.cost };
        }
        // A transcript reset/shorter window must not go negative; re-baseline
        // instead of recording negative or duplicate deltas.
        const reset = cumulative.input < previous.input
          || cumulative.output < previous.output
          || cumulative.cost < previous.cost;
        state.observed.set(sessionId, cumulative);

        if (!reset) {
          const deltaInput = cumulative.input - previous.input;
          const deltaOutput = cumulative.output - previous.output;
          const deltaCost = cumulative.cost - previous.cost;
          if (deltaInput !== 0 || deltaOutput !== 0 || deltaCost !== 0) {
            deps.budgetTracker.recordUsage(
              sessionId,
              current.parentSessionId,
              { input: deltaInput, output: deltaOutput },
              deltaCost,
            );
          }
        }

        const requestCheck = deps.budgetTracker.isRequestBudgetExceeded(current.parentSessionId);
        if (requestCheck.exceeded) {
          const reason = requestCheck.reason ?? "Request budget exceeded";
          const cancelled = await cancelParentTasks(deps, current.parentSessionId, reason);
          if (cancelled > 0) {
            infoLog("budget", taskId, `request budget exceeded — cancelled ${cancelled} task(s): ${reason}`);
            metrics.counter("dispatch_rejected_total", { reason: "request-budget-exceeded" }).inc();
          }
          continue;
        }

        const sessionCheck = deps.budgetTracker.isSessionBudgetExceeded(sessionId);
        if (sessionCheck.exceeded) {
          infoLog("budget", taskId, `session budget exceeded — cancelling: ${sessionCheck.reason}`);
          metrics.counter("dispatch_rejected_total", { reason: "session-budget-exceeded" }).inc();
          await deps.cancelTask(taskId);
        }
      } catch (err) {
        debugLog("budget", taskId, `sampler error: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    // Drop baselines for sessions that are no longer running a tracked task.
    // A later continuation re-seeds from BudgetTracker's recorded session usage.
    for (const sessionId of [...state.observed.keys()]) {
      if (!activeSessions.has(sessionId)) {
        state.observed.delete(sessionId);
      }
    }
  } finally {
    state.inFlight = false;
  }
}

async function cancelParentTasks(
  deps: CompletionOrchestratorDeps,
  parentSessionId: string,
  reason: string,
): Promise<number> {
  const taskIds: string[] = [];
  for (const task of deps.tasks.values()) {
    if (task.parentSessionId === parentSessionId && task.status === "running") {
      taskIds.push(task.id);
    }
  }
  let cancelled = 0;
  for (const taskId of taskIds) {
    try {
      if (await deps.cancelTask(taskId)) cancelled++;
    } catch (err) {
      debugLog("budget", taskId, `request budget cancel failed (${reason}): ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return cancelled;
}
