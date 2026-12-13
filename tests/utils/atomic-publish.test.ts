import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { discardTemporary } from "../../src/utils/atomic-publish.ts";
import { configureLogging, createMemorySink, type MemorySink } from "../../src/log/index.ts";
import { beginLogTest, endLogTest } from "../helpers/log.ts";

let logState: { env: Record<string, string | undefined>; dir: string };
let memory: MemorySink;
const dirs: string[] = [];

beforeEach(() => {
  logState = beginLogTest();
  memory = createMemorySink({ capacity: 32 });
  configureLogging({ sinks: [memory], level: "debug" });
});

afterEach(() => {
  endLogTest(logState);
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("discardTemporary", () => {
  it("silently ignores an already-missing temporary file", () => {
    discardTemporary(join(tmpdir(), `rolebox-missing-${process.pid}-${Date.now()}`));
    expect(memory.records()).toHaveLength(0);
  });

  it("reports non-ENOENT unlink failures instead of hiding them", () => {
    const dir = mkdtempSync(join(tmpdir(), "atomic-publish-"));
    dirs.push(dir);
    discardTemporary(dir);
    const record = memory.records().find((item) => item.channel === "atomic-publish");
    expect(record).toBeDefined();
    expect(record?.level).toBe("warn");
    expect(record?.fields?.path).toBe(dir);
  });
});
