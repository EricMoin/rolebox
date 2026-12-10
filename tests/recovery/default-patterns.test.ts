/**
 * Attack-focused tests for the extracted recovery default-pattern module.
 *
 * The ordered rule table, extraction precedence and every match boundary are
 * pinned here, plus the timestamp/raw/field-order contract the registry depends
 * on. The pattern set is a public behavior contract: a reordering or a lost
 * boundary would change recovery strategy selection.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  containsAnyInsensitive,
  createBuiltinErrorPatterns,
  extractErrorMessage,
  matchesAnyRegex,
  type ExtractedMessageRule,
} from "../../src/recovery/default-patterns.ts";
import { PatternRegistry, createDefaultPatterns } from "../../src/recovery/error-detection.ts";
import type { ErrorPattern, RecoveryError } from "../../src/recovery/types.ts";

afterEach(() => {
  vi.restoreAllMocks();
});

function patternNamed(patterns: readonly ErrorPattern[], name: string): ErrorPattern {
  const found = patterns.find((pattern) => pattern.name === name);
  if (found === undefined) throw new Error(`missing default pattern ${name}`);
  return found;
}

function matchOrThrow(pattern: ErrorPattern, error: unknown): RecoveryError {
  const match = pattern.match(error);
  if (match === null) throw new Error(`pattern ${pattern.name} did not match ${String(error)}`);
  return match;
}

describe("createDefaultPatterns ordered rule table", () => {
  it("returns exactly nine patterns in the locked name/category order", () => {
    const patterns = createDefaultPatterns();
    expect(patterns).toHaveLength(9);
    expect(patterns.map((pattern) => pattern.name)).toEqual([
      "api-error",
      "timeout",
      "tool-unavailable",
      "token-limit",
      "edit-not-found",
      "edit-multiple-matches",
      "edit-same-content",
      "json-parse-error",
      "empty-response",
    ]);
    expect(patterns.map((pattern) => pattern.category)).toEqual([
      "session_error",
      "session_error",
      "session_error",
      "context_window",
      "edit_error",
      "edit_error",
      "edit_error",
      "json_error",
      "empty_response",
    ]);
  });

  it("pins each rule's category, errorType, message and raw reference by index", () => {
    const patterns = createDefaultPatterns();
    const fixtures: Array<{ input: unknown; errorType: string; message: string }> = [
      { input: { message: "API failed", code: 500 }, errorType: "api_error", message: "API failed" },
      { input: "connection timeout", errorType: "timeout", message: "connection timeout" },
      { input: "unknown tool xyz", errorType: "unavailable_tool", message: "unknown tool xyz" },
      { input: "context window", errorType: "token_limit", message: "context window" },
      { input: "oldString not found", errorType: "oldstring_not_found", message: "oldString not found" },
      { input: "multiple matches", errorType: "multiple_matches", message: "multiple matches" },
      {
        input: "oldString and newString must be different",
        errorType: "same_content",
        message: "oldString and newString must be different",
      },
      { input: "invalid json", errorType: "json_parse", message: "invalid json" },
      {
        input: { output: "tiny" },
        errorType: "empty_output",
        message: "Tool output was empty or too short",
      },
    ];
    expect(fixtures).toHaveLength(patterns.length);
    vi.spyOn(Date, "now").mockReturnValue(1_234);
    fixtures.forEach((fixture, index) => {
      const match = matchOrThrow(patterns[index]!, fixture.input);
      expect(Object.keys(match)).toEqual(["category", "errorType", "message", "raw", "timestamp"]);
      expect(match.category).toBe(patterns[index]!.category);
      expect(match.errorType).toBe(fixture.errorType);
      expect(match.message).toBe(fixture.message);
      expect(match.raw).toBe(fixture.input);
      expect(match.timestamp).toBe(1_234);
    });
  });

  it("returns fresh arrays, pattern objects and matcher closures on every call", () => {
    const first = createDefaultPatterns();
    const second = createDefaultPatterns();
    expect(first).not.toBe(second);
    first.forEach((pattern, index) => {
      expect(pattern).not.toBe(second[index]);
      expect(pattern.match).not.toBe(second[index]!.match);
    });
    expect(new Set(first.map((pattern) => pattern.match)).size).toBe(first.length);
    first.pop();
    expect(createDefaultPatterns()).toHaveLength(9);
    expect(second).toHaveLength(9);
    expect(createBuiltinErrorPatterns().map((pattern) => pattern.name)).toEqual(
      second.map((pattern) => pattern.name),
    );
  });

  it("calls Date.now exactly once per successful match and not at all for misses", () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(77);
    const patterns = createDefaultPatterns();
    for (const pattern of patterns) {
      const match = matchOrThrow(pattern, {
        message: "timeout unknown tool context window oldString not found multiple matches oldString and newString must be different invalid json",
        code: 1,
        output: "",
      });
      expect(match.timestamp).toBe(77);
    }
    expect(now).toHaveBeenCalledTimes(9);

    now.mockClear();
    for (const pattern of patterns) {
      expect(pattern.match("a normal sufficiently long response")).toBeNull();
    }
    expect(now).not.toHaveBeenCalled();
  });
});

describe("extractErrorMessage precedence", () => {
  it("reads strings, Error instances and object fields in the fixed order", () => {
    expect(extractErrorMessage("direct string")).toBe("direct string");
    const error = new Error("Error.message wins");
    expect(extractErrorMessage(error)).toBe("Error.message wins");
    expect(extractErrorMessage({ message: "message", error: "error string", output: "out", title: "title" }))
      .toBe("message");
    expect(extractErrorMessage({ message: 7, error: "error string", output: "out", title: "title" }))
      .toBe("error string");
    expect(extractErrorMessage({ error: { message: "inner message", type: "inner type" }, output: "out" }))
      .toBe("inner message");
    expect(extractErrorMessage({ error: { message: 7, type: "inner type" }, title: "title" }))
      .toBe("inner type");
    expect(extractErrorMessage({ error: { message: 7, type: 8 }, output: "out", title: "title" }))
      .toBe("out");
    expect(extractErrorMessage({ title: "title" })).toBe("title");
  });

  it("keeps the empty-string and fallback cases exact", () => {
    expect(extractErrorMessage("")).toBe("");
    expect(extractErrorMessage(new Error(""))).toBe("");
    expect(extractErrorMessage({ message: "" })).toBe("");
    expect(extractErrorMessage({ error: { message: "" } })).toBe("");
    expect(extractErrorMessage({ error: { type: "" } })).toBe("");
    expect(extractErrorMessage(null)).toBe("");
    expect(extractErrorMessage(undefined)).toBe("");
    expect(extractErrorMessage(0)).toBe("0");
    expect(extractErrorMessage(false)).toBe("false");
    expect(extractErrorMessage({})).toBe("[object Object]");
  });
});

describe("containsAnyInsensitive and matchesAnyRegex helpers", () => {
  it("lowercases both sides and includes substrings", () => {
    expect(containsAnyInsensitive("A TIMEOUT Happened", ["timeout"])).toBe(true);
    expect(containsAnyInsensitive("etimedout", ["ETIMEDOUT"])).toBe(true);
    expect(containsAnyInsensitive("prefix deadline exceeded suffix", ["deadline exceeded"])).toBe(true);
    expect(containsAnyInsensitive("time_out", ["timeout"])).toBe(false);
    expect(containsAnyInsensitive("anything", [])).toBe(false);
  });

  it("uses the supplied regex flags and keeps repeated tests stateless", () => {
    const insensitive = /TIMEOUT/i;
    expect(matchesAnyRegex("timeout", [insensitive])).toBe(true);
    expect(matchesAnyRegex("timeout", [insensitive])).toBe(true);
    expect(matchesAnyRegex("timeout", [/TIMEOUT/])).toBe(false);
    expect(matchesAnyRegex("anything", [])).toBe(false);
  });

  it("exposes the rule shape the extracted module builds", () => {
    const rule: ExtractedMessageRule = {
      name: "timeout",
      category: "session_error",
      errorType: "timeout",
      match: (message) => containsAnyInsensitive(message, ["timeout"]),
    };
    expect(rule.match("TIMEOUT")).toBe(true);
  });
});

describe("extracted rule boundaries", () => {
  const patterns = createDefaultPatterns();
  const timeout = patternNamed(patterns, "timeout");
  const tool = patternNamed(patterns, "tool-unavailable");
  const token = patternNamed(patterns, "token-limit");
  const editNotFound = patternNamed(patterns, "edit-not-found");
  const editMultiple = patternNamed(patterns, "edit-multiple-matches");
  const editSame = patternNamed(patterns, "edit-same-content");
  const json = patternNamed(patterns, "json-parse-error");
  const empty = patternNamed(patterns, "empty-response");

  it.each(["timeout", "timed out", "deadline exceeded", "ETIMEDOUT"])(
    "timeout matches keyword %s regardless of case",
    (keyword) => {
      expect(timeout.match(keyword.toUpperCase())?.errorType).toBe("timeout");
      expect(timeout.match(`prefix ${keyword.toLowerCase()} suffix`)?.errorType).toBe("timeout");
    },
  );

  it.each([
    "tool not found",
    "the tool 'x' was not found",
    "Unknown Tool!",
    "UNAVAILABLE TOOL",
  ])("tool-unavailable matches %s", (message) => {
    expect(tool.match(message)?.errorType).toBe("unavailable_tool");
  });

  it("keeps the timeout/tool boundaries negative where the words differ", () => {
    expect(timeout.match("time out")).toBeNull();
    expect(timeout.match("deadline approached")).toBeNull();
    expect(timeout.match("timeout-free operation")?.errorType).toBe("timeout");
    for (const message of ["tool not present", "unknown utility", "tool\nnot found", "not found"]) {
      expect(tool.match(message)).toBeNull();
    }
  });

  it.each([
    "context_length_exceeded",
    "maximum context length",
    "reduce the length",
    "too many tokens",
    "token limit",
    "context window",
    "context_length",
    "maximum_tokens",
  ])("token-limit matches keyword %s case-insensitively", (keyword) => {
    expect(token.match(keyword.toUpperCase())?.errorType).toBe("token_limit");
  });

  it("rejects token-limit near-misses", () => {
    for (const message of ["max tokens reached", "context length", "token", "contextwindow"]) {
      expect(token.match(message)).toBeNull();
    }
    expect(token.match("CONTEXT_LENGTH")?.category).toBe("context_window");
  });

  it("matches the three edit rules with their exact case-sensitive substring sets", () => {
    expect(editNotFound.match("oldString not found")?.errorType).toBe("oldstring_not_found");
    expect(editNotFound.match("x oldString not found in content y")?.errorType).toBe("oldstring_not_found");
    expect(editNotFound.match("OLDSTRING NOT FOUND")).toBeNull();
    expect(editNotFound.match("oldstring not found")).toBeNull();
    expect(editMultiple.match("oldString found multiple times")?.errorType).toBe("multiple_matches");
    expect(editMultiple.match("there are multiple matches here")?.errorType).toBe("multiple_matches");
    expect(editMultiple.match("MULTIPLE MATCHES")).toBeNull();
    expect(editMultiple.match("oldString found multiple time")).toBeNull();
    expect(editSame.match("oldString and newString must be different")?.errorType).toBe("same_content");
    expect(editSame.match("OLDSTRING AND NEWSTRING MUST BE DIFFERENT")).toBeNull();
    expect(editSame.match("oldString and newString must be different!")?.errorType).toBe("same_content");
  });

  it.each([
    "Unexpected token '}'",
    "unexpected end of JSON input",
    "JSON parse error",
    "Invalid JSON in arguments",
    "Expected property name or '}'",
    "Unterminated string in JSON",
    "Unexpected trailing comma",
    "unescaped double quote",
  ])("json-parse-error matches regex seed %s", (message) => {
    expect(json.match(message)?.errorType).toBe("json_parse");
  });

  it("keeps the json regex boundaries (no dot-newline, no bare json word)", () => {
    for (const message of ["json", "unexpected json", "unescaped\nquote", "trailing spaces only"]) {
      expect(json.match(message)).toBeNull();
    }
    expect(json.match("invalid json")?.category).toBe("json_error");
  });

  it("enforces empty-response object/string length boundaries and distinct messages", () => {
    const objectCases: Array<[unknown, string | null]> = [
      [{ output: undefined }, "Tool output was empty or too short"],
      [{ output: 42 }, "Tool output was empty or too short"],
      [{ output: "    " }, "Tool output was empty or too short"],
      [{ output: "abcd" }, "Tool output was empty or too short"],
      [{ output: "   abc   " }, "Tool output was empty or too short"],
      [{ output: "abcde" }, null],
      [{ output: "abcdef", title: "x" }, null],
      [{}, "Tool output was empty or too short"],
      [[], "Tool output was empty or too short"],
      [[1, 2, 3, 4, 5], "Tool output was empty or too short"],
      [null, null],
      [42, null],
    ];
    for (const [input, expectedMessage] of objectCases) {
      const result = empty.match(input);
      if (expectedMessage === null) expect(result).toBeNull();
      else {
        expect(result?.message).toBe(expectedMessage);
        expect(result?.raw).toBe(input);
      }
    }
    const stringCases: Array<[string, string | null]> = [
      ["", "Response was empty or too short"],
      ["    ", "Response was empty or too short"],
      ["abcd", "Response was empty or too short"],
      [" abc ", "Response was empty or too short"],
      ["abcde", null],
      ["     abcde     ", null],
    ];
    for (const [input, expectedMessage] of stringCases) {
      const result = empty.match(input);
      if (expectedMessage === null) expect(result).toBeNull();
      else {
        expect(result?.message).toBe(expectedMessage);
        expect(result?.raw).toBe(input);
      }
    }
    expect(empty.match({ output: "  x  " })).toMatchObject({
      category: "empty_response",
      errorType: "empty_output",
    });
    expect(empty.match("  x  ")).toMatchObject({
      category: "empty_response",
      errorType: "empty_output",
    });
  });

  it("returns null for every extracted rule on an empty extracted message", () => {
    for (const pattern of patterns.slice(1, 8)) {
      expect(pattern.match("")).toBeNull();
      expect(pattern.match({ message: "" })).toBeNull();
    }
  });
});

describe("api-error boundary semantics", () => {
  const patterns = createDefaultPatterns();
  const api = patternNamed(patterns, "api-error");

  it("matches error.type, truthy code or truthy status with a non-empty extracted message", () => {
    expect(api.match({ message: "rate limited", error: { type: "rate_limit" } })?.errorType).toBe("api_error");
    expect(api.match({ message: "explicit undefined type", error: { type: undefined } })?.errorType)
      .toBe("api_error");
    expect(api.match({ message: "inherited type", error: Object.create({ type: "provider" }) })?.errorType)
      .toBe("api_error");
    expect(api.match({ message: "code", code: 429 })?.errorType).toBe("api_error");
    expect(api.match({ message: "code string", code: "E_X" })?.errorType).toBe("api_error");
    expect(api.match({ message: "status", status: "503" })?.errorType).toBe("api_error");
    expect(api.match({ message: "status number", status: 503 })?.errorType).toBe("api_error");
    const error = Object.assign(new Error("error instance"), { code: 500 });
    expect(api.match(error)?.errorType).toBe("api_error");
    expect(api.match({ code: 500 })?.message).toBe("[object Object]");
  });

  it("prefers the inner error.message for the record message", () => {
    const result = matchOrThrow(api, {
      message: "outer",
      error: { message: "inner", type: "t" },
      code: 1,
    });
    expect(result.message).toBe("outer");
    expect(matchOrThrow(api, { error: { message: "inner", type: "t", code: 1 } }).message).toBe("inner");
  });

  it("rejects falsy indicators, strings, arrays and empty extracted messages", () => {
    for (const input of [
      { message: "code zero", code: 0 },
      { message: "code empty", code: "" },
      { message: "status zero", status: 0 },
      { message: "status false", status: false },
      { message: "error string", error: "no type wrapper" },
      { message: "error object without type", error: { message: "inner" } },
      { message: "no indicator" },
      { message: "" },
      { message: "", code: 429 },
      "api error string",
      42,
      null,
      [],
    ]) {
      expect(api.match(input)).toBeNull();
    }
  });
});

describe("PatternRegistry ordering over the default patterns", () => {
  function registry(): PatternRegistry {
    const patterns = createDefaultPatterns();
    const result = new PatternRegistry();
    for (const pattern of patterns) result.register(pattern);
    return result;
  }

  const allMatch = {
    message:
      "timeout unknown tool context window oldString not found multiple matches " +
      "oldString and newString must be different invalid json",
    code: 500,
    output: "",
  };

  it("detect returns every match in registration order with exact categories/types", () => {
    const results = registry().detect(allMatch);
    expect(results.map((result) => `${result.category}/${result.errorType}`)).toEqual([
      "session_error/api_error",
      "session_error/timeout",
      "session_error/unavailable_tool",
      "context_window/token_limit",
      "edit_error/oldstring_not_found",
      "edit_error/multiple_matches",
      "edit_error/same_content",
      "json_error/json_parse",
      "empty_response/empty_output",
    ]);
    expect(results.every((result) => result.raw === allMatch)).toBe(true);
    expect(results[8]!.message).toBe("Tool output was empty or too short");
  });

  it("detectFirst picks the earliest registered matching pattern", () => {
    expect(registry().detectFirst(allMatch)?.errorType).toBe("api_error");
    expect(registry().detectFirst("invalid json after oldString not found")?.errorType)
      .toBe("oldstring_not_found");
    expect(registry().detectFirst("nothing notable here")).toBeNull();
    expect(registry().detectFirst("tiny")?.errorType).toBe("empty_output");
    expect(registry().detectFirst({ message: "context window", code: 0 })?.errorType).toBe("token_limit");
  });

  it("detectCategory filters before matching and reports the first same-category rule", () => {
    const patterns = registry();
    expect(patterns.detectCategory(allMatch, "session_error")?.errorType).toBe("api_error");
    expect(patterns.detectCategory({ ...allMatch, code: 0 }, "session_error")?.errorType).toBe("timeout");
    expect(patterns.detectCategory(allMatch, "context_window")?.errorType).toBe("token_limit");
    expect(patterns.detectCategory(allMatch, "edit_error")?.errorType).toBe("oldstring_not_found");
    expect(patterns.detectCategory(allMatch, "json_error")?.errorType).toBe("json_parse");
    expect(patterns.detectCategory(allMatch, "empty_response")?.errorType).toBe("empty_output");
    expect(patterns.detectCategory(allMatch, "guard_violation")).toBeNull();
    expect(patterns.detectCategory(allMatch, "tool_pair")).toBeNull();
  });

  it("detect timestamps each successful pattern once in rule order", () => {
    let clock = 100;
    vi.spyOn(Date, "now").mockImplementation(() => clock++);
    const results = registry().detect(allMatch);
    expect(results.map((result) => result.timestamp)).toEqual([100, 101, 102, 103, 104, 105, 106, 107, 108]);
    expect(clock).toBe(109);
  });

  it("keeps detect catching a throwing matcher while detectFirst/detectCategory continue", () => {
    const subject = new PatternRegistry();
    const calls: string[] = [];
    subject.register({
      name: "throws",
      category: "session_error",
      match: () => {
        calls.push("throws");
        throw new Error("matcher failed");
      },
    });
    subject.register({
      name: "matches",
      category: "session_error",
      match: () => {
        calls.push("matches");
        return { category: "session_error", errorType: "ok", message: "ok", timestamp: 1 };
      },
    });
    expect(subject.detect("x").map((result) => result.errorType)).toEqual(["ok"]);
    expect(subject.detectFirst("x")?.errorType).toBe("ok");
    expect(subject.detectCategory("x", "session_error")?.errorType).toBe("ok");
    expect(calls).toEqual(["throws", "matches", "throws", "matches", "throws", "matches"]);
  });
});
