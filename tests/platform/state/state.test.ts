import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  readNotificationState,
  readRecoveryMetrics,
} from "../../../src/platform/state/state.ts";

let root: string;
let stateDir: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "rolebox-state-state-"));
  stateDir = join(root, "state");
  mkdirSync(stateDir, { recursive: true });
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function writeJson(name: string, value: unknown): void {
  writeFileSync(join(stateDir, name), JSON.stringify(value), "utf-8");
}

describe("readNotificationState validation", () => {
  it("rejects array/non-record documents instead of synthesizing defaults", () => {
    writeJson("notifications-a.json", []);
    expect(readNotificationState(stateDir)).toBeNull();
    writeJson("notifications-a.json", "just a string");
    expect(readNotificationState(stateDir)).toBeNull();
  });

  it("ignores malformed throttle and quietHours shapes", () => {
    writeJson("notifications-a.json", {
      enabled: true,
      quietHours: [],
      throttle: { windowMs: "5000", maxPerWindow: 5 },
      recentEvents: [{ ts: "2024-01-01T00:00:00Z", type: "ok" }, null, ["x"]],
    });
    expect(readNotificationState(stateDir)).toEqual({
      enabled: true,
      quietHoursActive: false,
      recentEvents: [{ ts: "2024-01-01T00:00:00Z", type: "ok" }],
      throttleStats: undefined,
    });
  });
});

describe("readRecoveryMetrics validation", () => {
  const counters = {
    totalAttempts: 4,
    successfulRecoveries: 3,
    abortedChains: 1,
    exhaustedChains: 1,
  };

  it("returns fully validated recovery metrics with breakdown maps", () => {
    writeJson("metrics-a.json", {
      version: 1,
      recovery: {
        ...counters,
        byCategory: { session_error: { attempts: 2, successes: 1 } },
        byStrategy: { retry: { attempts: 2, successes: 2 } },
        errorTypeFrequency: { ContextLengthExceeded: 3 },
      },
    });
    expect(readRecoveryMetrics(stateDir)).toEqual({
      ...counters,
      byCategory: { session_error: { attempts: 2, successes: 1 } },
      byStrategy: { retry: { attempts: 2, successes: 2 } },
      errorTypeFrequency: { ContextLengthExceeded: 3 },
    });
  });

  it("returns null when required breakdown maps are missing or wrong-shaped", () => {
    for (const recovery of [
      counters,
      { ...counters, byCategory: {}, byStrategy: {} },
      { ...counters, byCategory: null, byStrategy: {}, errorTypeFrequency: {} },
      { ...counters, byCategory: [], byStrategy: {}, errorTypeFrequency: {} },
      { ...counters, byCategory: {}, byStrategy: {}, errorTypeFrequency: [] },
    ]) {
      writeJson("metrics-a.json", { version: 1, recovery });
      expect(readRecoveryMetrics(stateDir)).toBeNull();
    }
  });

  it("drops malformed breakdown rows instead of leaking non-numbers", () => {
    writeJson("metrics-a.json", {
      version: 1,
      recovery: {
        ...counters,
        byCategory: {
          good: { attempts: 1, successes: 1 },
          nullRow: null,
          partial: { attempts: 1 },
          badSuccesses: { attempts: 1, successes: "1" },
        },
        byStrategy: { retry: { attempts: 1, successes: 0 }, broken: "nope" },
        errorTypeFrequency: { JSONParseError: 2, bad: "many" },
      },
    });
    expect(readRecoveryMetrics(stateDir)).toEqual({
      ...counters,
      byCategory: { good: { attempts: 1, successes: 1 } },
      byStrategy: { retry: { attempts: 1, successes: 0 } },
      errorTypeFrequency: { JSONParseError: 2 },
    });
  });

  it("returns null when recovery is malformed or counters are non-finite", () => {
    writeJson("metrics-a.json", { version: 1, recovery: "just a string" });
    expect(readRecoveryMetrics(stateDir)).toBeNull();
    writeJson("metrics-a.json", {
      version: 1,
      recovery: {
        ...counters,
        totalAttempts: "4",
        byCategory: {},
        byStrategy: {},
        errorTypeFrequency: {},
      },
    });
    expect(readRecoveryMetrics(stateDir)).toBeNull();
  });
});
