import type {
  RecoveryConfig,
  RecoveryChainConfig,
  RecoveryStrategyContext,
  RecoveryStrategyResult,
  RecoveryAttempt,
  RecoveryError,
  StrategyStep,
} from "./types.ts";
import type { StrategyRegistry } from "./strategies/registry.ts";
import type { RecoveryStrategy } from "./types.ts";
import { createSubLogger } from "../logger.ts";
import { logEvent, withLogScope } from "../log/index.ts";
import type { ISessionClient } from "../platform/ports/session-client.ts";

const log = createSubLogger("recovery:chain-executor");

export interface ChainResult {
  status: "recovered" | "exhausted" | "aborted";
  finalError?: string;
  totalAttempts: number;
}

/** Everything one chain run carries across strategy steps. */
interface ChainRun {
  readonly sessionID: string;
  readonly error: RecoveryError;
  readonly inject: (text: string) => void;
  readonly client?: ISessionClient;
  readonly onAttempt?: (attempt: RecoveryAttempt) => void;
  totalAttempts: number;
}

function exhausted(finalError: string, totalAttempts: number): ChainResult {
  return { status: "exhausted", finalError, totalAttempts };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function logStrategyMissing(sessionID: string, strategy: string): void {
  withLogScope({ sessionId: sessionID }, () => logEvent("chain-executor.strategy-missing", { strategy }));
}

function logStrategyThrew(sessionID: string, strategy: string, error: unknown): void {
  withLogScope({ sessionId: sessionID }, () =>
    logEvent("chain-executor.strategy-threw", { strategy, error: errorMessage(error) }));
}

async function executeStrategy(
  strategy: RecoveryStrategy,
  step: StrategyStep,
  run: ChainRun,
  stepAttempt: number,
): Promise<RecoveryStrategyResult> {
  const ctx: RecoveryStrategyContext = {
    sessionID: run.sessionID,
    error: run.error,
    attempt: stepAttempt,
    stepConfig: step.config ?? {},
    inject: run.inject,
    sessionClient: run.client,
  };
  try {
    return await strategy.execute(ctx);
  } catch (error) {
    logStrategyThrew(run.sessionID, step.strategy, error);
    return { status: "next_strategy", reason: `strategy threw: ${errorMessage(error)}` };
  }
}

function attemptRecord(
  run: ChainRun,
  step: StrategyStep,
  stepIndex: number,
  result: RecoveryStrategyResult,
): RecoveryAttempt {
  return {
    category: run.error.category,
    errorType: run.error.errorType,
    timestamp: Date.now(),
    chainPosition: stepIndex,
    strategy: step.strategy,
    result: result.status,
    message: "message" in result ? result.message : "reason" in result ? result.reason : undefined,
  };
}

function recordAttempt(
  run: ChainRun,
  step: StrategyStep,
  stepIndex: number,
  result: RecoveryStrategyResult,
): void {
  run.totalAttempts += 1;
  run.onAttempt?.(attemptRecord(run, step, stepIndex, result));
  log.debug("Strategy executed", {
    sessionID: run.sessionID, strategy: step.strategy, step: stepIndex,
    result: result.status, totalAttempts: run.totalAttempts,
  });
}

function terminalResult(result: RecoveryStrategyResult, totalAttempts: number): ChainResult | undefined {
  if (result.status === "success") {
    return { status: "recovered", totalAttempts, finalError: result.message };
  }
  if (result.status === "abort") {
    return { status: "aborted", totalAttempts, finalError: result.reason };
  }
  return undefined;
}

async function waitForRetry(result: RecoveryStrategyResult): Promise<void> {
  if (result.status === "retry" && result.delayMs && result.delayMs > 0) {
    await new Promise((resolve) => setTimeout(resolve, result.delayMs));
  }
}

export class RecoveryChainExecutor {
  constructor(
    private registry: StrategyRegistry,
    private config: RecoveryConfig,
  ) {}

  async executeChain(
    sessionID: string,
    error: RecoveryError,
    chainConfig: RecoveryChainConfig,
    inject: (text: string) => void,
    client?: ISessionClient,
    onAttempt?: (attempt: RecoveryAttempt) => void,
  ): Promise<ChainResult> {
    if (chainConfig.enabled === false) return exhausted("chain disabled", 0);
    const chain = chainConfig.chain;
    if (chain.length === 0) return exhausted("empty chain", 0);

    const run: ChainRun = { sessionID, error, inject, client, onAttempt, totalAttempts: 0 };
    let stepIndex = 0;
    let stepAttempt = 0;

    while (stepIndex < chain.length) {
      if (run.totalAttempts >= this.config.maxTotalAttempts) {
        log.debug("Chain exhausted: global attempt limit reached", { sessionID, totalAttempts: run.totalAttempts });
        return exhausted("global attempt limit reached", run.totalAttempts);
      }

      const step = chain[stepIndex]!;
      const strategy = this.registry.get(step.strategy);
      if (!strategy) {
        logStrategyMissing(sessionID, step.strategy);
        stepIndex++;
        stepAttempt = 0;
        continue;
      }

      const result = await executeStrategy(strategy, step, run, stepAttempt);
      recordAttempt(run, step, stepIndex, result);
      const finished = terminalResult(result, run.totalAttempts);
      if (finished) return finished;

      if (result.status === "retry") {
        stepAttempt++;
        await waitForRetry(result);
        continue;
      }
      // "next_strategy" (including a thrown strategy) advances the chain.
      stepIndex++;
      stepAttempt = 0;
    }

    return exhausted("chain exhausted", run.totalAttempts);
  }
}
