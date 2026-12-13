/**
 * PI-P2-9 / P3-18 / P3-17 boundary regressions for the Pi child-process
 * session adapter: pre-launch failure cleanup, pre-aborted promptSync, and
 * bounded stderr/stdout buffering.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getSystemPromptPath } from "../../../../../src/platform/adapters/pi/session/sidecar-persister.ts";
import { createTempWorkspaces } from "../../../../helpers/temp-workspace.ts";
import { drainSidecarPersistence } from "../helpers/sidecar-persistence-tracker.ts";
import {
  MAX_PI_STDERR_CHARS,
  MAX_PI_STDOUT_LINE_CHARS,
} from "../../../../../src/platform/adapters/pi/session/process-runner.ts";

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

function waitForSpawned(count: number): Promise<void> {
  if (spawned.length >= count) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cleanup = (): void => {
      spawnWatchers.delete(check);
      if (timer !== undefined) clearTimeout(timer);
    };
    const check = (): void => {
      if (spawned.length >= count) {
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
  spawned.length = 0;
  spawnWatchers.clear();
  const created = realpathSync(mkdtempSync(join(tmpdir(), "pi-p2b-boundaries-")));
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

describe("PiProcessSessionAdapter P2b boundaries", () => {
  it("P2-9 cleans the temp directory and skips prompt persistence when spawn preparation fails", async () => {
    const adapter = new PiProcessSessionAdapter();
    const info = await adapter.create({ directory: workspace });
    const id = info!.id;
    adapter.setGraphWorkerChannel(() => {
      throw new Error("grant failed before spawn");
    });

    const result = await adapter.runGraphWorker(() =>
      adapter.prompt(id, { parts: [{ type: "text", text: "never spawned" }] }),
    );
    expect(result).toBeNull();
    expect(spawned).toHaveLength(0);

    const prefix = `pi-process-${id.slice(0, 8)}-`;
    const leftovers = readdirSync(tmpdir()).filter((name) => name.startsWith(prefix));
    expect(leftovers).toEqual([]);
    expect(existsSync(getSystemPromptPath(id))).toBe(false);
    const record = (adapter as unknown as {
      processes: Map<string, { exited?: boolean; exitCode: number | null }>;
    }).processes.get(id)!;
    expect(record.exited).toBe(true);
    expect(record.exitCode).toBe(1);
  });

  it("P3-18 promptSync with an already-aborted signal does not spawn a child", async () => {
    const adapter = new PiProcessSessionAdapter();
    const info = await adapter.create({ directory: workspace });
    const controller = new AbortController();
    controller.abort();
    const result = await adapter.promptSync(info!.id, {
      parts: [{ type: "text", text: "cancelled before start" }],
      signal: controller.signal,
    });
    expect(result).toBeNull();
    expect(spawned).toHaveLength(0);
  });

  it("P3-17 bounds stderr and discards an over-limit stdout line without losing later events", async () => {
    const adapter = new PiProcessSessionAdapter();
    const log = (adapter as unknown as {
      log: { error: (...args: unknown[]) => void };
    }).log;
    const errorSpy = vi.spyOn(log, "error");
    const info = await adapter.create({ directory: workspace });
    const id = info!.id;
    const run = adapter.promptSync(id, { parts: [{ type: "text", text: "bounded" }] });
    await waitForSpawned(1);
    const proc = spawnedAt(0).proc;

    proc.stderr.emit("data", Buffer.from("E".repeat(MAX_PI_STDERR_CHARS + 512), "utf8"));
    const record = (adapter as unknown as {
      processes: Map<string, { stderr: string }>;
    }).processes.get(id)!;
    expect(record.stderr.length).toBeLessThanOrEqual(MAX_PI_STDERR_CHARS + 64);
    expect(record.stderr).toContain("[stderr truncated]");

    proc.stdout.emit("data", Buffer.from("X".repeat(MAX_PI_STDOUT_LINE_CHARS + 1), "utf8"));
    expect(errorSpy).toHaveBeenCalledWith(
      "Pi stdout line exceeded limit; discarding",
      expect.objectContaining({ id, limit: MAX_PI_STDOUT_LINE_CHARS }),
    );
    proc.stdout.emit(
      "data",
      Buffer.from(
        "\n" +
          JSON.stringify({
            type: "message_start",
            messageID: "after-overflow",
            message: { role: "assistant", timestamp: 1000 },
          }) +
          "\n" +
          JSON.stringify({
            type: "message_end",
            messageID: "after-overflow",
            message: { role: "assistant", content: [{ type: "text", text: "RECOVERED" }], stopReason: "stop" },
          }) +
          "\n",
        "utf8",
      ),
    );
    proc.exitCode = 0;
    proc.signalCode = null;
    proc.emit("close", 0, null);

    const result = await run;
    expect(result?.parts[0]?.text).toBe("RECOVERED");
    errorSpy.mockRestore();
  });
});
