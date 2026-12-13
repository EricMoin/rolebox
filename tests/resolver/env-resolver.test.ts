import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import { __setLoggerForTest, resolveEnvVars, resolveEnvVarsDeep } from "../../src/resolver/env-resolver.js";
import { createSubLogger, type Logger } from "../../src/logger.js";

const capturedWarnings: unknown[][] = [];

beforeAll(() => {
  // A real channel logger with its emitting methods replaced, so the double
  // satisfies the same Logger surface env-resolver's log seam is declared
  // against.
  const mockLog: Logger = createSubLogger("env-resolver-test");
  mockLog.warn = (...args: unknown[]) => { capturedWarnings.push(args); return undefined; };
  mockLog.debug = () => undefined;
  mockLog.error = () => undefined;
  mockLog.info = (...args: unknown[]) => { capturedWarnings.push(args); return undefined; };
  __setLoggerForTest(mockLog);
});

afterAll(() => {
  __setLoggerForTest(createSubLogger("env-resolver") as unknown as Parameters<typeof __setLoggerForTest>[0]);
});

const ORIGINAL_HOME = process.env.HOME;
const ORIGINAL_PATH = process.env.PATH ?? "";
const FIXED_HOME = "/home/test";

beforeEach(() => {
  process.env.HOME = FIXED_HOME;
  process.env.PATH = ORIGINAL_PATH;
  delete process.env.TEST_VAR;
  delete process.env.ANOTHER_VAR;
  delete process.env.SPECIAL_1;
  capturedWarnings.length = 0;
});

afterEach(() => {
  if (ORIGINAL_HOME === undefined) delete process.env.HOME;
  else process.env.HOME = ORIGINAL_HOME;
  process.env.PATH = ORIGINAL_PATH;
  delete process.env.TEST_VAR;
  delete process.env.ANOTHER_VAR;
  delete process.env.SPECIAL_1;
});

describe("resolveEnvVars", () => {
  it("replaces a single env var with its value", () => {
    const result = resolveEnvVars("{env:HOME}");
    expect(result).toBe(FIXED_HOME);
  });

  it("replaces multiple env vars in one string", () => {
    process.env.TEST_VAR = "test_value";
    const result = resolveEnvVars("echo {env:HOME} and {env:TEST_VAR}");
    expect(result).toBe(`echo ${FIXED_HOME} and test_value`);
  });

  it("leaves missing env var placeholder as-is and warns", () => {
    const result = resolveEnvVars("path/{env:NONEXISTENT_VAR_12345}");

    expect(result).toBe("path/{env:NONEXISTENT_VAR_12345}");
    expect(capturedWarnings.length).toBe(1);
    expect(JSON.stringify(capturedWarnings[0])).toContain("NONEXISTENT_VAR_12345");
  });

  it("resolves var at start of string", () => {
    process.env.TEST_VAR = "prefix";
    const result = resolveEnvVars("{env:TEST_VAR}/suffix");
    expect(result).toBe("prefix/suffix");
  });

  it("resolves var at middle of string", () => {
    process.env.TEST_VAR = "mid";
    const result = resolveEnvVars("before/{env:TEST_VAR}/after");
    expect(result).toBe("before/mid/after");
  });

  it("resolves var at end of string", () => {
    process.env.TEST_VAR = "trailing";
    const result = resolveEnvVars("value:{env:TEST_VAR}");
    expect(result).toBe("value:trailing");
  });

  it("passes through a string with no env vars unchanged", () => {
    const result = resolveEnvVars("just a regular string with no placeholders");
    expect(result).toBe("just a regular string with no placeholders");
  });

  it("handles empty string", () => {
    const result = resolveEnvVars("");
    expect(result).toBe("");
  });

  it("handles var names with underscores and digits", () => {
    process.env.SPECIAL_1 = "found";
    const result = resolveEnvVars("{env:SPECIAL_1}");
    expect(result).toBe("found");
  });

  it("does NOT support nested env var references", () => {
    const result = resolveEnvVars("{env:{env:HOME}}");
    expect(result).toBe("{env:{env:HOME}}");
  });

  it("does NOT support default value syntax", () => {
    const result = resolveEnvVars("{env:X:-default}");
    expect(result).toBe("{env:X:-default}");
  });
});

describe("resolveEnvVarsDeep", () => {
  it("resolves env vars in a flat object", () => {
    const obj = { home: "{env:HOME}", path: "{env:PATH}" };
    const result = resolveEnvVarsDeep(obj) as Record<string, string>;
    expect(result.home).toBe(FIXED_HOME);
    expect(result.path).toBe(ORIGINAL_PATH);
  });

  it("resolves env vars in nested objects", () => {
    const obj = { outer: { inner: "{env:HOME}" }, sibling: "static" };
    const result = resolveEnvVarsDeep(obj) as Record<string, unknown>;
    expect((result.outer as Record<string, string>).inner).toBe(FIXED_HOME);
    expect((result as Record<string, string>).sibling).toBe("static");
  });

  it("resolves env vars in arrays of strings", () => {
    process.env.TEST_VAR = "array_val";
    const arr = ["{env:HOME}", "{env:TEST_VAR}", "plain"];
    const result = resolveEnvVarsDeep(arr) as string[];
    expect(result[0]).toBe(FIXED_HOME);
    expect(result[1]).toBe("array_val");
    expect(result[2]).toBe("plain");
  });

  it("resolves env vars in nested arrays within objects", () => {
    process.env.TEST_VAR = "nested_array";
    const obj = { list: ["{env:HOME}", "{env:TEST_VAR}"] };
    const result = resolveEnvVarsDeep(obj) as Record<string, string[]>;
    expect(result.list[0]).toBe(FIXED_HOME);
    expect(result.list[1]).toBe("nested_array");
  });

  it("passes through objects with no env vars", () => {
    const obj = { a: 1, b: true, c: null, d: "hello" };
    const result = resolveEnvVarsDeep(obj) as Record<string, unknown>;
    expect(result.a).toBe(1);
    expect(result.b).toBe(true);
    expect(result.c).toBeNull();
    expect(result.d).toBe("hello");
  });

  it("preserves non-plain YAML containers instead of flattening them", () => {
    const stamp = new Date("2025-01-01T00:00:00.000Z");
    const bytes = new Uint8Array([104, 105]);
    const obj = { tools: stamp, binary: bytes, plain: { prompt: "{env:HOME}" } };
    const result = resolveEnvVarsDeep(obj) as Record<string, unknown>;
    expect(result.tools).toBe(stamp);
    expect(result.binary).toBe(bytes);
    expect((result.plain as Record<string, string>).prompt).toBe(FIXED_HOME);
  });

  it("handles null and undefined values", () => {
    expect(resolveEnvVarsDeep(null)).toBeNull();
    expect(resolveEnvVarsDeep(undefined)).toBeUndefined();
  });

  it("handles numeric and boolean primitives unchanged", () => {
    expect(resolveEnvVarsDeep(42)).toBe(42);
    expect(resolveEnvVarsDeep(true)).toBe(true);
    expect(resolveEnvVarsDeep(false)).toBe(false);
  });

  it("handles empty object and empty array", () => {
    expect(resolveEnvVarsDeep({})).toEqual({});
    expect(resolveEnvVarsDeep([])).toEqual([]);
  });

  it("keeps missing env var placeholder in deep resolve", () => {
    const obj = { x: "{env:MISSING_VAR_DEEP}" };
    const result = resolveEnvVarsDeep(obj) as Record<string, string>;
    expect(result.x).toBe("{env:MISSING_VAR_DEEP}");
    expect(capturedWarnings.length).toBe(1);
    expect(JSON.stringify(capturedWarnings[0])).toContain("MISSING_VAR_DEEP");
  });
});

describe("resolveEnvVarsDeep structural guards", () => {
  it("rejects circular object and array aliases", () => {
    const cyclicObject: Record<string, unknown> = { value: "{env:HOME}" };
    cyclicObject.self = cyclicObject;
    expect(() => resolveEnvVarsDeep(cyclicObject)).toThrow(/circular/i);

    const cyclicArray: unknown[] = [];
    cyclicArray.push(cyclicArray);
    expect(() => resolveEnvVarsDeep(cyclicArray)).toThrow(/circular/i);
  });

  it("rejects excessively deep nesting", () => {
    let nested: unknown = "leaf";
    for (let i = 0; i < 70; i++) nested = { nested };
    expect(() => resolveEnvVarsDeep(nested)).toThrow(/too deeply/i);
  });

  it("resolves shared acyclic aliases in both branches", () => {
    const shared = { home: "{env:HOME}" };
    const result = resolveEnvVarsDeep({ a: shared, b: shared }) as Record<string, { home: string }>;
    expect(result.a.home).toBe(FIXED_HOME);
    expect(result.b.home).toBe(FIXED_HOME);
  });
});
