/**
 * REAL CALL SITE FOR THE MEMORY SLICE'S LOG EVENT.
 *
 * The shared closed-vocabulary contract (registered code, channel, level and
 * single-line message) lives in tests/log/registry.test.ts. What this file
 * keeps is the slice's own emitted behavior: driving a real MemoryStore whose
 * connection is closed past a read and asserting the emitted record.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { LOG_EVENTS, configureLogging } from "../../src/log/index.ts";
import { createMemorySink, type MemorySink } from "../../src/log/sinks/memory.ts";
import { MemoryStore } from "../../src/memory/store.ts";
import { MemoryStoreError } from "../../src/memory/errors.ts";
import { beginLogTest, endLogTest } from "../helpers/log.ts";

let state: { env: Record<string, string | undefined>; dir: string };
let memory: MemorySink;

beforeEach(() => {
  state = beginLogTest();
  memory = createMemorySink({ capacity: 32 });
  configureLogging({ sinks: [memory], level: "debug" });
});

afterEach(() => {
  endLogTest(state);
});

describe("the memory slice's event comes from the module that owns it", () => {
  it("reports a failed read from the real store", async () => {
    const dir = mkdtempSync(join(tmpdir(), "memory-log-events-"));
    try {
      const store = await MemoryStore.create(dir);
      // Closing the connection makes every later query throw, which the store's
      // read() reports before surfacing a structured closed error.
      store.close();

      expect(() => store.read("mem-does-not-exist")).toThrow(MemoryStoreError);

      const record = memory.records().find((item) => item.code === "store.read-failed");
      expect(record?.level).toBe("warn");
      expect(record?.channel).toBe("memory:store");
      expect(record?.message).toBe(LOG_EVENTS["store.read-failed"].message);
      expect(record?.scope).toEqual({});
      expect(record?.fields?.id).toBe("mem-does-not-exist");
      expect(typeof record?.fields?.error).toBe("string");
      expect(String(record?.fields?.error).length).toBeGreaterThan(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
