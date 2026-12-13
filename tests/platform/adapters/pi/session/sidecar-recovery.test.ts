/**
 * Pi sidecar recovery module tests: the extracted recovered-record factory and
 * event replay, plus the adapter's orphan recovery lifecycle (counts, logs,
 * skips, corrupt/bad events and pruning).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createRecoveredProcessRecord,
  replayRecoveredSessionEvents,
} from "../../../../../src/platform/adapters/pi/session/sidecar-recovery.ts";
import {
  getSidecarPath,
} from "../../../../../src/platform/adapters/pi/session/sidecar-persister.ts";
import { DEFAULT_AGENT_CONFIG } from "../../../../../src/platform/adapters/pi/session/process-session-types.ts";
import { PiProcessSessionAdapter } from "../../../../../src/platform/adapters/pi/session/process-session.ts";

let workspace: string;
let originalCwd: string;

beforeEach(() => {
  workspace = realpathSync(mkdtempSync(join(tmpdir(), "pi-sidecar-recovery-")));
  originalCwd = process.cwd();
  process.chdir(workspace);
});

afterEach(() => {
  vi.restoreAllMocks();
  process.chdir(originalCwd);
  rmSync(workspace, { recursive: true, force: true });
});

function sidecarDir(): string {
  return join(workspace, ".rolebox", "pi-sessions");
}

function writeSidecar(id: string, lines: readonly string[]): string {
  mkdirSync(sidecarDir(), { recursive: true });
  const path = join(sidecarDir(), `${id}.jsonl`);
  writeFileSync(path, lines.join("\n"), "utf-8");
  return path;
}

const EVENTS = [
  { type: "message_start", sessionID: "s", messageID: "m1", message: { role: "user", timestamp: 1000 } },
  { type: "message_end", sessionID: "s", messageID: "m1", message: { role: "user", content: "hello", stopReason: "stop" } },
  { type: "message_start", sessionID: "s", messageID: "m2", message: { role: "assistant", timestamp: 2000 } },
  { type: "message_update", sessionID: "s", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "Hi" } },
  {
    type: "message_end",
    sessionID: "s",
    messageID: "m2",
    message: { role: "assistant", content: [{ type: "text", text: "Hi" }], stopReason: "stop" },
  },
];

function sidecarEvents(events: readonly unknown[]): string[] {
  return events.map((event) => JSON.stringify(event));
}

describe("createRecoveredProcessRecord", () => {
  it("pins the record shape, key order and values", () => {
    const record = createRecoveredProcessRecord("session-1");
    expect(Object.keys(record)).toEqual([
      "id",
      "runId",
      "proc",
      "messages",
      "exitCode",
      "stderr",
      "agentConfig",
      "resolve",
      "reject",
      "idleEmitted",
      "lastActivityEmittedAt",
      "sidecarPath",
    ]);
    expect(record.id).toBe("session-1");
    expect(record.runId).toBe(0);
    expect(record.proc).toBeNull();
    expect(record.messages).toEqual([]);
    expect(record.exitCode).toBe(0);
    expect(record.stderr).toBe("");
    expect(record.agentConfig).toEqual(DEFAULT_AGENT_CONFIG);
    expect(record.agentConfig).not.toBe(DEFAULT_AGENT_CONFIG);
    expect(record.resolve).toBeNull();
    expect(record.reject).toBeNull();
    expect(record.idleEmitted).toBe(false);
    expect(record.lastActivityEmittedAt).toBe(0);
    expect(record.sidecarPath).toBe(getSidecarPath("session-1"));
    expect({ ...record }).not.toHaveProperty("exited");
    expect("exited" in record).toBe(false);
  });

  it("returns a fresh record/array/config each call and resolves the path at call time", () => {
    const first = createRecoveredProcessRecord("same");
    const second = createRecoveredProcessRecord("same");
    expect(first).not.toBe(second);
    expect(first.messages).not.toBe(second.messages);
    expect(first.agentConfig).not.toBe(second.agentConfig);
    expect(first.agentConfig.tools).not.toBe(second.agentConfig.tools);
    expect(first.agentConfig.tools).not.toBe(DEFAULT_AGENT_CONFIG.tools);
    first.messages.push({} as never);
    first.agentConfig.model = "mutated";
    first.agentConfig.tools.push("mutated-tool");
    expect(second.messages).toEqual([]);
    expect(second.agentConfig.model).toBe(DEFAULT_AGENT_CONFIG.model);
    expect(second.agentConfig.tools).toEqual([]);
    expect(DEFAULT_AGENT_CONFIG.model).not.toBe("mutated");
    expect(DEFAULT_AGENT_CONFIG.tools).toEqual([]);

    const firstPath = first.sidecarPath;
    const nextWorkspace = realpathSync(mkdtempSync(join(tmpdir(), "pi-sidecar-recovery-next-")));
    try {
      process.chdir(nextWorkspace);
      const moved = createRecoveredProcessRecord("same");
      expect(moved.sidecarPath).toBe(getSidecarPath("same"));
      expect(moved.sidecarPath).not.toBe(firstPath);
      expect(moved.sidecarPath!.startsWith(nextWorkspace)).toBe(true);
    } finally {
      process.chdir(workspace);
      rmSync(nextWorkspace, { recursive: true, force: true });
    }
  });
});

describe("replayRecoveredSessionEvents", () => {
  it("replays every event in order with the original references", () => {
    const record = createRecoveredProcessRecord("r");
    const events = [
      { type: "one" },
      { type: "two", nested: { value: 2 } },
      "raw",
      null,
      42,
    ];
    const seen: unknown[] = [];
    const errors: unknown[] = [];
    const before = JSON.stringify(events);
    const result = replayRecoveredSessionEvents(record, events, {
      handleEvent: (event, target) => {
        seen.push(event);
        expect(target).toBe(record);
        if (seen.length === 1) target.messages.push({ marker: "first" } as never);
      },
      onEventError: (error, event) => errors.push([error, event]),
    });
    expect(result).toBeUndefined();
    expect(seen).toEqual(events);
    seen.forEach((event, index) => expect(event).toBe(events[index]));
    expect(errors).toEqual([]);
    expect(record.messages).toEqual([{ marker: "first" }]);
    expect(JSON.stringify(events)).toBe(before);
    expect(Object.keys(record)).toHaveLength(12);

    // Empty event list is a no-op branch of the same replay contract.
    const handle = vi.fn();
    const onError = vi.fn();
    replayRecoveredSessionEvents(createRecoveredProcessRecord("empty"), [], {
      handleEvent: handle,
      onEventError: onError,
    });
    expect(handle).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
  });

  it("continues after a handler throw and reports the original error and event", () => {
    const record = createRecoveredProcessRecord("r");
    const first = { type: "first" };
    const second = { type: "second" };
    const third = { type: "third" };
    const failure = new Error("handler failed");
    const handled: string[] = [];
    const reported: Array<[unknown, unknown]> = [];
    replayRecoveredSessionEvents(record, [first, second, third], {
      handleEvent: (event) => {
        const type = (event as { type: string }).type;
        handled.push(type);
        if (event === second) throw failure;
      },
      onEventError: (error, event) => reported.push([error, event]),
    });
    expect(handled).toEqual(["first", "second", "third"]);
    expect(reported).toHaveLength(1);
    expect(reported[0]![0]).toBe(failure);
    expect(reported[0]![1]).toBe(second);
  });

  it("propagates an onEventError throw and stops replaying further events", () => {
    const record = createRecoveredProcessRecord("r");
    const handled: string[] = [];
    const replacement = new Error("reporter failed");
    const events = [{ type: "a" }, { type: "b" }, { type: "c" }];
    expect(() => replayRecoveredSessionEvents(record, events, {
      handleEvent: (event) => {
        handled.push((event as { type: string }).type);
        if ((event as { type: string }).type === "b") throw new Error("handler");
      },
      onEventError: () => { throw replacement; },
    })).toThrow(replacement);
    expect(handled).toEqual(["a", "b"]);
  });

});

describe("PiProcessSessionAdapter orphan recovery", () => {
  function adapterWithLog(maxRetainedProcessRecords?: number): {
    adapter: PiProcessSessionAdapter;
    debug: ReturnType<typeof vi.fn>;
    warn: ReturnType<typeof vi.fn>;
    processes: Map<string, unknown>;
  } {
    const adapter = new PiProcessSessionAdapter(
      undefined,
      undefined,
      maxRetainedProcessRecords === undefined ? undefined : { maxRetainedProcessRecords },
    );
    const debug = vi.fn();
    const warn = vi.fn();
    (adapter as unknown as { log: unknown }).log = { debug, warn, error: vi.fn() };
    return {
      adapter,
      debug,
      warn,
      processes: (adapter as unknown as { processes: Map<string, unknown> }).processes,
    };
  }

  it("recovers an orphan record with fields, messages, idle status and debug log", async () => {
    writeSidecar("orphan-ok", sidecarEvents(EVENTS));
    const { adapter, debug, warn, processes } = adapterWithLog();
    expect(await adapter.recoverOrphanedSessions()).toBe(1);
    expect(processes.has("orphan-ok")).toBe(true);
    const record = processes.get("orphan-ok") as ReturnType<typeof createRecoveredProcessRecord>;
    expect(record.proc).toBeNull();
    expect(record.exitCode).toBe(0);
    expect(record.exited).toBeUndefined();
    expect(record.resolve).toBeNull();
    expect(record.reject).toBeNull();
    expect(record.idleEmitted).toBe(false);
    expect(record.lastActivityEmittedAt).toBe(0);
    expect(record.stderr).toBe("");
    expect(record.agentConfig).toEqual(DEFAULT_AGENT_CONFIG);
    expect(record.sidecarPath).toBe(getSidecarPath("orphan-ok"));
    expect(record.messages).toHaveLength(2);
    expect(record.messages[0]!.info.role).toBe("user");
    expect(record.messages[1]!.info.role).toBe("assistant");
    expect(await adapter.status("orphan-ok")).toEqual({ type: "idle" });
    expect(await adapter.messages("orphan-ok")).toHaveLength(2);
    expect(warn).not.toHaveBeenCalled();
    expect(debug).toHaveBeenCalledTimes(1);
    expect(debug).toHaveBeenCalledWith("Recovered orphaned Pi session", {
      id: "orphan-ok",
      messageCount: 2,
    });
  });

  it("skips an id already present in the process map without overwriting it", async () => {
    writeSidecar("already", sidecarEvents(EVENTS));
    const { adapter, debug, processes } = adapterWithLog();
    const sentinel = { id: "already", messages: ["sentinel"] };
    processes.set("already", sentinel);
    expect(await adapter.recoverOrphanedSessions()).toBe(0);
    expect(processes.get("already")).toBe(sentinel);
    expect(processes.size).toBe(1);
    expect(debug).not.toHaveBeenCalled();
  });

  it("skips empty and fully corrupt sidecars but recovers a partially corrupt one", async () => {
    writeSidecar("empty", []);
    writeSidecar("corrupt", ["not json", "still not json"]);
    writeSidecar("mixed", ["not json", ...sidecarEvents(EVENTS), "{broken"]);
    const { adapter, processes } = adapterWithLog();
    const count = await adapter.recoverOrphanedSessions();
    expect(count).toBe(1);
    expect(processes.has("empty")).toBe(false);
    expect(processes.has("corrupt")).toBe(false);
    expect(processes.has("mixed")).toBe(true);
    expect((processes.get("mixed") as ReturnType<typeof createRecoveredProcessRecord>).messages)
      .toHaveLength(2);
  });

  it("tolerates a throwing per-event handler, logs it and still recovers the record", async () => {
    const events = [
      EVENTS[0],
      { type: "explode" },
      ...EVENTS.slice(1),
    ];
    writeSidecar("bad-event", sidecarEvents(events));
    const { adapter, debug, processes } = adapterWithLog();
    const original = (PiProcessSessionAdapter.prototype as unknown as {
      _replayTranscriptEvent: (event: unknown, record: unknown) => void;
    })._replayTranscriptEvent;
    const spy = vi.spyOn(
      PiProcessSessionAdapter.prototype as unknown as {
        _replayTranscriptEvent(event: unknown, record: unknown): void;
      },
      "_replayTranscriptEvent",
    ).mockImplementation(function (event: unknown, record: unknown) {
      if ((event as { type?: string }).type === "explode") throw new Error("event exploded");
      return original.call(PiProcessSessionAdapter.prototype, event, record);
    });
    try {
      expect(await adapter.recoverOrphanedSessions()).toBe(1);
      expect(spy).toHaveBeenCalledTimes(events.length);
    } finally {
      spy.mockRestore();
    }
    const record = processes.get("bad-event") as ReturnType<typeof createRecoveredProcessRecord>;
    expect(record.messages).toHaveLength(2);
    expect(debug).toHaveBeenCalledTimes(2);
    expect(debug.mock.calls).toEqual([
      ["Recovery — failed to replay event for session", { id: "bad-event" }],
      ["Recovered orphaned Pi session", { id: "bad-event", messageCount: 2 }],
    ]);
  });

  it("counts multiple recovered sessions and logs once per session", async () => {
    writeSidecar("one", sidecarEvents(EVENTS));
    writeSidecar("two", sidecarEvents(EVENTS.slice(0, 2)));
    const { adapter, debug, processes } = adapterWithLog();
    expect(await adapter.recoverOrphanedSessions()).toBe(2);
    expect([...processes.keys()].sort()).toEqual(["one", "two"]);
    expect(debug).toHaveBeenCalledTimes(2);
    const logged = debug.mock.calls.map((call) => call[1] as { id: string; messageCount: number });
    expect(logged.map((entry) => entry.id).sort()).toEqual(["one", "two"]);
    expect(logged.find((entry) => entry.id === "one")?.messageCount).toBe(2);
    expect(logged.find((entry) => entry.id === "two")?.messageCount).toBe(1);
  });

  it("prunes older completed records after inserting the recovered one", async () => {
    writeSidecar("new-session", sidecarEvents(EVENTS));
    const { adapter, processes } = adapterWithLog(1);
    const old = createRecoveredProcessRecord("old-session");
    processes.set("old-session", old);
    expect(await adapter.recoverOrphanedSessions()).toBe(1);
    expect(processes.size).toBe(1);
    expect(processes.has("new-session")).toBe(true);
    expect(processes.has("old-session")).toBe(false);
  });

  it("leaves no stray files and matches the persisted sidecar", async () => {
    const path = writeSidecar("persisted", sidecarEvents(EVENTS));
    const { adapter } = adapterWithLog();
    await adapter.recoverOrphanedSessions();
    expect(readFileSync(path, "utf-8")).toBe(sidecarEvents(EVENTS).join("\n"));
    expect(getSidecarPath("persisted")).toBe(path);
  });
});
