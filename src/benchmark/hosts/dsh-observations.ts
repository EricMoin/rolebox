/**
 * Maps raw host accessors into the bounded benchmark observation tree.
 *
 * The platform adapter never imports benchmark types: this mapper lives in the
 * benchmark host and reads only the raw accessors exposed by the plugin
 * disposer. Every section is fail-soft — a memory/team/function/hook accessor
 * failure degrades that section and never turns a completed trial into an
 * infrastructure error.
 */

import { getDataDir } from "../../cli/paths.ts";
import { MemoryStore } from "../../memory/store.ts";
import { queryGraphs } from "../../graph/query/graph-query.ts";
import { graphStoreRoot } from "../../graph/store/schema.ts";
import { isTerminalPhase } from "../../loop/loop-store.ts";
import type { LoopState } from "../../loop/types.ts";
import type { TeamRuntimeObservation } from "../../team/runtime-observe.ts";
import type { DshFunctionObservation } from "../../platform/adapters/dsh/hooks/function-kernel.ts";
import type { DshHookObservation } from "../../platform/adapters/dsh/hooks/turn-runtime.ts";
import type { DshHostContext } from "./dsh-runtime.ts";
import type {
  BenchmarkInteractionEvidence,
  BenchmarkInteractionRequest,
  BenchmarkObservations,
} from "../types.ts";
import { parseBenchmarkObservations, type BenchmarkObservationsV2 } from "../observations.ts";

export interface ObservationAccessors {
  getLoopStates?(): readonly LoopState[];
  getTeamSnapshots?(): readonly TeamRuntimeObservation[];
  teamPendingWork?(): boolean;
  getHookObservations?(): DshHookObservation;
  getFunctionObservations?(sessionIds: readonly string[]): DshFunctionObservation;
  whenTurnRuntimeSettled?(): Promise<void>;
}

export interface ObservationInput {
  context: DshHostContext;
  accessors?: ObservationAccessors;
  primarySessionId: string;
  primaryRoleId: string;
  workspace: string;
  turns: { count: number; completed: number };
  tools: { total: number; errors: number; byName: Map<string, number> };
  skills: ReadonlySet<string>;
  references: ReadonlySet<string>;
  /** Session ids seen by the trial's own observers (team peers, graph workers). */
  observedSessionIds?: readonly string[];
  /** Interaction condition and its bounded ask evidence; absent when unconfigured. */
  interaction?: { request: BenchmarkInteractionRequest; evidence: BenchmarkInteractionEvidence };
  log?: (message: string) => void;
}

const MAX_LABEL = 200;
const MAX_TOOL_NAMES = 128;
const MAX_LIST = 64;
/** Documented observation caps (design §7); the record schema enforces the same. */
const MAX_GRAPHS = 32;
const MAX_LOOPS = 32;
const MAX_GRAPH_NODES = 64;
const MAX_GRAPH_EDGES = 128;
const MAX_GRAPH_LOOP_GROUPS = 16;
const MAX_LOOP_MEMBERS = 64;
const MAX_TERMINAL_OUTCOMES = 64;
const GRAPH_STOP_REASONS = new Set(["loop-exhausted", "progress-stalled", "unreachable-pending-node"]);
/** Bound the session-id working set; `subagents.sessions` still counts every unique id. */
const MAX_SESSION_IDS = 512;
/** Keys the observation schema refuses when used as record keys. */
const RESERVED_RECORD_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function clean(value: string): string {
  const stripped = value.replace(/[\p{Cc}\p{Cf}]/gu, "");
  return stripped.length > MAX_LABEL ? stripped.slice(0, MAX_LABEL) : stripped;
}

function safeKey(value: string): string {
  const cleaned = value.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, MAX_LABEL);
  const base = cleaned.length ? cleaned : "other";
  // A prototype-named key would either mutate the record's prototype or be
  // rejected by the shared schema; prefix it so the name stays observable.
  return RESERVED_RECORD_KEYS.has(base) ? `key_${base}` : base;
}

function boundedNames(values: Iterable<string>): string[] {
  return [...new Set([...values].map(clean).filter(Boolean))].sort().slice(0, MAX_LIST);
}

/** Insert a record key, suffixing deterministic collisions. */
function insertRecord<T>(record: Record<string, T>, key: string, value: T): void {
  let candidate = key;
  let suffix = 2;
  while (Object.hasOwn(record, candidate)) candidate = `${key}_${suffix++}`;
  record[candidate] = value;
}

function countNames(byName: Map<string, number>): Record<string, number> {
  const entries = [...byName.entries()]
    .map(([name, count]) => [safeKey(name), count] as const)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  const record: Record<string, number> = {};
  for (const [name, count] of entries) {
    if (Object.keys(record).length >= MAX_TOOL_NAMES) {
      record.other = (record.other ?? 0) + count;
      continue;
    }
    insertRecord(record, name, (record[name] ?? 0) + count);
  }
  return record;
}

async function observeMemory(workspace: string, primaryRoleId: string): Promise<BenchmarkObservations["memory"]> {
  try {
    const store = MemoryStore.open(workspace);
    try {
      const stats = store.stats(primaryRoleId);
      const byScope: Record<string, number> = {};
      for (const [scope, count] of Object.entries(stats.byScope).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)) {
        insertRecord(byScope, safeKey(scope), count);
      }
      return { available: true, total: stats.total, byScope };
    } finally {
      store.close();
    }
  } catch {
    return { available: false, total: 0, byScope: {} };
  }
}

/**
 * Project bounded ask evidence into the observation tree.
 *
 * Only counts and ids leave the responder: question text, answers and simulator
 * diagnostics stay in `result.interactions`. Simulator usage is summed only when
 * every simulator ask, including asks whose detail was dropped by the evidence
 * cap, reported complete host usage, so a partial sum is never presented as the
 * simulator's total.
 */
function observeInteractions(
  input: NonNullable<ObservationInput["interaction"]>,
): NonNullable<BenchmarkObservations["interactions"]> {
  const { evidence } = input;
  const counts = evidence.counts;
  const base = {
    responder: evidence.responder,
    asks: evidence.asks.length + evidence.droppedAsks,
    answered: counts.answered,
    aborted: counts.aborted,
    timedOut: counts.timedOut,
    cancelled: counts.cancelled,
    unmatched: counts.unmatched,
    invalid: counts.invalid,
    infraError: counts.infraError,
  };
  const simulator = input.request.simulator;
  if (evidence.responder === "script" || simulator === undefined) return base;
  const asks = evidence.asks.map((ask) => ask.simulator);
  const totalAsks = evidence.asks.length + evidence.droppedAsks;
  // Only complete (or legacy complete-host) observations contribute numbers; a
  // partial, unknown or confirmed-zero ask is never presented as a complete sum.
  const contributions = asks.map((ask) => {
    const entry = ask?.usage;
    if (entry === undefined) return undefined;
    if (entry.coverage === undefined) {
      if (entry.source !== "host") return undefined;
      if (typeof entry.inputTokens !== "number" || typeof entry.outputTokens !== "number") return undefined;
      return { inputTokens: entry.inputTokens, outputTokens: entry.outputTokens };
    }
    if (entry.coverage.status === "none") return { inputTokens: 0, outputTokens: 0 };
    if (entry.coverage.status !== "complete" || entry.source !== "host") return undefined;
    if (typeof entry.inputTokens !== "number" || typeof entry.outputTokens !== "number") return undefined;
    return { inputTokens: entry.inputTokens, outputTokens: entry.outputTokens };
  });
  const usable = contributions.filter((entry): entry is { inputTokens: number; outputTokens: number } => entry !== undefined);
  const complete = totalAsks > 0 && usable.length === totalAsks;
  return {
    ...base,
    simulator: {
      role: simulator.roleId ?? null,
      preset: simulator.preset?.id ?? null,
      roleVerified: simulator.roleId !== undefined && asks.some((ask) => ask?.roleVerified === true),
      presetVerified: simulator.preset !== undefined && asks.some((ask) => ask?.presetVerified === true),
      inputTokens: complete ? usable.reduce((total, entry) => total + entry.inputTokens, 0) : null,
      outputTokens: complete ? usable.reduce((total, entry) => total + entry.outputTokens, 0) : null,
    },
  };
}

export async function collectBenchmarkObservations(input: ObservationInput): Promise<BenchmarkObservations> {
  const log = input.log ?? (() => {});
  const accessors = input.accessors;

  // Team evidence.
  let team: BenchmarkObservations["team"] = {
    reported: false, teams: 0, members: 0, peerSessions: 0, events: 0,
    peerMessages: 0, turns: 0, deliveries: 0, errors: 0,
  };
  let snapshots: readonly TeamRuntimeObservation[] = [];
  if (accessors?.getTeamSnapshots) {
    try {
      snapshots = accessors.getTeamSnapshots();
      team = {
        reported: true,
        teams: snapshots.length,
        members: snapshots.reduce((sum, entry) => sum + entry.members.length, 0),
        peerSessions: snapshots.reduce((sum, entry) => sum + entry.members.filter((member) => member.managed && member.session).length, 0),
        events: snapshots.reduce((sum, entry) => sum + entry.events, 0),
        peerMessages: snapshots.reduce((sum, entry) => sum + entry.peerMessages, 0),
        turns: snapshots.reduce((sum, entry) => sum + entry.turns, 0),
        deliveries: snapshots.reduce((sum, entry) => sum + entry.inFlightDeliveries, 0),
        errors: snapshots.reduce((sum, entry) => sum + entry.members.filter((member) => member.error).length, 0),
      };
    } catch (error) {
      log(`team observation failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  // Graph ledger.
  let graphs: BenchmarkObservationsV2["graphs"] = [];
  try {
    const inventory = queryGraphs(graphStoreRoot(getDataDir(), input.workspace));
    if (!inventory.blocked && inventory.refused.length === 0) {
      graphs = inventory.graphs.map((graph) => {
        const loopTraversals = graph.current?.loops ?? [];
        const stopReason = graph.current?.stop?.reason;
        return {
          id: clean(graph.graphId),
          phase: (["ready", "executing", "complete", "stopped"].includes(graph.phase)
            ? graph.phase : "ready") as "ready" | "executing" | "complete" | "stopped",
          attempts: graph.current?.attempts.length ?? 0,
          loops: graph.current?.loops.length ?? 0,
          // Nodes keep declaration order so index selectors stay meaningful;
          // only the documented 64-entry cap is applied.
          nodes: graph.nodes.slice(0, MAX_GRAPH_NODES).map((node) => ({
            id: clean(node.nodeId),
            agent: clean(node.agent),
            status: node.status,
            ...(node.outcomeId ? { outcome: clean(node.outcomeId) } : {}),
          })),
          // Topology keeps compiled declaration order (edges/loop groups) and
          // the compiler's canonical terminal order; arrays stay bounded and
          // labels sanitized like every other observation label.
          edges: graph.topology.edges.slice(0, MAX_GRAPH_EDGES).map((edge) => ({
            from: clean(edge.from),
            to: clean(edge.to),
            outcome: clean(edge.outcome),
          })),
          loopGroups: graph.topology.loopGroups.slice(0, MAX_GRAPH_LOOP_GROUPS).map((loop) => {
            const traversals = loopTraversals.find((candidate) => candidate.id === loop.id)?.traversals;
            return {
              id: clean(loop.id),
              nodes: loop.nodes.slice(0, MAX_LOOP_MEMBERS).map(clean),
              maxTraversals: loop.maxTraversals,
              continuationOutcome: clean(loop.continuationOutcome),
              exitOutcome: clean(loop.exitOutcome),
              traversals: typeof traversals === "number" && Number.isSafeInteger(traversals) && traversals >= 0
                ? traversals : 0,
            };
          }),
          terminalOutcomes: graph.topology.terminalOutcomes.slice(0, MAX_TERMINAL_OUTCOMES).map((terminal) => ({
            node: clean(terminal.nodeId),
            outcome: clean(terminal.outcome),
          })),
          ...(typeof stopReason === "string" && GRAPH_STOP_REASONS.has(stopReason)
            ? { stopReason: stopReason as "loop-exhausted" | "progress-stalled" | "unreachable-pending-node" }
            : {}),
        };
      })
        .sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0))
        // Bounded evidence: a trial that declares more graphs keeps the first 32
        // id-sorted entries so the saved record always satisfies its schema.
        .slice(0, MAX_GRAPHS);
    }
  } catch (error) {
    log(`graph observation failed: ${error instanceof Error ? error.message : String(error)}`);
  }

  // Loop states (read through the accessor; the store is rooted at configDir).
  let loops: BenchmarkObservations["loops"] = [];
  if (accessors?.getLoopStates) {
    try {
      loops = [...accessors.getLoopStates()]
        .sort((left, right) => left.startedAt - right.startedAt || (left.originSessionId < right.originSessionId ? -1 : left.originSessionId > right.originSessionId ? 1 : 0))
        .slice(0, MAX_LOOPS)
        .map((state) => ({
          phase: state.phase,
          agent: clean(state.agent),
          total: state.total,
          current: state.current,
          rounds: state.rounds?.length ?? 0,
          failed: isTerminalPhase(state.phase) && state.phase !== "complete",
        }));
    } catch (error) {
      log(`loop observation failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  // Function activation evidence. The primary session is first: the kernel
  // accessor reads it as the primary state map.
  const allSessionIds = [...new Set([
    input.primarySessionId,
    ...(input.context.sessions?.list() ?? []).map((session) => session.id),
    ...(input.observedSessionIds ?? []),
  ].filter((id) => id.length > 0))];
  const sessionIds = allSessionIds.slice(0, MAX_SESSION_IDS);
  let functions: BenchmarkObservations["functions"] = {
    active: [], sessions: 0, states: {},
  };
  if (accessors?.getFunctionObservations) {
    try {
      const observed = accessors.getFunctionObservations(sessionIds);
      const states: BenchmarkObservations["functions"]["states"] = {};
      const active: string[] = [];
      for (const name of [...observed.primary.active].sort()) {
        if (active.length >= MAX_LIST) break;
        const state = observed.primary.states[name];
        if (!state) continue;
        let key = safeKey(name);
        let suffix = 2;
        while (Object.hasOwn(states, key)) key = `${safeKey(name)}_${suffix++}`;
        states[key] = {
          phase: state.phase,
          turn: state.turn,
          evidence: boundedNames(state.evidence).slice(0, 32),
          tools: boundedNames(state.tools),
        };
        active.push(key);
      }
      functions = { active, sessions: observed.sessionsWithActive, states };
    } catch (error) {
      log(`function observation failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  // Custom hook counters.
  const hooks: BenchmarkObservations["hooks"] = {};
  if (accessors?.getHookObservations) {
    try {
      const observed = accessors.getHookObservations();
      for (const role of [...observed.roles].sort((left, right) => left.roleId < right.roleId ? -1 : left.roleId > right.roleId ? 1 : 0)) {
        for (const hook of role.hooks) {
          if (Object.keys(hooks).length >= MAX_LIST) break;
          insertRecord(hooks, safeKey(hook.name), {
            roleId: clean(role.roleId),
            events: boundedNames(hook.events).slice(0, 16),
            invocations: hook.invocations,
            failures: hook.failures,
          });
        }
      }
    } catch (error) {
      log(`hook observation failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  const memory = await observeMemory(input.workspace, input.primaryRoleId);
  const interactions = input.interaction === undefined ? undefined : observeInteractions(input.interaction);
  const nonPrimarySessions = new Set(allSessionIds.filter((id) => id !== input.primarySessionId));
  const graphNodes = graphs.reduce((sum, graph) => sum + graph.nodes.length, 0);
  const teamMembers = team.members;

  const candidate: BenchmarkObservationsV2 = {
    version: 2,
    turns: { count: input.turns.count, completed: input.turns.completed },
    tools: { total: input.tools.total, errors: input.tools.errors, byName: countNames(input.tools.byName) },
    team,
    graphs,
    loops,
    memory,
    functions,
    hooks,
    subagents: { sessions: nonPrimarySessions.size, graphNodes, teamMembers },
    skills: { loaded: boundedNames(input.skills) },
    references: { loaded: boundedNames(input.references) },
    ...(interactions !== undefined ? { interactions } : {}),
  };
  // The parent rejects a whole worker result when observation parsing fails, so
  // a shape outside the documented bounds must degrade to a valid tree instead
  // of turning a completed trial into an infrastructure error.
  const validated = parseBenchmarkObservations(candidate);
  if (validated) return validated;
  log("observation tree fell outside its schema bounds; variable sections were cleared");
  return {
    version: 2,
    turns: candidate.turns,
    tools: candidate.tools,
    team: {
      reported: false, teams: 0, members: 0, peerSessions: 0, events: 0,
      peerMessages: 0, turns: 0, deliveries: 0, errors: 0,
    },
    graphs: [],
    loops: [],
    memory: candidate.memory,
    functions: { active: [], sessions: 0, states: {} },
    hooks: {},
    subagents: { sessions: 0, graphNodes: 0, teamMembers: 0 },
    skills: candidate.skills,
    references: candidate.references,
  };
}
