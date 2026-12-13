/**
 * PiProcessSessionAdapter lifecycle regressions:
 *   - H-2: an async spawn error finalizes the record (not permanently busy),
 *     cleans its temp dir and drops pending resolvers.
 *   - M-3: completed process records are bounded in memory.
 *   - H-1: messages(limit) is a tail window on process-managed records.
 *   - M-13: sidecar persistence returns failure instead of silently dropping.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PiProcessSessionAdapter } from "../../../../../src/platform/adapters/pi/session/process-session.ts";
import { appendEvent, writeSystemPrompt, readSession, cleanup } from "../../../../../src/platform/adapters/pi/session/sidecar-persister.ts";
import { createTempWorkspaces } from "../../../../helpers/temp-workspace.ts";
import { drainSidecarPersistence } from "../helpers/sidecar-persistence-tracker.ts";

vi.mock("../../../../../src/platform/adapters/pi/session/sidecar-persister.ts", async (importOriginal) => {
  const actual = await importOriginal<
    typeof import("../../../../../src/platform/adapters/pi/session/sidecar-persister.ts")
  >();
  const { trackSidecarPersistence } = await import("../helpers/sidecar-persistence-tracker.ts");
  return trackSidecarPersistence(actual);
});

const workspaces = createTempWorkspaces();
let workspace: string;
let originalCwd: string;
let originalBin: string | undefined;

beforeEach(() => {
  const created = realpathSync(mkdtempSync(join(tmpdir(), "pi-process-lifecycle-")));
  workspaces.adopt(created);
  workspace = created;
  originalCwd = process.cwd();
  originalBin = process.env.PI_BIN_PATH;
  process.chdir(workspace);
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

async function waitFor(predicate: () => boolean, label: string, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (predicate()) return;
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

describe("PiProcessSessionAdapter spawn error lifecycle (H-2)", () => {
  it("finalizes an ENOENT spawn error: idle status, rejected resolver cleared, temp dir removed, later prompts not refused as busy", async () => {
    const adapter = new PiProcessSessionAdapter();
    const info = await adapter.create({ directory: workspace });
    expect(info).not.toBeNull();
    const id = info!.id;
    process.env.PI_BIN_PATH = join(workspace, "definitely-missing-pi-binary");

    const result = await adapter.prompt(id, { parts: [{ type: "text", text: "hello" }] });
    expect(result).toEqual({ id });

    const record = (adapter as any).processes.get(id);
    await waitFor(() => record.exited === true, "spawn error finalization");
    await waitFor(
      () => !readdirSync(tmpdir()).some((name) => name.startsWith(`pi-process-${id.slice(0, 8)}-`)),
      "temp dir cleanup",
    );

    expect(record.exitCode).not.toBeNull();
    expect(record.resolve).toBeNull();
    expect(record.reject).toBeNull();
    expect(await adapter.status(id)).toEqual({ type: "idle" });

    // A later prompt must not be rejected by the busy guard.
    const second = await adapter.prompt(id, { parts: [{ type: "text", text: "again" }] });
    expect(second).toEqual({ id });
    await waitFor(() => record.exited === true, "second spawn error finalization");
    expect(await adapter.status(id)).toEqual({ type: "idle" });
  });

  it("promptSync rejects/finalizes an async spawn error instead of hanging", async () => {
    const adapter = new PiProcessSessionAdapter();
    const info = await adapter.create({ directory: workspace });
    process.env.PI_BIN_PATH = join(workspace, "missing-bin-for-sync");
    const record = (adapter as any).processes.get(info!.id);
    const promptResult = await adapter.promptSync(info!.id, { parts: [{ type: "text", text: "sync" }] });
    expect(promptResult).toBeNull();
    expect(record.exited).toBe(true);
    expect(await adapter.status(info!.id)).toEqual({ type: "idle" });
  });
});

describe("PiProcessSessionAdapter bounded records (M-3)", () => {
  it("evicts the oldest completed record past the retention cap while keeping active ones", async () => {
    const adapter = new PiProcessSessionAdapter(undefined, undefined, { maxRetainedProcessRecords: 2 });
    const first = await adapter.create({ directory: workspace });
    const second = await adapter.create({ directory: workspace });
    (adapter as any).processes.get(first!.id).exitCode = 0;
    (adapter as any).processes.get(second!.id).exitCode = 0;
    const third = await adapter.create({ directory: workspace });

    const processes = (adapter as any).processes as Map<string, unknown>;
    expect(processes.size).toBe(2);
    expect(processes.has(first!.id)).toBe(false);
    expect(processes.has(second!.id)).toBe(true);
    expect(processes.has(third!.id)).toBe(true);
  });
});

describe("PiProcessSessionAdapter tail limit (H-1)", () => {
  it("returns the most recent messages for messages(id, { limit })", async () => {
    const adapter = new PiProcessSessionAdapter();
    const info = await adapter.create({ directory: workspace });
    const record = (adapter as any).processes.get(info!.id);
    record.messages = [
      { info: { id: "m1", sessionID: info!.id, role: "user", time: { created: 1 } }, parts: [] },
      { info: { id: "m2", sessionID: info!.id, role: "assistant", time: { created: 2 } }, parts: [] },
      { info: { id: "m3", sessionID: info!.id, role: "assistant", time: { created: 3 } }, parts: [] },
    ];
    expect((await adapter.messages(info!.id, { limit: 2 })).map((m) => m.info.id)).toEqual(["m2", "m3"]);
  });
});

describe("Pi sidecar persistence failure reporting (M-13)", () => {
  it("returns false and does not silently claim success when sidecar append/write fails", async () => {
    const sidecarDir = join(workspace, ".rolebox", "pi-sessions");
    mkdirSync(join(sidecarDir, "blocked.jsonl"), { recursive: true });
    expect(await appendEvent("blocked", { type: "message_start" })).toBe(false);

    mkdirSync(join(sidecarDir, "blocked-prompt.systemprompt.txt"), { recursive: true });
    expect(await writeSystemPrompt("blocked-prompt", "prompt")).toBe(false);
  });

  it("reads valid lines from a sidecar and reports missing/corrupt lines without throwing", async () => {
    const sidecarDir = join(workspace, ".rolebox", "pi-sessions");
    mkdirSync(sidecarDir, { recursive: true });
    const { writeFileSync } = await import("node:fs");
    writeFileSync(join(sidecarDir, "mixed.jsonl"), '{"type":"a"}\nnot json\n{"type":"b"}\n');
    expect(await readSession("mixed")).toEqual([{ type: "a" }, { type: "b" }]);
    await cleanup("mixed");
    expect(existsSync(join(sidecarDir, "mixed.jsonl"))).toBe(false);
  });
});
