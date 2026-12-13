/**
 * Query-string parsing for the read-only `/rolebox/logs` route.
 *
 * Pure and non-throwing: an illegible parameter comes back as
 * `{ ok: false, error }` with a message naming the parameter, the accepted form
 * and the value it got. The log source is supplied ONLY by the route's
 * construction options, never by the query string.
 */

import { MAX_LOG_QUERY_LIMIT } from "../../../../../log/index.ts";
import type { LogViewQuery } from "../../../../../log/index.ts";
import { isLogLevel, LOG_LEVELS, type LogLevel } from "../../../../../log/types.ts";

/** The parsed result of a query string: a view query, or the reason it is illegible. */
export type LogsRouteQueryParse =
  | { ok: true; query: LogViewQuery }
  | { ok: false; error: string };

/**
 * A single scalar parameter value: trimmed; `undefined` when absent; `""` when
 * present but empty/blank so the caller can classify it (most parameters reject
 * it as illegible, while `cursor` treats `""` as absent).
 */
function scalarParam(params: URLSearchParams, name: string): string | undefined {
  const raw = params.get(name);
  if (raw === null) return undefined;
  const trimmed = raw.trim();
  return trimmed.length === 0 ? "" : trimmed;
}

type ScopeParamResult =
  | { ok: true; value: string | undefined }
  | { ok: false; error: string };

/** A scope filter (`graph`/`session`/`text`): absent is fine, blank is illegible. */
function scopeParam(
  params: URLSearchParams,
  name: string,
  label: string,
): ScopeParamResult {
  const value = scalarParam(params, name);
  if (value === "") {
    return { ok: false, error: `${label} needs a value (got "")` };
  }
  return { ok: true, value };
}

/**
 * A list parameter: every occurrence of `name`, each split on commas, trimmed
 * and de-blanked. Returns `undefined` when the parameter is absent and an
 * EMPTY ARRAY when it was given but names nothing (`?channel=` or `?channel=,`),
 * which the caller reports as illegible.
 */
function listParam(params: URLSearchParams, name: string): string[] | undefined {
  const raw = params.getAll(name);
  if (raw.length === 0) return undefined;
  const values: string[] = [];
  for (const entry of raw) {
    for (const part of entry.split(",")) {
      const trimmed = part.trim();
      if (trimmed.length > 0) values.push(trimmed);
    }
  }
  return values;
}

/**
 * Parse a `/rolebox/logs` query string against the view contract.
 *
 * Pure and non-throwing: an illegible parameter comes back as
 * `{ ok: false, error }` with a message that names the parameter, the accepted
 * form and the value it got — the same posture as the CLI's usage errors, so a
 * human reading a `400` learns what to send instead. The source is named by the
 * CALLER (the route's construction options), never by the query string.
 *
 * @param params - the request's search parameters.
 * @param source - the fixed source this route reads (`logDir` / `logFile`).
 */
export function parseLogsRouteQuery(
  params: URLSearchParams,
  source: { logDir?: string; logFile?: string } = {},
): LogsRouteQueryParse {
  let limit: number | undefined;
  const limitText = scalarParam(params, "limit");
  if (limitText !== undefined) {
    if (!/^\d+$/.test(limitText)) {
      return {
        ok: false,
        error: `limit must be a whole number of records, 0 or more (got "${limitText}")`,
      };
    }
    const requested = Number(limitText);
    if (!Number.isFinite(requested)) {
      return {
        ok: false,
        error: `limit is too large (maximum ${MAX_LOG_QUERY_LIMIT})`,
      };
    }
    limit = Math.min(Math.floor(requested), MAX_LOG_QUERY_LIMIT);
  }

  let minLevel: LogLevel | undefined;
  const levelText = scalarParam(params, "level");
  if (levelText !== undefined) {
    const normalized = levelText.toLowerCase();
    if (!isLogLevel(normalized)) {
      return {
        ok: false,
        error: `level must be one of ${LOG_LEVELS.join(", ")} (got "${levelText}")`,
      };
    }
    minLevel = normalized;
  }

  const channels = listParam(params, "channel");
  if (channels !== undefined && channels.length === 0) {
    return { ok: false, error: 'channel needs at least one value (got "")' };
  }
  const codes = listParam(params, "code");
  if (codes !== undefined && codes.length === 0) {
    return { ok: false, error: 'code needs at least one value (got "")' };
  }

  const graph = scopeParam(params, "graph", "graph");
  if (!graph.ok) return { ok: false, error: graph.error };
  const session = scopeParam(params, "session", "session");
  if (!session.ok) return { ok: false, error: session.error };
  const text = scopeParam(params, "text", "text");
  if (!text.ok) return { ok: false, error: text.error };

  const cursorText = scalarParam(params, "cursor");

  return {
    ok: true,
    query: {
      ...(source.logFile !== undefined ? { logFile: source.logFile } : {}),
      ...(source.logDir !== undefined ? { logDir: source.logDir } : {}),
      // An empty `cursor=` is the ABSENCE of a cursor: the view layer treats an
      // unreadable watermark as absent, and "" is exactly that.
      ...(cursorText !== undefined && cursorText !== "" ? { cursor: cursorText } : {}),
      ...(limit !== undefined ? { limit } : {}),
      ...(minLevel !== undefined ? { minLevel } : {}),
      ...(channels !== undefined ? { channels } : {}),
      ...(codes !== undefined ? { codes } : {}),
      ...(graph.value !== undefined ? { graphId: graph.value } : {}),
      ...(session.value !== undefined ? { sessionId: session.value } : {}),
      ...(text.value !== undefined ? { text: text.value } : {}),
    },
  };
}

/** Hard ceiling the route applies to `?limit=`; larger values are clamped. */
export const MAX_LOGS_ROUTE_LIMIT = MAX_LOG_QUERY_LIMIT;
