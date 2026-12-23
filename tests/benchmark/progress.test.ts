import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  PROGRESS_MAX_BYTES,
  PROGRESS_MAX_TURNS,
  PROGRESS_TOTAL_PREVIEW_CHARS,
  PROGRESS_TURN_PREVIEW_CHARS,
  ProgressWriter,
  benchmarkProgressEvidenceSchema,
  buildProgressSnapshot,
  effectiveStallTimeoutMs,
  formatProgressLine,
  isStalled,
  parseProgressSnapshot,
  progressEvidence,
  readProgressSnapshot,
  redactProgressSnapshot,
  summarizeProgressEvidence,
} from "../../src/benchmark/progress.ts";
import type { BenchmarkProgressEvent, BenchmarkProgressSnapshot } from "../../src/benchmark/types.ts";

const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });
async function tempDir(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "rolebox-progress-test-")); roots.push(directory); return directory;
}

const usage = {
  inputTokens: 10, outputTokens: 5, costUsd: null, source: "host" as const,
  coverage: { started: 2, accounted: 1, status: "partial" as const },
};

function draft(overrides: Partial<Parameters<typeof buildProgressSnapshot>[0]> = {}): Parameters<typeof buildProgressSnapshot>[0] {
  return {
    sequence: 1, phase: "drive", elapsedMs: 1234, heartbeatAt: 1_700_000_000_000,
    lastActivityAt: 1_699_999_999_000, turnStarted: 1, turnCompleted: 0, turnOutputs: [],
    currentTurn: { index: 0, output: "working" }, usage, ...overrides,
  };
}

describe("benchmark progress snapshots", () => {
  it("builds a bounded snapshot that round-trips through the strict parser", () => {
    const snapshot = buildProgressSnapshot(draft({
      activity: {
        graphs: { total: 2, active: 1 }, nodes: { total: 4, active: 3 }, loops: { total: 1, active: 0 },
        teams: { total: 1, active: 1 }, agents: { total: 3, active: 2 },
      },
      turnStarted: 2, turnCompleted: 1,
      turnOutputs: [{ index: 0, output: "first answer" }],
      currentTurn: { index: 1, output: "second answer" },
    }));
    expect(snapshot).toMatchObject({
      version: 1, sequence: 1, phase: "drive", elapsedMs: 1234, heartbeatAt: 1_700_000_000_000,
      lastActivityAt: 1_699_999_999_000,
      turns: { started: 2, completed: 1, truncated: false, outputs: [{ index: 0, output: "first answer", truncated: false }] },
      currentTurn: { index: 1, output: "second answer", truncated: false },
      usage,
      activity: { graphs: { total: 2, active: 1 } },
    });
    expect(parseProgressSnapshot(snapshot)).toEqual(snapshot);
  });

  it("clamps out-of-range counters and activity pairs instead of emitting invalid inventory", () => {
    const snapshot = buildProgressSnapshot(draft({
      turnStarted: 999, turnCompleted: 5,
      activity: {
        graphs: { total: 2, active: 9 }, nodes: { total: -1, active: -4 }, loops: { total: 50_000_000, active: 50_000_000 },
        teams: { total: 1.9, active: 0.2 }, agents: { total: 3, active: 2 },
      },
    }));
    expect(snapshot.turns.started).toBe(PROGRESS_MAX_TURNS);
    expect(snapshot.turns.completed).toBe(5);
    expect(snapshot.activity).toEqual({
      graphs: { total: 2, active: 2 }, nodes: { total: 0, active: 0 }, loops: { total: 1_000_000, active: 1_000_000 },
      teams: { total: 1, active: 0 }, agents: { total: 3, active: 2 },
    });
    expect(parseProgressSnapshot(snapshot)).toEqual(snapshot);
    const weird = buildProgressSnapshot(draft({ turnStarted: 1, turnCompleted: 10 }));
    expect(weird.turns).toMatchObject({ started: 1, completed: 1 });
  });

  it("bounds turn previews per turn, across turns, in count and in serialized bytes", () => {
    const many = buildProgressSnapshot(draft({
      turnStarted: 20, turnCompleted: 25,
      turnOutputs: Array.from({ length: 25 }, (_, index) => ({ index, output: `turn-${index}` })),
      currentTurn: undefined,
    }));
    expect(many.turns.outputs).toHaveLength(20);
    expect(many.turns.truncated).toBe(true);
    expect(many.currentTurn).toBeUndefined();

    const huge = buildProgressSnapshot(draft({
      turnStarted: 20, turnCompleted: 20,
      turnOutputs: Array.from({ length: 20 }, (_, index) => ({ index, output: "x".repeat(1_048_576) })),
      currentTurn: undefined,
    }));
    expect(Buffer.byteLength(JSON.stringify(huge), "utf8")).toBeLessThanOrEqual(PROGRESS_MAX_BYTES);
    expect(huge.turns.truncated).toBe(true);
    expect(parseProgressSnapshot(huge)).toEqual(huge);
    const totalChars = huge.turns.outputs.reduce((total, turn) => total + turn.output.length, 0);
    expect(totalChars).toBeLessThanOrEqual(PROGRESS_TOTAL_PREVIEW_CHARS);
    expect(huge.turns.outputs[0]!.output.length).toBeLessThanOrEqual(PROGRESS_TURN_PREVIEW_CHARS);

    const oneLong = buildProgressSnapshot(draft({
      turnStarted: 1, turnCompleted: 1,
      turnOutputs: [{ index: 0, output: "y".repeat(20_000) }],
      currentTurn: undefined,
    }));
    expect(oneLong.turns.outputs[0]!.output).toHaveLength(PROGRESS_TURN_PREVIEW_CHARS);
    expect(oneLong.turns.outputs[0]!.truncated).toBe(true);
    expect(oneLong.turns.truncated).toBe(true);
    expect(oneLong.currentTurn).toBeUndefined();

    // A current turn is only emitted while completed previews fit and index contiguously.
    const withCurrent = buildProgressSnapshot(draft({
      turnStarted: 2, turnCompleted: 1,
      turnOutputs: [{ index: 0, output: "done" }],
      currentTurn: { index: 1, output: "live" },
    }));
    expect(withCurrent.currentTurn).toEqual({ index: 1, output: "live", truncated: false });
    const gapped = buildProgressSnapshot(draft({
      turnStarted: 2, turnCompleted: 1,
      turnOutputs: [{ index: 0, output: "done" }],
      currentTurn: { index: 2, output: "wrong index" },
    }));
    expect(gapped.currentTurn).toBeUndefined();
    const nonContiguous = buildProgressSnapshot(draft({
      turnStarted: 2, turnCompleted: 1,
      turnOutputs: [{ index: 1, output: "starts at one" }],
      currentTurn: undefined,
    }));
    expect(nonContiguous.turns.outputs).toEqual([]);
    expect(nonContiguous.turns.truncated).toBe(true);
  });

  it("rejects malformed, out-of-bounds and unknown-key snapshots", () => {
    const valid = buildProgressSnapshot(draft());
    const active = buildProgressSnapshot(draft({
      activity: {
        graphs: { total: 2, active: 1 }, nodes: { total: 4, active: 3 }, loops: { total: 1, active: 0 },
        teams: { total: 1, active: 1 }, agents: { total: 3, active: 2 },
      },
    }));
    const withOutput = buildProgressSnapshot(draft({
      turnStarted: 1, turnCompleted: 1, turnOutputs: [{ index: 0, output: "done" }], currentTurn: undefined,
    }));
    const invalid: unknown[] = [
      null, [], "snapshot", {},
      { ...valid, version: 2 },
      { ...valid, sequence: 0 },
      { ...valid, sequence: 1.5 },
      { ...valid, phase: "running" },
      { ...valid, elapsedMs: -1 },
      { ...valid, elapsedMs: Number.POSITIVE_INFINITY },
      { ...valid, heartbeatAt: -1 },
      { ...valid, lastActivityAt: 9_000_000_000_000_000 },
      { ...valid, extra: true },
      { ...valid, turns: { ...valid.turns, extra: true } },
      { ...valid, turns: { ...valid.turns, started: 21 } },
      { ...valid, turns: { ...valid.turns, completed: 2 } },
      { ...valid, turns: { ...valid.turns, outputs: [{ index: 0, output: "x", truncated: false }] } },
      { ...withOutput, turns: { ...withOutput.turns, outputs: [{ index: 1, output: "x", truncated: false }] } },
      { ...withOutput, turns: { ...withOutput.turns, outputs: [{ index: 0, output: "x".repeat(PROGRESS_TURN_PREVIEW_CHARS + 1), truncated: false }] } },
      { ...withOutput, turns: { ...withOutput.turns, outputs: [{ index: 0, output: "x", truncated: false, extra: 1 }] } },
      { ...withOutput, turns: { ...withOutput.turns, outputs: [{ index: 0, output: "x", truncated: "no" }] } },
      { ...valid, currentTurn: { index: 1, output: "wrong index", truncated: false } },
      { ...withOutput, turns: { ...withOutput.turns, truncated: true }, currentTurn: { index: 1, output: "x", truncated: false } },
      { ...valid, usage: { inputTokens: 1 } },
      { ...valid, usage: { inputTokens: 1, outputTokens: 1, costUsd: null, source: "unavailable" } },
      { ...valid, usage: { ...usage, coverage: { started: 2, accounted: 1, status: "complete" } } },
      { ...valid, activity: { graphs: { total: 1, active: 1 } } },
      { ...active, activity: { ...active.activity!, graphs: { total: 1, active: 2 } } },
      { ...active, activity: { ...active.activity!, graphs: { total: 1_000_001, active: 0 } } },
      { ...active, activity: { ...active.activity!, graphs: { total: 1.5, active: 0 } } },
      { ...active, activity: { ...active.activity!, graphs: { total: 1, active: 0, extra: 1 } } },
    ];
    for (const value of invalid) {
      expect(parseProgressSnapshot(value), JSON.stringify(value)).toBeUndefined();
    }
    // Total preview char budget is enforced across turns and currentTurn.
    const tooLong = {
      ...withOutput,
      turns: {
        ...withOutput.turns,
        outputs: Array.from({ length: 4 }, (_, index) => ({
          index, output: "z".repeat(PROGRESS_TURN_PREVIEW_CHARS), truncated: false,
        })),
      },
    };
    expect(parseProgressSnapshot(tooLong)).toBeUndefined();
    expect(PROGRESS_TOTAL_PREVIEW_CHARS).toBeLessThan(4 * PROGRESS_TURN_PREVIEW_CHARS);
  });

  it("reads bounded snapshots and ignores missing, corrupt, oversize and symlink files", async () => {
    const directory = await tempDir();
    const path = join(directory, "progress.json");
    expect(await readProgressSnapshot(path)).toBeUndefined();
    const valid = buildProgressSnapshot(draft());
    await writeFile(path, JSON.stringify(valid));
    expect(await readProgressSnapshot(path)).toEqual(valid);
    await writeFile(path, "{corrupt");
    expect(await readProgressSnapshot(path)).toBeUndefined();
    await writeFile(path, "x".repeat(PROGRESS_MAX_BYTES + 1));
    expect(await readProgressSnapshot(path)).toBeUndefined();
    await writeFile(path, JSON.stringify({ ...valid, extra: true }));
    expect(await readProgressSnapshot(path)).toBeUndefined();
    if (process.platform !== "win32") {
      const target = join(directory, "target.json");
      await writeFile(target, JSON.stringify(valid));
      const link = join(directory, "link.json");
      await symlink(target, link);
      expect(await readProgressSnapshot(link)).toBeUndefined();
    }
  });

  it("redacts allowed environment value forms from turn previews only", () => {
    const secret = 'synthetic-"quoted"\\value';
    const escaped = JSON.stringify(secret).slice(1, -1);
    const snapshot = buildProgressSnapshot(draft({
      turnStarted: 2, turnCompleted: 1,
      turnOutputs: [{ index: 0, output: `raw ${secret} and escaped ${escaped}` }],
      currentTurn: { index: 1, output: `live ${secret}` },
    }));
    const redacted = redactProgressSnapshot(snapshot, [secret]);
    expect(redacted.turns.outputs[0]!.output).toBe("raw [redacted] and escaped [redacted]");
    expect(redacted.currentTurn?.output).toBe("live [redacted]");
    expect(JSON.stringify(redacted)).not.toContain(secret);
    expect(JSON.stringify(redacted)).not.toContain(escaped);
    expect(redacted.turns.outputs[0]!.truncated).toBe(snapshot.turns.outputs[0]!.truncated);
    expect(redactProgressSnapshot(snapshot, [])).toBe(snapshot);
  });
});

describe("benchmark progress stall and evidence", () => {
  it("computes the effective stall threshold from an explicit value or min(timeout, 60s)", () => {
    expect(effectiveStallTimeoutMs({ timeoutMs: 5_000 })).toBe(5_000);
    expect(effectiveStallTimeoutMs({ timeoutMs: 120_000 })).toBe(60_000);
    expect(effectiveStallTimeoutMs({ timeoutMs: 120_000, stallTimeoutMs: 90_000 })).toBe(90_000);
    expect(effectiveStallTimeoutMs({ run: { timeoutMs: 1_000, stallTimeoutMs: 2_500 } })).toBe(2_500);
    expect(effectiveStallTimeoutMs({ run: { timeoutMs: 3_000 } })).toBe(3_000);
  });

  it("observes heartbeat silence and activity silence with strict boundaries", () => {
    const snapshot = buildProgressSnapshot(draft({ lastActivityAt: 1_000 }));
    expect(isStalled({ now: 1_100, startedAt: 1_000, lastAcceptedAt: 0, stallTimeoutMs: 100 })).toBe(false);
    expect(isStalled({ now: 1_101, startedAt: 1_000, lastAcceptedAt: 0, stallTimeoutMs: 100 })).toBe(true);
    // A snapshot accepted exactly at the boundary is not stalled yet.
    expect(isStalled({ now: 1_100, startedAt: 0, lastAcceptedAt: 1_000, lastSnapshot: snapshot, stallTimeoutMs: 100 })).toBe(false);
    // Heartbeat is fresh (accepted now) but host activity is older than the threshold.
    expect(isStalled({ now: 5_000, startedAt: 0, lastAcceptedAt: 4_950, lastSnapshot: snapshot, stallTimeoutMs: 100 })).toBe(true);
    // Heartbeat silence wins even if the reported activity timestamp looks fresh.
    const futureActivity = buildProgressSnapshot(draft({ lastActivityAt: 9_999 }));
    expect(isStalled({ now: 5_000, startedAt: 0, lastAcceptedAt: 1_000, lastSnapshot: futureActivity, stallTimeoutMs: 100 })).toBe(true);
    // startedAt dominates even at epoch zero.
    expect(isStalled({ now: 201, startedAt: 200, lastAcceptedAt: 0, stallTimeoutMs: 100 })).toBe(false);
  });

  it("keeps progress evidence report-valid for every valid suite timeout threshold", () => {
    const snapshot = buildProgressSnapshot(draft({
      turnStarted: 1, turnCompleted: 0, turnOutputs: [], currentTurn: { index: 0, output: "live" },
    }));
    for (const timeoutMs of [100, 500, 800, 999, 1_000, 5_000, 60_000, 120_000]) {
      const threshold = effectiveStallTimeoutMs({ timeoutMs });
      const evidence = progressEvidence({ snapshots: 1, lastSnapshot: snapshot, stalled: false, stallTimeoutMs: threshold });
      expect(benchmarkProgressEvidenceSchema.safeParse(evidence).success, `timeoutMs ${timeoutMs} -> threshold ${threshold}`).toBe(true);
      // A worker that emits progress under a valid suite timeout must produce a
      // persisted record that the report schema can read back.
      const threshold2 = effectiveStallTimeoutMs({ run: { timeoutMs } });
      expect(threshold2).toBe(threshold);
    }
  });

  it("projects bounded evidence without output text and validates the evidence schema", () => {
    expect(progressEvidence({ snapshots: 0, stalled: false, stallTimeoutMs: 1_000 })).toBeUndefined();
    expect(progressEvidence({ snapshots: 0, stalled: true, stallTimeoutMs: 1_000 }))
      .toEqual({ snapshots: 0, stalled: true, stallTimeoutMs: 1_000 });
    const snapshot = buildProgressSnapshot(draft({
      activity: { graphs: { total: 2, active: 1 }, nodes: { total: 1, active: 0 }, loops: { total: 0, active: 0 }, teams: { total: 1, active: 0 }, agents: { total: 2, active: 1 } },
      currentTurn: { index: 0, output: "secret output body" },
    }));
    const evidence = summarizeProgressEvidence({ snapshots: 3, lastSnapshot: snapshot, stalled: true, stallTimeoutMs: 2_000 });
    expect(evidence).toEqual({
      snapshots: 3, stalled: true, stallTimeoutMs: 2_000,
      last: {
        phase: "drive", elapsedMs: 1234,
        heartbeatAt: "2023-11-14T22:13:20.000Z",
        lastActivityAt: "2023-11-14T22:13:19.000Z",
        turns: { started: 1, completed: 0 },
        activity: snapshot.activity,
        usage,
      },
    });
    expect(JSON.stringify(evidence)).not.toContain("secret output body");
    expect(benchmarkProgressEvidenceSchema.safeParse(evidence).success).toBe(true);
    const invalid: unknown[] = [
      { snapshots: 1, stalled: false, stallTimeoutMs: 1_000 },
      { snapshots: 0, stalled: false, stallTimeoutMs: 1_000, last: evidence!.last },
      { ...evidence!, stallTimeoutMs: 999 },
      { ...evidence!, stallTimeoutMs: 3_600_001 },
      { ...evidence!, snapshots: 1_000_001 },
      { ...evidence!, extra: true },
      { ...evidence!, last: { ...evidence!.last!, turns: { started: 0, completed: 1 } } },
      { ...evidence!, last: { ...evidence!.last!, heartbeatAt: "not-a-date" } },
      { ...evidence!, last: { ...evidence!.last!, activity: { ...evidence!.last!.activity!, graphs: { total: 1, active: 2 } } } },
      { ...evidence!, last: { ...evidence!.last!, usage: { source: "unavailable", inputTokens: 1 } } },
    ];
    for (const value of invalid) {
      expect(benchmarkProgressEvidenceSchema.safeParse(value).success, JSON.stringify(value)).toBe(false);
    }
  });

  it("formats bounded, prompt-free progress lines for every usage and stall state", () => {
    const event: BenchmarkProgressEvent = {
      trialId: "000003", candidateId: "case-fix", caseId: "sum-empty", repetition: 1,
      elapsedMs: 12_400, stalled: false,
      snapshot: buildProgressSnapshot(draft({
        phase: "drive", elapsedMs: 12_400, turnStarted: 2, turnCompleted: 1,
        usage: { inputTokens: 1_200, outputTokens: 300, costUsd: null, source: "host", coverage: { started: 1, accounted: 1, status: "complete" } },
        activity: {
          graphs: { total: 2, active: 1 }, nodes: { total: 2, active: 1 }, loops: { total: 1, active: 0 },
          teams: { total: 1, active: 0 }, agents: { total: 3, active: 2 },
        },
        currentTurn: { index: 0, output: "MODEL_OUTPUT_SECRET" },
      })),
    };
    const line = formatProgressLine(event, 60_000);
    expect(line).toBe("000003 case-fix sum-empty #2: drive 12.4s; turns 2/1; graphs 1/2 active; loops 0/1; teams 0/1; agents 2/3 active; usage in=1200 out=300");
    expect(line).not.toContain("MODEL_OUTPUT_SECRET");

    const partial = formatProgressLine({ ...event, snapshot: { ...event.snapshot!, usage, activity: undefined } }, 60_000);
    expect(partial).toBe("000003 case-fix sum-empty #2: drive 12.4s; turns 2/1; usage in=10 out=5 (partial)");
    const unknown = formatProgressLine({ ...event, snapshot: { ...event.snapshot!, usage: { inputTokens: null, outputTokens: null, costUsd: null, source: "unavailable" }, activity: undefined } }, 60_000);
    expect(unknown).toContain("usage unknown");
    const none = formatProgressLine({ ...event, snapshot: { ...event.snapshot!, usage: { inputTokens: null, outputTokens: null, costUsd: null, source: "unavailable", coverage: { started: 0, accounted: 0, status: "none" } }, activity: undefined } }, 60_000);
    expect(none).toContain("no model calls");
    const stalled = formatProgressLine({ ...event, stalled: true, snapshot: { ...event.snapshot!, activity: undefined } }, 60_000);
    expect(stalled).toContain("STALLED > 60000ms");
    const noHeartbeat = formatProgressLine({ ...event, snapshot: undefined, stalled: true, elapsedMs: 60_000 }, 60_000);
    expect(noHeartbeat).toBe("000003 case-fix sum-empty #2: no heartbeat 60.0s; STALLED > 60000ms");
    const singleTarget = formatProgressLine({ ...event, candidateId: undefined, snapshot: { ...event.snapshot!, activity: undefined } });
    expect(singleTarget.startsWith("000003 sum-empty #2:")).toBe(true);

    // Long ids stay bounded and never grow past the line cap.
    const long = formatProgressLine({
      ...event, trialId: "t".repeat(128), candidateId: "c".repeat(100), caseId: "k".repeat(128), snapshot: event.snapshot,
    }, 60_000);
    expect(long.length).toBeLessThanOrEqual(512);
  });
});

describe("benchmark progress writer", () => {
  it("writes atomically, coalesces cadence writes, flushes on stop and stops cleanly", async () => {
    const directory = await tempDir();
    const path = join(directory, "progress.json");
    const writer = new ProgressWriter(path, { intervalMs: 10 });
    let elapsed = 100;
    writer.setProvider(() => {
      elapsed += 10;
      return {
        phase: "drive", elapsedMs: elapsed, lastActivityAt: 1_000, turnStarted: 1, turnCompleted: 0,
        turnOutputs: [], usage,
      };
    });
    // A corrupt pre-existing file is replaced atomically, never parsed in place.
    await writeFile(path, "{corrupt");
    writer.requestWrite();
    const deadline = Date.now() + 10_000;
    let first: BenchmarkProgressSnapshot | undefined;
    while (first === undefined && Date.now() < deadline) {
      first = await readProgressSnapshot(path);
      if (first === undefined) await new Promise(resolve => setTimeout(resolve, 10));
    }
    expect(first).toBeDefined();
    expect(first!.sequence).toBe(1);
    writer.start();
    let latest = first!;
    while (latest.sequence < 2 && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 10));
      latest = await readProgressSnapshot(path) ?? latest;
    }
    expect(latest.sequence).toBeGreaterThanOrEqual(2);
    expect(latest.elapsedMs).toBeGreaterThan(first!.elapsedMs);
    await writer.stop();
    const final = await readProgressSnapshot(path);
    expect(final).toBeDefined();
    expect(final!.sequence).toBeGreaterThanOrEqual(latest.sequence);
    const writes = (await readdir(directory)).filter((name) => name.includes(".tmp"));
    expect(writes).toEqual([]);
    // After stop, no further snapshot is written.
    const frozen = await readFile(path, "utf8");
    writer.requestWrite();
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(await readFile(path, "utf8")).toBe(frozen);
  });

  it("stop() without a provider or start never throws and leaves no timer behind", async () => {
    const directory = await tempDir();
    const writer = new ProgressWriter(join(directory, "progress.json"), { intervalMs: 5 });
    await expect(writer.stop()).resolves.toBeUndefined();
    writer.start();
    await new Promise(resolve => setTimeout(resolve, 20));
    await expect(writer.stop()).resolves.toBeUndefined();
  });
});
