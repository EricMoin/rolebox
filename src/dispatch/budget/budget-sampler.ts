import type { ISessionClient } from "../../platform/ports/session-client.ts";
import type { DispatchTask, TaskEventState } from "../types.ts";
import type { BudgetTracker } from "./budget-tracker.ts";
import type { OrchestratorConfigDeps } from "../completion/orchestrator-config.ts";
import {
  effectiveBudgetSampleIntervalMs,
  effectiveConfigForAgent,
  hasConfiguredBudgetLimits,
} from "../completion/orchestrator-config.ts";
import {
  DEFAULT_BUDGET_SAMPLE_INTERVAL_MS,
  MATERIALIZE_TIMEOUT_MS,
} from "../config.ts";
import { debugLog, infoLog } from "../core/debug-log.ts";
import { metrics } from "../persistence/metrics.ts";
import { withTimeout } from "../core/with-timeout.ts";
import { recordObservedTranscript } from "../core/task-observation.ts";
import { ExclusiveRunner, ManagedInterval } from "../core/timer-utils.ts";

/**
 * Minimal dependency surface consumed by the periodic budget sampler.
 * `CompletionOrchestratorDeps` structurally satisfies this interface.
 */
export interface BudgetSamplerDeps extends OrchestratorConfigDeps {
  /** Live task records (running tasks are sampled). */
  tasks: ReadonlyMap<string, DispatchTask>;
  /** Session → task id routing map shared with the orchestrator. */
  sessionToTask: ReadonlyMap<string, string>;
  /** Per-task evaluation state updated from observed transcripts (optional in focused tests). */
  eventState?: ReadonlyMap<string, TaskEventState>;
  budgetTracker: BudgetTracker;
  /** Only transcript reads are needed from the session client. */
  client: Pick<ISessionClient, "messages">;
  /** Cancel a task when a session budget limit is exceeded. */
  cancelTask: (taskId: string) => Promise<boolean>;
}

interface UsageSnapshot {
  input: number;
  output: number;
  cost: number;
}

interface SamplerState {
  /** Guards against overlapping sample passes (timer ticks and direct calls). */
  guard: ExclusiveRunner;
  /** Last observed cumulative usage per dispatched session (not delta already recorded). */
  observed: Map<string, UsageSnapshot>;
  /** Last time a session was sampled (per-role sampling interval throttle). */
  lastSampledAt: Map<string, number>;
}

const samplerStates = new WeakMap<BudgetSamplerDeps, SamplerState>();

function stateFor(deps: BudgetSamplerDeps): SamplerState {
  let state = samplerStates.get(deps);
  if (!state) {
    state = { guard: new ExclusiveRunner(), observed: new Map(), lastSampledAt: new Map() };
    samplerStates.set(deps, state);
  }
  return state;
}

export function startBudgetSampler(deps: BudgetSamplerDeps): ManagedInterval | undefined {
  const interval = effectiveBudgetSampleIntervalMs(deps);
  if (!hasConfiguredBudgetLimits(deps)) return undefined;

  const timer = new ManagedInterval({
    intervalMs: interval,
    onTick: () => sampleBudgetUsage(deps),
    onSkip: () => debugLog("budget", "*", "sampler tick skipped — previous pass still in flight"),
    onError: (err) => {
      debugLog("budget", "*", `sampler pass failed: ${err instanceof Error ? err.message : String(err)}`);
    },
  });
  timer.start();
  return timer;
}

/**
 * Sample each running session's cumulative transcript usage, record only the
 * delta since the previous sample, then enforce session- and request-level
 * budget limits.
 *
 * Overlapping calls for the same manager deps are skipped while a pass is in
 * flight: `client.messages()` may take longer than the sample interval.
 */
export async function sampleBudgetUsage(deps: BudgetSamplerDeps): Promise<void> {
  const state = stateFor(deps);
  if (!state.guard.tryStart()) {
    debugLog("budget", "*", "sampler tick skipped — previous pass still in flight");
    return;
  }
  const activeSessions = new Set<string>();
  try {
    for (const [sessionId, taskId] of [...deps.sessionToTask]) {
      const task = deps.tasks.get(taskId);
      if (!task || task.status !== "running") continue;
      const taskConfig = effectiveConfigForAgent(deps, task.agent);
      const interval = taskConfig.budgetSampleIntervalMs ?? DEFAULT_BUDGET_SAMPLE_INTERVAL_MS;
      const lastSampled = state.lastSampledAt.get(sessionId);
      if (deps.roleConfig && lastSampled !== undefined && Date.now() - lastSampled < interval) {
        activeSessions.add(sessionId);
        continue;
      }

      try {
        const messages = await withTimeout(
          deps.client.messages(sessionId),
          taskConfig.materializeTimeoutMs ?? MATERIALIZE_TIMEOUT_MS,
          "budgetSampler:session.messages",
        );

        // The task may have terminated while messages() was in flight.
        const current = deps.tasks.get(taskId);
        if (!current || current.status !== "running") continue;
        activeSessions.add(sessionId);
        state.lastSampledAt.set(sessionId, Date.now());
        if (!messages || messages.length === 0) continue;
        recordObservedTranscript(current, deps.eventState?.get(taskId), messages);

        const cumulative: UsageSnapshot = { input: 0, output: 0, cost: 0 };
        for (const msg of messages) {
          // Budget accounting counts input/output tokens and cost only; cache
          // and reasoning token fields are intentionally outside this scope.
          const info = msg.info as { cost?: number; tokens?: { input?: number; output?: number } };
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

        const requestCheck = deps.budgetTracker.isRequestBudgetExceeded(current.parentSessionId, taskConfig);
        if (requestCheck.exceeded) {
          const reason = requestCheck.reason ?? "Request budget exceeded";
          const cancelled = await cancelParentTasks(deps, current.parentSessionId, reason);
          if (cancelled > 0) {
            infoLog("budget", taskId, `request budget exceeded — cancelled ${cancelled} task(s): ${reason}`);
            metrics.counter("dispatch_rejected_total", { reason: "request-budget-exceeded" }).inc();
          }
          continue;
        }

        const sessionCheck = deps.budgetTracker.isSessionBudgetExceeded(sessionId, taskConfig);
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
    for (const sessionId of [...state.lastSampledAt.keys()]) {
      if (!activeSessions.has(sessionId)) {
        state.lastSampledAt.delete(sessionId);
      }
    }
  } finally {
    state.guard.finish();
  }
}

async function cancelParentTasks(
  deps: BudgetSamplerDeps,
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
