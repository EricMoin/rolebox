import { describe, expect, it } from "vitest";
import {
  MAX_LOGS_ROUTE_LIMIT,
  parseLogsRouteQuery,
  type LogsRouteQueryParse,
} from "../../../../../../src/platform/adapters/dsh/web/routes/logs-query.ts";
import {
  MAX_LOGS_ROUTE_LIMIT as ROUTE_MAX_LIMIT,
  parseLogsRouteQuery as routeParse,
  type LogsRouteQueryParse as RouteParse,
} from "../../../../../../src/platform/adapters/dsh/web/routes/web-rolebox-logs-route.ts";

describe("logs route query parsing", () => {
  it("keeps the route facade re-exports identical to the extracted module", () => {
    expect(routeParse).toBe(parseLogsRouteQuery);
    expect(ROUTE_MAX_LIMIT).toBe(MAX_LOGS_ROUTE_LIMIT);
    const typed: LogsRouteQueryParse & RouteParse = { ok: true, query: {} };
    expect(typed.ok).toBe(true);
  });

  it("parses valid filters and omits absent keys", () => {
    const empty = parseLogsRouteQuery(new URLSearchParams(""));
    expect(empty).toEqual({ ok: true, query: {} });
    const parsed = parseLogsRouteQuery(new URLSearchParams(
      "limit=3&level=INFO&channel=a,b&channel=c&code=x&graph=g&session=s&text=t",
    ), { logFile: "/tmp/log.jsonl" });
    expect(parsed).toEqual({
      ok: true,
      query: {
        logFile: "/tmp/log.jsonl",
        limit: 3,
        minLevel: "info",
        channels: ["a", "b", "c"],
        codes: ["x"],
        graphId: "g",
        sessionId: "s",
        text: "t",
      },
    });
    expect(parseLogsRouteQuery(new URLSearchParams("cursor="))).toEqual({ ok: true, query: {} });
    expect(parseLogsRouteQuery(new URLSearchParams("cursor=abc"))).toEqual({
      ok: true,
      query: { cursor: "abc" },
    });
  });

  it("clamps oversized limits and rejects illegible values with stable messages", () => {
    expect(parseLogsRouteQuery(new URLSearchParams(`limit=${MAX_LOGS_ROUTE_LIMIT + 1}`)))
      .toEqual({ ok: true, query: { limit: MAX_LOGS_ROUTE_LIMIT } });
    expect(parseLogsRouteQuery(new URLSearchParams("limit=-1"))).toEqual({
      ok: false,
      error: 'limit must be a whole number of records, 0 or more (got "-1")',
    });
    expect(parseLogsRouteQuery(new URLSearchParams("level=trace"))).toMatchObject({
      ok: false,
    });
    expect(parseLogsRouteQuery(new URLSearchParams("channel=,"))).toEqual({
      ok: false,
      error: 'channel needs at least one value (got "")',
    });
    expect(parseLogsRouteQuery(new URLSearchParams("graph="))).toEqual({
      ok: false,
      error: 'graph needs a value (got "")',
    });
  });
});
