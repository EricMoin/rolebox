/**
 * DSH function activation kernel.
 *
 * The shared function state machine (`functionRuntime`,
 * `functionSessionState`, `evaluateGateAndTransitions`, `runToolObserve`) is
 * driven from DSH's own seams:
 *
 *   - `agent/pre-step` admits a turn's user message → auto/prefix activation,
 *     message observation, and removal of the `|fn|` block from the admitted
 *     step (semantic fallback when replacement is rejected);
 *   - `tools/post-execute` feeds tool/signal observation;
 *   - `session/event` `turn/end` captures assistant text, increments the turn,
 *     then evaluates gates/transitions.
 *
 * The kernel deliberately does NOT bind a persistence store: function state is
 * in-memory for the life of the process/session, so it never writes
 * `.rolebox/function-state*` behind the host's back.
 */

import type { Logger } from "../../../../logger.ts";
import type { ResolvedFunction, ResolvedRole } from "../../../../types.ts";
import type { CondEnv } from "../../../../function/conditions.ts";
import { ArtifactStore } from "../../../../function/artifact-store.ts";
import { evaluateGateAndTransitions } from "../../../../function/phase-machine.ts";
import { parseFunctionActivation } from "../../../../function/parser.ts";
import { applyParams } from "../../../../function/file-resolver.ts";
import { functionRuntime } from "../../../../function/runtime-state.ts";
import { functionSessionState } from "../../../../function/session-state.ts";
import {
  runActivateObserve,
  runMessageObserve,
  runTextCapture,
  runToolObserve,
} from "../../../../function/observe.ts";
import { buildActiveArtifactBlock, buildFunctionBlock } from "../../../../prompt/builder.ts";

export interface DshMessageBlock {
  type?: string;
  text?: string;
  [key: string]: unknown;
}

export interface DshUserMessageLike {
  role?: string;
  content?: readonly unknown[];
  source?: { kind?: string };
  [key: string]: unknown;
}

export interface DshFunctionStateObservation {
  phase: "active" | "gated" | "complete";
  turn: number;
  evidence: string[];
  tools: string[];
}

export interface DshFunctionObservation {
  primary: {
    active: string[];
    states: Record<string, DshFunctionStateObservation>;
  };
  sessionsWithActive: number;
}

export interface DshFunctionKernelOptions {
  roles: () => readonly ResolvedRole[];
  roleFunctionsMap: ReadonlyMap<string, ResolvedFunction[]>;
  actingRole: (sessionId: string) => string | null;
  isGraphWorker: (sessionId?: string) => boolean;
  workspace: string;
  log: Logger;
}

interface KernelSession {
  roleId: string;
  currentTurn: number;
  autoActivated: boolean;
  pending: string[];
  step: string[];
  admittedText: string;
  userMessagedThisTurn: boolean;
  lastAssistantText: string;
}

function messageText(message: DshUserMessageLike): string {
  if (!Array.isArray(message.content)) return "";
  return message.content.flatMap((block) => {
    if (typeof block === "string") return [block];
    if (!block || typeof block !== "object") return [];
    const item = block as DshMessageBlock;
    return item.type === "text" && typeof item.text === "string" ? [item.text] : [];
  }).join("\n");
}

function append(list: string[], text: string): void {
  if (!text) return;
  list.push(text);
}

export class DshFunctionKernel {
  private readonly sessions = new Map<string, KernelSession>();

  constructor(private readonly options: DshFunctionKernelOptions) {}

  private functionsFor(roleId: string): ResolvedFunction[] {
    return this.options.roleFunctionsMap.get(roleId) ?? [];
  }

  private sessionFor(sessionId: string, roleId: string): KernelSession {
    let session = this.sessions.get(sessionId);
    if (!session) {
      session = {
        roleId,
        currentTurn: 0,
        autoActivated: false,
        pending: [],
        step: [],
        admittedText: "",
        userMessagedThisTurn: false,
        lastAssistantText: "",
      };
      this.sessions.set(sessionId, session);
    }
    return session;
  }

  private activeFunctionsFor(sessionId: string, session: KernelSession): ResolvedFunction[] {
    const owned = this.functionsFor(session.roleId);
    const active = functionSessionState.getActive(sessionId);
    if (!active.size) return [];
    return owned.filter((fn) => active.has(fn.name));
  }

  private withParams(sessionId: string, functions: readonly ResolvedFunction[]): ResolvedFunction[] {
    return functions.map((fn) => {
      const call = functionSessionState.getCall(sessionId, fn.name);
      return call && fn.params && Object.keys(call.args).length > 0
        ? { ...fn, content: applyParams(fn, call) }
        : fn;
    });
  }

  private initialize(sessionId: string, session: KernelSession, functions: readonly ResolvedFunction[]): void {
    for (const fn of functions) {
      const existed = functionRuntime.get(sessionId, fn.name) !== undefined;
      const state = functionRuntime.init(sessionId, fn.name, fn.state_schema_version ?? 1);
      if (!existed) state.activatedAtTurn = session.currentTurn;
    }
  }

  private activate(
    sessionId: string,
    session: KernelSession,
    names: readonly string[],
    calls?: ReturnType<typeof parseFunctionActivation>["calls"],
  ): ResolvedFunction[] {
    const owned = this.functionsFor(session.roleId);
    const valid = new Set(owned.map((fn) => fn.name));
    const accepted = names.filter((name) => valid.has(name));
    if (!accepted.length) return [];
    const currently = functionSessionState.getActive(sessionId);
    const newly = accepted.filter((name) => !currently.has(name));
    functionSessionState.activate(sessionId, accepted, calls?.filter((call) => valid.has(call.name)));
    const fresh = owned.filter((fn) => newly.includes(fn.name));
    this.initialize(sessionId, session, fresh);
    return fresh;
  }

  /**
   * Create the kernel session before any hook can inject into it. A first-turn
   * `chat.message` before-hook runs ahead of `prepareStep`, so without this the
   * correction has no session to land in and is silently dropped.
   */
  ensureSession(sessionId: string, roleId: string): void {
    this.sessionFor(sessionId, roleId);
  }

  /**
   * Process one turn-admitting pre-step. Returns the rewritten messages when
   * the `|fn|` prefix was removed from the admitted step.
   */
  prepareStep(sessionId: string, roleId: string, messages: readonly DshUserMessageLike[]): DshUserMessageLike[] | undefined {
    const session = this.sessionFor(sessionId, roleId);
    const owned = this.functionsFor(roleId);
    if (!owned.length) return undefined;
    const role = this.options.roles().find((candidate) => candidate.id === roleId);
    const roleConfig = role?.config;

    const admitted = messages.find((message) => message.role === "user");
    if (admitted) session.admittedText = messageText(admitted);
    session.userMessagedThisTurn = admitted?.source?.kind === "user";

    // 1. Auto-activation is per session and independent of the message source.
    if (!session.autoActivated) {
      session.autoActivated = true;
      const auto = (roleConfig?.auto_activate ?? []).filter((name) => owned.some((fn) => fn.name === name));
      if (auto.length) {
        const locked = roleConfig?.locked ? auto : undefined;
        functionSessionState.activateDefaults(sessionId, auto, locked);
        this.initialize(sessionId, session, owned.filter((fn) => auto.includes(fn.name)));
        const injects = runActivateObserve({
          sessionID: sessionId,
          activeFns: owned.filter((fn) => auto.includes(fn.name)),
          workspaceDir: this.options.workspace,
          userMessagedThisTurn: session.userMessagedThisTurn,
        });
        for (const inject of injects) append(session.pending, inject);
      }
    }

    // 2. Prefix activation on a genuine user message only.
    let rewritten: DshUserMessageLike[] | undefined;
    if (session.userMessagedThisTurn) {
      let matched: { parsed: ReturnType<typeof parseFunctionActivation>; index: number } | undefined;
      const candidates = messages.map((message, index) => ({ message, index })).filter(({ message }) => message.role === "user");
      for (const { message, index } of candidates) {
        const parsed = parseFunctionActivation(messageText(message));
        if (parsed.functions.length > 0) { matched = { parsed, index }; break; }
      }
      if (matched) {
        const fresh = this.activate(sessionId, session, matched.parsed.functions, matched.parsed.calls);
        const injects = runActivateObserve({
          sessionID: sessionId,
          activeFns: fresh,
          workspaceDir: this.options.workspace,
          userMessagedThisTurn: true,
        });
        for (const inject of injects) append(session.pending, inject);
        rewritten = messages.map((message, index) => index !== matched!.index ? message : {
          ...message,
          content: (message.content ?? []).map((block) => {
            if (typeof block === "string") {
              const parsed = parseFunctionActivation(block);
              return parsed.functions.length > 0 ? parsed.cleanedText : block;
            }
            if (!block || typeof block !== "object") return block;
            const item = block as DshMessageBlock;
            if (item.type !== "text" || typeof item.text !== "string") return block;
            const parsed = parseFunctionActivation(item.text);
            return parsed.functions.length > 0 ? { ...item, text: parsed.cleanedText } : block;
          }),
        });
      }
    }

    // 3. Message observation for this turn-admitting step.
    const active = this.activeFunctionsFor(sessionId, session);
    if (active.length) {
      const injects = runMessageObserve({
        sessionID: sessionId,
        activeFns: active,
        workspaceDir: this.options.workspace,
        userMessagedThisTurn: session.userMessagedThisTurn,
      });
      for (const inject of injects) append(session.pending, inject);
    }

    // 4. Move pending corrections into this step's render bucket.
    this.flushCorrections(sessionId);
    return rewritten;
  }

  /**
   * Move pending hook/observe corrections into the current step's render
   * bucket. Every pre-step calls this, including tool-result steps that carry
   * no user message, so a correction produced during a tool call reaches the
   * next model request in the same turn.
   */
  flushCorrections(sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    for (const correction of session.pending.splice(0)) append(session.step, correction);
  }

  injectCorrection(sessionId: string, text: string): void {
    const session = this.sessions.get(sessionId);
    if (session) append(session.pending, text);
  }

  noteAssistantText(sessionId: string, text: string): void {
    const session = this.sessions.get(sessionId);
    if (session) session.lastAssistantText = text;
  }

  observeTool(sessionId: string, tool: string, toolArgs: unknown, toolOutput: unknown): void {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    const active = this.activeFunctionsFor(sessionId, session);
    if (!active.length) return;
    const artifacts = new ArtifactStore(this.options.workspace);
    const injects = runToolObserve({
      sessionID: sessionId,
      tool,
      activeFns: active,
      artifacts,
      lastAssistantText: session.lastAssistantText || null,
      toolArgs,
      toolOutput,
      workspaceDir: this.options.workspace,
      userMessagedThisTurn: session.userMessagedThisTurn,
    });
    for (const inject of injects) append(session.pending, inject);
  }

  processTurnEnd(sessionId: string, assistantText: string): void {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    session.lastAssistantText = assistantText;
    const active = this.activeFunctionsFor(sessionId, session);
    if (active.length) {
      const artifacts = new ArtifactStore(this.options.workspace);
      runTextCapture({
        sessionID: sessionId,
        activeFns: active,
        artifacts,
        assistantText,
        workspaceDir: this.options.workspace,
        userMessagedThisTurn: session.userMessagedThisTurn,
      });
      // Increment every active state first, then evaluate — matching the
      // shared "one evaluation per user turn" ordering.
      for (const fn of active) {
        const state = functionRuntime.get(sessionId, fn.name);
        if (state) state.currentTurn += 1;
      }
      for (const fn of active) {
        const state = functionRuntime.get(sessionId, fn.name);
        if (!state) continue;
        const environment: CondEnv = {
          sessionID: sessionId,
          fnName: fn.name,
          state,
          artifacts,
          requiredEvidence: fn.requires_evidence ?? [],
          userMessagedThisTurn: session.userMessagedThisTurn,
          workspaceDir: this.options.workspace,
        };
        const result = evaluateGateAndTransitions(fn, environment);
        for (const name of result.deactivate) {
          if (name === fn.name) functionSessionState.deactivate(sessionId, name);
        }
        const fresh = this.activate(sessionId, session, result.activate);
        for (const newFunction of fresh) {
          const newState = functionRuntime.get(sessionId, newFunction.name);
          if (newState) newState.activatedAtTurn = state.currentTurn;
        }
      }
      functionRuntime.markDirty();
    }
    // The per-step render bucket is cleared at turn end; pending corrections
    // survive until the next pre-step so late tool/hook work is not lost.
    session.step = [];
    session.userMessagedThisTurn = false;
    session.admittedText = "";
  }

  render(sessionId: string): string {
    const session = this.sessions.get(sessionId);
    if (!session) return "";
    const parts: string[] = [];
    if (session.step.length) parts.push(session.step.join("\n\n"));
    const active = this.withParams(sessionId, this.activeFunctionsFor(sessionId, session));
    if (active.length) {
      parts.push(buildFunctionBlock(active));
      const artifacts = new ArtifactStore(this.options.workspace);
      for (const fn of active) {
        if (!fn.consumes) continue;
        const content = artifacts.read(sessionId, fn.consumes);
        if (content) parts.push(buildActiveArtifactBlock(fn.consumes, content));
      }
    }
    return parts.filter(Boolean).join("\n\n");
  }

  clearSession(sessionId: string): void {
    this.sessions.delete(sessionId);
    functionSessionState.clear(sessionId);
    functionRuntime.clearSession(sessionId);
  }

  getObservation(sessionIds: readonly string[]): DshFunctionObservation {
    const primarySessionId = sessionIds[0] ?? "";
    const session = this.sessions.get(primarySessionId);
    const roleId = session?.roleId ?? (primarySessionId ? this.options.actingRole(primarySessionId) ?? "" : "");
    const owned = new Set(this.functionsFor(roleId).map((fn) => fn.name));
    const active = [...functionSessionState.getActive(primarySessionId)].filter((name) => owned.has(name)).sort();
    const states: Record<string, DshFunctionStateObservation> = {};
    for (const name of active) {
      const state = functionRuntime.get(primarySessionId, name);
      if (!state) continue;
      states[name] = {
        phase: state.phase,
        turn: state.currentTurn,
        evidence: Object.entries(state.evidenceObserved)
          .filter(([, observed]) => observed === true)
          .map(([tag]) => tag)
          .sort()
          .slice(0, 32),
        tools: [...new Set(state.toolsObserved)].sort().slice(0, 64),
      };
    }
    return {
      primary: { active: active.slice(0, 64), states },
      sessionsWithActive: sessionIds.filter((id) => functionSessionState.getActive(id).size > 0).length,
    };
  }
}
