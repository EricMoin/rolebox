import type { RecoveryStrategy, RecoveryStrategyContext, RecoveryStrategyResult } from "../types.ts";

/**
 * Resolve a real provider/model pair from step config. Hosts validate
 * `model.providerID` against registered providers, so sending a literal
 * `"fallback"` provider is invalid — callers must configure both fields.
 */
export function resolveRecoveryModel(stepConfig: Record<string, unknown>): { providerID: string; modelID: string } | null {
  const providerID = typeof stepConfig.providerID === "string" && stepConfig.providerID.length > 0
    ? stepConfig.providerID
    : typeof stepConfig.provider_id === "string" && stepConfig.provider_id.length > 0
      ? stepConfig.provider_id
      : undefined;
  const modelID = typeof stepConfig.model === "string" && stepConfig.model.length > 0
    ? stepConfig.model
    : undefined;
  if (!providerID || !modelID) return null;
  return { providerID, modelID };
}

export const fallbackModelStrategy: RecoveryStrategy = {
  name: "fallback_model",
  async execute(ctx: RecoveryStrategyContext): Promise<RecoveryStrategyResult> {
    const model = resolveRecoveryModel(ctx.stepConfig);
    if (!model) {
      return { status: "next_strategy", reason: "no fallback provider/model configured" };
    }
    const client = ctx.sessionClient;
    if (!client?.prompt) {
      return { status: "next_strategy", reason: "prompt not available" };
    }
    try {
      await client.prompt(ctx.sessionID, {
        parts: [{ type: "text", text: `[RECOVERY] Retrying with fallback model after error: ${ctx.error.message}` }],
        model,
      });
      return { status: "success", message: "re-prompted with fallback model" };
    } catch {
      return { status: "next_strategy", reason: "fallback model prompt failed" };
    }
  },
};
