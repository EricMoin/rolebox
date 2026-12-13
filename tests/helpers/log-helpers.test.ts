import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { configureLogging, createLogger } from "../../src/log/index.ts";
import { createMemorySink } from "../../src/log/sinks/memory.ts";
import {
  beginLogTest,
  captureConsole,
  captureRootTransport,
  endLogTest,
  makeRecord,
  releaseLogTransports,
  removeDir,
  restoreLogEnv,
  setLogEnv,
  snapshotLogEnv,
  tempDir,
  withCapturedConsole,
  withRootTransport,
} from "./log.ts";

const envSnapshots: Array<Record<string, string | undefined>> = [];

afterEach(() => {
  for (const snapshot of envSnapshots.splice(0)) restoreLogEnv(snapshot);
  releaseLogTransports();
});

describe("shared log helper", () => {
  it("snapshots, clears and restores ROLEBOX_LOG* variables", () => {
    const before = snapshotLogEnv();
    envSnapshots.push(before);
    setLogEnv("ROLEBOX_LOG_LEVEL", "debug");
    setLogEnv("ROLEBOX_LOG_SELF_TEST_CUSTOM", "x");
    expect(snapshotLogEnv()).toMatchObject({
      ROLEBOX_LOG_LEVEL: "debug",
      ROLEBOX_LOG_SELF_TEST_CUSTOM: "x",
    });

    restoreLogEnv(before);
    expect(process.env.ROLEBOX_LOG_SELF_TEST_CUSTOM).toBeUndefined();
    expect(process.env.ROLEBOX_LOG_LEVEL).toBe(before.ROLEBOX_LOG_LEVEL);
    setLogEnv("ROLEBOX_LOG_LEVEL", undefined);
    expect(process.env.ROLEBOX_LOG_LEVEL).toBeUndefined();
    restoreLogEnv(before);
  });

  it("beginLogTest isolates the log env and endLogTest restores it and removes the directory", () => {
    const before = snapshotLogEnv();
    envSnapshots.push(before);
    setLogEnv("ROLEBOX_LOG_LEVEL", "debug");
    setLogEnv("ROLEBOX_LOG_CONSOLE_LEVEL", "error");

    let state: ReturnType<typeof beginLogTest> | undefined;
    try {
      state = beginLogTest();
      expect(process.env.ROLEBOX_LOG_LEVEL).toBeUndefined();
      expect(process.env.ROLEBOX_LOG_CONSOLE_LEVEL).toBeUndefined();
      expect(process.env.ROLEBOX_LOG_DIR).toBe(state.dir);
      expect(existsSync(state.dir)).toBe(true);
      writeFileSync(join(state.dir, "log-file"), "data");
      endLogTest(state);
      state = undefined;

      expect(existsSync(process.env.ROLEBOX_LOG_DIR ?? "")).toBe(false);
      expect(process.env.ROLEBOX_LOG_LEVEL).toBe("debug");
      expect(process.env.ROLEBOX_LOG_CONSOLE_LEVEL).toBe("error");
      expect(process.env.ROLEBOX_LOG_DIR).toBe(before.ROLEBOX_LOG_DIR);
    } finally {
      if (state !== undefined) {
        try {
          endLogTest(state);
        } catch {
          // already cleaned by assertions path
        }
      }
      restoreLogEnv(before);
    }
  });

  it("captureRootTransport captures, filters, disposes idempotently, and is released by endLogTest", () => {
    const state = beginLogTest();
    let memory: ReturnType<typeof createMemorySink> | undefined;
    let all: ReturnType<typeof captureRootTransport> | undefined;
    try {
      memory = createMemorySink();
      configureLogging({ sinks: [memory], level: "debug" });
      all = captureRootTransport();
      const filtered = captureRootTransport({
        filter: (entry) => entry.channel === "test:captured",
      });

      createLogger("test:captured").warn("hello", { count: 2 });
      createLogger("other:channel").warn("other");
      expect(all.entries).toHaveLength(2);
      expect(filtered.entries).toHaveLength(1);
      expect(filtered.entries[0]).toMatchObject({
        "0": "hello",
        "1": { count: 2 },
        level: "warn",
        channel: "test:captured",
      });

      filtered.dispose();
      filtered.dispose();
      filtered.stop();
      createLogger("test:captured").warn("after dispose");
      expect(filtered.entries).toHaveLength(1);
      expect(all.entries).toHaveLength(3);

      // `releaseLogTransports` detaches the remaining capture even though it
      // is subscribed to a custom memory sink that __resetLoggingForTest does
      // not clear; further records must not reach the disposed capture.
      expect(releaseLogTransports()).toBe(1);
      expect(releaseLogTransports()).toBe(0);
      const capturedCount = all.entries.length;
      memory(makeRecord({ level: "warn", message: "post-release" }));
      expect(all.entries).toHaveLength(capturedCount);
      endLogTest(state);
    } finally {
      if (all !== undefined) all.dispose();
    }
  });

  it("endLogTest releases a transport left active by the test", () => {
    const state = beginLogTest();
    const memory = createMemorySink();
    configureLogging({ sinks: [memory], level: "debug" });
    const capture = captureRootTransport();
    createLogger("test:left-open").warn("before teardown");
    expect(capture.entries).toHaveLength(1);
    endLogTest(state);
    memory(makeRecord({ level: "warn", message: "after teardown" }));
    expect(capture.entries).toHaveLength(1);
    expect(releaseLogTransports()).toBe(0);
  });

  it("withRootTransport releases the transport even when the callback throws", async () => {
    const state = beginLogTest();
    try {
      configureLogging({ sinks: [createMemorySink()], level: "debug" });
      let captured: ReturnType<typeof captureRootTransport> | undefined;
      await expect(
        withRootTransport(async (capture) => {
          captured = capture;
          createLogger("test:with").warn("inside");
          expect(capture.entries).toHaveLength(1);
          throw new Error("callback blew up");
        }),
      ).rejects.toThrow("callback blew up");
      expect(captured).toBeDefined();
      createLogger("test:with").warn("outside");
      expect(captured!.entries).toHaveLength(1);
    } finally {
      endLogTest(state);
    }
  });

  it("captureConsole captures every argument, restores idempotently, and withCapturedConsole restores on throw", () => {
    const originalWarn = console.warn;
    const captured = captureConsole();
    expect(console.warn).not.toBe(originalWarn);
    console.warn("a", 1, { x: 2 });
    expect(captured.warn).toEqual(["a 1 [object Object]"]);
    captured.restore();
    captured.restore();
    expect(console.warn).toBe(originalWarn);

    expect(() =>
      withCapturedConsole((consoleCapture) => {
        console.error("failure");
        expect(consoleCapture.error).toEqual(["failure"]);
        throw new Error("inside");
      }),
    ).toThrow("inside");
    expect(console.warn).toBe(originalWarn);

    let observed: string[] = [];
    const value = withCapturedConsole((consoleCapture) => {
      console.debug("ok");
      observed = [...consoleCapture.debug];
      return 42;
    });
    expect(value).toBe(42);
    expect(observed).toEqual(["ok"]);
    expect(console.warn).toBe(originalWarn);
  });

  it("tempDir/removeDir clean a nested tree and tolerate missing paths", () => {
    const dir = tempDir();
    mkdirSync(join(dir, "nested"), { recursive: true });
    writeFileSync(join(dir, "nested", "file"), "x");
    removeDir(dir);
    expect(existsSync(dir)).toBe(false);
    expect(() => removeDir(dir)).not.toThrow();
  });

  it("makeRecord fills defaults and applies overrides", () => {
    expect(makeRecord({ level: "warn" })).toEqual({
      time: 1,
      channel: "dispatch",
      message: "something happened",
      fields: {},
      scope: {},
      process: { pid: 1, role: "host" },
      level: "warn",
    });
    const custom = makeRecord({ level: "error", channel: "graph", message: "boom", fields: { a: 1 } });
    expect(custom.channel).toBe("graph");
    expect(custom.fields).toEqual({ a: 1 });
  });
});
