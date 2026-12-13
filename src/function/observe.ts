import type { ObserveSpec, ResolvedFunction } from "../types.ts";
import { functionRuntime, type FnState } from "./runtime-state.ts";
import { ArtifactStore } from "./artifact-store.ts";
import { extractResultBlockNamed } from "./fence.ts";
import { evaluateCondition, type CondEnv } from "./conditions.ts";
import { wrapObserveCapability } from "../extensions/capabilities.ts";
import { recordSignal } from "../signal/signal-ledger.ts";
import { createSubLogger, formatError } from "../logger.ts";

const log = createSubLogger("function:observe");

/** JSON-like stringification for when_output checks that cannot throw. */
function gateOutputString(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value ?? "") ?? "";
  } catch {
    return String(value ?? "");
  }
}

/**
 * Structural equality for when_args values. Compares own enumerable keys
 * without relying on insertion order and never throws on BigInt/cycles.
 */
function gateValuesEqual(a: unknown, b: unknown, depth = 0): boolean {
  if (depth > 32) return false;
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null || typeof a !== "object") return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!gateValuesEqual(a[i], b[i], depth + 1)) return false;
    }
    return true;
  }
  const recordA = a as Record<string, unknown>;
  const recordB = b as Record<string, unknown>;
  const keysA = Object.keys(recordA);
  const keysB = Object.keys(recordB);
  if (keysA.length !== keysB.length) return false;
  for (const key of keysA) {
    if (!Object.hasOwn(recordB, key)) return false;
    if (!gateValuesEqual(recordA[key], recordB[key], depth + 1)) return false;
  }
  return true;
}

function argMatches(args: Record<string, unknown>, key: string, expected: unknown): boolean {
  return Object.hasOwn(args, key) && gateValuesEqual(args[key], expected);
}

/**
 * Build the evaluation environment shared by every observer's `when` guard.
 * Optional context (workspace directory, whether the user messaged this turn)
 * falls back to conservative defaults when a host call site does not pass it.
 */
function conditionEnv(
  sessionID: string,
  fn: ResolvedFunction,
  st: FnState,
  artifacts: ArtifactStore,
  workspaceDir?: string,
  userMessagedThisTurn?: boolean,
): CondEnv {
  return {
    sessionID,
    fnName: fn.name,
    state: st,
    artifacts,
    requiredEvidence: fn.requires_evidence ?? [],
    userMessagedThisTurn: userMessagedThisTurn ?? false,
    workspaceDir: workspaceDir ?? process.cwd(),
  };
}

/** True when the spec has no `when` guard or its condition evaluates truthy. */
function observeWhenPasses(
  spec: ObserveSpec,
  sessionID: string,
  fn: ResolvedFunction,
  st: FnState,
  artifacts: ArtifactStore,
  workspaceDir?: string,
  userMessagedThisTurn?: boolean,
): boolean {
  if (!spec.when) return true;
  return evaluateCondition(
    spec.when,
    conditionEnv(sessionID, fn, st, artifacts, workspaceDir, userMessagedThisTurn),
  );
}

// Shared skeleton for the message/activate observers. Always marks the runtime
// dirty, even when no spec matched.
function forEachObserveSpec(
  sessionID: string,
  activeFns: ResolvedFunction[],
  on: ObserveSpec["on"],
  handler: (fn: ResolvedFunction, st: FnState, spec: ObserveSpec) => void,
): void {
  for (const fn of activeFns) {
    const st = functionRuntime.get(sessionID, fn.name);
    if (!st) continue;
    for (const spec of fn.observe ?? []) {
      if (spec.on === on) handler(fn, st, spec);
    }
  }
  functionRuntime.markDirty();
}

export function runToolObserve(opts: {
  sessionID: string;
  tool: string;
  activeFns: ResolvedFunction[];
  artifacts: ArtifactStore;
  lastAssistantText: string | null;
  toolArgs?: unknown;
  toolOutput?: unknown;
  /** Workspace root for conditions such as plan_incomplete. */
  workspaceDir?: string;
  /** Whether the user messaged this turn (user_approval condition). */
  userMessagedThisTurn?: boolean;
}): string[] {
  const injects: string[] = [];
  for (const fn of opts.activeFns) {
    const st = functionRuntime.get(opts.sessionID, fn.name);
    if (!st) continue;
    if (!st.toolsObserved.includes(opts.tool)) st.toolsObserved.push(opts.tool);
    // Track signal type for signal_observed(type) condition
    // Uses signal-ledger record format (Record<string, unknown> key=type → value=payload)
    if (opts.tool === "signal" && opts.toolArgs && typeof opts.toolArgs === "object") {
      const signalType = (opts.toolArgs as Record<string, unknown>).type;
      const payload = (opts.toolArgs as Record<string, unknown>).payload;
      if (typeof signalType === "string") {
        st.kv["__signal_type"] = signalType;
        recordSignal(st, signalType, payload);
      }
    }
    // requires_evidence auto-mark (skip when output-gated observe covers same pair)
    for (const tag of fn.requires_evidence ?? []) {
      const hasOutputGate = (fn.observe ?? []).some(
        (s) =>
          s.on === "tool_after" &&
          s.tool === opts.tool &&
          s.set_evidence === tag &&
          s.when_output,
      );
      if (hasOutputGate) continue;
      if (tag === opts.tool) st.evidenceObserved[tag] = true;
    }
    for (const spec of fn.observe ?? []) {
      if (spec.on !== "tool_after") continue;
      if (spec.tool && spec.tool !== opts.tool) continue;
      // when guard: skip the whole spec when the condition is false
      if (!observeWhenPasses(
        spec,
        opts.sessionID,
        fn,
        st,
        opts.artifacts,
        opts.workspaceDir,
        opts.userMessagedThisTurn,
      )) continue;
      // when_output gate: skip spec if output doesn't meet conditions
      if (spec.when_output) {
        const outputStr = gateOutputString(opts.toolOutput);
        if (spec.when_output.contains && !outputStr.includes(spec.when_output.contains)) continue;
        if (spec.when_output.not_contains && outputStr.includes(spec.when_output.not_contains)) continue;
      }
      // when_args gate: skip spec if tool args don't meet conditions
      if (spec.when_args && opts.toolArgs !== undefined) {
        const args = typeof opts.toolArgs === "object" && opts.toolArgs !== null
          ? (opts.toolArgs as Record<string, unknown>)
          : {};
        if (spec.when_args.match) {
          const allMatch = Object.entries(spec.when_args.match).every(
            ([key, val]) => argMatches(args, key, val),
          );
          if (!allMatch) continue;
        }
        if (spec.when_args.not_match) {
          const anyMatch = Object.entries(spec.when_args.not_match).some(
            ([key, val]) => argMatches(args, key, val),
          );
          if (anyMatch) continue;
        }
      } else if (spec.when_args) {
        // when_args declared but no args available — skip
        continue;
      }
      if (spec.set_evidence) st.evidenceObserved[spec.set_evidence] = true;
      if (spec.capture_artifact && opts.lastAssistantText) {
        const block = extractResultBlockNamed(opts.lastAssistantText, spec.capture_artifact);
        if (block !== null) opts.artifacts.write(opts.sessionID, spec.capture_artifact, block);
      }
      // capture_payload_as: store tool args payload as artifact
      if (spec.capture_payload_as && opts.toolArgs !== undefined) {
        const args = opts.toolArgs as Record<string, unknown> | null;
        const payload = args?.payload;
        if (payload !== undefined) {
          opts.artifacts.write(opts.sessionID, spec.capture_payload_as, JSON.stringify(payload));
        }
      }
      if (spec.sync_todos && opts.tool === "todowrite") {
        const rendered = renderTodosFromArgs(opts.toolArgs);
        // An empty todo list mirrors an empty state ("" rather than absent)
        // so plan_todos_complete cannot fall back to a stale plan artifact.
        if (rendered !== null) st.kv["__todos"] = rendered;
      }
      if (spec.inject) injects.push(spec.inject);
    }
  }
  functionRuntime.markDirty();
  return injects;
}

/**
 * Convert the structured `todowrite` tool args into a markdown checkbox list
 * that `uncheckedTodos` in conditions.ts can count.
 */
function renderTodosFromArgs(args: unknown): string | null {
  if (!args || typeof args !== "object") return null;
  const todos = (args as { todos?: unknown }).todos;
  if (!Array.isArray(todos)) return null;
  if (todos.length === 0) return "";
  return todos
    .map((t: { content?: string; status?: string }) => {
      const checked = t.status === "completed";
      return `- [${checked ? "x" : " "}] ${t.content ?? ""}`;
    })
    .join("\n");
}

// End-of-turn safety net: when a turn ends WITHOUT a trailing tool call,
// runToolObserve never fires, so re-scan the same on:"tool_after" capture_artifact
// specs against the final assistant text (capture_artifact is declared on tool_after).
export function runTextCapture(opts: {
  sessionID: string;
  activeFns: ResolvedFunction[];
  artifacts: ArtifactStore;
  assistantText: string;
  /** Workspace root for conditions such as plan_incomplete. */
  workspaceDir?: string;
  /** Whether the user messaged this turn (user_approval condition). */
  userMessagedThisTurn?: boolean;
}): void {
  for (const fn of opts.activeFns) {
    for (const spec of fn.observe ?? []) {
      if (spec.on !== "tool_after" || !spec.capture_artifact) continue;
      if (spec.when) {
        const st = functionRuntime.get(opts.sessionID, fn.name);
        if (!st) continue;
        if (!observeWhenPasses(
          spec,
          opts.sessionID,
          fn,
          st,
          opts.artifacts,
          opts.workspaceDir,
          opts.userMessagedThisTurn,
        )) continue;
      }
      const block = extractResultBlockNamed(opts.assistantText, spec.capture_artifact);
      if (block !== null) opts.artifacts.write(opts.sessionID, spec.capture_artifact, block);
    }
  }
}

export function runMessageObserve(opts: {
  sessionID: string;
  activeFns: ResolvedFunction[];
  artifacts?: ArtifactStore;
  userMessagedThisTurn?: boolean;
  workspaceDir: string;
}): string[] {
  const injects: string[] = [];
  const artifacts = opts.artifacts ?? new ArtifactStore(opts.workspaceDir);
  forEachObserveSpec(opts.sessionID, opts.activeFns, "message", (fn, st, spec) => {
    if (!observeWhenPasses(
      spec,
      opts.sessionID,
      fn,
      st,
      artifacts,
      opts.workspaceDir,
      opts.userMessagedThisTurn,
    )) return;
    if (spec.set_evidence) st.evidenceObserved[spec.set_evidence] = true;
    if (spec.inject) injects.push(spec.inject);
  });
  return injects;
}

export function runActivateObserve(opts: {
  sessionID: string;
  activeFns: ResolvedFunction[];
  artifacts?: ArtifactStore;
  /** Workspace root for conditions such as plan_incomplete. */
  workspaceDir?: string;
  /** Whether the user messaged this turn (user_approval condition). */
  userMessagedThisTurn?: boolean;
}): string[] {
  const injects: string[] = [];
  const artifacts = opts.artifacts ?? new ArtifactStore(opts.workspaceDir ?? process.cwd());
  forEachObserveSpec(opts.sessionID, opts.activeFns, "activate", (fn, st, spec) => {
    if (!observeWhenPasses(
      spec,
      opts.sessionID,
      fn,
      st,
      artifacts,
      opts.workspaceDir,
      opts.userMessagedThisTurn,
    )) return;
    if (spec.inject) injects.push(spec.inject);
  });
  return injects;
}

interface CustomObserveEntry {
  handler: (ctx: unknown, spec: ObserveSpec) => string[];
  /** When true, the handler receives an ObserveCapability instead of raw ctx. */
  capability: boolean;
}

const customObserveHandlers = new Map<string, CustomObserveEntry>();

/**
 * Register a custom observe event handler.
 * @param eventName Event name to listen for.
 * @param handler Handler function receiving (ctx, spec).
 * @param capability When true, the handler's ctx parameter is wrapped into an
 *   ObserveCapability before invocation.
 */
export function registerObserveHandler(
  eventName: string,
  handler: (ctx: unknown, spec: ObserveSpec) => string[],
  capability: boolean = false,
): () => void {
  const previous = customObserveHandlers.get(eventName);
  if (previous) {
    log.warn(`Observe handler for "${eventName}" already registered — overwriting`);
  }
  const entry = { handler, capability };
  customObserveHandlers.set(eventName, entry);
  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    if (customObserveHandlers.get(eventName) !== entry) return;
    if (previous) customObserveHandlers.set(eventName, previous);
    else customObserveHandlers.delete(eventName);
  };
}

export function runCustomObserve(opts: {
  sessionID: string;
  eventName: string;
  activeFns: ResolvedFunction[];
  ctx?: unknown;
  /** Optional extra fields forwarded to ObserveCapability when capability mode is on. */
  observeExtras?: {
    toolName?: string;
    toolArgs?: unknown;
    toolOutput?: unknown;
    lastAssistantText?: string;
  };
}): string[] {
  const injects: string[] = [];
  const entry = customObserveHandlers.get(opts.eventName);
  if (!entry) return injects;

  for (const fn of opts.activeFns) {
    const st = functionRuntime.get(opts.sessionID, fn.name);
    if (!st) continue;
    for (const spec of fn.observe ?? []) {
      if (spec.on !== opts.eventName) continue;
      const ctx = entry.capability
        ? wrapObserveCapability(
            opts.ctx,
            opts.sessionID,
            opts.eventName,
            opts.observeExtras,
          )
        : opts.ctx;
      try {
        const result = entry.handler(ctx, spec);
        injects.push(...result);
      } catch (err) {
        log.warn("Custom observe handler threw", {
          event: opts.eventName,
          fn: fn.name,
          error: formatError(err).message,
        });
      }
    }
  }
  functionRuntime.markDirty();
  return injects;
}
