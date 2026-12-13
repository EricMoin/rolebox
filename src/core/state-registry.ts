import { functionSessionState } from "../function/session-state.ts";
import { functionRuntime } from "../function/runtime-state.ts";
import { sessionSignalLedger } from "../signal/session-signal-ledger.ts";
import { roleFunctionsMap } from "../resolver/registry.ts";

/**
 * Canonical access point over the process-wide function and signal state.
 *
 * Every member is a live view of its canonical singleton — never a private
 * copy — so production components and this aggregate read and clear the same
 * instances. `sessionSignals` mirrors `sessionSignalLedger`, `roleFunctions`
 * mirrors the resolver registry's live binding, and `reset()` clears all four
 * in place (including pending persistence timers) without replacing any
 * reference.
 *
 * `reset()` is an explicit all-state boundary for tests or a deliberate
 * full-runtime reset; normal host lifecycle/reload must not call it because it
 * also clears the resolved role-function registry that bootstrap populated.
 */
export const stateRegistry = {
  get functions() {
    return functionSessionState;
  },
  get functionRuntime() {
    return functionRuntime;
  },
  get sessionSignals() {
    return sessionSignalLedger;
  },
  get roleFunctions() {
    return roleFunctionsMap;
  },

  reset() {
    functionSessionState.resetAll();
    functionRuntime.resetAll();
    sessionSignalLedger.resetAll();
    roleFunctionsMap.clear();
  },
};
