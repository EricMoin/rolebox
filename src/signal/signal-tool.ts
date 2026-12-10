import { defineTool } from "../platform/ports/tool-factory.ts";
import { z } from "zod";
import { functionRuntime } from "../function/runtime-state.ts";
import { functionSessionState } from "../function/session-state.ts";
import { ArtifactStore } from "../function/artifact-store.ts";
import { recordSignal, hasSignal, getSignalPayload } from "./signal-ledger.ts";
import { sessionSignalLedger } from "./session-signal-ledger.ts";
import { createSubLogger } from "../logger.ts";
import { roleFunctionsMap } from "../resolver/registry.ts";
import type { ResolvedFunction } from "../types.ts";

const log = createSubLogger("signal-tool");

/**
 * Cached name → function-spec index. Rebuilt only when the resolved function
 * map changes (role reload swaps arrays / keys).
 */
const specIndexCache: {
  keys: string[];
  arrays: ResolvedFunction[][];
  byName: Map<string, ResolvedFunction[]>;
} = { keys: [], arrays: [], byName: new Map() };

function functionSpecsFor(activeFns: ReadonlySet<string>): ResolvedFunction[] {
  const keys = [...roleFunctionsMap.keys()];
  const arrays = [...roleFunctionsMap.values()];
  const stale = keys.length !== specIndexCache.keys.length
    || keys.some((key, i) => key !== specIndexCache.keys[i])
    || arrays.some((arr, i) => arr !== specIndexCache.arrays[i]);
  if (stale) {
    const byName = new Map<string, ResolvedFunction[]>();
    for (const fns of arrays) {
      for (const fn of fns) {
        const list = byName.get(fn.name) ?? [];
        list.push(fn);
        byName.set(fn.name, list);
      }
    }
    specIndexCache.keys = keys;
    specIndexCache.arrays = arrays;
    specIndexCache.byName = byName;
  }
  const result: ResolvedFunction[] = [];
  for (const name of activeFns) {
    const specs = specIndexCache.byName.get(name);
    if (specs) result.push(...specs);
  }
  return result;
}

import { SIGNAL_TYPES, TERMINATING_SIGNALS, PAUSING_SIGNALS, HANDOFF_SIGNALS, INFO_SIGNALS, ALL_SIGNAL_TYPES } from "./signal-constants.ts";

export function createSignalTool() {
  return defineTool({
    description:
      "Emit an out-of-band control signal. Use this to indicate state transitions " +
      "(completion, approval requests, handoffs, etc.) without embedding signals in text content. " +
      "The 'type' determines what state transition occurs; 'payload' carries optional structured data " +
      "for the signal consumer.",
    args: {
      type: z.enum(SIGNAL_TYPES),
      payload: z.record(z.string(), z.unknown()).optional(),
    },
    async execute(input, context) {
      const { type, payload } = input;
      const sessionID = context.sessionID;

      // ── Safety net: reject unrecognized types BEFORE mutating any ledger ──
      // (Zod already catches at parse time; this guards against direct calls.)
      if (!ALL_SIGNAL_TYPES.has(type)) {
        throw new Error(`Unrecognized signal type: "${type}". Valid types: ${Array.from(ALL_SIGNAL_TYPES).join(", ")}`);
      }

      // ── Record signal at session level (before any function-state iteration) ──
      sessionSignalLedger.record(sessionID, type, payload);
      log.debug("session signal recorded", { sessionID, type });

      // ── Record the signal on every active function ───────────────────────
      const activeFns = functionSessionState.getActive(sessionID);
      const artifacts = new ArtifactStore(context.directory);
      let recordedOnCount = 0;

      for (const fnName of activeFns) {
        const st = functionRuntime.get(sessionID, fnName);
        if (!st) continue;

        // 1. Write the signal and its payload to the ledger
        recordSignal(st, type, payload);
        st.kv["__signal_type"] = type;

        // 2. Pausing signals: set evidence tag + mark phase as gated
        if (PAUSING_SIGNALS.has(type)) {
          st.evidenceObserved["paused"] = true;
          st.phase = "gated";
          if (type === "blocked") {
            st.blockedAt = Date.now();
            st.blockedTimeoutMs ??= 120_000; // default 2 min if not configured
          }
        }

        functionRuntime.markDirty();
        recordedOnCount++;

        log.debug("signal recorded", { fnName, type, phase: st.phase });
      }

      // ── Artifact capture: write payload when any active function
      //    has an observe spec with capture_payload_as for the signal tool ──
      //    (The observe system also handles this, but we do it here for
      //    direct-tool-call scenarios where observe may not fire.)
      if (payload !== undefined && activeFns.size > 0) {
        const specs = functionSpecsFor(activeFns);
        const content = JSON.stringify(payload);
        for (const fn of specs) {
          for (const obs of fn.observe ?? []) {
            if (!obs.capture_payload_as || obs.tool !== "signal") continue;
            try {
              artifacts.write(sessionID, obs.capture_payload_as, content);
            } catch (err) {
              log.warn("artifact capture: could not write payload artifact", {
                fn: fn.name,
                artifact: obs.capture_payload_as,
                error: err instanceof Error ? err.message : String(err),
              });
            }
          }
        }
      }

      // ── Build a meaningful response ──────────────────────────────────────
      const fnCount = activeFns.size;
      if (fnCount === 0) {
        return `signal: ${type} acknowledged (no active functions)`;
      }

      const parts: string[] = [`signal: ${type} acknowledged`];
      parts.push(`recorded on ${recordedOnCount} function(s)`);

      if (PAUSING_SIGNALS.has(type)) {
        parts.push("→ function paused");
      } else if (TERMINATING_SIGNALS.has(type)) {
        parts.push("→ satisfies continue_until condition");
      } else if (HANDOFF_SIGNALS.has(type)) {
        const target = payload?.["target"] ?? payload?.["subagent"] ?? "(unspecified)";
        parts.push(`→ handoff to ${target}`);
      } else if (INFO_SIGNALS.has(type)) {
        parts.push("→ informational (no state transition)");
      }

      return parts.join(" | ");
    },
  });
}
