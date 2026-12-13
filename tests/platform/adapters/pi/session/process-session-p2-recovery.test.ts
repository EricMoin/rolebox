/**
 * PI-P2-6/7: pure transcript replay for messages()/orphan recovery with
 * concurrent deduplication and no runtime side effects; shared stopReason
 * classification between live and recovered graph observations.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PiProcessSessionAdapter } from "../../../../../src/platform/adapters/pi/session/process-session.ts";
import { getSidecarPath } from "../../../../../src/platform/adapters/pi/session/sidecar-persister.ts";
import { classifyPiGraphStopReason } from "../../../../../src/platform/adapters/pi/execution/graph-observation.ts";

let workspace: string;
let originalCwd: string;

beforeEach(() => {
  workspace = realpathSync(mkdtempSync(join(tmpdir(), "pi-p2-recovery-")));
  originalCwd = process.cwd();
  process.chdir(workspace);
});

afterEach(() => {
  process.chdir(originalCwd);
  rmSync(workspace, { recursive: true, force: true });
});

const TRANSCRIPT = [
  {
    type: "message_start",
    messageID: "m1",
    message: { role: "user", timestamp: 1000 },
  },
  {
    type: "message_end",
    messageID: "m1",
    message: { role: "user", content: "hello", stopReason: "stop" },
  },
  {
    type: "message_start",
    messageID: "m2",
    message: { role: "assistant", timestamp: 2000 },
  },
  {
    type: "message_end",
    messageID: "m2",
    message: { role: "assistant", content: [{ type: "text", text: "answer" }], stopReason: "stop" },
  },
];

function writeSidecar(id: string, entries: readonly unknown[]): void {
  mkdirSync(join(workspace, ".rolebox", "pi-sessions"), { recursive: true });
  writeFileSync(
    getSidecarPath(id),
    entries.map((entry) => (typeof entry === "string" ? entry : JSON.stringify(entry))).join("\n") + "\n",
    "utf8",
  );
}

async function createRecord(
  adapter: PiProcessSessionAdapter,
): Promise<{ id: string; record: Record<string, unknown> }> {
  const info = await adapter.create({ directory: workspace });
  if (!info) throw new Error("create failed");
  const record = (adapter as unknown as { processes: Map<string, Record<string, unknown>> })
    .processes.get(info.id)!;
  return { id: info.id, record };
}

function bridgeRecorder(): {
  events: Array<{ type: string; rawType?: string }>;
  bridge: { emit: (event: { type: string; rawType?: string }) => Promise<void> };
} {
  const events: Array<{ type: string; rawType?: string }> = [];
  return {
    events,
    bridge: {
      emit: async (event) => {
        events.push(event);
      },
    },
  };
}

describe("PiProcessSessionAdapter sidecar replay (PI-P2-6)", () => {
  it("deduplicates concurrent messages() replay and never duplicates the transcript", async () => {
    const adapter = new PiProcessSessionAdapter();
    const { id, record } = await createRecord(adapter);
    writeSidecar(id, TRANSCRIPT);
    record.sidecarPath = getSidecarPath(id);

    const [a, b, c] = await Promise.all([
      adapter.messages(id),
      adapter.messages(id),
      adapter.messages(id),
    ]);
    expect(a).toHaveLength(2);
    expect(b).toHaveLength(2);
    expect(c).toHaveLength(2);
    expect((record.messages as unknown[]).length).toBe(2);
  });

  it("skips malformed sidecar events and triggers no runtime side effects", async () => {
    const adapter = new PiProcessSessionAdapter();
    const { id, record } = await createRecord(adapter);
    const { events, bridge } = bridgeRecorder();
    adapter.setEventBridge(bridge as never);
    writeSidecar(id, [
      "null",
      JSON.stringify({ type: "" }),
      ...TRANSCRIPT,
      { type: "turn_end", sessionID: id, turnIndex: 0 },
    ]);
    record.sidecarPath = getSidecarPath(id);

    const messages = await adapter.messages(id);
    expect(messages).toHaveLength(2);
    expect(record.messages).toHaveLength(2);
    expect(events).toEqual([]);
    expect(record.idleEmitted).toBe(false);
    expect(record.exitCode).toBeNull();
  });

  it("does not replay a sidecar into a live record whose stdout may still be arriving", async () => {
    const adapter = new PiProcessSessionAdapter();
    const { id, record } = await createRecord(adapter);
    writeSidecar(id, TRANSCRIPT);
    record.sidecarPath = getSidecarPath(id);
    record.proc = {};
    record.exitCode = null;

    expect(await adapter.messages(id)).toEqual([]);
    expect(record.messages).toEqual([]);
  });

  it("does not replay a sidecar during the spawn-preparation window of a new run", async () => {
    const adapter = new PiProcessSessionAdapter();
    const { id, record } = await createRecord(adapter);
    writeSidecar(id, TRANSCRIPT);
    record.sidecarPath = getSidecarPath(id);
    record.proc = null;
    record.runId = 1;
    record.exitCode = null;
    record.exited = false;

    expect(await adapter.messages(id)).toEqual([]);
    expect(record.messages).toEqual([]);
  });

  it("deduplicates concurrent recoverOrphanedSessions calls for the same sidecar", async () => {
    const adapter = new PiProcessSessionAdapter();
    writeSidecar("orphan-race", TRANSCRIPT);
    const counts = await Promise.all([
      adapter.recoverOrphanedSessions(),
      adapter.recoverOrphanedSessions(),
    ]);
    expect(counts.reduce((total, count) => total + count, 0)).toBe(1);
    const record = (adapter as unknown as {
      processes: Map<string, { messages: unknown[] }>;
    }).processes.get("orphan-race")!;
    expect(record.messages).toHaveLength(2);
  });

  it("recoverOrphanedSessions replays transcripts without emitting completion/activity events", async () => {
    const adapter = new PiProcessSessionAdapter();
    const { events, bridge } = bridgeRecorder();
    adapter.setEventBridge(bridge as never);
    writeSidecar("orphan-pure", [
      ...TRANSCRIPT,
      { type: "turn_end", sessionID: "orphan-pure", turnIndex: 0 },
      { type: "agent_end", sessionID: "orphan-pure" },
    ]);

    expect(await adapter.recoverOrphanedSessions()).toBe(1);
    const record = (adapter as unknown as {
      processes: Map<string, {
        messages: unknown[];
        idleEmitted: boolean;
        exitCode: number | null;
        lastActivityEmittedAt: number;
      }>;
    }).processes.get("orphan-pure")!;
    expect(record.messages).toHaveLength(2);
    expect(events).toEqual([]);
    expect(record.idleEmitted).toBe(false);
    expect(record.exitCode).toBe(0);
    expect(record.lastActivityEmittedAt).toBe(0);
  });
});

describe("observeGraphWorker stopReason classification (PI-P2-7)", () => {
  it("classifies a length-truncated live worker as failed like recovered observation", async () => {
    const adapter = new PiProcessSessionAdapter();
    const { id, record } = await createRecord(adapter);
    record.proc = {};
    record.messages = [
      {
        info: { id: "m1", sessionID: id, role: "assistant", finish: "length", time: { created: 1 } },
        parts: [{ id: "p1", sessionID: id, messageID: "m1", type: "text", text: "truncated" }],
      },
    ];

    const live = adapter.observeGraphWorker(id);
    const recovered = classifyPiGraphStopReason("length");
    expect(live.kind).toBe("failed");
    expect(live).toEqual(recovered);
  });

  it("still reports a normal final live answer as completed", async () => {
    const adapter = new PiProcessSessionAdapter();
    const { id, record } = await createRecord(adapter);
    record.proc = {};
    record.messages = [
      {
        info: { id: "m1", sessionID: id, role: "assistant", finish: "stop", time: { created: 1 } },
        parts: [{ id: "p1", sessionID: id, messageID: "m1", type: "text", text: "done" }],
      },
    ];
    expect(adapter.observeGraphWorker(id)).toEqual({ kind: "completed" });
  });
});
