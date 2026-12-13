/**
 * PI-P1-3 regressions: every spawn gets its own run generation, and async
 * events/finalizers from an older Pi child must not settle or mutate the shared
 * ProcessRecord once a follow-up prompt or reopen starts a new run.
 *
 * The child_process.spawn mock gives deterministic control over when each fake
 * child emits stdout, stderr, errors and exit events, including the synchronous
 * window after a new spawn increments runId but before the new ChildProcess is
 * attached to the record.
 *
 * @module
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTempWorkspaces } from "../../../../helpers/temp-workspace.ts";
import { drainSidecarPersistence } from "../helpers/sidecar-persistence-tracker.ts";

interface FakeChildProcess extends EventEmitter {
  stdin: { end(): void };
  stdout: EventEmitter;
  stderr: EventEmitter;
  killed: boolean;
  exitCode: number | null;
  signals: string[];
  kill(signal?: string): boolean;
}

const createdProcs = vi.hoisted(() => [] as unknown[]);
const spawnWatchers = vi.hoisted(() => new Set<() => void>());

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
    spawn: () => {
      const proc = new FakeEmitter() as unknown as FakeChildProcess;
      proc.stdin = { end: () => {} };
      proc.stdout = new FakeEmitter();
      proc.stderr = new FakeEmitter();
      proc.killed = false;
      proc.exitCode = null;
      proc.signals = [];
      proc.kill = (signal?: string) => {
        if (signal) proc.signals.push(signal);
        proc.killed = true;
        return true;
      };
      createdProcs.push(proc);
      for (const notify of [...spawnWatchers]) notify();
      return proc;
    },
  };
});

const { PiProcessSessionAdapter } = await import(
  "../../../../../src/platform/adapters/pi/session/process-session.ts"
);

function spawnedAt(index: number): FakeChildProcess {
  const proc = createdProcs[index] as FakeChildProcess | undefined;
  if (!proc) throw new Error(`expected fake child process #${index + 1} to be spawned`);
  return proc;
}

function emitJson(proc: FakeChildProcess, event: Record<string, unknown>): void {
  proc.stdout.emit("data", Buffer.from(JSON.stringify(event) + "\n", "utf8"));
}

function emitAssistantTurn(
  proc: FakeChildProcess,
  messageID: string,
  text: string,
): void {
  emitJson(proc, {
    type: "message_start",
    messageID,
    message: { role: "assistant", timestamp: 1000 },
  });
  emitJson(proc, {
    type: "message_end",
    messageID,
    message: {
      role: "assistant",
      content: [{ type: "text", text }],
      stopReason: "stop",
    },
  });
  emitJson(proc, { type: "turn_end", turnIndex: 0 });
}

function emitAssistantMessage(
  proc: FakeChildProcess,
  messageID: string,
  text: string,
): void {
  emitJson(proc, {
    type: "message_start",
    messageID,
    message: { role: "assistant", timestamp: 1000 },
  });
  emitJson(proc, {
    type: "message_end",
    messageID,
    message: {
      role: "assistant",
      content: [{ type: "text", text }],
      stopReason: "stop",
    },
  });
}

function finishProc(proc: FakeChildProcess, code: number | null): void {
  proc.exitCode = code;
  proc.emit("exit", code);
  proc.emit("close", code);
}

function waitForSpawned(count: number): Promise<void> {
  if (createdProcs.length >= count) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cleanup = (): void => {
      spawnWatchers.delete(check);
      if (timer !== undefined) clearTimeout(timer);
    };
    const check = (): void => {
      if (createdProcs.length >= count) {
        cleanup();
        resolve();
      }
    };
    spawnWatchers.add(check);
    timer = setTimeout(() => {
      cleanup();
      reject(new Error(`timed out waiting for spawn #${count}`));
    }, 3000);
  });
}

const workspaces = createTempWorkspaces();
let workspace: string;
let originalCwd: string;
let originalBin: string | undefined;

beforeEach(() => {
  createdProcs.length = 0;
  spawnWatchers.clear();
  const created = realpathSync(mkdtempSync(join(tmpdir(), "pi-run-isolation-")));
  workspaces.adopt(created);
  workspace = created;
  originalCwd = process.cwd();
  originalBin = process.env.PI_BIN_PATH;
  process.chdir(workspace);
  process.env.PI_BIN_PATH = join(workspace, "fake-pi-binary");
});

afterEach(async () => {
  try {
    await drainSidecarPersistence();
  } finally {
    process.chdir(originalCwd);
    if (originalBin === undefined) delete process.env.PI_BIN_PATH;
    else process.env.PI_BIN_PATH = originalBin;
    await workspaces.disposeAll();
  }
});

describe("PiProcessSessionAdapter run isolation (PI-P1-3)", () => {
  it("follow-up promptSync ignores the old run's late exit, stdout and stderr", async () => {
    const adapter = new PiProcessSessionAdapter();
    const info = await adapter.create({ directory: workspace });
    expect(info).not.toBeNull();
    const id = info!.id;
    const record = (adapter as any).processes.get(id);

    const first = adapter.promptSync(id, { parts: [{ type: "text", text: "first" }] });
    await waitForSpawned(1);
    const oldProc = spawnedAt(0);
    emitAssistantTurn(oldProc, "old-msg", "OLD RESPONSE");
    const firstResult = await first;
    expect(firstResult?.parts[0]?.text).toBe("OLD RESPONSE");
    expect(record.runId).toBe(1);
    expect(record.exitCode).toBe(0);
    expect(oldProc.signals).toContain("SIGTERM");

    // Starting a follow-up increments runId synchronously before the async
    // spawn preparation yields.
    const second = adapter.promptSync(id, { parts: [{ type: "text", text: "second" }] });
    expect(record.runId).toBe(2);
    expect(record.proc).toBe(oldProc);

    // The old child exits (and streams late stdout/stderr) in the pre-spawn
    // window while record.proc still points at it. Identity must be rejected by
    // runId, not just proc equality.
    oldProc.stderr.emit("data", Buffer.from("OLD LATE STDERR\n", "utf8"));
    emitAssistantMessage(oldProc, "old-late-1", "OLD LATE 1");
    oldProc.emit("exit", 7);
    oldProc.emit("close", 7);
    expect(record.exitCode).toBeNull();
    expect(record.exited).toBe(false);
    expect(record.resolve).not.toBeNull();

    await waitForSpawned(2);
    const newProc = spawnedAt(1);
    expect(record.proc).toBe(newProc);
    expect(record.runId).toBe(2);
    expect(record.exitCode).toBeNull();
    expect(record.exited).toBe(false);

    // Late old-run output after the new child is attached is also ignored.
    oldProc.stderr.emit("data", Buffer.from("OLD LATER STDERR\n", "utf8"));
    emitAssistantMessage(oldProc, "old-late-2", "OLD LATE 2");
    let secondSettled = false;
    void second.then(() => {
      secondSettled = true;
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(secondSettled).toBe(false);
    expect(record.resolve).not.toBeNull();
    expect(record.stderr).not.toContain("OLD");
    expect(JSON.stringify(await adapter.messages(id))).not.toContain("OLD LATE");

    emitAssistantTurn(newProc, "new-msg", "NEW RESPONSE");
    const secondResult = await second;
    expect(secondResult?.parts[0]?.text).toBe("NEW RESPONSE");
    const transcript = JSON.stringify(await adapter.messages(id));
    expect(transcript).toContain("NEW RESPONSE");
    expect(transcript).not.toContain("OLD LATE");
    expect(record.stderr).not.toContain("OLD");
    finishProc(newProc, 0);
  });

  it("follow-up prompt ignores a stale error finalizer from the previous run", async () => {
    const adapter = new PiProcessSessionAdapter();
    const info = await adapter.create({ directory: workspace });
    expect(info).not.toBeNull();
    const id = info!.id;
    const record = (adapter as any).processes.get(id);

    const first = adapter.promptSync(id, { parts: [{ type: "text", text: "first" }] });
    await waitForSpawned(1);
    const oldProc = spawnedAt(0);
    emitAssistantTurn(oldProc, "old-error-turn", "FIRST DONE");
    const firstResult = await first;
    expect(firstResult?.parts[0]?.text).toBe("FIRST DONE");

    const second = adapter.promptSync(id, { parts: [{ type: "text", text: "second" }] });
    expect(record.runId).toBe(2);
    // Stream error from the superseded run must not reject the new resolver or
    // record its failure state on the shared record.
    oldProc.emit("error", new Error("old late stream error"));
    expect(record.exitCode).toBeNull();
    expect(record.exited).toBe(false);
    expect(record.stderr).not.toContain("old late stream error");
    expect(record.resolve).not.toBeNull();
    expect(record.reject).not.toBeNull();

    await waitForSpawned(2);
    const newProc = spawnedAt(1);
    expect(record.proc).toBe(newProc);
    oldProc.emit("error", new Error("old later stream error"));
    expect(record.stderr).not.toContain("old later stream error");

    emitAssistantTurn(newProc, "new-error-turn", "SECOND DONE");
    const secondResult = await second;
    expect(secondResult?.parts[0]?.text).toBe("SECOND DONE");
    expect(record.stderr).not.toContain("stream error");
    finishProc(newProc, 0);
  });

  it("reopenForContinuation isolates the new run from the old run's late exit and transcript", async () => {
    const events: Array<{ type: string; properties?: Record<string, unknown> }> = [];
    const adapter = new PiProcessSessionAdapter();
    adapter.setEventBridge({
      emit: (event: { type: string; properties?: Record<string, unknown> }) => {
        events.push(event);
        return Promise.resolve();
      },
    } as never);
    const info = await adapter.create({ directory: workspace });
    expect(info).not.toBeNull();
    const id = info!.id;
    const record = (adapter as any).processes.get(id);

    const started = await adapter.prompt(id, { parts: [{ type: "text", text: "initial" }] });
    expect(started).toEqual({ id });
    await waitForSpawned(1);
    const oldProc = spawnedAt(0);
    emitAssistantMessage(oldProc, "old-reopen-msg", "BEFORE REOPEN");
    expect(JSON.stringify(await adapter.messages(id))).toContain("BEFORE REOPEN");

    const reopened = await adapter.reopenForContinuation(id, "continue here");
    expect(reopened).toBe(id);
    await waitForSpawned(2);
    const newProc = spawnedAt(1);
    expect(record.runId).toBe(2);
    expect(record.proc).toBe(newProc);
    expect(record.exitCode).toBeNull();
    expect(record.exited).toBe(false);
    expect(record.idleEmitted).toBe(false);
    expect(oldProc.signals).toContain("SIGTERM");

    oldProc.stderr.emit("data", Buffer.from("OLD REOPEN STDERR\n", "utf8"));
    emitAssistantMessage(oldProc, "old-reopen-late", "OLD REOPEN LATE");
    oldProc.emit("exit", 9);
    oldProc.emit("close", 9);
    expect(record.exitCode).toBeNull();
    expect(record.exited).toBe(false);
    expect(record.idleEmitted).toBe(false);
    expect(record.stderr).not.toContain("OLD REOPEN STDERR");
    expect(events.filter((event) => event.type === "session.idle")).toHaveLength(0);
    expect(JSON.stringify(await adapter.messages(id))).not.toContain("OLD REOPEN LATE");

    emitAssistantMessage(newProc, "new-reopen-msg", "AFTER REOPEN");
    const transcript = JSON.stringify(await adapter.messages(id));
    expect(transcript).toContain("AFTER REOPEN");
    expect(transcript).not.toContain("OLD REOPEN LATE");
    finishProc(newProc, 0);
  });
});
