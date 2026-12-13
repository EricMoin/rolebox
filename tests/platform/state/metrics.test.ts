import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  parseMetricsSnapshot,
  readMetricsRecentEvents,
  readMetricsSnapshot,
} from "../../../src/platform/state/metrics.ts";

let stateDir: string;

beforeEach(() => {
  const root = mkdtempSync(join(tmpdir(), "rolebox-state-metrics-"));
  stateDir = join(root, "state");
  mkdirSync(stateDir, { recursive: true });
});

afterEach(() => {
  rmSync(join(stateDir, ".."), { recursive: true, force: true });
});

function writeJson(name: string, value: unknown): void {
  writeFileSync(join(stateDir, name), JSON.stringify(value), "utf-8");
}

describe("readMetricsSnapshot validation", () => {
  it("returns null when metrics.gauges or counters are null or arrays", () => {
    const cases: unknown[] = [
      { counters: {}, gauges: null, histograms: {} },
      { counters: {}, gauges: [], histograms: {} },
      { counters: null, gauges: {}, histograms: {} },
      { counters: [], gauges: {}, histograms: {} },
      { counters: {}, gauges: {}, histograms: null },
      [],
      null,
    ];
    for (const metrics of cases) {
      writeJson("metrics-a.json", { version: 1, metrics });
      expect(readMetricsSnapshot(stateDir)).toBeNull();
    }
  });

  it("drops gauge/counter entries without a finite numeric value", () => {
    writeJson("metrics-a.json", {
      version: 1,
      metrics: {
        counters: { good: { value: 2 }, bad: { value: "NaN" }, missing: {} },
        gauges: {
          concurrency_active: { value: "oops" },
          concurrency_limit: { value: 5 },
        },
        histograms: {},
      },
    });
    const snapshot = readMetricsSnapshot(stateDir);
    expect(snapshot).not.toBeNull();
    expect(snapshot!.counters).toEqual({ good: { value: 2 } });
    expect(snapshot!.gauges).toEqual({ concurrency_limit: { value: 5 } });
  });

  it("returns a valid snapshot and tolerates a missing histograms field", () => {
    writeJson("metrics-a.json", {
      version: 1,
      metrics: {
        counters: { c: { value: 1 } },
        gauges: { g: { value: 2, labels: { model: "m" } } },
      },
    });
    const snapshot = readMetricsSnapshot(stateDir);
    expect(snapshot).toEqual({
      counters: { c: { value: 1 } },
      gauges: { g: { value: 2, labels: { model: "m" } } },
      histograms: {},
    });
  });

  it("drops malformed histogram entries", () => {
    const parsed = parseMetricsSnapshot({
      counters: {},
      gauges: {},
      histograms: {
        good: { buckets: { "100": 1 }, sum: 100, count: 1 },
        badBuckets: { buckets: { "100": "x" }, sum: 100, count: 1 },
        badSum: { buckets: {}, sum: null, count: 0 },
      },
    });
    expect(parsed).not.toBeNull();
    expect(Object.keys(parsed!.histograms)).toEqual(["good"]);
  });
});

describe("readMetricsRecentEvents hardening", () => {
  function writeEvents(name: string, entries: unknown[]): void {
    const content = entries.map((entry) =>
      typeof entry === "string" ? entry : JSON.stringify(entry)).join("\n") + "\n";
    writeFileSync(join(stateDir, name), content, "utf-8");
  }

  it("returns [] for non-positive or invalid maxLines", () => {
    writeEvents("metrics-events-a.ndjson", [
      { ts: "2024-01-01T00:00:00.000Z", counters: {}, gauges: {} },
    ]);
    expect(readMetricsRecentEvents(stateDir, 0)).toEqual([]);
    expect(readMetricsRecentEvents(stateDir, -5)).toEqual([]);
    expect(readMetricsRecentEvents(stateDir, Number.NaN)).toEqual([]);
  });

  it("filters malformed lines before taking the tail window", () => {
    writeEvents("metrics-events-a.ndjson", [
      { ts: "2024-01-01T00:00:01.000Z", counters: { c: { value: 1 } }, gauges: {} },
      { ts: "2024-01-01T00:00:02.000Z", counters: { c: { value: 2 } }, gauges: {} },
      { ts: "2024-01-01T00:00:03.000Z", counters: { c: { value: 3 } }, gauges: {} },
      "not json",
      { ts: "not-a-date", counters: {}, gauges: {} },
      { ts: "2024-01-01T00:00:04.000Z", counters: null, gauges: {} },
    ]);
    const events = readMetricsRecentEvents(stateDir, 2);
    expect(events.map((event) => event.counters)).toEqual([
      { c: { value: 2 } },
      { c: { value: 3 } },
    ]);
  });

  it("validates counters/gauges entries and drops non-finite values", () => {
    writeEvents("metrics-events-a.ndjson", [
      {
        ts: "2024-01-01T00:00:01.000Z",
        counters: { good: { value: 4 }, bad: { value: "x" } },
        gauges: { g: { value: 1 } },
        histograms: { h: { buckets: { "10": 1 }, sum: 10, count: 1 } },
      },
    ]);
    const events = readMetricsRecentEvents(stateDir);
    expect(events).toHaveLength(1);
    expect(events[0].counters).toEqual({ good: { value: 4 } });
    expect(events[0].gauges).toEqual({ g: { value: 1 } });
    expect(events[0].histograms).toEqual({ h: { buckets: { "10": 1 }, sum: 10, count: 1 } });
  });

  it("merges multiple event files chronologically before slicing", () => {
    writeEvents("metrics-events-a.ndjson", [
      { ts: "2024-01-01T00:00:03.000Z", counters: { c: { value: 3 } }, gauges: {} },
    ]);
    writeEvents("metrics-events-b.ndjson", [
      { ts: "2024-01-01T00:00:01.000Z", counters: { c: { value: 1 } }, gauges: {} },
      { ts: "2024-01-01T00:00:02.000Z", counters: { c: { value: 2 } }, gauges: {} },
    ]);
    const events = readMetricsRecentEvents(stateDir, 2);
    expect(events.map((event) => event.counters)).toEqual([
      { c: { value: 2 } },
      { c: { value: 3 } },
    ]);
  });
});
