/**
 * PI-P2-1/2/3/4/5/8 regressions for the Pi child-process session adapter.
 *
 * Uses a deterministic fake ChildProcess so tests control exit/close ordering,
 * partial UTF-8 chunks, signal handling, timeouts and spawn argv.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getSidecarPath } from "../../../../../src/platform/adapters/pi/session/sidecar-persister.ts";
import { createTempWorkspaces } from "../../../../helpers/temp-workspace.ts";
import { drainSidecarPersistence } from "../helpers/sidecar-persistence-tracker.ts";

interface FakeChildProcess extends EventEmitter {
  stdin: { end(): void };
  stdout: EventEmitter;
  stderr: EventEmitter;
  killed: boolean;
  exitCode: number | null;
  signalCode: NodeJS.Signals | null;
  signals: string[];
  kill(signal?: string): boolean;
}

interface SpawnedChild {
  readonly argv: string[];
  readonly proc: FakeChildProcess;
}

const spawned = vi.hoisted(() => [] as unknown[]);
const spawnWatchers = vi.hoisted(() => new Set<() => void>());
const nativeSetTimeout = globalThis.setTimeout;
const nativeClearTimeout = globalThis.clearTimeout;

vi.mock("../../../../../src/platform/adapters/pi/session/sidecar-persister.ts", async (importOriginal) => {
  const actual = await importOriginal<
    typeof import("../../../../../src/platform/adapters/pi/session/sidecar-persister.ts")
  >();
  const { trackSidecarPersistence } = await import("../helpers/sidecar-persistence-tracker.ts");
  return trackSidecarPersistence(actual);
});

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  const { EventEmitter: FakeEmitter } = await import("node:events");
  return {
    ...actual,
    spawn: (command: string, args: string[]) => {
      const proc = new FakeEmitter() as unknown as FakeChildProcess;
      proc.stdin = { end: () => {} };
      proc.stdout = new FakeEmitter();
      proc.stderr = new FakeEmitter();
      proc.killed = false;
      proc.exitCode = null;
      proc.signalCode = null;
      proc.signals = [];
      proc.kill = (signal?: string) => {
        if (signal) proc.signals.push(signal);
        proc.killed = true;
        return true;
      };
      spawned.push({ argv: [command, ...args], proc } satisfies SpawnedChild);
      for (const notify of [...spawnWatchers]) notify();
      return proc;
    },
  };
});

const { PiProcessSessionAdapter } = await import(
  "../../../../../src/platform/adapters/pi/session/process-session.ts"
);

function spawnedAt(index: number): SpawnedChild {
  const entry = spawned[index] as SpawnedChild | undefined;
  if (!entry) throw new Error(`expected fake child #${index + 1} to be spawned`);
  return entry;
}

function emitJson(proc: FakeChildProcess, event: Record<string, unknown>): void {
  proc.stdout.emit("data", Buffer.from(JSON.stringify(event) + "\n", "utf8"));
}

function emitAssistantMessage(
  proc: FakeChildProcess,
  messageID: string,
  text: string,
  stopReason = "stop",
): void {
  emitJson(proc, {
    type: "message_start",
    messageID,
    message: { role: "assistant", timestamp: 1000 },
  });
  emitJson(proc, {
    type: "message_end",
    messageID,
    message: { role: "assistant", content: [{ type: "text", text }], stopReason },
  });
}

function finishProc(
  proc: FakeChildProcess,
  code: number | null,
  signal: NodeJS.Signals | null = null,
): void {
  proc.exitCode = code;
  proc.signalCode = signal;
  proc.emit("exit", code, signal);
  proc.emit("close", code, signal);
}

function waitForSpawned(count: number): Promise<void> {
  if (spawned.length >= count) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cleanup = (): void => {
      spawnWatchers.delete(check);
      if (timer !== undefined) nativeClearTimeout(timer);
    };
    const check = (): void => {
      if (spawned.length >= count) {
        cleanup();
        resolve();
      }
    };
    spawnWatchers.add(check);
    // Use the native timer so this guard also works inside fake-timer tests.
    timer = nativeSetTimeout(() => {
      cleanup();
      reject(new Error(`timed out waiting for spawn #${count}`));
    }, 3000);
  });
}

async function waitForCondition(
  predicate: () => boolean,
  label: string,
  timeoutMs = 3000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (predicate()) return;
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

const workspaces = createTempWorkspaces();
let workspace: string;
let originalCwd: string;
let originalBin: string | undefined;

beforeEach(() => {
  spawned.length = 0;
  spawnWatchers.clear();
  const created = realpathSync(mkdtempSync(join(tmpdir(), "pi-p2-lifecycle-")));
  workspaces.adopt(created);
  workspace = created;
  originalCwd = process.cwd();
  originalBin = process.env.PI_BIN_PATH;
  process.chdir(workspace);
  process.env.PI_BIN_PATH = join(workspace, "fake-pi-binary");
});

afterEach(async () => {
  vi.useRealTimers();
  try {
    await drainSidecarPersistence();
  } finally {
    process.chdir(originalCwd);
    if (originalBin === undefined) delete process.env.PI_BIN_PATH;
    else process.env.PI_BIN_PATH = originalBin;
    await workspaces.disposeAll();
  }
});

describe("PiProcessSessionAdapter P2 lifecycle", () => {
  it("P2-2 waits for close so tail stdout is parsed and resolved at exit", async () => {
    const adapter = new PiProcessSessionAdapter();
    const info = await adapter.create({ directory: workspace });
    const id = info!.id;
    const run = adapter.promptSync(id, { parts: [{ type: "text", text: "tail" }] });
    await waitForSpawned(1);
    const proc = spawnedAt(0).proc;

    proc.exitCode = 0;
    proc.emit("exit", 0, null);

    let settled = false;
    void run.then(() => {
      settled = true;
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(settled).toBe(false);

    emitAssistantMessage(proc, "tail-msg", "TAIL OUTPUT");
    proc.emit("close", 0, null);

    const result = await run;
    expect(result?.parts[0]?.text).toBe("TAIL OUTPUT");
    const record = (adapter as unknown as { processes: Map<string, { exited?: boolean }> }).processes.get(id)!;
    expect(record.exited).toBe(true);
  });

  it("P2-2 rejects a failed/signalled exit instead of resolving success and emits session.error", async () => {
    const events: Array<{ type: string; rawType?: string; properties?: Record<string, unknown> }> = [];
    const adapter = new PiProcessSessionAdapter();
    adapter.setEventBridge({
      emit: (event: { type: string; rawType?: string; properties?: Record<string, unknown> }) => {
        events.push(event);
        return Promise.resolve();
      },
    } as never);

    const failedInfo = await adapter.create({ directory: workspace });
    const failedRun = adapter.promptSync(failedInfo!.id, { parts: [{ type: "text", text: "fail" }] });
    await waitForSpawned(1);
    const failedProc = spawnedAt(0).proc;
    emitAssistantMessage(failedProc, "failed-msg", "PARTIAL");
    procClose(failedProc, 7, null);

    expect(await failedRun).toBeNull();
    const failedRecord = (adapter as unknown as {
      processes: Map<string, { exitCode: number | null; exited?: boolean; stderr: string }>;
    }).processes.get(failedInfo!.id)!;
    expect(failedRecord.exited).toBe(true);
    expect(failedRecord.exitCode).toBe(7);
    expect(failedRecord.stderr).toContain("exited with code 7");
    expect(
      events.some((event) => event.type === "session.error" && event.rawType === "process.exit"),
    ).toBe(true);
    expect(
      events.some((event) => event.type === "session.idle" && event.rawType === "process.exit"),
    ).toBe(false);

    const signalInfo = await adapter.create({ directory: workspace });
    const signalRun = adapter.promptSync(signalInfo!.id, { parts: [{ type: "text", text: "signal" }] });
    await waitForSpawned(2);
    const signalProc = spawnedAt(1).proc;
    procClose(signalProc, null, "SIGTERM");

    expect(await signalRun).toBeNull();
    const signalRecord = (adapter as unknown as {
      processes: Map<string, { stderr: string }>;
    }).processes.get(signalInfo!.id)!;
    expect(signalRecord.stderr).toContain("signal SIGTERM");
  });

  it("P2-1 abort uses real liveness and escalates SIGKILL even after killed=true", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const adapter = new PiProcessSessionAdapter(undefined, undefined, { sigkillGraceMs: 10 });
    const info = await adapter.create({ directory: workspace });
    const id = info!.id;
    expect(await adapter.prompt(id, { parts: [{ type: "text", text: "abort" }] })).toEqual({ id });
    await waitForSpawned(1);
    const proc = spawnedAt(0).proc;
    // Simulate a prior SIGTERM (e.g. from turn_end/timeout): Node marks killed
    // immediately even though the process is still alive.
    proc.killed = true;

    expect(await adapter.abort(id)).toBe(true);
    expect(proc.signals).toEqual(["SIGTERM"]);
    await vi.advanceTimersByTimeAsync(9);
    expect(proc.signals).toEqual(["SIGTERM"]);
    await vi.advanceTimersByTimeAsync(1);
    expect(proc.signals).toEqual(["SIGTERM", "SIGKILL"]);

    finishProc(proc, null, "SIGKILL");
    const record = (adapter as unknown as { processes: Map<string, { exited?: boolean }> })
      .processes.get(id)!;
    expect(record.exited).toBe(true);
    expect(await adapter.abort(id)).toBe(false);
  });

  it("P2-1 promptSync abort signal rejects the turn and escalates SIGKILL", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const adapter = new PiProcessSessionAdapter(undefined, undefined, { sigkillGraceMs: 10 });
    const info = await adapter.create({ directory: workspace });
    const id = info!.id;
    const controller = new AbortController();
    const run = adapter.promptSync(id, {
      parts: [{ type: "text", text: "cancelled" }],
      signal: controller.signal,
    });
    await waitForSpawned(1);
    const proc = spawnedAt(0).proc;
    // Let promptSync settle into awaiting the child completion before aborting,
    // so the abort is delivered exactly once through its signal listener.
    await new Promise<void>((resolve) => setImmediate(resolve));

    controller.abort();
    expect(proc.signals).toEqual(["SIGTERM"]);
    await vi.advanceTimersByTimeAsync(9);
    expect(proc.signals).toEqual(["SIGTERM"]);
    await vi.advanceTimersByTimeAsync(1);
    expect(proc.signals).toEqual(["SIGTERM", "SIGKILL"]);
    finishProc(proc, null, "SIGKILL");

    expect(await run).toBeNull();
    const record = (adapter as unknown as {
      processes: Map<string, { abortRequested?: boolean; stderr: string }>;
    }).processes.get(id)!;
    expect(record.abortRequested).toBe(true);
    expect(record.stderr).toContain("aborted");
  });

  it("P2-2 timeout rejects the pending run, records timeout and escalates SIGKILL", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const events: Array<{ type: string; rawType?: string }> = [];
    const adapter = new PiProcessSessionAdapter(undefined, undefined, {
      processTimeoutMs: 25,
      sigkillGraceMs: 10,
    });
    adapter.setEventBridge({
      emit: (event: { type: string; rawType?: string }) => {
        events.push(event);
        return Promise.resolve();
      },
    } as never);
    const info = await adapter.create({ directory: workspace });
    const id = info!.id;
    const run = adapter.promptSync(id, { parts: [{ type: "text", text: "slow" }] });
    await waitForSpawned(1);
    const proc = spawnedAt(0).proc;
    await new Promise<void>((resolve) => setImmediate(resolve));

    let settled = false;
    void run.then(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(24);
    expect(settled).toBe(false);
    expect(proc.signals).toEqual([]);

    // The child ignores SIGTERM (killed becomes true, no exit emitted).
    await vi.advanceTimersByTimeAsync(1);
    expect(await run).toBeNull();
    expect(proc.signals).toContain("SIGTERM");
    expect(proc.signals).not.toContain("SIGKILL");
    await vi.advanceTimersByTimeAsync(9);
    expect(proc.signals).not.toContain("SIGKILL");
    await vi.advanceTimersByTimeAsync(1);
    expect(proc.signals).toContain("SIGKILL");
    procClose(proc, null, "SIGKILL");

    const record = (adapter as unknown as {
      processes: Map<string, { exited?: boolean; stderr: string }>;
    }).processes.get(id)!;
    expect(record.exited).toBe(true);
    expect(record.stderr).toContain("timed out after 25ms");
    expect(
      events.some((event) => event.type === "session.error" && event.rawType === "process.exit"),
    ).toBe(true);
  });

  it("P2-3 decodes multibyte UTF-8 split across stdout chunks", async () => {
    const adapter = new PiProcessSessionAdapter();
    const info = await adapter.create({ directory: workspace });
    const id = info!.id;
    const run = adapter.promptSync(id, { parts: [{ type: "text", text: "utf8" }] });
    await waitForSpawned(1);
    const proc = spawnedAt(0).proc;

    const text = "你好🚀世界";
    const payload = Buffer.from(
      [
        JSON.stringify({
          type: "message_start",
          messageID: "utf8-msg",
          message: { role: "assistant", timestamp: 1000 },
        }),
        JSON.stringify({
          type: "message_end",
          messageID: "utf8-msg",
          message: { role: "assistant", content: [{ type: "text", text }], stopReason: "stop" },
        }),
      ].join("\n") + "\n",
      "utf8",
    );
    const emojiOffset = payload.indexOf(Buffer.from("🚀", "utf8"));
    expect(emojiOffset).toBeGreaterThan(0);
    const splitAt = emojiOffset + 2; // middle of the 4-byte emoji
    proc.stdout.emit("data", payload.subarray(0, splitAt));
    proc.stdout.emit("data", payload.subarray(splitAt));
    procClose(proc, 0, null);

    const result = await run;
    expect(result?.parts[0]?.text).toBe(text);
  });

  it("P2-4 isolates event-dispatch errors from JSON parsing and still persists the sidecar", async () => {
    const adapter = new PiProcessSessionAdapter();
    const info = await adapter.create({ directory: workspace });
    const id = info!.id;
    const log = (adapter as unknown as {
      log: { error: (...args: unknown[]) => void; debug: (...args: unknown[]) => void };
    }).log;
    const errorSpy = vi.spyOn(log, "error");
    const debugSpy = vi.spyOn(log, "debug");
    const originalHandle = (PiProcessSessionAdapter.prototype as unknown as {
      _handleJsonEvent: (event: { type?: string }, record: unknown) => void;
    })._handleJsonEvent;
    const handleSpy = vi.spyOn(
      PiProcessSessionAdapter.prototype as unknown as {
        _handleJsonEvent(event: { type?: string }, record: unknown): void;
      },
      "_handleJsonEvent",
    ).mockImplementation(function (this: unknown, event, record) {
      if (event.type === "agent_start") throw new Error("handler exploded");
      return originalHandle.call(this, event, record);
    });

    expect(await adapter.prompt(id, { parts: [{ type: "text", text: "dispatch" }] })).toEqual({ id });
    await waitForSpawned(1);
    const proc = spawnedAt(0).proc;
    const events = [
      { type: "agent_start", sessionID: id },
      { type: "message_start", messageID: "m1", message: { role: "assistant", timestamp: 1 } },
      {
        type: "message_end",
        messageID: "m1",
        message: { role: "assistant", content: [{ type: "text", text: "AFTER THROW" }], stopReason: "stop" },
      },
    ];
    const stream =
      events.map((event) => JSON.stringify(event)).join("\n") +
      "\nnot-json\nnull\n" +
      JSON.stringify({ type: "noop" }) + "\n";
    proc.stdout.emit("data", Buffer.from(stream, "utf8"));
    procClose(proc, 0, null);

    const record = (adapter as unknown as { processes: Map<string, { messages: unknown[] }> })
      .processes.get(id)!;
    expect(JSON.stringify(record.messages)).toContain("AFTER THROW");
    expect(errorSpy).toHaveBeenCalledWith(
      "Failed to handle Pi JSON event",
      expect.objectContaining({ id, type: "agent_start" }),
    );
    expect(debugSpy).toHaveBeenCalledWith(
      "Non-JSON stdout line",
      expect.objectContaining({ id }),
    );
    expect(
      debugSpy.mock.calls.some(
        ([message, payload]) =>
          message === "Non-JSON stdout line" &&
          typeof payload === "object" &&
          String((payload as { line?: string }).line).includes("agent_start"),
      ),
    ).toBe(false);

    const sidecarPath = getSidecarPath(id);
    await waitForCondition(
      () => {
        try {
          return readFileSync(sidecarPath, "utf8").trim().split("\n").length === events.length + 1;
        } catch {
          return false;
        }
      },
      "sidecar append completion",
    );
    const persisted = readFileSync(sidecarPath, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { type?: string });
    expect(persisted.map((event) => event.type)).toEqual([
      "agent_start",
      "message_start",
      "message_end",
      "noop",
    ]);
    handleSpy.mockRestore();
    errorSpy.mockRestore();
    debugSpy.mockRestore();
  });

  it("P2-8 reopenForContinuation sends only the new prompt on the same --session file", async () => {
    const adapter = new PiProcessSessionAdapter();
    const info = await adapter.create({ directory: workspace });
    const id = info!.id;
    expect(await adapter.prompt(id, { parts: [{ type: "text", text: "initial prompt" }] })).toEqual({ id });
    await waitForSpawned(1);
    const first = spawnedAt(0);
    expect(first.argv[first.argv.length - 1]).toBe("Task: initial prompt");
    const firstSessionIdx = first.argv.indexOf("--session");
    expect(firstSessionIdx).toBeGreaterThan(-1);
    const nativeSessionFile = first.argv[firstSessionIdx + 1]!;
    emitAssistantMessage(first.proc, "prior-msg", "PRIOR HISTORY TEXT");
    finishProc(first.proc, 0, null);
    const record = (adapter as unknown as { processes: Map<string, { exited?: boolean }> })
      .processes.get(id)!;
    expect(record.exited).toBe(true);

    expect(await adapter.reopenForContinuation(id, "continue here")).toBe(id);
    await waitForSpawned(2);
    const second = spawnedAt(1);
    const secondSessionIdx = second.argv.indexOf("--session");
    expect(secondSessionIdx).toBeGreaterThan(-1);
    expect(second.argv[secondSessionIdx + 1]).toBe(nativeSessionFile);
    expect(second.argv[second.argv.length - 1]).toBe("Task: continue here");
    expect(second.argv.join("\n")).not.toContain("PRIOR HISTORY TEXT");
    expect(second.argv.join("\n")).not.toContain("Previous messages reproduced");
    finishProc(second.proc, 0, null);
    expect(record.exited).toBe(true);
  });
});

function procClose(
  proc: FakeChildProcess,
  code: number | null,
  signal: NodeJS.Signals | null,
): void {
  proc.exitCode = code;
  proc.signalCode = signal;
  proc.emit("close", code, signal);
}
