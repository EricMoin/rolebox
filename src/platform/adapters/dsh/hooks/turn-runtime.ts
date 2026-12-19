/**
 * DSH turn runtime: composes the per-role custom hook registries with the
 * function activation kernel, owns the DSH event subscriptions, and exposes the
 * bounded evidence accessors used by the benchmark host.
 *
 * Role scoping: a hook or function runtime only acts when the session's acting
 * role matches. Graph-worker sessions are excluded entirely.
 *
 * Disposal is split: `dispose()` synchronously detaches every bus listener and
 * clears its owned sessions, then returns a promise that drains in-flight
 * turn-end work and runs every custom hook's `onDispose`.
 */

import type { Logger } from "../../../../logger.ts";
import { createSubLogger } from "../../../../logger.ts";
import type { HookContext } from "../../../../hooks/custom/types.ts";
import { clearHookModuleCache } from "../../../../hooks/custom/loader.ts";
import type { ResolvedFunction, ResolvedRole } from "../../../../types.ts";
import { createRoleCustomHooks, type RoleCustomHooks } from "./custom-hooks.ts";
import { normalizedToolResultOutput } from "../../shared/tool-result-content.ts";
import {
  DshFunctionKernel,
  type DshFunctionObservation,
  type DshUserMessageLike,
} from "./function-kernel.ts";

export type DshHookObservation = {
  roles: Array<{
    roleId: string;
    hooks: Array<{ name: string; events: string[]; invocations: number; failures: number }>;
  }>;
};

export interface DshTurnRuntimeBus {
  on(event: string, listener: (...args: unknown[]) => unknown, options?: boolean | { prepend?: boolean }): (() => void) | void;
}

export interface DshPreStepPayload {
  agent?: { id?: string };
  messages?: readonly DshUserMessageLike[];
  turn?: number;
  step?: number;
}

export type DshPreStepDecision =
  | { kind: "reject" }
  | { kind: "enter"; messages: DshUserMessageLike[] };

export interface DshToolExecutionLike {
  name?: string;
  arguments?: unknown;
  agent?: { id?: string; session?: { id?: string } };
}

export interface DshToolResultLike {
  isError?: boolean;
  content?: readonly unknown[];
}

export interface DshTurnRuntimeOptions {
  ctx: DshTurnRuntimeBus;
  roles: readonly ResolvedRole[];
  roleFunctionsMap: ReadonlyMap<string, ResolvedFunction[]>;
  actingRole: (sessionId: string) => string | null;
  isGraphWorker: (sessionId?: string) => boolean;
  workspace: string;
  log: Logger;
}

export interface DshTurnRuntime {
  /** Resolves once every role's custom hook modules finished registering. */
  ready(): Promise<void>;
  /** Drain in-flight turn-end work (gate/transition evaluation, after-hooks). */
  whenSettled(): Promise<void>;
  renderFunctionsContext(sessionId: string): string;
  getHookObservations(): DshHookObservation;
  getFunctionObservations(sessionIds: readonly string[]): DshFunctionObservation;
  dispose(): Promise<void>;
}

interface RuntimeSession {
  admittedText: string;
  assistantText: string;
}

function textContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.flatMap((block) => {
    if (typeof block === "string") return [block];
    if (!block || typeof block !== "object") return [];
    const item = block as { type?: unknown; text?: unknown };
    return item.type === "text" && typeof item.text === "string" ? [item.text] : [];
  }).join("\n");
}

function toolOutput(result: DshToolResultLike): string {
  return normalizedToolResultOutput(result.content, result.isError === true);
}

function messageText(message: DshUserMessageLike): string {
  return textContent(message.content);
}

function canonicalEvent(
  event: { type: string; data?: Record<string, unknown> },
  sessionId: string,
): { type: string; properties: Record<string, unknown> } {
  const reason = event.data?.reason as { kind?: unknown } | undefined;
  const properties: Record<string, unknown> = {
    sessionID: sessionId,
    rawType: event.type,
    ...(typeof reason?.kind === "string" ? { reason: { kind: reason.kind } } : {}),
  };
  switch (event.type) {
    case "turn/start": return { type: "session.status", properties: { ...properties, status: { type: "busy" } } };
    case "turn/end": return { type: "session.idle", properties };
    case "assistant/message": return { type: "message.updated", properties };
    case "tool/result": return { type: "part.updated", properties };
    case "session/disposed": return { type: "session.deleted", properties };
    default: return { type: event.type, properties };
  }
}

export function createDshTurnRuntime(options: DshTurnRuntimeOptions): DshTurnRuntime {
  const { ctx, roles, roleFunctionsMap, actingRole, isGraphWorker, workspace, log } = options;
  const runtimeLog = createSubLogger("dsh-turn-runtime");
  const registries = new Map<string, RoleCustomHooks>();
  const hookRoles = new Set<string>();
  const ownedSessions = new Set<string>();
  const runtimeSessions = new Map<string, RuntimeSession>();
  const chains = new Map<string, Promise<void>>();
  const disposers: Array<() => void> = [];
  let disposed = false;

  const kernel = new DshFunctionKernel({
    roles: () => roles,
    roleFunctionsMap,
    actingRole,
    isGraphWorker,
    workspace,
    log: runtimeLog,
  });

  const readyPromise = (async () => {
    // A re-apply must re-import edited hook code; the cache is process-global
    // and DSH runs one rolebox instance per process.
    clearHookModuleCache();
    for (const role of roles) {
      try {
        const hooks = await createRoleCustomHooks({ role, workspace, log: runtimeLog });
        registries.set(role.id, hooks);
        if ((role.config.hooks?.custom?.length ?? 0) > 0) hookRoles.add(role.id);
      } catch (error) {
        runtimeLog.warn("Custom hook runtime registration failed — degrading", {
          role: role.id,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    if (disposed) {
      for (const hooks of registries.values()) await hooks.dispose();
      registries.clear();
    }
  })();

  function hasRuntime(roleId: string): boolean {
    return hookRoles.has(roleId) || (roleFunctionsMap.get(roleId)?.length ?? 0) > 0;
  }

  function scopeOf(sessionId: string | undefined): { sessionId: string; roleId: string; hooks: RoleCustomHooks } | undefined {
    if (!sessionId || isGraphWorker(sessionId)) return undefined;
    const roleId = actingRole(sessionId);
    if (!roleId || !hasRuntime(roleId)) return undefined;
    const hooks = registries.get(roleId);
    if (!hooks) return undefined;
    return { sessionId, roleId, hooks };
  }

  function sessionState(sessionId: string): RuntimeSession {
    let session = runtimeSessions.get(sessionId);
    if (!session) {
      session = { admittedText: "", assistantText: "" };
      runtimeSessions.set(sessionId, session);
    }
    ownedSessions.add(sessionId);
    return session;
  }

  function contextFor(roleId: string, sessionId: string): HookContext {
    return {
      hookName: "[dsh]",
      config: undefined,
      sessionID: sessionId,
      agent: roleId,
      inject: (text: string) => {
        try { kernel.injectCorrection(sessionId, text); }
        catch (error) {
          runtimeLog.debug("Hook inject failed", { error: error instanceof Error ? error.message : String(error) });
        }
      },
      log: createSubLogger(`dsh-hook:${roleId}`),
    };
  }

  async function runEventHooks(
    scope: { sessionId: string; roleId: string; hooks: RoleCustomHooks },
    canonical: { type: string; properties: Record<string, unknown> },
  ): Promise<void> {
    await scope.hooks.run("event", "before", () => contextFor(scope.roleId, scope.sessionId), canonical);
    await scope.hooks.run("event", "after", () => contextFor(scope.roleId, scope.sessionId), canonical);
  }

  function enqueue(sessionId: string, work: () => Promise<void>): void {
    const previous = chains.get(sessionId) ?? Promise.resolve();
    const next = previous.then(work).catch((error) => {
      runtimeLog.debug("Turn runtime event work failed", {
        error: error instanceof Error ? error.message : String(error),
      });
    });
    chains.set(sessionId, next);
  }

  const preStep = ctx.on("agent/pre-step", (async (...args: unknown[]) => {
    const payload = args[0] as DshPreStepPayload;
    const next = args[1] as () => Promise<DshPreStepDecision>;
    const sessionId = payload?.agent?.id;
    let rewritten: DshUserMessageLike[] | undefined;
    try {
      const messages = payload?.messages;
      const scope = scopeOf(sessionId);
      if (scope && Array.isArray(messages) && messages.some((message) => message.role === "user")) {
        const admitted = messages.find((message) => message.role === "user");
        const text = admitted ? messageText(admitted) : "";
        sessionState(scope.sessionId);
        runtimeSessions.get(scope.sessionId)!.admittedText = text;
        // The kernel session must exist before the hook runs: a first-turn
        // inject has nowhere to land otherwise.
        kernel.ensureSession(scope.sessionId, scope.roleId);
        await scope.hooks.run("chat.message", "before", () => contextFor(scope.roleId, scope.sessionId), { text });
        rewritten = kernel.prepareStep(scope.sessionId, scope.roleId, messages);
      }
      // Tool-result steps carry no user message but still render pending hook
      // and function-observe corrections for the next model request.
      if (scope) kernel.flushCorrections(scope.sessionId);
    } catch (error) {
      runtimeLog.debug("Pre-step hook/function work failed", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
    const decision = await next();
    if (rewritten && decision?.kind === "enter") {
      return { ...decision, messages: rewritten };
    }
    if (rewritten) {
      runtimeLog.debug("Pre-step message replacement rejected; semantic activation retained");
    }
    return decision;
  }) as (...args: unknown[]) => unknown);
  if (preStep) disposers.push(preStep);

  const preExecute = ctx.on("tools/pre-execute", (async (...args: unknown[]) => {
    const exec = args[0] as DshToolExecutionLike;
    const next = args[1] as (() => Promise<unknown>) | undefined;
    try {
      const sessionId = exec?.agent?.session?.id ?? exec?.agent?.id;
      const scope = scopeOf(sessionId);
      if (scope) {
        const input = { tool: exec.name ?? "", args: exec.arguments };
        await scope.hooks.run("tool.execute.before", "before", () => contextFor(scope.roleId, scope.sessionId), input);
        await scope.hooks.run("tool.execute.before", "after", () => contextFor(scope.roleId, scope.sessionId), input);
      }
    } catch (error) {
      runtimeLog.debug("Tool-before hook failed", { error: error instanceof Error ? error.message : String(error) });
    }
    return typeof next === "function" ? next() : undefined;
  }) as (...args: unknown[]) => unknown);
  if (preExecute) disposers.push(preExecute);

  const postExecute = ctx.on("tools/post-execute", (async (...args: unknown[]) => {
    const exec = args[0] as DshToolExecutionLike;
    const result = args[1] as DshToolResultLike;
    const next = args[2] as (() => Promise<unknown>) | undefined;
    try {
      const sessionId = exec?.agent?.session?.id ?? exec?.agent?.id;
      const scope = scopeOf(sessionId);
      if (scope) {
        const output = toolOutput(result ?? {});
        const input = { tool: exec.name ?? "", args: exec.arguments, output };
        await scope.hooks.run("tool.execute.after", "before", () => contextFor(scope.roleId, scope.sessionId), input);
        await scope.hooks.run("tool.execute.after", "after", () => contextFor(scope.roleId, scope.sessionId), input);
        kernel.observeTool(scope.sessionId, exec.name ?? "", exec.arguments, output);
      }
    } catch (error) {
      runtimeLog.debug("Tool-after hook/observe failed", { error: error instanceof Error ? error.message : String(error) });
    }
    return typeof next === "function" ? next() : undefined;
  }) as (...args: unknown[]) => unknown);
  if (postExecute) disposers.push(postExecute);

  const sessionEvent = ctx.on("session/event", ((...args: unknown[]) => {
    const session = args[0] as { id?: string } | undefined;
    const event = args[1] as { type?: string; data?: Record<string, unknown> } | undefined;
    const sessionId = session?.id;
    if (!sessionId || !event?.type) return;
    const scope = scopeOf(sessionId);
    if (!scope) return;
    if (event.type === "session/disposed") {
      void (async () => {
        try {
          await runEventHooks(scope, canonicalEvent({ type: event.type!, data: event.data }, scope.sessionId));
        } catch { /* hooks are contained */ }
        kernel.clearSession(scope.sessionId);
        ownedSessions.delete(scope.sessionId);
        runtimeSessions.delete(scope.sessionId);
      })();
      return;
    }
    if (event.type === "assistant/message") {
      const message = event.data?.message as { content?: unknown } | undefined;
      const text = textContent(message?.content);
      sessionState(scope.sessionId).assistantText = text;
      kernel.noteAssistantText(scope.sessionId, text);
    }
    if (event.type === "turn/start") {
      const state = sessionState(scope.sessionId);
      state.assistantText = "";
      enqueue(scope.sessionId, () => runEventHooks(scope, canonicalEvent({ type: event.type!, data: event.data }, scope.sessionId)));
      return;
    }
    if (event.type === "turn/end") {
      const state = sessionState(scope.sessionId);
      const assistantText = state.assistantText;
      const admittedText = state.admittedText;
      state.admittedText = "";
      const reason = event.data?.reason as { kind?: unknown } | undefined;
      const completedTurn = reason?.kind === "completed";
      const canonical = canonicalEvent({ type: event.type, data: event.data }, scope.sessionId);
      enqueue(scope.sessionId, async () => {
        try {
          kernel.processTurnEnd(scope.sessionId, assistantText);
          if (admittedText && completedTurn) {
            await scope.hooks.run("chat.message", "after", () => contextFor(scope.roleId, scope.sessionId), { text: admittedText });
          }
          await runEventHooks(scope, canonical);
        } catch (error) {
          runtimeLog.debug("Turn-end processing failed", { error: error instanceof Error ? error.message : String(error) });
        }
      });
      return;
    }
    if (event.type === "assistant/message" || event.type === "tool/result" || event.type === "working-directory/change") {
      const canonical = canonicalEvent({ type: event.type, data: event.data }, scope.sessionId);
      enqueue(scope.sessionId, () => runEventHooks(scope, canonical));
    }
  }) as (...args: unknown[]) => unknown);
  if (sessionEvent) disposers.push(sessionEvent);

  function whenSettled(): Promise<void> {
    return Promise.allSettled([...chains.values()]).then(() => undefined);
  }

  return {
    ready: () => readyPromise.then(() => undefined),
    whenSettled,
    renderFunctionsContext: (sessionId: string) => {
      if (disposed) return "";
      const scope = scopeOf(sessionId);
      return scope ? kernel.render(scope.sessionId) : "";
    },
    getHookObservations: () => {
      const observed = [...registries.values()]
        .map((hooks) => hooks.observation())
        .filter((entry): entry is NonNullable<ReturnType<RoleCustomHooks["observation"]>> => entry !== undefined)
        .sort((left, right) => left.roleId < right.roleId ? -1 : left.roleId > right.roleId ? 1 : 0);
      return { roles: observed };
    },
    getFunctionObservations: (sessionIds: readonly string[]) => kernel.getObservation(sessionIds),
    dispose: () => {
      if (disposed) return whenSettled().then(() => undefined);
      disposed = true;
      for (const dispose of disposers.splice(0)) {
        try { dispose(); }
        catch (error) {
          runtimeLog.debug("Turn runtime listener detach failed", { error: error instanceof Error ? error.message : String(error) });
        }
      }
      // Capture the in-flight turn-end work before clearing the map so the
      // returned promise actually drains capture/gate evaluation.
      const pending = Promise.allSettled([...chains.values()]);
      const sessions = [...ownedSessions];
      ownedSessions.clear();
      runtimeSessions.clear();
      chains.clear();
      return (async () => {
        await readyPromise;
        await pending;
        for (const sessionId of sessions) {
          try { kernel.clearSession(sessionId); }
          catch { /* best effort */ }
        }
        for (const hooks of registries.values()) {
          try { await hooks.dispose(); }
          catch (error) {
            runtimeLog.debug("Custom hook dispose failed", { error: error instanceof Error ? error.message : String(error) });
          }
        }
        registries.clear();
      })();
    },
  };
}
