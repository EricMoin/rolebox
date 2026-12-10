/**
 * Raw dispatch configuration as parsed from role.yaml.
 * Each field is an optional number that, when set, overrides the
 * corresponding DispatchManagerConfig default for this role's sub-agent dispatch.
 */
export interface DispatchRoleConfig {
  /** Cumulative input token limit across dispatched sessions in one parent request. */
  maxInputTokensPerRequest?: number;
  /** Cumulative output token limit across dispatched sessions in one parent request. */
  maxOutputTokensPerRequest?: number;
  /** Cumulative cost (USD) limit across dispatched sessions in one parent request. */
  maxCostPerRequest?: number;
  /** Input token limit for one dispatched session. */
  maxInputTokensPerSession?: number;
  /** Cost (USD) limit for one dispatched session. */
  maxCostPerSession?: number;
  /** Budget sampling interval (ms) for this role's dispatch config. */
  budgetSampleIntervalMs?: number;
  /** Per-task default stale timeout (ms) for background tasks (dispatch default: 900000) */
  backgroundStaleTimeoutMs?: number;
  /** Timeout (ms) for sub-agent prompt in sync mode (dispatch default: 600000) */
  syncPromptTimeoutMs?: number;
}
