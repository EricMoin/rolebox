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

export interface BenchmarkTraceSummary {
  version: 1;
  sources: { fsObserved: boolean; subagentStart: boolean; sessionCreated: boolean; graphOrigin: boolean };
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
  totals: {
    sessions: number;
    graphs: number;
    nestedGraphs: number;
    tools: { total: number; errors: number };
    files: BenchmarkTraceSummaryFiles;
  };
  truncated: { observations: boolean; sessions: boolean; graphs: boolean; detail: boolean };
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
  for (const session of summary.sessions) session.tools.byName = {};
  summary.truncated.detail = true;
  if (JSON.stringify(summary).length <= TRACE_SUMMARY_BUDGET) return summary;
  for (const session of summary.sessions) session.graph = null;
  for (const graph of summary.graphs) {
    if (graph.origin !== null) {
      graph.origin.agent = null;
      graph.origin.roleId = null;
    }
  }
  summary.truncated.detail = true;
  if (JSON.stringify(summary).length <= TRACE_SUMMARY_BUDGET) return summary;
  if (summary.sessions.length > 3) {
    summary.sessions.splice(3);
    summary.truncated.sessions = true;
  }
  if (summary.graphs.length > 2) {
    summary.graphs.splice(2);
    summary.truncated.graphs = true;
  }
  if (JSON.stringify(summary).length <= TRACE_SUMMARY_BUDGET) return summary;
  shortenSummaryLabels(summary, TRIMMED_LABEL);
  return summary;
}

/** True when any observation or summary truncation flag is set. */
export function isTraceSummaryTruncated(summary: BenchmarkTraceSummary): boolean {
  return summary.truncated.observations || summary.truncated.sessions
    || summary.truncated.graphs || summary.truncated.detail;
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
  const sessions = orderedSessions.slice(0, MAX_SUMMARY_SESSIONS).map((record) => {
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
  const summary: BenchmarkTraceSummary = {
    version: 1,
    sources: {
      fsObserved: observations.trace.sources.fsObserved,
      subagentStart: observations.trace.sources.subagentStart,
      sessionCreated: observations.trace.sources.sessionCreated,
      graphOrigin: observations.trace.sources.graphOrigin,
    },
    primary,
    sessions,
    graphs,
    totals: {
      sessions: observations.sessions.length,
      graphs: observations.graphs.length,
      nestedGraphs,
      tools: { total: toolsTotal, errors: toolsErrors },
      files: fileTotals(observations),
    },
    truncated: {
      observations: observations.trace.fileEvents.total > observations.trace.fileEvents.stored
        || observations.trace.sessions.total > observations.trace.sessions.stored,
      sessions: orderedSessions.length > MAX_SUMMARY_SESSIONS,
      graphs: observations.graphs.length > MAX_SUMMARY_GRAPHS,
      detail: false,
    },
  };
  return fitTraceSummaryBudget(summary);
}
