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
import type { DshTraceEvidence, DshTraceFileEvent, DshTraceSessionEvidence } from "./dsh-trace.ts";
import type {
  BenchmarkInteractionEvidence,
  BenchmarkInteractionRequest,
  BenchmarkObservations,
} from "../types.ts";
import { parseBenchmarkObservations } from "../observations.ts";

export interface ObservationAccessors {
  getLoopStates?(): readonly LoopState[];
  getTeamSnapshots?(): readonly TeamRuntimeObservation[];
  teamPendingWork?(): boolean;
  getHookObservations?(): DshHookObservation;
  getFunctionObservations?(sessionIds: readonly string[]): DshFunctionObservation;
  whenTurnRuntimeSettled?(): Promise<void>;
  /** Active top-level rolebox role for a session, or null/undefined when none/unknown. */
  getActiveRole?(sessionId: string): string | null | undefined;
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
  /** Bounded real-event trace capture, when the host captured trace evidence. */
  trace?: DshTraceEvidence;
  /** Flattened rolebox agent-id -> owning root role-id catalog. */
  roleCatalog?: ReadonlyArray<{ agent: string; roleId: string }>;
  /** Interaction condition and its bounded ask evidence; absent when unconfigured. */
  interaction?: { request: BenchmarkInteractionRequest; evidence: BenchmarkInteractionEvidence };
  log?: (message: string) => void;
}

const MAX_LABEL = 200;
const MAX_TOOL_NAMES = 128;
/** Schema allows 32 per-session keys including the folded `other` bucket. */
const MAX_SESSION_TOOL_NAMES = 31;
const MAX_LIST = 64;
/** Documented observation caps (design §7); the record schema enforces the same. */
const MAX_GRAPHS = 32;
const MAX_LOOPS = 32;
const MAX_GRAPH_NODES = 64;
const MAX_GRAPH_EDGES = 128;
const MAX_GRAPH_LOOP_GROUPS = 16;
const MAX_LOOP_MEMBERS = 64;
const MAX_TERMINAL_OUTCOMES = 64;
const GRAPH_STOP_REASONS = new Set(["loop-exhausted", "progress-stalled", "unreachable-pending-node", "control-stopped"]);
const MAX_SESSIONS = 64;
const MAX_FILE_EVENTS = 256;
const MAX_ASSET_EVENTS = 256;
const MAX_AT = 2_147_483_647;
/** Bound the session-id working set; `subagents.sessions` still counts every unique id. */
const MAX_SESSION_IDS = 512;
/** Keys the observation schema refuses when used as record keys. */
const RESERVED_RECORD_KEYS = new Set(["__proto__", "constructor", "prototype"]);

type SessionRecord = BenchmarkObservations["sessions"][number];
type FileEventRecord = BenchmarkObservations["fileEvents"][number];
type AssetEventRecord = NonNullable<BenchmarkObservations["assetEvents"]>[number];
type GraphRecord = BenchmarkObservations["graphs"][number];
type RelationLabel = BenchmarkObservations["fileEvents"][number]["actor"]["relation"];
type SessionRelation = SessionRecord["relation"];
type RoleSource = SessionRecord["roleSource"];
type AgentSource = SessionRecord["agentSource"];
type LineageSource = SessionRecord["lineageSource"];
function clean(value: string): string {
  const stripped = value.replace(/[\p{Cc}\p{Cf}]/gu, "");
  return stripped.length > MAX_LABEL ? stripped.slice(0, MAX_LABEL) : stripped;
}

function cleanLabel(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const cleaned = clean(value);
  return cleaned.length > 0 ? cleaned : undefined;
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

function countNamesFrom(entries: Iterable<readonly [string, number]>, maxNames = MAX_TOOL_NAMES): Record<string, number> {
  // Merge raw names that sanitize to the same key first so a collision keeps
  // the true total exactly once; keys are emitted in deterministic sorted order.
  const merged = new Map<string, number>();
  for (const [name, count] of entries) {
    const key = safeKey(name);
    const weight = typeof count === "number" && Number.isFinite(count) && count >= 0 ? Math.trunc(count) : 0;
    merged.set(key, (merged.get(key) ?? 0) + weight);
  }
  const sorted = [...merged.entries()].sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  const record: Record<string, number> = {};
  for (const [name, count] of sorted) {
    if (Object.hasOwn(record, name)) {
      record[name] = (record[name] ?? 0) + count;
    } else if (Object.keys(record).length >= maxNames) {
      record.other = (record.other ?? 0) + count;
    } else {
      record[name] = count;
    }
  }
  return record;
}

function countNames(byName: Map<string, number>): Record<string, number> {
  return countNamesFrom(byName.entries());
}

function nonNegativeInt(value: unknown): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

function optionalCounter(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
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
  // Only complete usage entries (or host entries without coverage metadata)
  // contribute numbers; a partial or unknown ask is never presented as a
  // complete sum, and a confirmed-zero ask contributes a known zero.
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

interface GraphBinding {
  graph: string;
  node: string;
  attempt: string;
  agent?: string;
}

interface AttributionDraft {
  raw: string;
  primary: boolean;
  parent: string | null;
  lineageSource: LineageSource;
  kind: SessionRecord["kind"];
  relation: SessionRelation;
  roleId: string | null;
  roleSource: RoleSource;
  agent: string | null;
  agentSource: AgentSource;
  binding?: GraphBinding;
}

function relationOfSession(
  session: string,
  primarySessionId: string,
  parents: ReadonlyMap<string, string | null>,
): SessionRelation {
  if (session === primarySessionId) return "primary";
  let current = session;
  const visited = new Set<string>();
  for (let depth = 0; depth < 16; depth++) {
    if (visited.has(current)) return "other";
    visited.add(current);
    const parent = parents.get(current);
    if (parent === undefined || parent === null) return "other";
    if (parent === primarySessionId) return "descendant";
    current = parent;
  }
  return "other";
}

const FILE_OPS = new Set(["read", "write", "delete", "other"]);
const FILE_RESULTS = new Set(["ok", "error", "unknown"]);
const READ_CLASSES = new Set(["first", "repeat", "changed"]);
const ASSET_LOADERS = new Set([
  "native-skill", "role-skill", "role-reference",
  "native-skill-invocation", "unknown",
]);
const ASSET_KINDS = new Set(["skill", "reference"]);
const ASSET_ERRORS = new Set([
  "not-found", "unreadable", "no-roles", "no-active-role", "denied",
  "invalid-name", "invalid-arguments", "cancelled", "unavailable",
  "invalid-output", "tool-error", "unknown",
]);

function emptyFileCounts(): SessionRecord["files"] {
  return {
    reads: 0,
    writes: 0,
    deletes: 0,
    repeatedReads: 0,
    changedReads: 0,
    freshReads: 0,
    independentReads: 0,
    finalReads: 0,
    errors: 0,
  };
}

function emptyAssetCounts(): NonNullable<SessionRecord["assets"]> {
  return {
    skills: { ok: 0, failed: 0 },
    references: { ok: 0, failed: 0 },
    beforeFirstWrite: 0,
    beforeFirstWriteInTurn: 0,
    beforeFirstGraphDeclare: 0,
  };
}

export async function collectBenchmarkObservations(input: ObservationInput): Promise<BenchmarkObservations> {
  const log = input.log ?? (() => {});
  const accessors = input.accessors;
  const trace = input.trace;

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

  // Graph ledger inventory: raw views plus dispatch/origin extraction.
  let inventoryGraphs: ReturnType<typeof queryGraphs>["graphs"] = [];
  let graphInventoryReadable = false;
  let graphProjectionFailed = false;
  const graphOrigins = new Map<string, { sessionId: string; agent?: string }>();
  const graphBindings = new Map<string, GraphBinding>();
  const graphDiscoveredSessions: string[] = [];
  try {
    const inventory = queryGraphs(graphStoreRoot(getDataDir(), input.workspace));
    if (!inventory.blocked && inventory.refused.length === 0) {
      graphInventoryReadable = true;
      const graphs = Array.isArray(inventory.graphs) ? inventory.graphs : [];
      inventoryGraphs = graphs;
      const ordered = [...graphs].sort((left, right) => {
        const leftId = typeof left?.graphId === "string" ? left.graphId : "";
        const rightId = typeof right?.graphId === "string" ? right.graphId : "";
        return leftId < rightId ? -1 : leftId > rightId ? 1 : 0;
      });
      for (const graph of ordered) {
        const graphId = typeof graph?.graphId === "string" ? graph.graphId : "";
        if (graphId.length === 0) continue;
        const origin = asRecord((graph as { origin?: unknown }).origin);
        if (origin && typeof origin.sessionId === "string" && origin.sessionId.length > 0) {
          const agent = typeof origin.agent === "string" && origin.agent.length > 0 ? origin.agent : undefined;
          graphOrigins.set(graphId, { sessionId: origin.sessionId, ...(agent !== undefined ? { agent } : {}) });
          graphDiscoveredSessions.push(origin.sessionId);
        }
        const nodes = Array.isArray(graph.nodes) ? graph.nodes : [];
        const runs = Array.isArray(graph.runs) ? graph.runs : [];
        for (const run of runs) {
          const attempts = Array.isArray(run?.attempts) ? run.attempts : [];
          for (const attempt of attempts) {
            const attemptRecord = asRecord(attempt);
            if (!attemptRecord) continue;
            const execution = asRecord(attemptRecord.execution);
            if (execution?.state !== "created") continue;
            const executionRecord = asRecord(execution.execution);
            const executionId = typeof executionRecord?.executionId === "string" && executionRecord.executionId.length > 0
              ? executionRecord.executionId
              : undefined;
            if (executionId === undefined) continue;
            graphDiscoveredSessions.push(executionId);
            if (graphBindings.has(executionId)) continue;
            const nodeId = typeof attemptRecord.nodeId === "string" && attemptRecord.nodeId.length > 0
              ? attemptRecord.nodeId
              : undefined;
            const attemptId = typeof attemptRecord.attemptId === "string" && attemptRecord.attemptId.length > 0
              ? attemptRecord.attemptId
              : undefined;
            if (nodeId === undefined || attemptId === undefined) continue;
            const node = nodes.find((candidate: { nodeId?: unknown; agent?: unknown } | undefined) => candidate?.nodeId === nodeId);
            const agent = typeof node?.agent === "string" && node.agent.length > 0 ? node.agent : undefined;
            graphBindings.set(executionId, {
              graph: graphId,
              node: nodeId,
              attempt: attemptId,
              ...(agent !== undefined ? { agent } : {}),
            });
          }
        }
      }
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

  // Team member attribution and discovered member sessions.
  const teamMemberBySession = new Map<string, { roleId: string }>();
  const teamMemberSessions: string[] = [];
  for (const snapshot of snapshots) {
    for (const member of snapshot.members ?? []) {
      const sessionId = member.sessionId;
      if (typeof sessionId !== "string" || sessionId.length === 0) continue;
      if (!teamMemberBySession.has(sessionId)) {
        teamMemberBySession.set(sessionId, { roleId: member.roleId });
        teamMemberSessions.push(sessionId);
      }
    }
  }

  const traceSessions = new Map<string, DshTraceSessionEvidence>();
  for (const entry of trace?.sessions ?? []) {
    if (!entry || typeof entry.session !== "string" || entry.session.length === 0) continue;
    if (!traceSessions.has(entry.session)) traceSessions.set(entry.session, entry);
  }

  // Session discovery union: primary, host-observed ids, trace sessions, graph
  // bindings/origins and team member sessions.
  const allSessionIds = [...new Set([
    input.primarySessionId,
    ...(input.context.sessions?.list() ?? []).map((session) => session.id),
    ...(input.observedSessionIds ?? []),
    ...traceSessions.keys(),
    ...graphDiscoveredSessions,
    ...teamMemberSessions,
  ].filter((id): id is string => typeof id === "string" && id.length > 0))];
  const sessionIds = allSessionIds.slice(0, MAX_SESSION_IDS);

  // Role catalog: agent id -> owning root role id.
  const roleCatalog = new Map<string, string>();
  for (const entry of input.roleCatalog ?? []) {
    if (!entry || typeof entry.agent !== "string" || typeof entry.roleId !== "string") continue;
    if (entry.agent.length === 0 || entry.roleId.length === 0) continue;
    if (!roleCatalog.has(entry.agent)) roleCatalog.set(entry.agent, entry.roleId);
  }

  // Function activation evidence. The primary session is first: the kernel
  // accessor reads it as the primary state map.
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

  // First-seen ordering for sessions: recorder sequence when known, otherwise
  // deterministic collector discovery order after the recorded sessions.
  const firstSeen = new Map<string, number>();
  let maxRecordedSeq = 0;
  for (const sessionId of sessionIds) {
    const recorded = traceSessions.get(sessionId);
    if (recorded && typeof recorded.firstSeenSeq === "number" && Number.isFinite(recorded.firstSeenSeq) && recorded.firstSeenSeq >= 0) {
      firstSeen.set(sessionId, recorded.firstSeenSeq);
      if (recorded.firstSeenSeq > maxRecordedSeq) maxRecordedSeq = recorded.firstSeenSeq;
    }
  }
  let nextDiscoveredSeq = maxRecordedSeq + 1;
  for (const sessionId of sessionIds) {
    if (!firstSeen.has(sessionId)) firstSeen.set(sessionId, nextDiscoveredSeq++);
  }

  // Parent map for lineage chains and relation resolution.
  const parents = new Map<string, string | null>();
  for (const sessionId of sessionIds) {
    if (sessionId === input.primarySessionId) {
      parents.set(sessionId, null);
      continue;
    }
    const info = traceSessions.get(sessionId);
    const binding = graphBindings.get(sessionId);
    if (info?.parentSource === "subagent-start" && typeof info.parent === "string" && info.parent.length > 0) {
      parents.set(sessionId, info.parent);
    } else if (info?.parentSource === "session-header" && typeof info.parent === "string" && info.parent.length > 0) {
      parents.set(sessionId, info.parent);
    } else if (binding !== undefined) {
      const origin = graphOrigins.get(binding.graph);
      parents.set(sessionId, origin && origin.sessionId !== sessionId ? origin.sessionId : null);
    } else {
      parents.set(sessionId, null);
    }
  }

  const activeRoleCache = new Map<string, string | null>();
  const activeRoleOf = (sessionId: string): string | null => {
    if (activeRoleCache.has(sessionId)) return activeRoleCache.get(sessionId) ?? null;
    let active: string | null = null;
    try {
      const value = accessors?.getActiveRole?.(sessionId);
      if (typeof value === "string" && value.length > 0) active = clean(value);
    } catch { /* attribution degradation only */ }
    activeRoleCache.set(sessionId, active);
    return active;
  };

  const primaryRole = cleanLabel(input.primaryRoleId) ?? null;

  const drafts: AttributionDraft[] = sessionIds.map((sessionId) => {
    const primary = sessionId === input.primarySessionId;
    const info = traceSessions.get(sessionId);
    const binding = graphBindings.get(sessionId);
    const member = teamMemberBySession.get(sessionId);
    let parent: string | null = parents.get(sessionId) ?? null;
    let lineageSource: LineageSource = "unknown";
    if (primary) {
      parent = null;
      lineageSource = "primary";
    } else if (info?.parentSource === "subagent-start" && typeof info.parent === "string" && info.parent.length > 0) {
      lineageSource = "subagent-start";
    } else if (info?.parentSource === "session-header" && typeof info.parent === "string" && info.parent.length > 0) {
      lineageSource = "session-header";
    } else if (parent !== null) {
      lineageSource = "graph-origin";
    }
    const relation = relationOfSession(sessionId, input.primarySessionId, parents);
    const kind: SessionRecord["kind"] = primary ? "primary"
      : parent !== null || info?.subagentStart === true || info?.headerSubagent === true
        ? "subagent"
        : "other";
    let roleId: string | null = null;
    let roleSource: RoleSource = "unknown";
    let agent: string | null = null;
    let agentSource: AgentSource = "unknown";
    if (primary) {
      if (primaryRole !== null) {
        roleId = primaryRole;
        roleSource = "primary-role";
        agent = primaryRole;
        agentSource = "primary-role";
      }
    } else {
      const rawBindingAgent = binding?.agent;
      const bindingAgent = cleanLabel(rawBindingAgent);
      const mappedBindingRole = rawBindingAgent !== undefined ? cleanLabel(roleCatalog.get(rawBindingAgent)) : undefined;
      const memberRole = cleanLabel(member?.roleId);
      const rawProvider = info?.provider;
      const provider = cleanLabel(rawProvider);
      const mappedProviderRole = rawProvider !== undefined ? cleanLabel(roleCatalog.get(rawProvider)) : undefined;
      if (mappedBindingRole !== undefined) {
        roleId = mappedBindingRole;
        roleSource = "graph-node";
      } else if (memberRole !== undefined) {
        roleId = memberRole;
        roleSource = "team-member";
      } else if (mappedProviderRole !== undefined) {
        roleId = mappedProviderRole;
        roleSource = "role-catalog";
      } else {
        const active = activeRoleOf(sessionId);
        if (active !== null) {
          roleId = active;
          roleSource = "active-role";
        }
      }
      if (bindingAgent !== undefined) {
        agent = bindingAgent;
        agentSource = "graph-node";
      } else if (provider !== undefined) {
        agent = provider;
        agentSource = "subagent-provider";
      } else if (memberRole !== undefined) {
        agent = memberRole;
        agentSource = "team-member";
      } else {
        const active = activeRoleOf(sessionId);
        if (active !== null) {
          agent = active;
          agentSource = "active-role";
        }
      }
    }
    const bindingRecord = binding !== undefined && binding.graph.length > 0 && binding.node.length > 0 && binding.attempt.length > 0
      ? {
        graph: clean(binding.graph),
        node: clean(binding.node),
        attempt: clean(binding.attempt),
      }
      : undefined;
    return {
      raw: sessionId,
      primary,
      parent,
      lineageSource,
      kind,
      relation,
      roleId,
      roleSource,
      agent,
      agentSource,
      ...(bindingRecord !== undefined ? { binding: bindingRecord } : {}),
    };
  });
  const draftByRaw = new Map(drafts.map((draft) => [draft.raw, draft]));

  const sortedDrafts = [...drafts].sort((left, right) => {
    if (left.primary !== right.primary) return left.primary ? -1 : 1;
    const leftSeq = firstSeen.get(left.raw) ?? Number.MAX_SAFE_INTEGER;
    const rightSeq = firstSeen.get(right.raw) ?? Number.MAX_SAFE_INTEGER;
    if (leftSeq !== rightSeq) return leftSeq - rightSeq;
    return left.raw < right.raw ? -1 : left.raw > right.raw ? 1 : 0;
  });
  const keptDrafts = sortedDrafts.slice(0, MAX_SESSIONS);
  const storedSessionByRaw = new Map(keptDrafts.map((draft) => [draft.raw, draft]));

  // Bounded per-agent file activity events, ordered by capture sequence.
  const rawEventCount = Array.isArray(trace?.fileEvents) ? trace.fileEvents.length : 0;
  const orderedEvents = [...(trace?.fileEvents ?? [])]
    .map((event, index) => ({ event, index }))
    .sort((left, right) => {
      const leftSeq = nonNegativeInt(left.event?.seq);
      const rightSeq = nonNegativeInt(right.event?.seq);
      return leftSeq - rightSeq || left.index - right.index;
    })
    .slice(0, MAX_FILE_EVENTS);
  const fileCountsBySession = new Map<string, SessionRecord["files"]>();
  const fileEvents: FileEventRecord[] = [];
  for (const { event } of orderedEvents) {
    if (!event || typeof event !== "object") continue;
    const rawSession = typeof event.session === "string" ? event.session : "";
    if (rawSession.length === 0) continue;
    const draft = draftByRaw.get(rawSession);
    const storedDraft = storedSessionByRaw.get(rawSession);
    const relation: RelationLabel = storedDraft?.relation ?? "unknown";
    const op = FILE_OPS.has(event.op as string) ? event.op : "other";
    const result = FILE_RESULTS.has(event.result as string) ? event.result : "unknown";
    const readClass = op === "read" && READ_CLASSES.has(event.readClass as string)
      ? event.readClass as "first" | "repeat" | "changed"
      : undefined;
    const fresh = op === "read" && typeof event.fresh === "boolean" ? event.fresh : undefined;
    const independent = op === "read" && typeof event.independent === "boolean" ? event.independent : undefined;
    const final = op === "read" && typeof event.final === "boolean" ? event.final : undefined;
    let lastMutation: FileEventRecord["lastMutation"];
    if (op === "read") {
      const rawMutation = asRecord(event.lastMutation);
      if (rawMutation && (rawMutation.op === "write" || rawMutation.op === "delete")
        && typeof rawMutation.session === "string" && rawMutation.session.length > 0) {
        const mutationDraft = draftByRaw.get(rawMutation.session);
        lastMutation = {
          seq: nonNegativeInt(rawMutation.seq),
          session: clean(rawMutation.session),
          roleId: mutationDraft?.roleId ?? null,
          agent: mutationDraft?.agent ?? null,
          op: rawMutation.op,
          version: typeof rawMutation.version === "string" ? clean(rawMutation.version) : null,
        };
      }
    }
    const record: FileEventRecord = {
      seq: nonNegativeInt(event.seq),
      at: Math.min(MAX_AT, nonNegativeInt(event.at)),
      actor: {
        session: clean(rawSession),
        roleId: draft?.roleId ?? null,
        agent: draft?.agent ?? null,
        relation,
      },
      tool: cleanLabel(event.tool) ?? "unknown",
      op,
      workspace: event.workspace === true,
      path: clean(typeof event.path === "string" ? event.path : ""),
      version: typeof event.version === "string" ? clean(event.version) : null,
      exists: event.exists === true,
      result,
      ...(readClass !== undefined ? { readClass } : {}),
      ...(fresh !== undefined ? { fresh } : {}),
      ...(independent !== undefined ? { independent } : {}),
      ...(final !== undefined ? { final } : {}),
      ...(lastMutation !== undefined ? { lastMutation } : {}),
    };
    fileEvents.push(record);
    const counts = fileCountsBySession.get(rawSession) ?? emptyFileCounts();
    if (op === "read") counts.reads += 1;
    if (op === "write") counts.writes += 1;
    if (op === "delete") counts.deletes += 1;
    if (result === "error") counts.errors += 1;
    if (readClass === "repeat") counts.repeatedReads += 1;
    if (readClass === "changed") counts.changedReads += 1;
    if (fresh === true) counts.freshReads += 1;
    if (independent === true) counts.independentReads += 1;
    if (final === true) counts.finalReads += 1;
    fileCountsBySession.set(rawSession, counts);
  }

  // Bounded asset-load attempts. The asset section exists only when the trace
  // carried asset telemetry; an old trace keeps the exact legacy shape.
  const rawAssetCount = Array.isArray(trace?.assetEvents) ? trace.assetEvents.length : 0;
  const assetSourceFlag = trace?.sources?.assetEvents;
  const assetTelemetry = assetSourceFlag === true
    || (assetSourceFlag === undefined
      && (Array.isArray(trace?.assetEvents) || typeof trace?.assetEventsTotal === "number"));
  const assetEventRecords: AssetEventRecord[] = [];
  const assetCountsBySession = new Map<string, NonNullable<SessionRecord["assets"]>>();
  if (assetTelemetry) {
    const orderedAssetEvents = [...(trace?.assetEvents ?? [])]
      .map((event, index) => ({ event, index }))
      .sort((left, right) => {
        const leftSeq = nonNegativeInt(left.event?.seq);
        const rightSeq = nonNegativeInt(right.event?.seq);
        return leftSeq - rightSeq || left.index - right.index;
      })
      .slice(0, MAX_ASSET_EVENTS);
    for (const { event } of orderedAssetEvents) {
      if (!event || typeof event !== "object") continue;
      const rawSession = typeof event.session === "string" ? event.session : "";
      if (rawSession.length === 0) continue;
      const draft = draftByRaw.get(rawSession);
      const storedDraft = storedSessionByRaw.get(rawSession);
      const relation: RelationLabel = storedDraft?.relation ?? "unknown";
      const loader = ASSET_LOADERS.has(event.loader as string)
        ? event.loader as AssetEventRecord["loader"]
        : "unknown";
      const kind = ASSET_KINDS.has(event.kind as string)
        ? event.kind as AssetEventRecord["kind"]
        : loader === "role-reference" ? "reference" : "skill";
      const success = event.success === true;
      const error = success
        ? undefined
        : ASSET_ERRORS.has(event.error as string)
          ? event.error as NonNullable<AssetEventRecord["error"]>
          : "unknown";
      const turn = optionalCounter(event.turn);
      const step = optionalCounter(event.step);
      const callSeq = optionalCounter(event.callSeq);
      const sessionSeq = optionalCounter(event.sessionSeq);
      const binding = draft?.binding;
      const record: AssetEventRecord = {
        seq: nonNegativeInt(event.seq),
        at: Math.min(MAX_AT, nonNegativeInt(event.at)),
        actor: {
          session: clean(rawSession),
          roleId: draft?.roleId ?? null,
          agent: draft?.agent ?? null,
          relation,
        },
        ...(binding !== undefined
          ? { graph: { graph: binding.graph, node: binding.node, attempt: binding.attempt } }
          : {}),
        tool: cleanLabel(event.tool) ?? "unknown",
        loader,
        kind,
        name: cleanLabel(event.name) ?? "unknown",
        success,
        ...(error !== undefined ? { error } : {}),
        ...(turn !== undefined ? { turn } : {}),
        ...(step !== undefined ? { step } : {}),
        ...(callSeq !== undefined ? { callSeq } : {}),
        ...(sessionSeq !== undefined ? { sessionSeq } : {}),
        ...(typeof event.beforeFirstWrite === "boolean" ? { beforeFirstWrite: event.beforeFirstWrite } : {}),
        ...(typeof event.beforeFirstWriteInTurn === "boolean" ? { beforeFirstWriteInTurn: event.beforeFirstWriteInTurn } : {}),
        ...(typeof event.beforeFirstGraphDeclare === "boolean" ? { beforeFirstGraphDeclare: event.beforeFirstGraphDeclare } : {}),
      };
      assetEventRecords.push(record);
      const counts = assetCountsBySession.get(rawSession) ?? emptyAssetCounts();
      if (kind === "skill") {
        if (success) counts.skills.ok += 1;
        else counts.skills.failed += 1;
      } else if (success) {
        counts.references.ok += 1;
      } else {
        counts.references.failed += 1;
      }
      if (success && event.beforeFirstWrite === true) counts.beforeFirstWrite += 1;
      if (success && event.beforeFirstWriteInTurn === true) counts.beforeFirstWriteInTurn += 1;
      if (success && event.beforeFirstGraphDeclare === true) counts.beforeFirstGraphDeclare += 1;
      assetCountsBySession.set(rawSession, counts);
    }
  }

  const sessionRecords: SessionRecord[] = keptDrafts.map((draft) => {
    const info = traceSessions.get(draft.raw);
    let tools: SessionRecord["tools"] = { total: 0, errors: 0, byName: {} };
    if (info?.tools && typeof info.tools === "object") {
      const byName = new Map<string, number>();
      if (Array.isArray(info.tools.byName)) {
        for (const entry of info.tools.byName) {
          if (!entry || typeof entry.name !== "string") continue;
          const count = nonNegativeInt(entry.count);
          byName.set(entry.name, (byName.get(entry.name) ?? 0) + count);
        }
      }
      tools = {
        ...(info.tools.activity && { activity: info.tools.activity }),
        total: nonNegativeInt(info.tools.total),
        errors: nonNegativeInt(info.tools.errors),
        byName: countNamesFrom(byName.entries(), MAX_SESSION_TOOL_NAMES),
      };
    }
    return {
      session: clean(draft.raw),
      parent: draft.parent === null ? null : clean(draft.parent),
      primary: draft.primary,
      kind: draft.kind,
      relation: draft.relation,
      roleId: draft.roleId,
      roleSource: draft.roleSource,
      agent: draft.agent,
      agentSource: draft.agentSource,
      lineageSource: draft.lineageSource,
      ...(draft.binding !== undefined
        ? { graph: { graph: draft.binding.graph, node: draft.binding.node, attempt: draft.binding.attempt } }
        : {}),
      tools,
      files: fileCountsBySession.get(draft.raw) ?? emptyFileCounts(),
      ...(assetTelemetry
        ? { assets: assetCountsBySession.get(draft.raw) ?? emptyAssetCounts() }
        : {}),
    };
  });

  // Graph output projection (bounded/ordered, plus optional origin).
  let graphs: GraphRecord[] = [];
  if (graphInventoryReadable) {
    try {
      graphs = inventoryGraphs.map((graph) => {
        const loopTraversals = graph.current?.loops ?? [];
        const stopReason = graph.current?.stop?.reason;
        const rawOrigin = asRecord((graph as { origin?: unknown }).origin);
        let origin: GraphRecord["origin"];
        if (rawOrigin && typeof rawOrigin.sessionId === "string" && rawOrigin.sessionId.length > 0) {
          const originAgent = typeof rawOrigin.agent === "string" && rawOrigin.agent.length > 0
            ? clean(rawOrigin.agent)
            : undefined;
          const originDraft = draftByRaw.get(rawOrigin.sessionId);
          origin = {
            session: clean(rawOrigin.sessionId),
            ...(originAgent !== undefined ? { agent: originAgent } : {}),
            relation: originDraft?.relation ?? "unknown",
          };
        }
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
            ? { stopReason: stopReason as "loop-exhausted" | "progress-stalled" | "unreachable-pending-node" | "control-stopped" }
            : {}),
          ...(origin !== undefined ? { origin } : {}),
        };
      })
        .sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0))
        // Bounded evidence: a trial that declares more graphs keeps the first 32
        // id-sorted entries so the saved record always satisfies its schema.
        .slice(0, MAX_GRAPHS);
    } catch (error) {
      graphProjectionFailed = true;
      graphs = [];
      log(`graph observation failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  const memory = await observeMemory(input.workspace, input.primaryRoleId);
  const interactions = input.interaction === undefined ? undefined : observeInteractions(input.interaction);
  const nonPrimarySessions = new Set(allSessionIds.filter((id) => id !== input.primarySessionId));
  const graphNodes = graphs.reduce((sum, graph) => sum + graph.nodes.length, 0);
  const teamMembers = team.members;
  const traceSessionsTotal = Math.max(nonNegativeInt(trace?.sessionsTotal), allSessionIds.length);
  const traceFileEventsTotal = Math.max(
    nonNegativeInt(trace?.fileEventsTotal),
    rawEventCount,
  );
  const traceSources: BenchmarkObservations["trace"]["sources"] = {
    fsObserved: trace?.sources?.fsObserved === true,
    subagentStart: trace?.sources?.subagentStart === true,
    sessionCreated: trace?.sources?.sessionCreated === true,
    graphOrigin: graphInventoryReadable && !graphProjectionFailed,
    ...(assetTelemetry ? { assetEvents: true } : {}),
  };
  const traceAssetEventsTotal = assetTelemetry
    ? Math.max(nonNegativeInt(trace?.assetEventsTotal), rawAssetCount, assetEventRecords.length)
    : 0;

  const candidate: BenchmarkObservations = {
    version: 3,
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
    sessions: sessionRecords,
    fileEvents,
    ...(assetTelemetry ? { assetEvents: assetEventRecords } : {}),
    trace: {
      sources: traceSources,
      sessions: { total: traceSessionsTotal, stored: sessionRecords.length },
      fileEvents: { total: traceFileEventsTotal, stored: fileEvents.length },
      ...(assetTelemetry
        ? { assetEvents: { total: traceAssetEventsTotal, stored: assetEventRecords.length } }
        : {}),
    },
    ...(interactions !== undefined ? { interactions } : {}),
  };
  // The parent rejects a whole worker result when observation parsing fails, so
  // a shape outside the documented bounds must degrade to a valid tree instead
  // of turning a completed trial into an infrastructure error.
  const validated = parseBenchmarkObservations(candidate);
  if (validated) return validated;
  log("observation tree fell outside its schema bounds; variable sections were cleared");
  return {
    version: 3,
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
    sessions: [],
    fileEvents: [],
    trace: {
      sources: { fsObserved: false, subagentStart: false, sessionCreated: false, graphOrigin: false },
      sessions: { total: 0, stored: 0 },
      fileEvents: { total: 0, stored: 0 },
    },
  };
}
