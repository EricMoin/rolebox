import type { RecoveryStrategy, RecoveryStrategyContext, RecoveryStrategyResult } from "../types.ts";
import { resolveRecoveryModel } from "./fallback-model-strategy.ts";

export const summarizeStrategy: RecoveryStrategy = {
  name: "summarize",
  async execute(ctx: RecoveryStrategyContext): Promise<RecoveryStrategyResult> {
    const model = resolveRecoveryModel(ctx.stepConfig);
    const client = ctx.sessionClient;

    if (!client?.prompt || !model) {
      // No host prompt or no valid provider/model pair: inject a directive.
      ctx.inject(
        `\n[CONTEXT SUMMARIZATION] Summarize the conversation so far, keeping key decisions, ` +
        `artifacts, and pending tasks. Then continue.\n`
      );
      return { status: "retry", reason: "summarize directive injected" };
    }

    try {
      await client.prompt(ctx.sessionID, {
        parts: [{ type: "text", text: `[RECOVERY] Summarize context to reduce token usage. Error was: ${ctx.error.message}` }],
        model,
      });
      return { status: "success", message: "context summarized via fallback model" };
    } catch {
      // Fallback to directive injection
      ctx.inject(
        `\n[CONTEXT SUMMARIZATION] Summarize the conversation so far, keeping key decisions, ` +
        `artifacts, and pending tasks. Then continue.\n`
      );
      return { status: "retry", reason: "summarize directive injected (API fallback)" };
    }
  },
};
