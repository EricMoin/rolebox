import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createLogger } from "../../log/index.ts";
import { join } from "node:path";
import type { DshPluginContext, DshPluginDisposer } from "../../entries/dsh.ts";
import { getDataDir } from "../../cli/paths.ts";
import { queryGraphs } from "../../graph/query/graph-query.ts";
import { graphStoreRoot } from "../../graph/store/schema.ts";
import { isTerminalPhase } from "../../loop/loop-store.ts";
import {
  BenchmarkInteractionError,
  createBenchmarkInteractionResponder,
  type BenchmarkInteractionFailureCode,
  type BenchmarkInteractionResponder,
} from "../interaction.ts";
import type {
  BenchmarkAsyncWakeSource,
  BenchmarkFinalReply,
  BenchmarkInteractionEvidence,
  BenchmarkInteractionRequest,
  BenchmarkPresetRef,
  BenchmarkProgressPhase,
  BenchmarkProgressSnapshot,
  BenchmarkStopReason,
  BenchmarkTurnOutput,
  BenchmarkUsage,
  BenchmarkWorkerRequest,
  BenchmarkWorkerResult,
} from "../types.ts";
import {
  PROGRESS_INVENTORY_MS,
  type ProgressSnapshotDraft,
  type ProgressWriter,
} from "../progress.ts";
import { usageFromCounters } from "../usage.ts";
import {
  BenchmarkHostError,
  bounded,
  bootstrapDshHost,
  doctorDshRuntime,
  loadConfiguredPlugins,
  resolveDshRuntime,
  type DshAgentHandle,
  type DshAgentLike,
  type DshHostContext,
  type DshStreamChunk,
  type DshStreamOptions,
  type DshToolExecutionLike,
  type DshToolResultLike,
  type Fiber,
} from "./dsh-runtime.ts";
import { requiredPresetModuleNames } from "../preset.ts";
import { collectBenchmarkObservations, type ObservationAccessors } from "./dsh-observations.ts";
import { createDshTraceRecorder, flattenRoleCatalog, type DshTraceRecorder } from "./dsh-trace.ts";
import {
  mountBenchmarkPreset,
  mountBenchmarkPresets,
  presetActivationEvidence,
  presetPromptProblem,
  readMaterializedPreset,
  resolveBenchmarkPreset,
  verifyBenchmarkPresetComposition,
  type AgentPresetRegistryLike,
} from "./dsh-presets.ts";

export { doctorDshRuntime, resolveDshRuntime, type DshRuntime } from "./dsh-runtime.ts";

const log = createLogger("benchmark:dsh");
const MAX_TURN_OUTPUT = 1_048_576;
const MAX_TOTAL_TURNS = 7 * 1_048_576;
const SETTLEMENT_POLL_MS = 200;
const SETTLEMENT_QUIET_POLLS = 5;

function textContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.flatMap((block: unknown) => {
    if (!block || typeof block !== "object") return [];
    const item = block as Record<string, unknown>;
    return item.type === "text" && typeof item.text === "string" ? [item.text] : [];
  }).join("\n");
}

function count(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

interface DshRunState {
  result: BenchmarkWorkerResult;
  preset?: BenchmarkPresetRef;
  presetRegistry?: AgentPresetRegistryLike;
  fibers: Fiber[];
  listeners: Array<() => void>;
  context?: DshHostContext;
  rolebox?: DshPluginDisposer;
  handle?: DshAgentHandle;
  deadlineTimer?: ReturnType<typeof setTimeout>;
  timedOut: boolean;
  calls: number;
  accountedCalls: number;
  inputTokens: number;
  outputTokens: number;
  terminal?: string;
  rolePrompt: string;
  activationProblem?: string;
  sessionId: string;
  turnStarts: number;
  turnEnds: number;
  turnText: string;
  turnOutputs: BenchmarkTurnOutput[];
  turnOutputBytes: number;
  stopReason: BenchmarkStopReason;
  drivenTurns: Set<number>;
  pendingMessageId?: string;
  followupSent: boolean;
  claimedSupported: boolean;
  fallbackLogged: boolean;
  observedSessions: Set<string>;
  /** True once the driven episode (all driven turns) has concluded. */
  episodeFinished: boolean;
  /** Latest primary turn number seen by the event observer. */
  currentTurn?: number;
  /** Per-turn accepted async wake source kinds from user message events. */
  turnSourceKinds: Map<number, Set<string>>;
  /** First accepted async wake source per turn from inbox claim events. */
  wakeSources: Map<number, BenchmarkAsyncWakeSource>;
  /** First async wake reply observed after the driven episode. */
  finalReplyCandidate?: BenchmarkFinalReply;
  /** A native subagent/agent-message/team-message wake source was seen. */
  nativeWakeSeen: boolean;
  /** True while a driven turn is in progress (its text may be captured partially). */
  drivenTurnActive: boolean;
  currentWaiter?: (reason: string) => void;
  tools: { total: number; errors: number; byName: Map<string, number> };
  skills: Set<string>;
  references: Set<string>;
  stopWhen?: { contains?: string; regex?: string };
  /** One answer channel per trial; absent keeps the ask tool unmounted. */
  responder?: BenchmarkInteractionResponder;
  /** The responder snapshot this trial already serialized or classified with. */
  interactionEvidence?: BenchmarkInteractionEvidence;
  /** Worker-measured progress phase. */
  phase: BenchmarkProgressPhase;
  /** Epoch ms of the last observable host activity. */
  lastActivityAt: number;
  /** Bounded inventory cache refreshed at most once per second. */
  activityCache?: { sampledAt: number; activity: NonNullable<BenchmarkProgressSnapshot["activity"]> };
  /** Bounded real-event trace capture (sessions, tool counters, file events). */
  trace: DshTraceRecorder;
  /** Which trace listener sources attached successfully on this host. */
  traceSources: { fsObserved: boolean; subagentStart: boolean; sessionCreated: boolean; assetEvents: boolean };
}

function createDshRunState(request: BenchmarkWorkerRequest, started: number): DshRunState {
  return {
    ...(request.preset !== undefined ? { preset: request.preset } : {}),
    result: {
      protocolVersion: 2, status: "infra_error", output: "", turns: [], stopReason: "not_started",
      usage: { inputTokens: null, outputTokens: null, costUsd: null, source: "unavailable" },
      durationMs: 0, terminationConfirmed: false,
    },
    fibers: [],
    listeners: [],
    timedOut: false,
    calls: 0,
    accountedCalls: 0,
    inputTokens: 0,
    outputTokens: 0,
    rolePrompt: "",
    sessionId: `benchmark-${randomUUID()}`,
    turnStarts: 0,
    turnEnds: 0,
    turnText: "",
    turnOutputs: [],
    turnOutputBytes: 0,
    stopReason: "not_started",
    drivenTurns: new Set(),
    followupSent: false,
    claimedSupported: false,
    fallbackLogged: false,
    observedSessions: new Set(),
    episodeFinished: false,
    turnSourceKinds: new Map(),
    wakeSources: new Map(),
    nativeWakeSeen: false,
    drivenTurnActive: false,
    tools: { total: 0, errors: 0, byName: new Map() },
    skills: new Set(),
    references: new Set(),
    phase: "boot",
    lastActivityAt: started,
    trace: createDshTraceRecorder({ workspace: request.workspace, startedAt: started }),
    traceSources: { fsObserved: false, subagentStart: false, sessionCreated: false, assetEvents: false },
    ...(request.stopWhen ? { stopWhen: request.stopWhen } : {}),
  };
}

/** Refresh the observable host-activity timestamp. */
function touch(run: DshRunState): void {
  run.lastActivityAt = Date.now();
}

/** Build the metered usage for the counters observed so far. */
function runUsage(run: DshRunState): BenchmarkUsage {
  return usageFromCounters({
    calls: run.calls,
    accountedCalls: run.accountedCalls,
    inputTokens: run.inputTokens,
    outputTokens: run.outputTokens,
    costUsd: null,
  });
}

function listener<T extends () => void>(off: T | void): T | undefined {
  return typeof off === "function" ? off : undefined;
}

const ASYNC_WAKE_SOURCES = new Set<BenchmarkAsyncWakeSource>([
  "rolebox", "subagent-settled", "agent-message", "team-message",
]);
const MAX_TRACKED_TURNS = 64;

/**
 * Classify a host inbox message source as an asynchronous orchestration wake.
 * Only the bounded source kind is returned (never message text/summary/path);
 * the known rolebox recovery prompt is rejected by its summary prefix.
 */
function asyncWakeSourceOf(source: unknown): BenchmarkAsyncWakeSource | undefined {
  if (!source || typeof source !== "object") return undefined;
  const record = source as Record<string, unknown>;
  const kind = record.kind;
  if (typeof kind !== "string" || !ASYNC_WAKE_SOURCES.has(kind as BenchmarkAsyncWakeSource)) return undefined;
  if (kind === "rolebox") {
    const summary = record.summary;
    if (typeof summary === "string" && summary.startsWith("[RECOVERY]")) return undefined;
  }
  return kind as BenchmarkAsyncWakeSource;
}

/** Bound a per-turn tracking map by dropping the oldest turn entries. */
function boundTurns<T>(map: Map<number, T>): void {
  while (map.size > MAX_TRACKED_TURNS) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) return;
    map.delete(oldest);
  }
}

async function activateRoleboxHost(
  request: BenchmarkWorkerRequest,
  ctx: DshHostContext,
  run: DshRunState,
): Promise<void> {
  const entry = await import("../../entries/dsh.ts");
  run.rolebox = await entry.apply(ctx as unknown as DshPluginContext, entry.Config.parse({
    roleboxDir: request.rolesDirectory, defaultRole: request.roleId,
  }));
  const rolebox = run.rolebox;
  const role = rolebox.stats.resolvedRoles.find(candidate => candidate.id === request.roleId);
  if (!role) throw new BenchmarkHostError("invalid", "The target role did not resolve.");
  const declaredModel = role.config.model;
  if (declaredModel && declaredModel !== request.model && declaredModel !== `${request.provider}/${request.model}`) {
    throw new BenchmarkHostError("invalid", "The role model conflicts with the benchmark's fixed provider/model condition.");
  }
  run.rolePrompt = role.prompt.trim();
  if (!run.rolePrompt) throw new BenchmarkHostError("invalid", "The target role has no resolved prompt to verify.");
}

function handleSessionEvent(
  session: { id: string },
  event: { type: string; data: Record<string, unknown> },
  run: DshRunState,
): void {
  run.observedSessions.add(session.id);
  if (session.id !== run.sessionId) return;
  if (event.type === "turn/start") {
    run.turnStarts += 1;
    run.turnText = "";
    touch(run);
    const turn = count(event.data.turn);
    if (turn !== undefined) run.currentTurn = turn;
    if (turn !== undefined && run.pendingMessageId !== undefined && run.followupSent
      && !run.claimedSupported && !run.drivenTurns.has(turn)) {
      // Weaker guarantee, only when the runtime does not declare
      // `agent/inbox/claimed`: the next turn that starts after our follow-up is
      // the driven turn. A host that provides the claim event must never reach
      // this branch, otherwise a team-delivery wake turn could be attributed to
      // the runner.
      run.drivenTurns.add(turn);
      if (!run.fallbackLogged) {
        run.fallbackLogged = true;
        log.warn("[benchmark] agent/inbox/claimed is unavailable; falling back to turn/start attribution for the driven episode.");
      }
    }
  }
  if (event.type === "user/message") {
    // Fallback attribution for runtimes without `agent/inbox/claimed`: only the
    // bounded source kind is retained, never the message content.
    const source = asyncWakeSourceOf(event.data.source);
    if (source !== undefined && run.currentTurn !== undefined) {
      let kinds = run.turnSourceKinds.get(run.currentTurn);
      if (!kinds) {
        kinds = new Set();
        run.turnSourceKinds.set(run.currentTurn, kinds);
        boundTurns(run.turnSourceKinds);
      }
      kinds.add(source);
      if (source !== "rolebox") run.nativeWakeSeen = true;
    }
  }
  if (event.type === "assistant/message") {
    const message = event.data.message as { content?: unknown } | undefined;
    run.turnText = textContent(message?.content);
    touch(run);
  }
  if (event.type === "turn/end") {
    run.turnEnds += 1;
    touch(run);
    const reason = event.data.reason as { kind?: unknown } | undefined;
    const kind = typeof reason?.kind === "string" ? reason.kind : "unknown";
    const turn = count(event.data.turn);
    if (turn !== undefined && run.drivenTurns.has(turn) && run.currentWaiter) {
      const waiter = run.currentWaiter;
      run.currentWaiter = undefined;
      waiter(kind);
    }
    // Only turns completing after the driven episode ended can contribute the
    // default final reply. A waiting/declared driven reply stays in the driven
    // turns and is never promoted here.
    if (turn !== undefined && run.episodeFinished && !run.drivenTurns.has(turn) && kind === "completed") {
      const source = run.wakeSources.get(turn)
        ?? [...(run.turnSourceKinds.get(turn) ?? [])].find((kind): kind is BenchmarkAsyncWakeSource =>
          ASYNC_WAKE_SOURCES.has(kind as BenchmarkAsyncWakeSource));
      if (source !== undefined && run.turnText.trim().length > 0) {
        const truncated = run.turnText.length > MAX_TURN_OUTPUT;
        const output = truncated ? run.turnText.slice(0, MAX_TURN_OUTPUT) : run.turnText;
        run.finalReplyCandidate = {
          output: output,
          chars: output.length,
          truncated,
          source,
          turn,
        };
      }
    }
    if (turn !== undefined) {
      run.wakeSources.delete(turn);
      run.turnSourceKinds.delete(turn);
    }
  }
}

function recordStreamUsage(usage: Record<string, unknown>, run: DshRunState): void {
  const input = count(usage.inputTokens);
  const output = count(usage.outputTokens);
  const cacheRead = usage.cacheReadTokens === undefined ? 0 : count(usage.cacheReadTokens);
  const cacheWrite = usage.cacheWriteTokens === undefined ? 0 : count(usage.cacheWriteTokens);
  if (input !== undefined && output !== undefined && cacheRead !== undefined && cacheWrite !== undefined) {
    run.accountedCalls++;
    run.inputTokens += input + cacheRead + cacheWrite;
    run.outputTokens += output;
  }
}

async function* interceptStream(
  options: DshStreamOptions,
  next: () => AsyncIterable<DshStreamChunk>,
  request: BenchmarkWorkerRequest,
  run: DshRunState,
): AsyncGenerator<DshStreamChunk> {
  run.calls++;
  const activity = options.sessionId && options.purpose === undefined ? run.trace.activity(options.sessionId) : undefined;
  try { activity?.stream(options, run.calls); } catch { /* evidence only */ }
  touch(run);
  if (options.sessionId) run.observedSessions.add(options.sessionId);
  if (options.sessionId === run.sessionId && options.purpose === undefined) {
    const prompt = [options.system ?? "", ...(options.messages ?? [])
      .filter(message => message.role === "system")
      .map(message => textContent(message.content))].filter(Boolean).join("\n");
    const presetProblem = run.preset === undefined ? undefined : presetPromptProblem(run.preset, prompt);
    if (options.provider !== request.provider || options.model !== request.model) {
      run.activationProblem = "The actual dsh request route differs from the fixed benchmark condition.";
    } else if (!prompt.includes(run.rolePrompt)) {
      run.activationProblem = "The actual dsh system prompt does not contain the resolved active role prompt.";
    } else if (presetProblem !== undefined) {
      run.activationProblem = presetProblem;
    } else if (!run.result.activation) {
      run.result.activation = {
        roleId: request.roleId,
        provider: options.provider,
        model: options.model,
        promptDigest: createHash("sha256").update(prompt).digest("hex"),
      };
    }
    if (run.activationProblem) throw new BenchmarkHostError("invalid", run.activationProblem);
  }
  let usage: Record<string, unknown> | undefined;
  try {
    for await (const chunk of next()) {
      if (chunk.type === "usage") usage = chunk.usage;
      yield chunk;
    }
  } finally {
    if (usage) {
      recordStreamUsage(usage, run);
      if (activity && count(usage.cacheReadTokens) !== undefined) {
        activity.totals.metered++;
        activity.totals.cacheReadTokens += count(usage.cacheReadTokens)!;
      }
    }
    touch(run);
  }
}

function recordSkillOrReference(exec: DshToolExecutionLike, run: DshRunState): void {
  const args = exec.arguments;
  if (!args || typeof args !== "object") return;
  const name = (args as Record<string, unknown>).name;
  if (typeof name !== "string" || !name) return;
  if (exec.name === "skill" || exec.name === "load_role_skill" || exec.name === "rb_load_role_skill") {
    run.skills.add(name.slice(0, 200));
  }
  if (exec.name === "load_reference" || exec.name === "rb_load_reference") {
    run.references.add(name.slice(0, 200));
  }
}

type TraceSourceKey = "fsObserved" | "subagentStart" | "sessionCreated";

/** Attach one optional trace observer, degrading its source flag when unsupported. */
function attachTraceObserver(run: DshRunState, source: TraceSourceKey, register: () => (() => void) | void): void {
  try {
    const off = register();
    if (typeof off === "function") run.listeners.push(off);
    run.traceSources[source] = true;
  } catch { /* older/minimal host keeps this source unavailable */ }
}

function attachObservers(ctx: DshHostContext, request: BenchmarkWorkerRequest, run: DshRunState): void {
  const session = ctx.on("session/event", (sessionEvent, event) => {
    try { run.trace.recordSessionEvent(sessionEvent.id, event); } catch { /* evidence only */ }
    handleSessionEvent(sessionEvent, event, run);
  });
  if (session) run.listeners.push(session);
  const stream = ctx.on("llm/stream", (options, next) => interceptStream(options, next, request, run));
  if (stream) run.listeners.push(stream);
  const toolResult = ctx.on("tools/result", (exec, result) => {
    touch(run);
    run.tools.total += 1;
    if (result.isError) run.tools.errors += 1;
    const name = exec.name || "unknown";
    run.tools.byName.set(name, (run.tools.byName.get(name) ?? 0) + 1);
    const sessionId = exec.agent?.session?.id ?? exec.agent?.id;
    if (sessionId) run.observedSessions.add(sessionId);
    recordSkillOrReference(exec, run);
    try { run.trace.recordToolResult(exec, result); } catch { /* evidence only */ }
  });
  if (toolResult) run.listeners.push(toolResult);
  // Asset-load evidence needs both real listener chains: session/event
  // (turn/tool/call/result/user-message) and tools/result (completion + meta).
  run.traceSources.assetEvents = Boolean(session) && Boolean(toolResult);
  const claimed = ctx.on("agent/inbox/claimed", (payload) => {
    if (payload.agent?.id !== run.sessionId) return;
    touch(run);
    // A claim that does arrive proves availability even if the runtime
    // declaration could not be read; later turns then rely on it exclusively.
    run.claimedSupported = true;
    const turn = typeof payload.turn === "number" && Number.isSafeInteger(payload.turn) ? payload.turn : undefined;
    if (payload.message?.id === run.pendingMessageId) {
      if (turn !== undefined) run.drivenTurns.add(turn);
      return;
    }
    if (turn === undefined) return;
    // A non-driven claim from an asynchronous producer starts a wake turn; only
    // the bounded source kind is retained (first accepted source wins).
    const source = asyncWakeSourceOf(payload.message?.source);
    if (source === undefined) return;
    if (!run.wakeSources.has(turn)) {
      run.wakeSources.set(turn, source);
      boundTurns(run.wakeSources);
    }
    if (source !== "rolebox") run.nativeWakeSeen = true;
  });
  if (claimed) run.listeners.push(claimed);
  attachTraceObserver(run, "fsObserved", () => ctx.on("fs/observed", (target, observation, actor) => {
    try { run.trace.recordFsObserved(target, observation, actor); } catch { /* evidence only */ }
  }));
  attachTraceObserver(run, "subagentStart", () => ctx.on("subagent/start", (info) => {
    try { run.trace.recordSubagentStart(info); } catch { /* evidence only */ }
  }));
  attachTraceObserver(run, "sessionCreated", () => ctx.on("session/created", (sessionInfo) => {
    try { run.trace.recordSessionCreated(sessionInfo); } catch { /* evidence only */ }
  }));
}

/**
 * Register the trial's single answerer on the root context.
 *
 * The waterfall is agent-scoped but an untagged listener is admitted globally
 * and therefore sees every agent in the host (teammates, graph workers, the
 * judge is a separate process). Only the trial's own primary session may be
 * answered; everything else is delegated with `next()`. A request without an
 * agent belongs to the service caller and is delegated too.
 */
function registerAnswerer(ctx: DshHostContext, run: DshRunState): void {
  const responder = run.responder!;
  const off = ctx.on("user-questions/request", (request, next) => {
    if (request.agent?.id !== run.sessionId) return next();
    touch(run);
    const pending = responder.respond({
      kind: "user_questions",
      questions: request.questions,
      ...(request.signal !== undefined ? { signal: request.signal } : {}),
    });
    return Promise.resolve(pending).finally(() => touch(run));
  });
  if (off) run.listeners.push(off);
}

/**
 * Classify a responder-level failure that escaped the ask tool executor (a
 * request that failed validation before any host boot). Simulator
 * infrastructure and timeout faults are unscored `infra_error`; script and
 * simulator contract violations are unscored `invalid`; a cancelled ask keeps
 * the existing cancellation behavior. None may become a target task failure.
 */
function interactionErrorStatus(code: BenchmarkInteractionFailureCode): BenchmarkWorkerResult["status"] {
  if (code === "BENCHMARK_SIMULATOR_INFRA" || code === "BENCHMARK_SIMULATOR_TIMEOUT") return "infra_error";
  if (code === "BENCHMARK_INTERACTION_CANCELLED") return "cancelled";
  return "invalid";
}

async function createActivatedAgent(
  ctx: DshHostContext,
  request: BenchmarkWorkerRequest,
  run: DshRunState,
): Promise<DshAgentHandle> {
  const preset = run.preset;
  const handle = await ctx.agents.create({
    sessionId: run.sessionId,
    // The gateway resolves `meta.agentPreset`; setup must still mount it
    // explicitly so a host without that inheritance cannot claim the preset.
    meta: { cwd: request.workspace, ...(preset !== undefined ? { agentPreset: preset.id } : {}) },
    agentOptions: { provider: request.provider, model: request.model },
    setup: async (scope: { tools: { presentAs?(mode: string): void } }) => {
      if (preset !== undefined) await mountBenchmarkPreset(run.presetRegistry!, scope, preset.id);
      scope.tools.presentAs?.("native");
    },
  });
  run.handle = handle;
  const rolebox = run.rolebox!;
  const activated = await rolebox.activateRole(request.roleId, run.sessionId);
  if (!activated.ok || rolebox.getActiveRole(run.sessionId) !== request.roleId) {
    throw new BenchmarkHostError("invalid", "The target role could not be activated on the primary dsh session.");
  }
  return handle;
}

function armDeadline(ctx: DshHostContext, request: BenchmarkWorkerRequest, run: DshRunState, started: number): void {
  run.deadlineTimer = setTimeout(() => {
    run.timedOut = true;
    for (const agent of ctx.agents.list()) agent.cancel({ kind: "user" });
  }, Math.max(1, request.timeoutMs - (Date.now() - started)));
}

function stopWhenMatches(run: DshRunState, output: string): boolean {
  if (run.stopWhen?.contains !== undefined && output.includes(run.stopWhen.contains)) return true;
  if (run.stopWhen?.regex !== undefined) {
    try { if (new RegExp(run.stopWhen.regex).test(output)) return true; }
    catch { /* validated at suite load; ignore a direct malformed request */ }
  }
  return false;
}

function appendTurnOutput(run: DshRunState, index: number, text: string): void {
  if (run.turnOutputBytes >= MAX_TOTAL_TURNS) return;
  const remaining = Math.max(0, MAX_TOTAL_TURNS - run.turnOutputBytes);
  const limit = Math.min(MAX_TURN_OUTPUT, remaining);
  const truncated = text.length > limit;
  const output = truncated ? text.slice(0, limit) : text;
  run.turnOutputBytes += output.length;
  run.turnOutputs.push({ index, output, chars: output.length, truncated });
}

/**
 * Preserve an in-progress driven turn's bounded text before a non-completed
 * final status discards it. Clears `turnText` so the partial turn is never
 * appended twice; never manufactures a turn when no text was produced.
 */
function appendInProgressTurn(run: DshRunState): void {
  if (!run.turnText || !run.drivenTurnActive) return;
  const text = run.turnText;
  run.turnText = "";
  appendTurnOutput(run, run.turnOutputs.length, text);
}

async function waitForDrivenTurn(
  agent: DshAgentLike,
  messageId: string,
  prompt: string,
  run: DshRunState,
  timeoutMs: number,
): Promise<{ kind: "turn_end"; reason: string } | { kind: "timeout" }> {
  const waiter = new Promise<{ kind: "turn_end"; reason: string } | { kind: "timeout" }>((resolve) => {
    run.currentWaiter = (reason) => resolve({ kind: "turn_end", reason });
  });
  const timer = setTimeout(() => {
    run.timedOut = true;
    if (run.currentWaiter) {
      const current = run.currentWaiter;
      run.currentWaiter = undefined;
      current("deadline");
    }
  }, Math.max(1, timeoutMs));
  // Marked dispatched before the call: a fallback-only host may start the turn
  // synchronously enough that turn/start arrives before followup returns.
  run.followupSent = true;
  agent.followup({ role: "user", source: { kind: "user" }, id: messageId, content: [{ type: "text", text: prompt }] });
  const outcome = await waiter;
  clearTimeout(timer);
  run.followupSent = false;
  run.currentWaiter = undefined;
  return outcome;
}

async function driveEpisode(
  agent: DshAgentLike,
  request: BenchmarkWorkerRequest,
  run: DshRunState,
  started: number,
): Promise<void> {
  try {
    const prompts = request.turns;
    if (prompts.length === 0) {
      run.stopReason = "not_started";
      return;
    }
    for (const [index, prompt] of prompts.entries()) {
      if (run.timedOut) break;
      const remaining = request.timeoutMs - (Date.now() - started);
      if (remaining <= 0) {
        run.timedOut = true;
        break;
      }
      const messageId = randomUUID();
      run.pendingMessageId = messageId;
      run.drivenTurnActive = true;
      let outcome: { kind: "turn_end"; reason: string } | { kind: "timeout" };
      try {
        outcome = await waitForDrivenTurn(agent, messageId, prompt, run, remaining);
      } catch {
        appendInProgressTurn(run);
        run.drivenTurnActive = false;
        run.stopReason = run.turnOutputs.length ? "turn_failed" : "not_started";
        return;
      } finally {
        run.pendingMessageId = undefined;
      }
      if (outcome.kind === "timeout" || run.timedOut) {
        appendInProgressTurn(run);
        run.drivenTurnActive = false;
        run.stopReason = run.turnOutputs.length ? "turn_failed" : "not_started";
        break;
      }
      if (outcome.reason !== "completed") {
        appendInProgressTurn(run);
        run.drivenTurnActive = false;
        run.terminal = outcome.reason;
        run.stopReason = "turn_failed";
        break;
      }
      run.terminal = "completed";
      appendTurnOutput(run, index, run.turnText);
      run.turnText = "";
      run.drivenTurnActive = false;
      const final = run.turnOutputs.at(-1);
      if (final && stopWhenMatches(run, final.output)) {
        run.stopReason = "stop_when";
        break;
      }
      if (index === prompts.length - 1) run.stopReason = "turns_complete";
      if (run.turnOutputBytes >= MAX_TOTAL_TURNS) {
        run.stopReason = run.stopReason === "turns_complete" ? "turns_complete" : "turn_failed";
        break;
      }
    }
    if (run.timedOut) {
      run.stopReason = run.turnOutputs.length ? "turn_failed" : "not_started";
    } else if (run.stopReason === "not_started" && run.turnOutputs.length > 0) {
      run.stopReason = "turns_complete";
    }
  } finally {
    run.episodeFinished = true;
  }
}

interface SettlementObservation {
  graphFailure: boolean;
  loopFailure?: string;
  teamFailure?: string;
  /** Observed asynchronous orchestration state existed for this trial. */
  asyncWork: boolean;
}

async function observeSettlement(
  ctx: DshHostContext,
  request: BenchmarkWorkerRequest,
  run: DshRunState,
): Promise<SettlementObservation> {
  const rolebox = run.rolebox!;
  const accessors = rolebox as ObservationAccessors;
  let quietPolls = 0;
  let graphFailure = false;
  let graphPresent = false;
  let loopPresent = false;
  let loopFailure: string | undefined;
  while (!run.timedOut && quietPolls < SETTLEMENT_QUIET_POLLS) {
    const inventory = queryGraphs(graphStoreRoot(getDataDir(), request.workspace));
    if (inventory.blocked || inventory.refused.length > 0) {
      throw new BenchmarkHostError("infra_error", "The graph ledger could not establish the trial's terminal state.");
    }
    if (inventory.graphs.length > 0) graphPresent = true;
    const graphsSettled = inventory.graphs.every(graph =>
      ["complete", "stopped"].includes(graph.phase) && (graph.current?.unsettledEffects.length ?? 0) === 0);
    graphFailure = inventory.graphs.some(graph => graph.phase === "stopped");
    const loopPhases = rolebox.getLoopPhases();
    if (loopPhases.length > 0) loopPresent = true;
    const loopsSettled = loopPhases.every(isTerminalPhase);
    const unsuccessful = [...new Set(loopPhases.filter(phase => isTerminalPhase(phase) && phase !== "complete"))];
    loopFailure = unsuccessful.length ? `The native dsh loop ended in an unsuccessful terminal state (${unsuccessful.join(", ")}).` : undefined;
    let teamsPending = false;
    try { teamsPending = accessors.teamPendingWork?.() ?? false; }
    catch { teamsPending = false; }
    const agentsIdle = ctx.agents.list().every(agent => agent.status === "idle");
    const quiet = graphsSettled && loopsSettled && !teamsPending && agentsIdle;
    quietPolls = quiet ? quietPolls + 1 : 0;
    if (quietPolls < SETTLEMENT_QUIET_POLLS) await new Promise(resolve => setTimeout(resolve, SETTLEMENT_POLL_MS));
  }
  if (!run.timedOut) {
    try { await accessors.whenTurnRuntimeSettled?.(); }
    catch { /* evidence degradation only */ }
  }
  let teamFailure: string | undefined;
  let teamPresent = false;
  try {
    const snapshots = rolebox.getTeamSnapshots?.() ?? [];
    if (snapshots.length > 0) teamPresent = true;
    const paused = snapshots.filter(team => team.status === "paused");
    if (paused.some(team => team.members.some(member => member.error))) {
      teamFailure = "A team member failed; the team paused";
    }
  } catch { /* evidence degradation only */ }
  // Async orchestration evidence decides whether a rolebox wake notice can
  // become the graded final reply; every accessor degrades to false.
  let asyncWork = graphPresent || loopPresent || teamPresent || run.nativeWakeSeen
    || run.observedSessions.size > 1;
  if (!asyncWork) {
    try {
      asyncWork = ctx.agents.list().some(agent => agent.id !== run.sessionId);
    } catch { /* evidence degradation only */ }
  }
  return {
    graphFailure,
    ...(loopFailure ? { loopFailure } : {}),
    ...(teamFailure ? { teamFailure } : {}),
    asyncWork,
  };
}

function applyFinalStatus(
  result: BenchmarkWorkerResult,
  run: DshRunState,
  observation: SettlementObservation,
  interactionFatal?: BenchmarkInteractionEvidence["fatal"],
): void {
  // A recorded responder fatal is authoritative before any other branch: the
  // report cross-check requires `fatal.status === result.status`, and a
  // simulator or invalid-script fault must never become a graded
  // task_failure/task_timeout. The trial deadline only owns the classification
  // when the responder completed cleanly (`cancelled`, which records no fatal).
  if (interactionFatal !== undefined) {
    result.status = interactionFatal.status;
    result.diagnostic = interactionFatal.diagnostic;
  } else if (run.timedOut) {
    result.status = "task_timeout";
    result.diagnostic = "The primary session exceeded its execution deadline.";
  } else if (run.activationProblem || !result.activation) {
    result.status = "invalid";
    result.diagnostic = run.activationProblem ?? "No verified primary model request was observed.";
  } else if (observation.loopFailure) {
    result.status = "infra_error";
    result.diagnostic = observation.loopFailure;
  } else if (observation.graphFailure || observation.teamFailure) {
    result.status = "task_failure";
    result.diagnostic = observation.teamFailure ?? "A graph run stopped before completing.";
  } else if (run.terminal === "completed") {
    result.status = "completed";
  } else {
    result.status = run.terminal === "aborted"
      ? "cancelled"
      : ["blocked", "max-tokens"].includes(run.terminal ?? "") ? "task_failure" : "infra_error";
    result.diagnostic = `The primary dsh turn did not complete successfully (${run.terminal ?? "missing terminal event"}).`;
  }
  if (result.status !== "completed") appendInProgressTurn(run);
  result.turns = run.turnOutputs;
  result.output = run.turnOutputs.at(-1)?.output ?? "";
  result.stopReason = result.status === "completed"
    ? (run.stopReason === "turn_failed" || run.stopReason === "not_started" ? "turns_complete" : run.stopReason)
    : run.turnOutputs.length > 0 ? "turn_failed" : "not_started";
  const candidate = run.finalReplyCandidate;
  if (result.status === "completed" && result.turns.length > 0 && candidate !== undefined
    && (candidate.source !== "rolebox" || observation.asyncWork)) {
    result.finalReply = candidate;
  } else {
    delete result.finalReply;
  }
}

async function teardownDshRun(run: DshRunState): Promise<boolean> {
  let teardownFailed = false;
  const rolebox = run.rolebox;
  try { await rolebox?.(); } catch { teardownFailed = true; }
  try {
    const agents = run.context?.agents.list() ?? [];
    for (const agent of agents) agent.cancel({ kind: "disposed" });
    await bounded(Promise.all(agents.map(agent => agent.whenIdle())), 1_500);
    if (run.handle) await bounded(run.handle.dispose(), 1_500);
  } catch { teardownFailed = true; }
  for (const fiber of run.fibers.reverse()) {
    try { await bounded(Promise.resolve(fiber.dispose()), 1_500); } catch { teardownFailed = true; }
  }
  for (const detach of run.listeners) {
    try { detach(); } catch { teardownFailed = true; }
  }
  return teardownFailed;
}

async function collectRunObservations(
  ctx: DshHostContext,
  request: BenchmarkWorkerRequest,
  run: DshRunState,
  interaction?: BenchmarkInteractionEvidence,
): Promise<BenchmarkWorkerResult["observations"]> {
  let roleCatalog: Array<{ agent: string; roleId: string }> = [];
  try {
    const resolved = run.rolebox?.stats.resolvedRoles;
    if (resolved !== undefined) roleCatalog = flattenRoleCatalog(resolved);
  } catch { /* attribution degrades to unknown */ }
  const snapshot = run.trace.snapshot();
  const trace = {
    ...snapshot,
    sources: { ...snapshot.sources, ...run.traceSources },
  };
  return collectBenchmarkObservations({
    context: ctx,
    accessors: run.rolebox as unknown as ObservationAccessors,
    primarySessionId: run.sessionId,
    primaryRoleId: request.roleId,
    workspace: request.workspace,
    turns: { count: run.turnStarts, completed: run.turnEnds },
    tools: run.tools,
    skills: run.skills,
    references: run.references,
    observedSessionIds: [...run.observedSessions],
    trace,
    roleCatalog,
    ...(interaction !== undefined && request.interaction !== undefined
      ? { interaction: { request: request.interaction, evidence: interaction } }
      : {}),
  });
}

function clampInventory(value: number): number {
  return Math.max(0, Math.min(1_000_000, Math.trunc(value)));
}

/**
 * Bounded orchestration inventory counts only (no ids, no prompts, no paths).
 * Failures degrade to the last cached inventory or omit the block entirely.
 */
function progressActivity(
  ctx: DshHostContext,
  request: BenchmarkWorkerRequest,
  run: DshRunState,
): BenchmarkProgressSnapshot["activity"] | undefined {
  const sampledAt = Date.now();
  const cached = run.activityCache;
  if (cached !== undefined && sampledAt - cached.sampledAt < PROGRESS_INVENTORY_MS) return cached.activity;
  try {
    const inventory = queryGraphs(graphStoreRoot(getDataDir(), request.workspace));
    if (inventory.blocked !== undefined || inventory.refused.length > 0) return cached?.activity;
    let graphTotal = 0;
    let graphActive = 0;
    let nodeTotal = 0;
    let nodeActive = 0;
    for (const graph of inventory.graphs) {
      graphTotal += 1;
      if (!["complete", "stopped"].includes(graph.phase)) graphActive += 1;
      for (const node of graph.nodes) {
        nodeTotal += 1;
        // A cancelled node is terminal for the run (a control stop ended it);
        // it is not active work.
        if (node.status !== "settled" && node.status !== "cancelled") nodeActive += 1;
      }
    }
    const loopPhases = run.rolebox?.getLoopPhases?.() ?? [];
    const teams = run.rolebox?.getTeamSnapshots?.() ?? [];
    const agents = ctx.agents.list();
    const activity: NonNullable<BenchmarkProgressSnapshot["activity"]> = {
      graphs: { total: clampInventory(graphTotal), active: clampInventory(graphActive) },
      nodes: { total: clampInventory(nodeTotal), active: clampInventory(nodeActive) },
      loops: {
        total: clampInventory(loopPhases.length),
        active: clampInventory(loopPhases.filter((phase) => !isTerminalPhase(phase)).length),
      },
      teams: {
        total: clampInventory(teams.length),
        active: clampInventory(teams.filter((team) => team.status !== "deleted").length),
      },
      agents: {
        total: clampInventory(agents.length),
        active: clampInventory(agents.filter((agent) => agent.status !== "idle").length),
      },
    };
    if (cached !== undefined && JSON.stringify(cached.activity) !== JSON.stringify(activity)) touch(run);
    run.activityCache = { sampledAt, activity };
    return activity;
  } catch {
    return cached?.activity;
  }
}

function progressDraft(
  ctx: DshHostContext | undefined,
  request: BenchmarkWorkerRequest,
  run: DshRunState,
  started: number,
): ProgressSnapshotDraft {
  const activity = ctx === undefined ? undefined : progressActivity(ctx, request, run);
  return {
    phase: run.phase,
    elapsedMs: Date.now() - started,
    lastActivityAt: run.lastActivityAt,
    turnStarted: run.turnStarts,
    turnCompleted: run.turnEnds,
    turnOutputs: run.turnOutputs.map((turn) => ({ index: turn.index, output: turn.output })),
    ...(run.drivenTurnActive && run.turnText.length > 0
      ? { currentTurn: { index: run.turnOutputs.length, output: run.turnText } }
      : {}),
    usage: runUsage(run),
    ...(activity !== undefined ? { activity } : {}),
  };
}

export interface DshBenchmarkOptions {
  /** Bounded progress writer owned by the worker entry; absent keeps the trial unchanged. */
  progress?: ProgressWriter;
}

export async function executeDshBenchmark(
  request: BenchmarkWorkerRequest,
  options: DshBenchmarkOptions = {},
): Promise<BenchmarkWorkerResult> {
  const started = Date.now();
  const run = createDshRunState(request, started);
  const progress = options.progress;
  const setPhase = (phase: BenchmarkProgressPhase): void => {
    if (run.phase === phase) return;
    run.phase = phase;
    touch(run);
    progress?.requestWrite();
  };
  if (progress !== undefined) {
    progress.setProvider(() => progressDraft(run.context, request, run, started));
    progress.start();
    progress.requestWrite();
  }
  let booted = false;
  try {
    // The responder exists before any host boot, so an invalid interaction
    // request fails as unscored evidence instead of mounting an ask tool with
    // no answerer.
    if (request.interaction !== undefined) {
      run.responder = createBenchmarkInteractionResponder(request.interaction, {
        deadlineAt: started + request.timeoutMs,
      });
    }
    if ((request.preset === undefined) !== (request.presetsDirectory === undefined)) {
      throw new BenchmarkHostError("invalid", "The agent preset request is incomplete.");
    }
    const presetDefinition = request.preset !== undefined && request.presetsDirectory !== undefined
      ? await readMaterializedPreset(request.presetsDirectory, request.preset)
      : undefined;
    const host = await bootstrapDshHost({
      workspace: request.workspace,
      ...(request.host.moduleRoot ? { moduleRoot: request.host.moduleRoot } : {}),
      ...(request.workspaceTask ? { workspaceTools: true } : {}),
      ...(request.preset !== undefined ? { presetRuntime: true } : {}),
      ...(request.interaction !== undefined ? { interaction: true } : {}),
      timeoutMs: request.timeoutMs,
    });
    run.fibers = host.fibers;
    const ctx = host.context;
    run.context = ctx;
    setPhase("activate");
    run.claimedSupported = host.runtime.capabilities.inboxClaimed;
    const packageInfo = JSON.parse(readFileSync(new URL("../../../package.json", import.meta.url), "utf8")) as { version: string };
    run.result.runtime = { dshVersion: host.runtime.version, roleboxVersion: packageInfo.version };
    booted = true;
    await loadConfiguredPlugins(request.host.plugins, request.host.env, host.hostRequire, host.mount);
    await host.awaitFibers();
    if (!ctx.llm.listProviders().some(provider => provider.id === request.provider)) {
      throw new BenchmarkHostError("invalid", "The configured provider route has no registered dsh adapter.");
    }
    if (request.preset !== undefined && presetDefinition !== undefined) {
      const registry = await mountBenchmarkPresets(host, {
        default: request.preset.id,
        declarations: [presetDefinition],
      });
      run.presetRegistry = registry;
      await resolveBenchmarkPreset(registry, request.preset.id);
    }
    await activateRoleboxHost(request, ctx, run);
    attachObservers(ctx, request, run);
    if (run.responder !== undefined) registerAnswerer(ctx, run);
    const handle = await createActivatedAgent(ctx, request, run);
    if (request.preset !== undefined) {
      const composition = verifyBenchmarkPresetComposition({
        registry: run.presetRegistry!,
        agent: handle.agent.ctx,
        session: handle.agent.session,
        preset: { id: request.preset.id, requiredModules: requiredPresetModuleNames(presetDefinition!) },
      });
      run.result.presetActivation = presetActivationEvidence(request.preset, composition);
    }
    armDeadline(ctx, request, run, started);
    setPhase("drive");
    await driveEpisode(handle.agent, request, run, started);
    // Defensive: the driven episode has already concluded, so any later turn
    // completing with async orchestration evidence may be the final reply.
    run.episodeFinished = true;
    const remaining = Math.max(1, request.timeoutMs - (Date.now() - started));
    try { await bounded(handle.agent.whenIdle(), remaining); }
    catch { run.timedOut = true; }
    setPhase("settle");
    const observation = await observeSettlement(ctx, request, run);
    // The responder is the single source of truth for ask classification; the
    // snapshot is taken once, classified once and serialized once.
    run.interactionEvidence = run.responder?.snapshot();
    applyFinalStatus(run.result, run, observation, run.interactionEvidence?.fatal);
    if (run.interactionEvidence !== undefined) run.result.interactions = run.interactionEvidence;
    try {
      run.result.observations = await collectRunObservations(ctx, request, run, run.interactionEvidence);
    } catch { /* observations are evidence, never an execution failure */ }
  } catch (error) {
    appendInProgressTurn(run);
    run.result.status = run.timedOut ? "task_timeout"
      : error instanceof BenchmarkHostError ? error.status
        : error instanceof BenchmarkInteractionError ? interactionErrorStatus(error.code)
          : "infra_error";
    run.result.diagnostic = error instanceof BenchmarkHostError || error instanceof BenchmarkInteractionError
      ? error.message
      : `DSH execution failed during runtime initialization or execution. ${error instanceof Error ? error.message : String(error)}`;
    run.result.turns = run.turnOutputs;
    run.result.output = run.turnOutputs.at(-1)?.output ?? "";
    run.result.stopReason = run.turnOutputs.length > 0 ? "turn_failed" : "not_started";
    delete run.result.finalReply;
    run.interactionEvidence = run.responder?.snapshot();
    if (run.interactionEvidence !== undefined) {
      run.result.interactions = run.interactionEvidence;
      // A fatal already classifies the episode; the thrown error must not
      // contradict the recorded evidence (report cross-check).
      if (run.interactionEvidence.fatal !== undefined) {
        run.result.status = run.interactionEvidence.fatal.status;
        run.result.diagnostic = run.interactionEvidence.fatal.diagnostic;
      }
    }
    if (booted && run.rolebox) {
      try {
        await run.rolebox.whenTurnRuntimeSettled?.();
        run.result.observations = await collectRunObservations(run.context!, request, run, run.interactionEvidence);
      } catch { /* evidence degradation only */ }
    }
  } finally {
    setPhase("teardown");
    clearTimeout(run.deadlineTimer);
    // The responder goes first: no new simulator child may start while the
    // trial unwinds, and its confirmation is part of the trial's termination.
    let interactionTerminationConfirmed = true;
    if (run.responder !== undefined) {
      try {
        // A transport that fails to settle on abort must not hang the worker;
        // an unbounded dispose is an unconfirmed termination, not a clean end.
        interactionTerminationConfirmed = await bounded(run.responder.dispose(), 5_000);
      } catch { interactionTerminationConfirmed = false; }
    }
    const teardownFailed = await teardownDshRun(run);
    const terminationConfirmed = !teardownFailed && interactionTerminationConfirmed;
    run.result.terminationConfirmed = terminationConfirmed;
    if (run.responder !== undefined) {
      const evidence = run.result.interactions ?? run.responder.snapshot();
      // An unconfirmed teardown outranks every recorded ask outcome: the trial
      // is an unscored infrastructure fault, and the evidence's fatal must
      // agree with the final status (report cross-check).
      run.result.interactions = terminationConfirmed
        ? evidence
        : {
          ...evidence,
          fatal: {
            status: "infra_error",
            diagnostic: "The interaction responder or its host teardown did not confirm termination.",
          },
        };
    }
    // An unconfirmed termination can never stay a graded outcome: it becomes an
    // unscored infrastructure fault, exactly as the runner will rewrite it.
    if (!terminationConfirmed && run.result.status !== "infra_error") {
      run.result.status = "infra_error";
      run.result.diagnostic = interactionTerminationConfirmed
        ? "DSH teardown did not confirm that all agents stopped."
        : "The interaction responder did not confirm simulator termination.";
      run.result.stopReason = run.result.turns.length > 0 ? "turn_failed" : "not_started";
    }
    run.result.usage = runUsage(run);
    if (run.result.status !== "completed" || run.result.turns.length === 0) delete run.result.finalReply;
    run.result.durationMs = Date.now() - started;
  }
  return run.result;
}
