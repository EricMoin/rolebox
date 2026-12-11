import { describe, expect, it } from "vitest";
import { DEFAULT_CHAINS, parseRecoveryConfig } from "../../src/recovery/config.ts";

describe("parseRecoveryConfig chain fallback", () => {
  it("falls back to the default chain when the user chain array is empty", () => {
    const config = parseRecoveryConfig({ session_error: { chain: [] } });
    expect(config.chains.session_error?.chain).toEqual(DEFAULT_CHAINS.session_error?.chain);
  });

  it("falls back to the default chain when every configured strategy is unknown", () => {
    const config = parseRecoveryConfig({
      session_error: { chain: [{ strategy: "tpyo_retry" }] },
    });
    expect(config.chains.session_error?.chain).toEqual(DEFAULT_CHAINS.session_error?.chain);
  });

  it("falls back to the default chain when the category block has no chain field", () => {
    const config = parseRecoveryConfig({ edit_error: {} });
    expect(config.chains.edit_error?.chain).toEqual(DEFAULT_CHAINS.edit_error?.chain);
  });

  it("preserves an explicitly disabled empty chain", () => {
    const config = parseRecoveryConfig({ json_error: { enabled: false, chain: [] } });
    expect(config.chains.json_error).toEqual({ chain: [], enabled: false });
  });

  it("keeps a non-empty user chain as configured", () => {
    const config = parseRecoveryConfig({
      edit_error: { chain: [{ strategy: "abort", config: { message: "stop" } }] },
    });
    expect(config.chains.edit_error?.chain).toEqual([
      { strategy: "abort", config: { message: "stop" } },
    ]);
  });
});
