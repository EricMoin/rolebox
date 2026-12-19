import { afterAll, beforeAll, describe, expect, it } from "vitest";

const MODULE_KEY = "ROLEBOX_TEST_NODE_SETUP_MODULE_LEVEL";
const BEFORE_ALL_KEY = "ROLEBOX_TEST_NODE_SETUP_BEFORE_ALL";
const SCRATCH_KEY = "ROLEBOX_TEST_NODE_SETUP_SCRATCH";
const RESTORED_KEY = "ROLEBOX_TEST_NODE_SETUP_RESTORED";

delete process.env[SCRATCH_KEY];
delete process.env[BEFORE_ALL_KEY];
delete process.env[RESTORED_KEY];
process.env[MODULE_KEY] = "module-level";
process.env[RESTORED_KEY] = "original";

let firstMemoryDir = "";
let secondMemoryDir = "";

beforeAll(() => {
  process.env[BEFORE_ALL_KEY] = "before-all";
});

afterAll(() => {
  for (const key of [MODULE_KEY, BEFORE_ALL_KEY, SCRATCH_KEY, RESTORED_KEY]) {
    delete process.env[key];
  }
});

describe.sequential("node-setup environment isolation", () => {
  it("keeps file-level and beforeAll env assignments available to the first test", () => {
    expect(process.env[MODULE_KEY]).toBe("module-level");
    expect(process.env[BEFORE_ALL_KEY]).toBe("before-all");
    expect(process.env[RESTORED_KEY]).toBe("original");
    const memoryDir = process.env.ROLEBOX_ROLE_MEMORY_DIR ?? "";
    expect(memoryDir.length).toBeGreaterThan(0);
    expect(process.env.TMPDIR).toBe(process.env.TMP);
    expect(process.env.TMPDIR).toBe(process.env.TEMP);
    expect(process.env.ROLEBOX_COMPUTER_NOTICE).toBe("off");
    expect(memoryDir.startsWith(process.env.TMPDIR ?? "")).toBe(true);
    firstMemoryDir = memoryDir;

    // Mutate the environment inside the test; the setup teardown must roll
    // these changes back without touching the file/suite baseline.
    process.env[SCRATCH_KEY] = "dirty";
    delete process.env[RESTORED_KEY];
    delete process.env.ROLEBOX_COMPUTER_NOTICE;
    process.env[MODULE_KEY] = "mutated-by-test";
  });

  it("rolls back per-test mutations but keeps the file and beforeAll baseline across teardown", () => {
    expect(process.env[SCRATCH_KEY]).toBeUndefined();
    expect(process.env[RESTORED_KEY]).toBe("original");
    expect(process.env.ROLEBOX_COMPUTER_NOTICE).toBe("off");
    expect(process.env[MODULE_KEY]).toBe("module-level");
    expect(process.env[BEFORE_ALL_KEY]).toBe("before-all");
    const memoryDir = process.env.ROLEBOX_ROLE_MEMORY_DIR ?? "";
    expect(memoryDir).not.toBe(firstMemoryDir);
    expect(memoryDir.startsWith(process.env.TMPDIR ?? "")).toBe(true);
    secondMemoryDir = memoryDir;

    // Removing a file-level key inside this test is also rolled back.
    delete process.env[MODULE_KEY];
  });

  it("assigns every test a distinct role-memory directory", () => {
    expect(process.env[MODULE_KEY]).toBe("module-level");
    expect(process.env.ROLEBOX_COMPUTER_NOTICE).toBe("off");
    const memoryDir = process.env.ROLEBOX_ROLE_MEMORY_DIR ?? "";
    expect(memoryDir).not.toBe(firstMemoryDir);
    expect(memoryDir).not.toBe(secondMemoryDir);
    expect(memoryDir.startsWith(process.env.TMPDIR ?? "")).toBe(true);
  });
});
