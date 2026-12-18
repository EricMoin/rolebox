/**
 * Compact, bounded trace summary derived for the LLM judge.
 *
 * The summary is never stored in a run record. It is always derived from the
 * current observation tree, exposing per-session attribution/counts, nested
 * graphs, repeated reads and review freshness within a fixed serialized budget.
 * Labels are shortened and no paths, contents, prompts or raw arguments ever
 * enter the summary.
 */

import type { BenchmarkObservations } from "./observations.ts";

export const TRACE_SUMMARY_BUDGET = 4_096;
const MAX_SUMMARY_SESSIONS = 6;
const MAX_SUMMARY_GRAPHS = 4;
const MAX_LABEL = 32;
const TRIMMED_LABEL = 12;
const MAX_ASSET_LIST = 4;

type AssetEvent = NonNullable<BenchmarkObservations["assetEvents"]>[number];

interface BoundedList<T> {
  values: T[];
  truncated: boolean;
}

function collectAssetNames(
  events: ReadonlyArray<AssetEvent>,
  include: (event: AssetEvent) => boolean,
  nameOf: (event: AssetEvent) => string,
): BoundedList<string> {
  const seen = new Set<string>();
  const values: string[] = [];
  let truncated = false;
  for (const event of events) {
    if (!include(event)) continue;
    const name = shortLabel(nameOf(event), MAX_LABEL);
    if (seen.has(name)) continue;
    seen.add(name);
    if (values.length < MAX_ASSET_LIST) values.push(name);
    else truncated = true;
  }
  return { values, truncated };
}

function collectAssetTurns(events: ReadonlyArray<AssetEvent>): BoundedList<number> {
  const seen = new Set<number>();
  for (const event of events) {
    if (event.success && typeof event.turn === "number") seen.add(event.turn);
  }
  const sorted = [...seen].sort((left, right) => left - right);
  return { values: sorted.slice(0, MAX_ASSET_LIST), truncated: sorted.length > MAX_ASSET_LIST };
}

function sessionAssetsSummary(events: ReadonlyArray<AssetEvent>): BenchmarkTraceSummarySessionAssets {
  let ok = 0;
  let failed = 0;
  let beforeFirstWrite = 0;
  let beforeFirstWriteInTurn = 0;
  let beforeFirstGraphDeclare = 0;
  for (const event of events) {
    if (event.success) {
      ok += 1;
      if (event.beforeFirstWrite === true) beforeFirstWrite += 1;
      if (event.beforeFirstWriteInTurn === true) beforeFirstWriteInTurn += 1;
      if (event.beforeFirstGraphDeclare === true) beforeFirstGraphDeclare += 1;
    } else {
      failed += 1;
    }
  }
  const skills = collectAssetNames(events, event => event.success && event.kind === "skill", event => event.name);
  const references = collectAssetNames(events, event => event.success && event.kind === "reference", event => event.name);
  const failedSkills = collectAssetNames(events, event => !event.success && event.kind === "skill", event => event.name);
  const failedReferences = collectAssetNames(events, event => !event.success && event.kind === "reference", event => event.name);
  const errors = collectAssetNames(
    events,
    event => !event.success && event.error !== undefined,
    event => event.error ?? "",
  );
  const turns = collectAssetTurns(events);
  const truncated = skills.truncated || references.truncated || failedSkills.truncated
    || failedReferences.truncated || errors.truncated || turns.truncated;
  return {
    attempts: events.length,
    ok,
    failed,
    ...(skills.values.length > 0 ? { skills: skills.values } : {}),
    ...(references.values.length > 0 ? { references: references.values } : {}),
    ...(failedSkills.values.length > 0 ? { failedSkills: failedSkills.values } : {}),
    ...(failedReferences.values.length > 0 ? { failedReferences: failedReferences.values } : {}),
    ...(errors.values.length > 0 ? { errors: errors.values } : {}),
    ...(turns.values.length > 0 ? { turns: turns.values } : {}),
    beforeFirstWrite,
    beforeFirstWriteInTurn,
    beforeFirstGraphDeclare,
    truncated,
  };
}

function topAssetsSummary(
  observations: BenchmarkObservations,
  events: ReadonlyArray<AssetEvent>,
): BenchmarkTraceSummaryAssets {
  let ok = 0;
  let failed = 0;
  let beforeFirstWrite = 0;
  let beforeFirstWriteInTurn = 0;
  let beforeFirstGraphDeclare = 0;
  const attemptSessions = new Set<string>();
  const successSessions = new Set<string>();
  for (const event of events) {
    attemptSessions.add(event.actor.session);
    if (event.success) {
      ok += 1;
      successSessions.add(event.actor.session);
      if (event.beforeFirstWrite === true) beforeFirstWrite += 1;
      if (event.beforeFirstWriteInTurn === true) beforeFirstWriteInTurn += 1;
      if (event.beforeFirstGraphDeclare === true) beforeFirstGraphDeclare += 1;
    } else {
      failed += 1;
    }
  }
  const attempts = observations.trace.assetEvents?.total ?? events.length;
  return {
    attempts,
    ok,
    failed,
    beforeFirstWrite,
    beforeFirstWriteInTurn,
    beforeFirstGraphDeclare,
    sessionsWithAttempts: attemptSessions.size,
    sessionsWithSuccess: successSessions.size,
    truncated: attempts > events.length,
  };
}

export interface BenchmarkTraceSummarySessionGraph {
  graph: string;
  node: string;
  attempt: string;
}

export interface BenchmarkTraceSummaryFiles {
  reads: number;
  writes: number;
  deletes: number;
  repeatedReads: number;
  changedReads: number;
  freshReads: number;
  independentReads: number;
  finalReads: number;
  errors: number;
}

export interface BenchmarkTraceSummarySessionAssets {
  attempts: number;
  ok: number;
  failed: number;
  skills?: string[];
  references?: string[];
  failedSkills?: string[];
  failedReferences?: string[];
  errors?: string[];
  turns?: number[];
  beforeFirstWrite: number;
  beforeFirstWriteInTurn: number;
  beforeFirstGraphDeclare: number;
  truncated: boolean;
}

export interface BenchmarkTraceSummaryAssets {
  attempts: number;
  ok: number;
  failed: number;
  beforeFirstWrite: number;
  beforeFirstWriteInTurn: number;
  beforeFirstGraphDeclare: number;
  sessionsWithAttempts: number;
  sessionsWithSuccess: number;
  truncated: boolean;
}

export interface BenchmarkTraceSummary {
  version: 1;
  sources: { fsObserved: boolean; subagentStart: boolean; sessionCreated: boolean; graphOrigin: boolean; assetEvents?: boolean };
  primary: { session: string | null; roleId: string | null; agent: string | null } | null;
  sessions: Array<{
    session: string;
    relation: string;
    roleId: string | null;
    agent: string | null;
    graph: BenchmarkTraceSummarySessionGraph | null;
    declaredGraphs: number;
    tools: { total: number; errors: number; byName: Record<string, number> };
    files: BenchmarkTraceSummaryFiles;
    assets?: BenchmarkTraceSummarySessionAssets;
  }>;
  graphs: Array<{
    id: string;
    phase: string;
    nodes: number;
    attempts: number;
    origin: { session: string; relation: string; roleId: string | null; agent: string | null } | null;
    nested: boolean;
    stopReason?: string;
  }>;
  assets?: BenchmarkTraceSummaryAssets;
  totals: {
    sessions: number;
    graphs: number;
    nestedGraphs: number;
    tools: { total: number; errors: number };
    files: BenchmarkTraceSummaryFiles;
  };
  truncated: { observations: boolean; sessions: boolean; graphs: boolean; detail: boolean; assets?: boolean };
}

function shortLabel(value: string, max = MAX_LABEL): string {
  const stripped = value.replace(/[\p{Cc}\p{Cf}]/gu, "");
  return stripped.length > max ? stripped.slice(0, max) : stripped;
}

function nullableLabel(value: string | null, max = MAX_LABEL): string | null {
  return value === null ? null : shortLabel(value, max);
}

function emptyFiles(): BenchmarkTraceSummaryFiles {
  return {
    reads: 0, writes: 0, deletes: 0, repeatedReads: 0,
    changedReads: 0, freshReads: 0, independentReads: 0, finalReads: 0, errors: 0,
  };
}

function topToolNames(byName: Record<string, number>): Record<string, number> {
  const entries = Object.entries(byName)
    .map(([name, count]) => ({ name, count }))
    .sort((left, right) => right.count - left.count || (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
  if (entries.length <= 4) {
    const record: Record<string, number> = {};
    for (const entry of entries) record[entry.name] = entry.count;
    return record;
  }
  const record: Record<string, number> = {};
  for (const entry of entries.slice(0, 4)) record[entry.name] = entry.count;
  const rest = entries.slice(4).reduce((sum, entry) => sum + entry.count, 0);
  record.other = (record.other ?? 0) + rest;
  return record;
}

function fileTotals(observations: BenchmarkObservations): BenchmarkTraceSummaryFiles {
  const totals = emptyFiles();
  for (const event of observations.fileEvents) {
    if (event.op === "read") totals.reads += 1;
    if (event.op === "write") totals.writes += 1;
    if (event.op === "delete") totals.deletes += 1;
    if (event.result === "error") totals.errors += 1;
    if (event.readClass === "repeat") totals.repeatedReads += 1;
    if (event.readClass === "changed") totals.changedReads += 1;
    if (event.fresh === true) totals.freshReads += 1;
    if (event.independent === true) totals.independentReads += 1;
    if (event.final === true) totals.finalReads += 1;
  }
  return totals;
}

function shortenSummaryLabels(summary: BenchmarkTraceSummary, max: number): void {
  if (summary.primary !== null) {
    summary.primary.session = nullableLabel(summary.primary.session, max);
    summary.primary.roleId = nullableLabel(summary.primary.roleId, max);
    summary.primary.agent = nullableLabel(summary.primary.agent, max);
  }
  for (const session of summary.sessions) {
    session.session = shortLabel(session.session, max);
    session.roleId = nullableLabel(session.roleId, max);
    session.agent = nullableLabel(session.agent, max);
    if (session.graph !== null) {
      session.graph.graph = shortLabel(session.graph.graph, max);
      session.graph.node = shortLabel(session.graph.node, max);
      session.graph.attempt = shortLabel(session.graph.attempt, max);
    }
  }
  for (const graph of summary.graphs) {
    graph.id = shortLabel(graph.id, max);
    if (graph.origin !== null) {
      graph.origin.session = shortLabel(graph.origin.session, max);
      graph.origin.roleId = nullableLabel(graph.origin.roleId, max);
      graph.origin.agent = nullableLabel(graph.origin.agent, max);
    }
  }
}

function fitTraceSummaryBudget(summary: BenchmarkTraceSummary): BenchmarkTraceSummary {
  if (JSON.stringify(summary).length <= TRACE_SUMMARY_BUDGET) return summary;
  // Session identity is needed later to decide whether a session splice drops
  // asset evidence; capture it before any asset object is removed.
  const sessionsWithAssetAttempts = new Set(
    summary.sessions.filter(session => session.assets !== undefined && session.assets.attempts > 0),
  );
  // 1. Existing: clear tool-name maps.
  for (const session of summary.sessions) session.tools.byName = {};
  summary.truncated.detail = true;
  if (JSON.stringify(summary).length <= TRACE_SUMMARY_BUDGET) return summary;
  // 2. Asset detail downgrade A: drop every optional name/turn list, keeping
  // counts and flags.
  let trimmedAssetLists = false;
  for (const session of summary.sessions) {
    const assets = session.assets;
    if (assets === undefined) continue;
    let changed = false;
    if (assets.skills !== undefined) { delete assets.skills; changed = true; }
    if (assets.references !== undefined) { delete assets.references; changed = true; }
    if (assets.failedSkills !== undefined) { delete assets.failedSkills; changed = true; }
    if (assets.failedReferences !== undefined) { delete assets.failedReferences; changed = true; }
    if (assets.errors !== undefined) { delete assets.errors; changed = true; }
    if (assets.turns !== undefined) { delete assets.turns; changed = true; }
    if (changed) {
      assets.truncated = true;
      trimmedAssetLists = true;
    }
  }
  if (trimmedAssetLists) {
    if (summary.assets !== undefined) summary.assets.truncated = true;
    summary.truncated.assets = true;
    summary.truncated.detail = true;
  }
  if (JSON.stringify(summary).length <= TRACE_SUMMARY_BUDGET) return summary;
  // 3. Existing: clear graph detail.
  for (const session of summary.sessions) session.graph = null;
  for (const graph of summary.graphs) {
    if (graph.origin !== null) {
      graph.origin.agent = null;
      graph.origin.roleId = null;
    }
  }
  summary.truncated.detail = true;
  if (JSON.stringify(summary).length <= TRACE_SUMMARY_BUDGET) return summary;
  // 4. Asset detail downgrade B: drop per-session asset objects (the
  // top-level aggregate remains).
  let removedSessionAssets = false;
  for (const session of summary.sessions) {
    if (session.assets !== undefined) {
      delete session.assets;
      removedSessionAssets = true;
    }
  }
  if (removedSessionAssets) {
    summary.truncated.assets = true;
    if (summary.assets !== undefined) summary.assets.truncated = true;
  }
  if (JSON.stringify(summary).length <= TRACE_SUMMARY_BUDGET) return summary;
  // 5. Existing: truncate sessions/graphs; dropping a session that had asset
  // attempts also marks the asset detail truncated.
  if (summary.sessions.length > 3) {
    const removed = summary.sessions.slice(3);
    summary.sessions.splice(3);
    summary.truncated.sessions = true;
    if (removed.some(session => sessionsWithAssetAttempts.has(session))) {
      summary.truncated.assets = true;
      if (summary.assets !== undefined) summary.assets.truncated = true;
    }
  }
  if (summary.graphs.length > 2) {
    summary.graphs.splice(2);
    summary.truncated.graphs = true;
  }
  if (JSON.stringify(summary).length <= TRACE_SUMMARY_BUDGET) return summary;
  // 6. Existing: shorten labels.
  shortenSummaryLabels(summary, TRIMMED_LABEL);
  if (JSON.stringify(summary).length <= TRACE_SUMMARY_BUDGET) return summary;
  // 7. Final safety: drop the top-level asset aggregate detail.
  if (summary.assets !== undefined) {
    delete summary.assets;
    summary.truncated.assets = true;
  }
  return summary;
}

/** True when any observation or summary truncation flag is set. */
export function isTraceSummaryTruncated(summary: BenchmarkTraceSummary): boolean {
  return summary.truncated.observations || summary.truncated.sessions
    || summary.truncated.graphs || summary.truncated.detail
    || summary.truncated.assets === true;
}

/** Derive the bounded judge trace summary from the current observation tree. */
export function buildBenchmarkTraceSummary(observations: BenchmarkObservations): BenchmarkTraceSummary {
  const primaryRecord = observations.sessions.find((record) => record.primary);
  const primarySession = primaryRecord?.session ?? null;
  const primary = primaryRecord === undefined
    ? null
    : {
      session: shortLabel(primaryRecord.session),
      roleId: nullableLabel(primaryRecord.roleId),
      agent: nullableLabel(primaryRecord.agent),
    };
  const orderedSessions = [...observations.sessions].sort((left, right) => {
    if (left.primary !== right.primary) return left.primary ? -1 : 1;
    return 0;
  });
  const sourcedSessions = orderedSessions.slice(0, MAX_SUMMARY_SESSIONS);
  const assetTelemetry = observations.trace.sources.assetEvents !== undefined
    || observations.assetEvents !== undefined;
  const assetEvents = observations.assetEvents ?? [];
  const assetEventsBySession = new Map<string, AssetEvent[]>();
  if (assetTelemetry) {
    for (const event of assetEvents) {
      const list = assetEventsBySession.get(event.actor.session);
      if (list !== undefined) list.push(event);
      else assetEventsBySession.set(event.actor.session, [event]);
    }
  }
  const sessions = sourcedSessions.map((record) => {
    const declaredGraphs = observations.graphs.filter((graph) => graph.origin?.session === record.session).length;
    const graph = record.graph === undefined
      ? null
      : {
        graph: shortLabel(record.graph.graph),
        node: shortLabel(record.graph.node),
        attempt: shortLabel(record.graph.attempt),
      };
    return {
      session: shortLabel(record.session),
      relation: record.relation,
      roleId: nullableLabel(record.roleId),
      agent: nullableLabel(record.agent),
      graph,
      declaredGraphs,
      tools: {
        total: record.tools.total,
        errors: record.tools.errors,
        byName: topToolNames(record.tools.byName),
      },
      files: { ...record.files },
      ...(assetTelemetry
        ? { assets: sessionAssetsSummary(assetEventsBySession.get(record.session) ?? []) }
        : {}),
    };
  });
  const graphs = observations.graphs.slice(0, MAX_SUMMARY_GRAPHS).map((graph) => {
    let origin: BenchmarkTraceSummary["graphs"][number]["origin"] = null;
    if (graph.origin !== undefined) {
      const originSession = observations.sessions.find((record) => record.session === graph.origin!.session);
      origin = {
        session: shortLabel(graph.origin.session),
        relation: graph.origin.relation,
        roleId: nullableLabel(originSession?.roleId ?? null),
        agent: nullableLabel(originSession?.agent ?? graph.origin.agent ?? null),
      };
    }
    const nested = graph.origin !== undefined && graph.origin.session !== primarySession;
    return {
      id: shortLabel(graph.id),
      phase: graph.phase,
      nodes: graph.nodes.length,
      attempts: graph.attempts,
      origin,
      nested,
      ...(graph.stopReason !== undefined ? { stopReason: graph.stopReason } : {}),
    };
  });
  let toolsTotal = 0;
  let toolsErrors = 0;
  for (const session of observations.sessions) {
    toolsTotal += session.tools.total;
    toolsErrors += session.tools.errors;
  }
  const nestedGraphs = observations.graphs
    .filter((graph) => graph.origin !== undefined && graph.origin.session !== primarySession).length;
  let assets: BenchmarkTraceSummaryAssets | undefined;
  let assetSessionOmitted = false;
  if (assetTelemetry) {
    assets = topAssetsSummary(observations, assetEvents);
    const includedSessions = new Set(sourcedSessions.map(record => record.session));
    for (const session of assetEventsBySession.keys()) {
      if (!includedSessions.has(session)) {
        assetSessionOmitted = true;
        break;
      }
    }
    if (assetSessionOmitted) assets.truncated = true;
  }
  const assetCapacityOverflow = assetTelemetry
    && observations.trace.assetEvents !== undefined
    && observations.trace.assetEvents.total > assetEvents.length;
  // A capped per-session name/error/turn list drops real asset evidence just
  // like a capped event stream; surface it as asset truncation to the judge.
  const sessionAssetTruncated = sessions.some(session => session.assets?.truncated === true);
  if (assets !== undefined && sessionAssetTruncated) assets.truncated = true;
  const summary: BenchmarkTraceSummary = {
    version: 1,
    sources: {
      fsObserved: observations.trace.sources.fsObserved,
      subagentStart: observations.trace.sources.subagentStart,
      sessionCreated: observations.trace.sources.sessionCreated,
      graphOrigin: observations.trace.sources.graphOrigin,
      ...(observations.trace.sources.assetEvents !== undefined
        ? { assetEvents: observations.trace.sources.assetEvents }
        : {}),
    },
    primary,
    sessions,
    graphs,
    ...(assets !== undefined ? { assets } : {}),
    totals: {
      sessions: observations.sessions.length,
      graphs: observations.graphs.length,
      nestedGraphs,
      tools: { total: toolsTotal, errors: toolsErrors },
      files: fileTotals(observations),
    },
    truncated: {
      observations: observations.trace.fileEvents.total > observations.trace.fileEvents.stored
        || observations.trace.sessions.total > observations.trace.sessions.stored
        || assetCapacityOverflow,
      sessions: orderedSessions.length > MAX_SUMMARY_SESSIONS
        || (assetTelemetry && assetSessionOmitted),
      graphs: observations.graphs.length > MAX_SUMMARY_GRAPHS,
      detail: false,
      ...(assetTelemetry
        ? { assets: assetSessionOmitted || assetCapacityOverflow || sessionAssetTruncated || assets?.truncated === true }
        : {}),
    },
  };
  return fitTraceSummaryBudget(summary);
}
