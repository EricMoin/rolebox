import { afterEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { shortHash } from "../../src/utils/state-paths.ts";

const fsWriteControl = vi.hoisted(() => {
  let gate: Promise<void> = Promise.resolve();
  let signalStarted: (() => void) | undefined;
  return {
    setGate(next: Promise<void>) {
      gate = next;
    },
    setStartedSignal(fn: (() => void) | undefined) {
      signalStarted = fn;
    },
    async beforeWrite() {
      signalStarted?.();
      await gate;
    },
  };
});

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    writeFile: async (...args: unknown[]) => {
      await fsWriteControl.beforeWrite();
      return (actual.writeFile as (...a: unknown[]) => Promise<void>)(...args);
    },
  };
});

import { MetricsPersister } from "../../src/dispatch/persistence/metrics-persister.ts";
import { metrics } from "../../src/dispatch/persistence/metrics.ts";

const dirs: string[] = [];

afterEach(() => {
  metrics.reset();
  fsWriteControl.setStartedSignal(undefined);
  fsWriteControl.setGate(Promise.resolve());
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("MetricsPersister concurrency", () => {
  it("sync flush supersedes an in-flight async write without leaving shared temp files", async () => {
    const dir = mkdtempSync(join(tmpdir(), "metrics-persister-race-"));
    dirs.push(dir);
    const persister = new MetricsPersister(dir, { enabled: true });
    metrics.counter("dispatch_rejected_total").inc(1);

    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => { markStarted = resolve; });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    fsWriteControl.setGate(gate);
    fsWriteControl.setStartedSignal(markStarted);

    const pending = persister.persist();
    await started;

    // A newer snapshot is flushed synchronously while the async write holds an
    // old snapshot and is paused before writing its temp file.
    metrics.counter("dispatch_rejected_total").inc(5);
    persister.flushSync();
    fsWriteControl.setStartedSignal(undefined);
    release();
    await pending;

    const hash = shortHash(dir);
    const filePath = join(dir, ".rolebox", "state", `metrics-${hash}.json`);
    const eventPath = join(dir, ".rolebox", "state", `metrics-events-${hash}.ndjson`);
    expect(existsSync(filePath)).toBe(true);
    const parsed = JSON.parse(readFileSync(filePath, "utf-8")) as {
      version: number;
      metrics: { counters: Record<string, { value: number }> };
    };
    expect(parsed.version).toBe(1);
    expect(parsed.metrics.counters["dispatch_rejected_total"]).toEqual({ value: 6 });
    expect(existsSync(eventPath)).toBe(true);
    const stateDir = join(dir, ".rolebox", "state");
    expect(readdirSync(stateDir).filter((f) => f.endsWith(".tmp"))).toEqual([]);
  });
});
