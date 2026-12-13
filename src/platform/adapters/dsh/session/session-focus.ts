/**
 * Agent-curated session focus across dsh context compaction.
 *
 * dsh keeps a long session inside the model's window by replacing older
 * surface history with one model-written summary — the `compaction/summary`
 * session event, the same engine behind `/compact`. That summary is
 * conversation content and belongs to the session log and the live surface
 * only: copying it into rolebox memory would retain a transcript-shaped
 * artifact the user did not ask for.
 *
 * This adapter renders a bounded `## Session focus` system-prompt block
 * instead. The block describes the ONE memory entry the agent curates for the
 * session — current goal, key facts and decisions, constraints and
 * preferences, what needs attention now and open threads. It reads the entry
 * from the memory store and the session's compaction event time from the
 * session log, so it survives a restart; it never subscribes to events, never
 * writes memory and never reads the summary text.
 *
 * Every seam is structural (`DshContextOptions`, `DshSystemPromptContext`) and
 * fail-soft: the render provider returns `''` rather than throwing into the
 * host.
 *
 * @module
 */

import { workerTaskToolAllowed } from "../../../../graph/host/tool-binding.ts";
import { isAbsolute } from "node:path";
import { memoryToolEnabled } from "../../../../memory/tool-policy.ts";
import { createSubLogger, formatError } from "../../../../logger.ts";
import { resolveDshSessionContext, type DshContextOptions } from "../context/session-context.ts";
import { readDshSessionEvents } from "./session-events.ts";
import type { DshSystemPromptContext } from "../context/system-prompt.ts";
import {
  promptScope,
  registeredTools,
  sessionOf,
  toolAliases,
  toolName,
} from "../context/prompt-context-helpers.ts";
import { readFocusEntry } from "./session-focus-store.ts";
import {
  contentBudget,
  lastCompactionTime,
  renderCreateBlock,
  renderEntryBlock,
} from "./session-focus-render.ts";

const log = createSubLogger("dsh-session-focus");

/**
 * Construction options for {@link createDshSessionFocus}.
 */
export interface DshSessionFocusOptions {
  /** Shared session-context resolver (roles, active role, workspace, tools). */
  context: DshContextOptions;
  /** Max code points of entry content shown in the block (default: 4000). */
  maxChars?: number;
}

/**
 * The session-focus prompt provider: one render method, no state.
 */
export interface DshSessionFocus {
  /**
   * Render the `## Session focus` block for a prompt context.
   *
   * Returns `''` (the registry drops the contribution) when the session has no
   * focus entry and no authorized/registered `memory_write`, when the role
   * opts out with `memory.session_focus: false`, without an absolute
   * workspace, when a worker has no authorized memory tools, or when the memory
   * store is unavailable. Never throws.
   *
   * @param ctx - The dsh system-prompt context.
   * @returns The block, or `''`.
   */
  render(ctx: DshSystemPromptContext): string;
}

/**
 * Create the `## Session focus` provider for one plugin instance.
 *
 * @param options - See {@link DshSessionFocusOptions}.
 * @returns The provider; rendering derives everything from the session log
 *          and the memory store on each call.
 */
export function createDshSessionFocus(options: DshSessionFocusOptions): DshSessionFocus {
  return {
    render(ctx: DshSystemPromptContext): string {
      return renderFocus(options, ctx);
    },
  };
}

// ── Rendering ───────────────────────────────────────────────────────────────

/**
 * Render one prompt block. Fail-soft: every failure (a context resolver, the
 * session log, the store) degrades to `''` and is logged at debug level.
 *
 * @param options - Construction options.
 * @param ctx - The dsh system-prompt context.
 * @returns The block, or `''`.
 */
function renderFocus(options: DshSessionFocusOptions, ctx: DshSystemPromptContext): string {
  try {
    const scope = promptScope(ctx);
    if (!scope) return "";
    const { sessionId, agent } = scope;
    const resolved = resolveDshSessionContext(options.context, agent);
    const role = resolved.role;
    if (role?.config.memory?.session_focus === false) return "";
    const directory = resolved.directory;
    if (!directory || !isAbsolute(directory)) return "";

    const names = toolAliases(options.context);
    const registered = registeredTools(options.context, agent);
    const allowed = (name: string) => !resolved.worker || workerTaskToolAllowed(
      toolName(names, name), resolved.worker.declaredTools, resolved.worker.inheritedTools);
    if (resolved.worker && !["memory_read", "memory_list", "memory_write", "memory_update"].some(name =>
      memoryToolEnabled(name, role?.config.tools) && registered.has(toolName(names, name)) && allowed(name))) return "";
    const canWrite = allowed("memory_write") && memoryToolEnabled("memory_write", role?.config.tools) &&
      registered.has(toolName(names, "memory_write"));
    const canUpdate = allowed("memory_update") && memoryToolEnabled("memory_update", role?.config.tools) &&
      registered.has(toolName(names, "memory_update"));

    const session = agent.session ?? sessionOf(options.context, sessionId);
    const compactionTime = lastCompactionTime(readDshSessionEvents(session));
    const entry = readFocusEntry(directory, sessionId, role?.id ?? "");
    if (!entry) {
      // Nothing to show and nothing the agent could write.
      if (!canWrite) return "";
      return renderCreateBlock({
        writeTool: toolName(names, "memory_write"),
        sessionId,
        scope: role ? "workspace_role" : "workspace",
        compactionTime,
      });
    }
    return renderEntryBlock({
      entry,
      maxChars: contentBudget(options.maxChars),
      canUpdate,
      updateTool: toolName(names, "memory_update"),
      compactionTime,
    });
  } catch (error) {
    log.debug("Session focus block unavailable", {
      error: formatError(error),
    });
    return "";
  }
}
