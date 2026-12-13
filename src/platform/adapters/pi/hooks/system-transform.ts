/**
 * Pi System-Prompt Transform Adapter — `src/platform/adapters/pi/hooks/system-transform.ts`
 *
 * Runs the opencode system-prompt transform pipeline
 * (`src/hooks/system-transform.ts` — `handleSystemTransform`) against the Pi
 * `before_agent_start` event shape, so the full rolebox prompt augmentation
 * works on the Pi platform without an opencode hook host:
 *
 *   - pending correction injection (`state.pendingCorrections`, consumed by
 *     `appendCorrection` from the S6 hook pipeline's event handlers)
 *   - the `## Available functions` block (`buildAvailableFunctionsBlock`)
 *   - the `## Available memory` block (`MemoryStore.create(deps.dir)` + the
 *     role's `config.memory` block, per system-transform.ts:87-110)
 *   - gate/transition evaluation (`evaluateGateAndTransitions` +
 *     `functionSessionState.activate`/`deactivate`), the function kernel's
 *     turn increment, and the priority-ordered `## Active functions` block
 *     (`buildFunctionBlock`)
 *   - artifact consumption blocks (`buildActiveArtifactBlock`)
 *   - the graph-worker function block for a session the dispatcher marked as a
 *     graph worker (`buildGraphWorkerFunctionBlock`, src/prompt/graph-worker.ts)
 *
 * The adapter is intentionally thin: it extracts the session id and acting
 * agent from the loosely-typed Pi event / extension ctx / active-agent ref,
 * seeds `output.system` with `[currentSystemPrompt + baseSection]` (the
 * static role guidance the caller already built), and
 * delegates the rest to the shared pipeline. It returns `undefined` when no
 * session id can be resolved so the caller falls back to the static prompt.
 *
 * @module
 */

import { handleSystemTransform } from "../../../../hooks/system-transform.ts";
import type { HookDeps } from "../../../../hooks/deps.ts";
import type { HookState } from "../../../../hooks/state.ts";
import { createSubLogger } from "../../../../logger.ts";
import {
  extensionEventAgent,
  extensionEventSessionId,
  extensionField,
} from "../extension-api.ts";

const log = createSubLogger("pi-sys-xform");

// ── Pi event shape helpers ───────────────────────────────────────────────────

/**
 * Extract the session id from a Pi event/context with a guarded fallback
 * chain: direct non-empty `sessionID` / `sessionId` fields,
 * `info.sessionID` / `info.sessionId` / `info.id`, then the extension
 * context's `sessionManager.getSessionId()` through the safe extension-api
 * helper (which catches host method throws and validates the return type).
 */
export function extractPiSessionId(
  event: Record<string, unknown>,
  ctx?: Record<string, unknown> | undefined,
): string | undefined {
  return extensionEventSessionId(event, ctx);
}

/**
 * Extract the acting rolebox agent from the event, extension context, or the
 * Pi active-agent ref (the role-switcher source of truth — Pi never
 * populates `context.agent` itself, per pi-extension.ts). Returns
 * `undefined` when unresolved; `handleSystemTransform` then falls back to
 * `state.sessionAgentRegistry`. Empty/mistyped fields are skipped, and a
 * throwing active-agent ref degrades to `undefined`.
 */
export function extractPiAgent(
  event: Record<string, unknown>,
  activeAgent?: { get(): string | null } | undefined,
  ctx?: Record<string, unknown> | undefined,
): string | undefined {
  return extensionEventAgent(event, activeAgent, ctx, (err) => {
    log.debug("extractPiAgent: activeAgent.get() threw", {
      error: err instanceof Error ? err.message : String(err),
    });
  });
}

// ── Options / result ─────────────────────────────────────────────────────────

export interface PiSystemTransformOptions {
  /**
   * Raw Pi `before_agent_start` event (loosely typed). Reads
   * `systemPrompt` (the current system prompt), plus session/agent
   * identifiers via `extractPiSessionId` / `extractPiAgent`.
   */
  event: Record<string, unknown>;
  /**
   * Pi extension context — `sessionManager.getSessionId()` resolves the
   * session id; `ctx.agent` is an agent fallback.
   */
  ctx?: Record<string, unknown> | undefined;
  /**
   * Static guidance appended verbatim after the base system prompt
   * (the existing `## Available public agents` section). The
   * transform pipeline pushes its own blocks AFTER this section.
   */
  baseSection?: string;
  /** Pi active-agent ref (role switcher) used as the agent fallback. */
  activeAgent?: { get(): string | null } | undefined;
}

// ── Public API ───────────────────────────────────────────────────────────────

/**
 * Run the shared `handleSystemTransform` pipeline against a Pi
 * `before_agent_start` event.
 *
 * Seeds `output.system` with `[currentSystemPrompt + baseSection]`, then
 * lets the pipeline append the correction, available-functions, memory,
 * active-functions, artifact-consumption, and graph-state blocks. Returns
 * the joined augmented prompt, or `undefined` when no session id can be
 * resolved (the caller then keeps the static prompt unchanged). Transform
 * failures are caught and logged — the base prompt is always returned so a
 * pipeline defect can never break an agent start on Pi.
 */
export async function runPiSystemTransform(
  options: PiSystemTransformOptions,
  state: HookState,
  deps: HookDeps,
): Promise<string | undefined> {
  const event = options?.event ?? {};
  const basePrompt =
    typeof extensionField(event, "systemPrompt") === "string"
      ? (extensionField(event, "systemPrompt") as string)
      : "";
  const base = basePrompt + (options?.baseSection ?? "");

  try {
    // Extraction is inside the guard too: a throwing host accessor or
    // sessionManager method must degrade to the base prompt, never break
    // Pi's before_agent_start.
    const sessionID = extractPiSessionId(event, options?.ctx);
    if (!sessionID) {
      log.debug("runPiSystemTransform: no session id — skipping transform");
      return undefined;
    }
    const agent = extractPiAgent(event, options?.activeAgent, options?.ctx);
    // Work on a copy: a mid-pipeline failure discards any partially appended
    // sections instead of returning a half-built prompt.
    const output = { system: [base] };
    await handleSystemTransform({ sessionID, agent }, output, state, deps);
    return output.system.join("\n");
  } catch (err) {
    log.warn("Pi system-prompt transform failed — returning base prompt", {
      error: err instanceof Error ? err.message : String(err),
    });
    return base;
  }
}
