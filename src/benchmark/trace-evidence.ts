/**
 * Bounded, structured trace evidence derived for the LLM judge.
 *
 * The projection is never stored in a run record: it is always derived from
 * the current observation tree at grading time alongside the coarser
 * `traceSummary`. It exposes exactly the facts a rubric needs to distinguish
 * "nothing happened" from "the evidence was truncated": asset load attempts
 * with per-session attribution and turn flags, graph nodes with agent/status/
 * outcome, and write classification counts per session.
 *
 * Every cap, budget trim and conservative upstream-cap assumption sets an
 * explicit `complete`/`truncated` flag; nothing is silently dropped. Only
 * ids, enums, counts and booleans enter the projection: no paths (not even
 * workspace-relative ones), file contents, prompts, model text, raw tool
 * arguments or machine-absolute paths.
 */

import type { BenchmarkObservations } from "./observations.ts";

export const TRACE_EVIDENCE_VERSION = 1 as const;
export const TRACE_EVIDENCE_BUDGET = 16_384;
export const MAX_EVIDENCE_ASSET_EVENTS = 64;
export const MAX_EVIDENCE_GRAPHS = 8;
export const MAX_EVIDENCE_GRAPH_NODES = 12;
export const MAX_EVIDENCE_WRITE_SESSIONS = 16;
export const TRACE_EVIDENCE_CONTROL_PREFIXES = [".rolebox/", ".git/"] as const;

const TRIMMED_EVIDENCE_GRAPH_NODES = 4;
const TRIMMED_EVIDENCE_WRITE_ROWS = 4;
const TRIMMED_EVIDENCE_GRAPHS = 2;
// Observation schema maxima: reaching one of these means the saved prefix may
// already have dropped upstream events, so the projection stays conservative.
const OBSERVATION_MAX_GRAPHS = 32;
const OBSERVATION_MAX_GRAPH_NODES = 64;

type Observations = BenchmarkObservations;
type AssetEvent = NonNullable<Observations["assetEvents"]>[number];
type FileEvent = Observations["fileEvents"][number];
type Graph = Observations["graphs"][number];

export interface BenchmarkTraceEvidenceAssetEvent {
  seq: number;
  at?: number;
  session: string;
  roleId: string | null;
  agent: string | null;
  relation: "primary" | "descendant" | "other" | "unknown";
  kind: "skill" | "reference";
  name: string;
  success: boolean;
  error?: string;
  loader?: string;
  turn?: number;
  beforeFirstWrite?: boolean;
  beforeFirstWriteInTurn?: boolean;
  beforeFirstGraphDeclare?: boolean;
}

export interface BenchmarkTraceEvidenceAssets {
  total: number;
  stored: number;
  shown: number;
  complete: boolean;
  events: BenchmarkTraceEvidenceAssetEvent[];
}

export interface BenchmarkTraceEvidenceGraphNode {
  id: string;
  agent: string;
  status: "pending" | "dispatched" | "settled" | "cancelled";
  outcome?: string;
}

export interface BenchmarkTraceEvidenceGraph {
  id: string;
  phase: "ready" | "executing" | "complete" | "stopped";
  attempts?: number;
  nodesTotal: number;
  nodes: BenchmarkTraceEvidenceGraphNode[];
  nodesTruncated: boolean;
  origin?: { agent: string | null; relation: string };
  stopReason?: string;
}

export interface BenchmarkTraceEvidenceGraphs {
  total: number;
  shown: number;
  complete: boolean;
  entries: BenchmarkTraceEvidenceGraph[];
}

export interface BenchmarkTraceEvidenceWriteRow {
  session: string;
  roleId: string | null;
  agent: string | null;
  relation: string;
  deliveryWrites: number;
  controlWrites: number;
  externalWrites: number;
  unknownWrites: number;
  firstDeliveryWriteAt?: number;
}

export interface BenchmarkTraceEvidenceWrites {
  complete: boolean;
  totalEvents: number;
  storedEvents: number;
  sessions: BenchmarkTraceEvidenceWriteRow[];
}

export interface BenchmarkTraceEvidence {
  version: 1;
  complete: boolean;
  primary: { session: string | null; roleId: string | null; agent: string | null } | null;
  assets?: BenchmarkTraceEvidenceAssets;
  graphs: BenchmarkTraceEvidenceGraphs;
  writes: BenchmarkTraceEvidenceWrites;
  truncated: { assets: boolean; graphs: boolean; writes: boolean; timing: boolean; detail: boolean };
}

interface GraphEntryBuild {
  entry: BenchmarkTraceEvidenceGraph;
  primaryOrigin: boolean;
}

type WriteClass = "deliveryWrites" | "controlWrites" | "externalWrites" | "unknownWrites";

function cleanLabel(value: string): string {
  return value.replace(/[\p{Cc}\p{Cf}]/gu, "");
}

function nullableLabel(value: string | null): string | null {
  return value === null ? null : cleanLabel(value);
}

function primarySessionOf(observations: Observations): string | null {
  return observations.sessions.find((session) => session.primary)?.session ?? null;
}

function buildPrimary(observations: Observations): BenchmarkTraceEvidence["primary"] {
  const record = observations.sessions.find((session) => session.primary);
  if (record === undefined) return null;
  return {
    session: cleanLabel(record.session),
    roleId: nullableLabel(record.roleId),
    agent: nullableLabel(record.agent),
  };
}

function toAssetEvent(event: AssetEvent): BenchmarkTraceEvidenceAssetEvent {
  return {
    seq: event.seq,
    at: event.at,
    session: cleanLabel(event.actor.session),
    roleId: nullableLabel(event.actor.roleId),
    agent: nullableLabel(event.actor.agent),
    relation: event.actor.relation,
    kind: event.kind,
    name: cleanLabel(event.name),
    success: event.success,
    ...(event.error !== undefined ? { error: event.error } : {}),
    loader: event.loader,
    ...(event.turn !== undefined ? { turn: event.turn } : {}),
    ...(event.beforeFirstWrite !== undefined ? { beforeFirstWrite: event.beforeFirstWrite } : {}),
    ...(event.beforeFirstWriteInTurn !== undefined ? { beforeFirstWriteInTurn: event.beforeFirstWriteInTurn } : {}),
    ...(event.beforeFirstGraphDeclare !== undefined ? { beforeFirstGraphDeclare: event.beforeFirstGraphDeclare } : {}),
  };
}

function buildAssets(
  observations: Observations,
  primarySession: string | null,
  truncated: BenchmarkTraceEvidence["truncated"],
): BenchmarkTraceEvidenceAssets | undefined {
  const telemetry = observations.trace.sources.assetEvents !== undefined
    || observations.assetEvents !== undefined;
  if (!telemetry) return undefined;
  const all = [...(observations.assetEvents ?? [])].sort((left, right) => left.seq - right.seq);
  // Completeness requires the `trace.assetEvents` counters: without them the
  // upstream total is unknown, so a telemetry flag alone cannot prove absence.
  const counters = observations.trace.assetEvents;
  const total = counters?.total ?? all.length;
  let selected = all;
  if (all.length > MAX_EVIDENCE_ASSET_EVENTS) {
    const primary = all.filter((event) => event.actor.session === primarySession);
    const rest = all.filter((event) => event.actor.session !== primarySession);
    selected = [...primary, ...rest]
      .slice(0, MAX_EVIDENCE_ASSET_EVENTS)
      .sort((left, right) => left.seq - right.seq);
  }
  const events = selected.map(toAssetEvent);
  const complete = counters !== undefined
    && counters.total === all.length
    && counters.stored === all.length
    && events.length === all.length;
  if (!complete) truncated.assets = true;
  return { total, stored: all.length, shown: events.length, complete, events };
}

function buildGraphEntry(
  graph: Graph,
  primarySession: string | null,
): GraphEntryBuild {
  const savedNodes = graph.nodes;
  const shownNodes = savedNodes.slice(0, MAX_EVIDENCE_GRAPH_NODES);
  const nodesTruncated = savedNodes.length > shownNodes.length
    || savedNodes.length >= OBSERVATION_MAX_GRAPH_NODES;
  const nodes = shownNodes.map((node) => ({
    id: cleanLabel(node.id),
    agent: cleanLabel(node.agent),
    status: node.status,
    ...(node.outcome !== undefined ? { outcome: cleanLabel(node.outcome) } : {}),
  }));
  const entry: BenchmarkTraceEvidenceGraph = {
    id: cleanLabel(graph.id),
    phase: graph.phase,
    attempts: graph.attempts,
    nodesTotal: savedNodes.length,
    nodes,
    nodesTruncated,
    ...(graph.origin !== undefined
      ? {
        origin: {
          agent: graph.origin.agent === undefined ? null : cleanLabel(graph.origin.agent),
          relation: graph.origin.relation,
        },
      }
      : {}),
    ...(graph.stopReason !== undefined ? { stopReason: graph.stopReason } : {}),
  };
  const primaryOrigin = primarySession !== null && graph.origin?.session === primarySession;
  return { entry, primaryOrigin };
}

function buildGraphs(
  observations: Observations,
  primarySession: string | null,
  truncated: BenchmarkTraceEvidence["truncated"],
): { graphs: BenchmarkTraceEvidenceGraphs; origins: boolean[] } {
  const builds = observations.graphs.map((graph) => buildGraphEntry(graph, primarySession));
  const entries = builds.slice(0, MAX_EVIDENCE_GRAPHS);
  const total = observations.graphs.length;
  const shown = entries.length;
  const nodesComplete = entries.every((build) => !build.entry.nodesTruncated);
  const complete = shown === total && total < OBSERVATION_MAX_GRAPHS && nodesComplete;
  if (!complete) truncated.graphs = true;
  return {
    graphs: {
      total,
      shown,
      complete,
      entries: entries.map((build) => build.entry),
    },
    origins: entries.map((build) => build.primaryOrigin),
  };
}

function classifyWrite(event: FileEvent): WriteClass {
  if (!event.workspace) return "externalWrites";
  if (TRACE_EVIDENCE_CONTROL_PREFIXES.some((prefix) => event.path.startsWith(prefix))) return "controlWrites";
  if (event.path.startsWith("~long/")) return "unknownWrites";
  return "deliveryWrites";
}

function buildWrites(
  observations: Observations,
  primarySession: string | null,
  truncated: BenchmarkTraceEvidence["truncated"],
): BenchmarkTraceEvidenceWrites {
  const rows = new Map<string, { row: BenchmarkTraceEvidenceWriteRow; primary: boolean }>();
  for (const event of observations.fileEvents) {
    if (event.op !== "write" && event.op !== "delete") continue;
    let record = rows.get(event.actor.session);
    if (record === undefined) {
      record = {
        primary: primarySession !== null && event.actor.session === primarySession,
        row: {
          session: cleanLabel(event.actor.session),
          roleId: nullableLabel(event.actor.roleId),
          agent: nullableLabel(event.actor.agent),
          relation: event.actor.relation,
          deliveryWrites: 0,
          controlWrites: 0,
          externalWrites: 0,
          unknownWrites: 0,
        },
      };
      rows.set(event.actor.session, record);
    }
    const classification = classifyWrite(event);
    record.row[classification] += 1;
    if (classification === "deliveryWrites"
      && (record.row.firstDeliveryWriteAt === undefined || event.at < record.row.firstDeliveryWriteAt)) {
      record.row.firstDeliveryWriteAt = event.at;
    }
  }
  const ordered = [...rows.values()];
  const primaryFirst = [...ordered.filter((record) => record.primary), ...ordered.filter((record) => !record.primary)];
  const visible = primaryFirst.slice(0, MAX_EVIDENCE_WRITE_SESSIONS).map((record) => record.row);
  const eventsComplete = observations.trace.fileEvents.total <= observations.trace.fileEvents.stored;
  const complete = eventsComplete && visible.length === primaryFirst.length;
  if (!complete) truncated.writes = true;
  return {
    complete,
    totalEvents: observations.trace.fileEvents.total,
    storedEvents: observations.trace.fileEvents.stored,
    sessions: visible,
  };
}

function recomputeComplete(evidence: BenchmarkTraceEvidence): void {
  evidence.complete = (evidence.assets === undefined || evidence.assets.complete)
    && evidence.graphs.complete
    && evidence.writes.complete
    && !evidence.truncated.assets
    && !evidence.truncated.graphs
    && !evidence.truncated.writes
    && !evidence.truncated.timing
    && !evidence.truncated.detail;
}

function fits(evidence: BenchmarkTraceEvidence): boolean {
  recomputeComplete(evidence);
  return JSON.stringify(evidence).length <= TRACE_EVIDENCE_BUDGET;
}

/**
 * Deterministic budget fitting. Each step removes one class of detail and
 * marks the matching flags; the order is fixed so every truncation is
 * reproducible and observable through `complete`/`truncated`.
 */
function fitTraceEvidenceBudget(
  evidence: BenchmarkTraceEvidence,
  graphOrigins: ReadonlyArray<boolean>,
): BenchmarkTraceEvidence {
  if (fits(evidence)) return evidence;

  // 1. Detail downgrade: drop loader identity and graph metadata.
  if (evidence.assets !== undefined) {
    for (const event of evidence.assets.events) delete event.loader;
  }
  for (const entry of evidence.graphs.entries) {
    delete entry.attempts;
    delete entry.origin;
    delete entry.stopReason;
  }
  evidence.truncated.detail = true;
  if (fits(evidence)) return evidence;

  // 2. Timing downgrade: drop elapsed-ms order evidence.
  if (evidence.assets !== undefined) {
    for (const event of evidence.assets.events) delete event.at;
  }
  for (const row of evidence.writes.sessions) delete row.firstDeliveryWriteAt;
  evidence.truncated.timing = true;
  evidence.truncated.detail = true;
  if (fits(evidence)) return evidence;

  // 3. Graph nodes: keep the first four nodes of every graph.
  for (const entry of evidence.graphs.entries) {
    if (entry.nodes.length > TRIMMED_EVIDENCE_GRAPH_NODES) {
      entry.nodes = entry.nodes.slice(0, TRIMMED_EVIDENCE_GRAPH_NODES);
      entry.nodesTruncated = true;
    }
  }
  evidence.graphs.complete = false;
  evidence.truncated.graphs = true;
  if (fits(evidence)) return evidence;

  // 4. Asset scope: keep only primary-session asset events.
  if (evidence.assets !== undefined) {
    const primarySession = evidence.primary?.session ?? null;
    if (primarySession !== null) {
      evidence.assets.events = evidence.assets.events.filter((event) => event.session === primarySession);
    }
    evidence.assets.shown = evidence.assets.events.length;
    evidence.assets.complete = false;
    evidence.truncated.assets = true;
  }
  if (fits(evidence)) return evidence;

  // 5. Write scope: primary row plus at most four other rows in original order.
  const primarySession = evidence.primary?.session ?? null;
  const primaryRows = evidence.writes.sessions.filter((row) => primarySession !== null && row.session === primarySession);
  const otherRows = evidence.writes.sessions.filter((row) => primarySession === null || row.session !== primarySession);
  evidence.writes.sessions = [...primaryRows.slice(0, 1), ...otherRows.slice(0, TRIMMED_EVIDENCE_WRITE_ROWS)];
  evidence.writes.complete = false;
  evidence.truncated.writes = true;
  if (fits(evidence)) return evidence;

  // 6. Graph scope: keep at most two entries, primary-origin first.
  const indexed = evidence.graphs.entries.map((entry, index) => ({
    entry,
    primaryOrigin: graphOrigins[index] === true,
  }));
  const ordered = [
    ...indexed.filter((item) => item.primaryOrigin),
    ...indexed.filter((item) => !item.primaryOrigin),
  ];
  evidence.graphs.entries = ordered.slice(0, TRIMMED_EVIDENCE_GRAPHS).map((item) => item.entry);
  evidence.graphs.shown = evidence.graphs.entries.length;
  evidence.graphs.complete = false;
  evidence.truncated.graphs = true;
  if (fits(evidence)) return evidence;

  // 7. Final safety: drop each section's payload in a fixed order.
  if (evidence.assets !== undefined) {
    evidence.assets.events = [];
    evidence.assets.shown = 0;
    evidence.assets.complete = false;
    evidence.truncated.assets = true;
    if (fits(evidence)) return evidence;
  }
  evidence.graphs.entries = [];
  evidence.graphs.shown = 0;
  evidence.graphs.complete = false;
  evidence.truncated.graphs = true;
  if (fits(evidence)) return evidence;
  evidence.writes.sessions = [];
  evidence.writes.complete = false;
  evidence.truncated.writes = true;
  fits(evidence);
  return evidence;
}

/** Derive the bounded structured judge trace evidence from the observation tree. */
export function buildBenchmarkTraceEvidence(observations: BenchmarkObservations): BenchmarkTraceEvidence {
  const truncated: BenchmarkTraceEvidence["truncated"] = {
    assets: false,
    graphs: false,
    writes: false,
    timing: false,
    detail: false,
  };
  const primarySession = primarySessionOf(observations);
  const primary = buildPrimary(observations);
  const assets = buildAssets(observations, primarySession, truncated);
  const { graphs, origins } = buildGraphs(observations, primarySession, truncated);
  const writes = buildWrites(observations, primarySession, truncated);
  const evidence: BenchmarkTraceEvidence = {
    version: TRACE_EVIDENCE_VERSION,
    complete: true,
    primary,
    ...(assets !== undefined ? { assets } : {}),
    graphs,
    writes,
    truncated,
  };
  return fitTraceEvidenceBudget(evidence, origins);
}

/** True when any evidence section is incomplete or any truncation flag is set. */
export function isTraceEvidenceTruncated(evidence: BenchmarkTraceEvidence): boolean {
  return evidence.truncated.assets || evidence.truncated.graphs || evidence.truncated.writes
    || evidence.truncated.timing || evidence.truncated.detail
    || (evidence.assets !== undefined && !evidence.assets.complete)
    || !evidence.graphs.complete
    || !evidence.writes.complete;
}
