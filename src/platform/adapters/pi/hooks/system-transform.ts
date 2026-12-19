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
 *   - Pi memory awareness: the bounded `## Relevant memory` per-turn recall
 *     block and the agent-curated `## Session focus` block
 *     (`src/platform/adapters/pi/memory/memory-runtime.ts`)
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
  type PiActiveAgentLookup,
} from "../extension-api.ts";
import {
  createPiMemoryRuntime,
  type PiMemoryRuntime,
  type PiMemoryTurn,
} from "../memory/memory-runtime.ts";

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
  activeAgent?: PiActiveAgentLookup | undefined,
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
  /**
   * Session-aware Pi active-agent lookup (role switcher) used as the agent
   * fallback after an explicit event/ctx agent field. The session id is
   * resolved from the event/context.
   */
  activeAgent?: PiActiveAgentLookup | undefined;
  /**
   * Shared Pi memory runtime (prompt capture, recall cache, scout offers,
   * compaction markers). When omitted, one runtime is lazily created per
   * `HookDeps` instance.
   */
  memory?: PiMemoryRuntime | undefined;
}

/** Default memory runtimes keyed by the hook deps they read from. */
const defaultMemoryRuntimes = new WeakMap<HookDeps, PiMemoryRuntime>();

/** Lazily build the default Pi memory runtime for one deps instance. */
function memoryRuntimeFor(deps: HookDeps): PiMemoryRuntime {
  const existing = defaultMemoryRuntimes.get(deps);
  if (existing !== undefined) return existing;
  const runtime = createPiMemoryRuntime({
    roles: () => [...deps.roleMap.values()],
    workspace: () => deps.dir,
    availableTools: sessionId => deps.availableTools?.(sessionId),
    isWorker: sessionId => deps.isGraphWorker?.(sessionId) === true,
    memoryStoreProvider: () => deps.memoryStoreProvider?.(),
  });
  defaultMemoryRuntimes.set(deps, runtime);
  return runtime;
}

/** Append the non-empty memory blocks whose headings are not already present. */
async function appendPiMemoryTurn(
  output: { system: string[] },
  memory: PiMemoryRuntime,
  turn: PiMemoryTurn,
): Promise<void> {
  const { recall, focus } = await memory.renderTurn(turn);
  const blocks = [recall, focus];
  for (const block of blocks) {
    if (!block) continue;
    const existing = output.system.join("\n");
    if (block.startsWith("## Relevant memory") && existing.includes("## Relevant memory")) continue;
    if (block.startsWith("## Session focus") && existing.includes("## Session focus")) continue;
    if (existing.includes(block)) continue;
    output.system.push(block);
  }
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
    try {
      const memory = options?.memory ?? memoryRuntimeFor(deps);
      await appendPiMemoryTurn(output, memory, {
        sessionId: sessionID,
        agentId: agent ?? state.sessionAgentRegistry.get(sessionID),
        ctx: options?.ctx,
        event,
      });
    } catch (err) {
      // Memory awareness is fail-soft: the shared transform's sections still
      // reach the model even when a memory provider or host accessor fails.
      log.debug("Pi memory prompt transform failed", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
    return output.system.join("\n");
  } catch (err) {
    log.warn("Pi system-prompt transform failed — returning base prompt", {
      error: err instanceof Error ? err.message : String(err),
    });
    return base;
  }
}

/**
 * Memory-only Pi prompt transform for child/subagent processes.
 *
 * A spawned Pi child already receives its role prompt through
 * `--append-system-prompt`; parent-side prompt/function machinery stays off.
 * This helper still appends the bounded memory focus/recall blocks, respecting
 * the child role's `memory` configuration and authorized tool surface.
 * Returns `undefined` when no session id can be resolved or the base prompt
 * when memory is unavailable (never throws).
 */
export async function runPiMemoryTransform(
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
    const sessionID = extractPiSessionId(event, options?.ctx);
    if (!sessionID) return undefined;
    const agent = extractPiAgent(event, options?.activeAgent, options?.ctx);
    const output = { system: [base] };
    const memory = options?.memory ?? memoryRuntimeFor(deps);
    await appendPiMemoryTurn(output, memory, {
      sessionId: sessionID,
      agentId: agent ?? state.sessionAgentRegistry.get(sessionID),
      ctx: options?.ctx,
      event,
    });
    return output.system.join("\n");
  } catch (err) {
    log.debug("Pi memory-only child transform failed — returning base prompt", {
      error: err instanceof Error ? err.message : String(err),
    });
    return base;
  }
}
