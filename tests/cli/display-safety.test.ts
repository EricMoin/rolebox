import { describe, it, expect } from "vitest";
import { inspect } from "node:util";
import {
  escapeErrorForDisplay,
  escapeForDisplay,
  escapeMultilineForDisplay,
  formatUrlForDisplay,
  redactUrlForDisplay,
  sanitizeErrorForDisplay,
  sanitizeTextForDisplay,
  redactCredentialsInText,
  stringifyJsonForDisplay,
} from "../../src/cli/display-safety.ts";

const RAW_CONTROL_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u2028\u2029]/;

function visibleErrorText(error: unknown): string {
  const inspected = inspect(error, { depth: 20, breakLength: Infinity, maxStringLength: Infinity });
  const stack = error instanceof Error ? String(error.stack ?? "") : "";
  return `${inspected}\n${stack}`;
}

describe("escapeForDisplay", () => {
  it("leaves ordinary text byte-identical", () => {
    for (const value of ["plain", "role-name_1.2", "中文 ünïcode", "a b c"]) {
      expect(escapeForDisplay(value)).toBe(value);
    }
  });

  it("renders C0, DEL, C1 and line separators as uppercase hex escapes", () => {
    expect(escapeForDisplay("a\u0000b")).toBe("a\\x00b");
    expect(escapeForDisplay("a\nb\r\tc")).toBe("a\\x0Ab\\x0D\\x09c");
    expect(escapeForDisplay("esc\u001b[31m")).toBe("esc\\x1B[31m");
    expect(escapeForDisplay("del\u007f")).toBe("del\\x7F");
    expect(escapeForDisplay("c1\u0085\u009f")).toBe("c1\\x85\\x9F");
    expect(escapeForDisplay("sep\u2028para\u2029")).toBe("sep\\x2028para\\x2029");
  });

  it("coerces non-strings through String()", () => {
    expect(escapeForDisplay(42)).toBe("42");
    expect(escapeForDisplay(null)).toBe("null");
    expect(escapeForDisplay(undefined)).toBe("undefined");
  });

  it("redacts hostile URLs embedded in ordinary text and keeps the surrounding reason", () => {
    const output = escapeForDisplay(
      "failed for https://EXAMPLE_USER:EXAMPLE_SECRET@exa mple.com/a?q=1\u001b and \r\n",
    );
    expect(output).not.toContain("EXAMPLE_USER");
    expect(output).not.toContain("EXAMPLE_SECRET");
    expect(output).not.toContain("\u001b");
    expect(output).toContain("failed for https://***@exa mple.com/a?q=1");
    expect(output).toContain("\\x1B");
    expect(output).toContain("\\x0D\\x0A");
  });

  it("does not rewrite ordinary emails, ratios or slash paths", () => {
    for (const value of [
      "user@example.com",
      "contact user@example.com, ratio 3:4",
      "ratio 3:4, scale 16:9",
      "/usr/local/lib/node_modules",
      "provider/model",
    ]) {
      expect(escapeForDisplay(value)).toBe(value);
      expect(sanitizeTextForDisplay(value)).toBe(value);
      expect(redactCredentialsInText(value)).toBe(value);
    }
  });

  it("preserves surrounding text when redacting composite scheme-less credentials", () => {
    const cases: Array<[string, string]> = [
      [
        'task_duration_ms{source="EXAMPLE_USER:EXAMPLE_SECRET@example.com/hist"}',
        'task_duration_ms{source="***@example.com/hist"}',
      ],
      [
        "metric{endpoint=EXAMPLE_USER:EXAMPLE_SECRET@example.com}",
        "metric{endpoint=***@example.com}",
      ],
    ];
    for (const [input, expected] of cases) {
      for (const [name, helper] of [
        ["escapeForDisplay", escapeForDisplay],
        ["sanitizeTextForDisplay", sanitizeTextForDisplay],
        ["redactCredentialsInText", redactCredentialsInText],
      ] as const) {
        const output = helper(input);
        expect(output, `${name} ${input}`).toBe(expected);
        expect(output, `${name} ${input}`).not.toContain("EXAMPLE_USER");
        expect(output, `${name} ${input}`).not.toContain("EXAMPLE_SECRET");
      }
      const parsed = JSON.parse(stringifyJsonForDisplay({ value: input })) as { value: string };
      expect(parsed.value, input).toBe(expected);
      expect(parsed.value, input).not.toContain("EXAMPLE_USER");
      expect(parsed.value, input).not.toContain("EXAMPLE_SECRET");
    }
  });

  it("redacts the whole scheme-less userinfo for Unicode and URL-punctuation usernames", () => {
    const cases: Array<{ input: string; expected: string; leaks: string[] }> = [
      { input: "用户名:密码@host/unicode", expected: "***@host/unicode", leaks: ["用户名", "密码"] },
      { input: "user~name:secret@host/tilde", expected: "***@host/tilde", leaks: ["user~name", "secret"] },
      { input: "user!name:secret@host/bang", expected: "***@host/bang", leaks: ["user!name", "secret"] },
    ];
    const helpers = [
      ["escapeForDisplay", escapeForDisplay],
      ["sanitizeTextForDisplay", sanitizeTextForDisplay],
      ["redactCredentialsInText", redactCredentialsInText],
    ] as const;

    for (const { input, expected, leaks } of cases) {
      for (const [name, helper] of helpers) {
        const output = helper(input);
        expect(output, `${name} ${input}`).toBe(expected);
        for (const leak of leaks) expect(output, `${name} ${input}`).not.toContain(leak);
      }

      for (const [composite, compositeExpected] of [
        [`task_duration_ms{source="${input}"}`, `task_duration_ms{source="${expected}"}`],
        [`metric{endpoint=${input}}`, `metric{endpoint=${expected}}`],
      ] as const) {
        for (const [name, helper] of helpers) {
          const output = helper(composite);
          expect(output, `${name} ${composite}`).toBe(compositeExpected);
          for (const leak of leaks) expect(output, `${name} ${composite}`).not.toContain(leak);
        }
      }

      const rawJson = stringifyJsonForDisplay({ [input]: input, normal: "ok" });
      for (const leak of leaks) expect(rawJson, input).not.toContain(leak);
      const parsed = JSON.parse(rawJson) as Record<string, unknown>;
      expect(parsed, input).toEqual({ [expected]: expected, normal: "ok" });
    }

    const ordinarySpecs = [
      "my-registry:my-role@2.0.0",
      'my-registry:my-role@2.0.0="spec"',
    ];
    for (const spec of ordinarySpecs) {
      for (const [name, helper] of helpers) {
        expect(helper(spec), `${name} ${spec}`).toBe(spec);
      }
      expect(JSON.parse(stringifyJsonForDisplay({ [spec]: spec })), spec).toEqual({ [spec]: spec });
    }
  });

  it("keeps ordinary role-spec field syntax byte-identical while redacting real credentials", () => {
    for (const text of [
      'my-registry:my-role@2.0.0="spec"',
      'my-registry:my-role@latest="v"',
      'my-registry:my-role@1.2.3-rc.1="pre"',
    ]) {
      expect(escapeForDisplay(text), text).toBe(text);
      expect(sanitizeTextForDisplay(text), text).toBe(text);
      expect(redactCredentialsInText(text), text).toBe(text);
    }
    expect(escapeForDisplay('source="EXAMPLE_USER:EXAMPLE_SECRET@example.com/hist"')).toBe(
      'source="***@example.com/hist"',
    );
    expect(escapeForDisplay('endpoint="https://EXAMPLE_USER:EXAMPLE_SECRET@example.com/x"')).toBe(
      'endpoint="https://***@example.com/x"',
    );
  });
});

describe("escapeMultilineForDisplay", () => {
  it("keeps newline structure and escapes/redacts every line", () => {
    const output = escapeMultilineForDisplay(
      "line1\u001b[31m\nline2 https://user:EXAMPLE_SECRET@example.com/x\r\t\nline3\u2028",
    );
    const lines = output.split("\n");
    expect(lines).toHaveLength(3);
    expect(lines[0]).toBe("line1\\x1B[31m");
    expect(lines[1]).toBe("line2 https://***@example.com/x\\x0D\\x09");
    expect(lines[2]).toBe("line3\\x2028");
    expect(output).not.toContain("EXAMPLE_SECRET");
    expect(RAW_CONTROL_RE.test(output)).toBe(false);
  });

  it("coerces non-string values like escapeForDisplay", () => {
    expect(escapeMultilineForDisplay(42)).toBe("42");
    expect(escapeMultilineForDisplay(null)).toBe("null");
    expect(escapeMultilineForDisplay("")).toBe("");
  });
});

describe("redactUrlForDisplay", () => {
  it("returns a credential-free URL unchanged byte-for-byte", () => {
    const url = "https://example.com/path/%E4%B8%AD?q=a%20b#frag";
    expect(redactUrlForDisplay(url)).toBe(url);
  });

  it("removes the password and replaces userinfo with ***", () => {
    const output = redactUrlForDisplay("https://user:s3cret@example.com/path?q=1");
    expect(output).not.toContain("s3cret");
    expect(output).not.toContain("user:");
    expect(output).toContain("***@example.com");
    const parsed = new URL(output);
    expect(parsed.password).toBe("");
    expect(parsed.hostname).toBe("example.com");
    expect(parsed.pathname).toBe("/path");
    expect(parsed.search).toBe("?q=1");
  });

  it("redacts username-only and password-only forms", () => {
    for (const url of [
      "https://token@example.com/repo",
      "https://:s3cret@example.com/repo",
    ]) {
      const output = redactUrlForDisplay(url);
      expect(output).not.toContain("s3cret");
      expect(output).toContain("***@example.com");
      expect(new URL(output).password).toBe("");
    }
  });

  it("escapes control characters when the value is not a parseable URL", () => {
    const input = "not a url\u001b[31m\nnext";
    const output = redactUrlForDisplay(input);
    expect(output).toBe("not a url\\x1B[31m\\x0Anext");
    expect(output).not.toContain("\u001b");
  });

  it("redacts credentials in unparseable URLs while keeping the diagnostic host", () => {
    const cases = [
      {
        input: "https://EXAMPLE_USER:EXAMPLE_SECRET@exa mple.com/a",
        keeps: ["https://***@exa mple.com/a"],
      },
      {
        input: "https://EXAMPLE_USER:EXAMPLE_SECRET@[not-ipv6]/a",
        keeps: ["***@[not-ipv6]/a"],
      },
      {
        input: "https://EXAMPLE_USER:EXAMPLE_SECRET@[::1/a",
        keeps: ["***@[::1/a"],
      },
      {
        input: "https://EXAMPLE_USER:EXAMPLE_SECRET@exa\u0007mple.com/path\u001b\u2028\u0085",
        keeps: ["***@", "mple.com", "\\x07", "\\x1B", "\\x2028", "\\x85"],
      },
    ];
    for (const { input, keeps } of cases) {
      const output = redactUrlForDisplay(input);
      expect(output, input).not.toContain("EXAMPLE_USER");
      expect(output, input).not.toContain("EXAMPLE_SECRET");
      expect(RAW_CONTROL_RE.test(output), input).toBe(false);
      for (const fragment of keeps) expect(output, input).toContain(fragment);
      expect(JSON.parse(JSON.stringify(output))).toBe(output);
      expect(formatUrlForDisplay(input)).toBe(output);
    }
  });

  it("redacts truncated schemes and scheme-less userinfo fragments", () => {
    const cases: Array<[string, string]> = [
      ["https:/EXAMPLE_USER:EXAMPLE_SECRET@example.com/registry.yaml", "***@example.com/registry.yaml"],
      ["//EXAMPLE_USER:EXAMPLE_SECRET@example.com/a", "//***@example.com/a"],
      ["EXAMPLE_USER:EXAMPLE_SECRET@example.com/a", "***@example.com/a"],
    ];
    for (const [input, expected] of cases) {
      for (const output of [
        redactUrlForDisplay(input),
        formatUrlForDisplay(input),
        escapeForDisplay(input),
      ]) {
        expect(output, input).not.toContain("EXAMPLE_USER");
        expect(output, input).not.toContain("EXAMPLE_SECRET");
        expect(output, input).toContain(expected);
      }
    }
  });

  it("redacts scheme-less Unicode and URL-punctuation usernames through the URL helpers", () => {
    const cases: Array<{ input: string; expected: string; leaks: string[] }> = [
      { input: "用户名:密码@host/unicode", expected: "***@host/unicode", leaks: ["用户名", "密码"] },
      { input: "user~name:secret@host/tilde", expected: "***@host/tilde", leaks: ["user~name", "secret"] },
      { input: "user!name:secret@host/bang", expected: "***@host/bang", leaks: ["user!name", "secret"] },
    ];
    for (const { input, expected, leaks } of cases) {
      for (const [name, output] of [
        ["redactUrlForDisplay", redactUrlForDisplay(input)],
        ["formatUrlForDisplay", formatUrlForDisplay(input)],
        ["escapeForDisplay", escapeForDisplay(input)],
      ] as const) {
        expect(output, `${name} ${input}`).toBe(expected);
        for (const leak of leaks) expect(output, `${name} ${input}`).not.toContain(leak);
      }
    }
  });

  it("redacts bracket, multi-slash, backslash and scheme-less malformed userinfo", () => {
    const cases: Array<{ input: string; keeps: string[]; control?: boolean }> = [
      {
        input: "https://[bad/EXAMPLE_USER:EXAMPLE_SECRET@host/a",
        keeps: ["https://***@host/a"],
      },
      {
        input: "///EXAMPLE_USER:EXAMPLE_SECRET@host/a",
        keeps: ["///***@host/a"],
      },
      {
        input: "https:\\\\EXAMPLE_USER:EXAMPLE_SECRET@host/a",
        keeps: ["***@host/a"],
      },
      { input: ":EXAMPLE_SECRET@host/a", keeps: ["***@host/a"] },
      { input: "EXAMPLE USER:EXAMPLE_SECRET@host/a", keeps: ["***@host/a"] },
      {
        input: "https://\u0000EXAMPLE_USER NAME:EXAMPLE_SECRET@[bad]/a\u001b\u2028\u2029\u0085",
        keeps: ["https://***@[bad]/a", "\\x1B", "\\x2028", "\\x2029", "\\x85"],
        control: true,
      },
    ];
    for (const { input, keeps, control } of cases) {
      for (const [name, output] of [
        ["escapeForDisplay", escapeForDisplay(input)],
        ["redactUrlForDisplay", redactUrlForDisplay(input)],
        ["formatUrlForDisplay", formatUrlForDisplay(input)],
        ["redactCredentialsInText", redactCredentialsInText(input)],
      ] as const) {
        expect(output, `${name} ${input}`).not.toContain("EXAMPLE_USER");
        expect(output, `${name} ${input}`).not.toContain("EXAMPLE_SECRET");
        expect(output, `${name} ${input}`).toContain("***@");
        if (control && name !== "redactCredentialsInText") {
          expect(RAW_CONTROL_RE.test(output), `${name} ${input}`).toBe(false);
          for (const fragment of keeps) expect(output, `${name} ${input}`).toContain(fragment);
        } else if (!control) {
          for (const fragment of keeps) expect(output, `${name} ${input}`).toContain(fragment);
        }
      }
      const json = stringifyJsonForDisplay({ value: input });
      expect(json, input).not.toContain("EXAMPLE_USER");
      expect(json, input).not.toContain("EXAMPLE_SECRET");
      const parsed = (JSON.parse(json) as { value: string }).value;
      expect(parsed, input).toContain("***@");
      expect(parsed, input).not.toContain("EXAMPLE_USER");
      expect(parsed, input).not.toContain("EXAMPLE_SECRET");
      if (!control) for (const fragment of keeps) expect(parsed, input).toContain(fragment);
    }
  });

  it("keeps credential-free URLs byte-identical, including an @ inside the path", () => {
    for (const url of [
      "https://example.com/path/%E4%B8%AD?q=a%20b#frag",
      "https://example.com/users/user@example.com/repo.git",
      "https://example.com/callback?next=user:pass@example.com",
      "https://example.com/cb#x:y@z",
      "https://example.com/a:b@c",
      "file:///tmp/a:b@c",
      "https://[::1]:8443/a",
      "http://localhost:8080/registry.yaml",
      "https://EXAMPLE.com/A/B?x=1#F",
    ]) {
      expect(redactUrlForDisplay(url), url).toBe(url);
      expect(formatUrlForDisplay(url), url).toBe(url);
      expect(escapeForDisplay(url), url).toBe(url);
    }
  });

  // Regression gap reported by the review: the fix1 fallback returned malformed
  // URLs as-is, so a whitespace-containing userinfo (allowed-but-deformed input)
  // still reached terminals and JSON.
  it("redacts whitespace-bearing username-only userinfo in parseable and malformed URLs", () => {
    const parseable = "https://EXAMPLE_USER NAME@example.com/a";
    expect(escapeForDisplay(parseable)).not.toContain("EXAMPLE_USER");
    expect(escapeForDisplay(parseable)).toContain("***@example.com/a");

    for (const input of [
      "https://EXAMPLE_USER NAME@exa mple.com/a",
      "//EXAMPLE_USER NAME@exa mple.com/a",
    ]) {
      for (const output of [
        escapeForDisplay(input),
        redactUrlForDisplay(input),
        formatUrlForDisplay(input),
      ]) {
        expect(output, input).not.toContain("EXAMPLE_USER");
        expect(output, input).toContain("***@");
      }
    }
  });

  it("redacts the whole userinfo when whitespace precedes a colon/password pair", () => {
    const input = "https://EXAMPLE_USER NAME:EXAMPLE_SECRET@exa mple.com/a";
    for (const output of [
      escapeForDisplay(input),
      redactUrlForDisplay(input),
      formatUrlForDisplay(input),
    ]) {
      expect(output, input).not.toContain("EXAMPLE_USER");
      expect(output, input).not.toContain("EXAMPLE_SECRET");
      expect(output, input).toContain("***@exa mple.com/a");
    }
  });

  // The authority scan must not give up when the first character after the
  // scheme is whitespace: that is still an (unparseable) URL with userinfo,
  // and every display/JSON helper has to redact it while keeping the reason.
  it("redacts userinfo that follows whitespace after the URL prefix", () => {
    const cases: Array<{ input: string; host: string; control?: boolean }> = [
      { input: "https:// EXAMPLE_USER@exa mple.com/a", host: "exa mple.com/a" },
      {
        input: "https:// EXAMPLE_USER NAME:EXAMPLE_SECRET@exa mple.com/a",
        host: "exa mple.com/a",
      },
      { input: "https:// EXAMPLE_USER@example.com/a", host: "example.com/a" },
      { input: "// EXAMPLE_USER@example.com/a", host: "example.com/a" },
      {
        input: "// EXAMPLE_USER NAME:EXAMPLE_SECRET@example.com/a",
        host: "example.com/a",
      },
      {
        input: "https:/ EXAMPLE_USER NAME:EXAMPLE_SECRET@[bad]/a\u001b\u2028\u2029\u0085",
        host: "[bad]/a",
        control: true,
      },
    ];
    for (const { input, host, control } of cases) {
      for (const [name, output] of [
        ["escapeForDisplay", escapeForDisplay(input)],
        ["redactUrlForDisplay", redactUrlForDisplay(input)],
        ["formatUrlForDisplay", formatUrlForDisplay(input)],
        ["redactCredentialsInText", redactCredentialsInText(input)],
      ] as const) {
        expect(output, `${name} ${input}`).not.toContain("EXAMPLE_USER");
        expect(output, `${name} ${input}`).not.toContain("EXAMPLE_SECRET");
        expect(output, `${name} ${input}`).toContain("***@");
        expect(output, `${name} ${input}`).toContain(host);
        if (control && name !== "redactCredentialsInText") {
          expect(RAW_CONTROL_RE.test(output), `${name} ${input}`).toBe(false);
          expect(output, `${name} ${input}`).toContain("\\x1B");
          expect(output, `${name} ${input}`).toContain("\\x2029");
          expect(output, `${name} ${input}`).toContain("\\x85");
        }
      }
      const json = stringifyJsonForDisplay({ value: input });
      expect(json, input).not.toContain("EXAMPLE_USER");
      expect(json, input).not.toContain("EXAMPLE_SECRET");
      const parsed: unknown = JSON.parse(json);
      expect((parsed as { value: string }).value, input).toContain("***@");
      expect((parsed as { value: string }).value, input).toContain(host);
    }
  });

  it("applies the same credential contract to embedded text for every URL helper", () => {
    const helpers = { escapeForDisplay, redactUrlForDisplay, formatUrlForDisplay };
    const hostile = {
      input: "failed for https://EXAMPLE_USER:EXAMPLE_SECRET@exa mple.com/a?q=1 (retry)",
      keeps: ["failed for https://***@exa mple.com/a?q=1 (retry)"],
    };
    for (const [name, helper] of Object.entries(helpers)) {
      const output = helper(hostile.input);
      expect(output, name).toBe(hostile.keeps[0]);
      expect(output, name).not.toContain("EXAMPLE_USER");
      expect(output, name).not.toContain("EXAMPLE_SECRET");
      for (const fragment of hostile.keeps) expect(output, name).toContain(fragment);
      expect(redactCredentialsInText(hostile.input), name).toBe(hostile.keeps[0]);
    }
    for (const ordinary of [
      "contact user@example.com, ratio 3:4",
      "ratio 3:4, scale 16:9, 1:2",
      "git@github.com:owner/repo",
      "my-registry:my-role@2.0.0",
      "my-registry:my-role@1.2.3-rc.1",
      "my-registry:my-role@1.2.3+build.5",
      "my-registry:my-role@latest",
      "/usr/local/lib/node_modules",
      "C:\\Users\\example\\roles",
    ]) {
      for (const [name, helper] of Object.entries(helpers)) {
        expect(helper(ordinary), `${name} ${ordinary}`).toBe(ordinary);
      }
      expect(redactCredentialsInText(ordinary), ordinary).toBe(ordinary);
      const parsed = JSON.parse(stringifyJsonForDisplay({ value: ordinary })) as { value: string };
      expect(parsed.value, ordinary).toBe(ordinary);
    }
  });

  it("keeps composite specs with semver pre-release and build metadata byte-identical", () => {
    const specs = [
      "my-registry:my-role@1.2.3-alpha+build.5",
      "custom:role@2.0.0-rc.1+exp.sha.5114f85",
      "v1:role@0.0.0-20240101.abc+meta",
    ];
    const helpers = {
      escapeForDisplay,
      redactUrlForDisplay,
      formatUrlForDisplay,
      redactCredentialsInText,
      sanitizeTextForDisplay,
    };
    for (const spec of specs) {
      for (const [name, helper] of Object.entries(helpers)) {
        expect(helper(spec), `${name} ${spec}`).toBe(spec);
      }
      const parsed = JSON.parse(stringifyJsonForDisplay({ value: spec })) as { value: string };
      expect(parsed.value, spec).toBe(spec);
    }
  });
});

describe("sanitizeTextForDisplay", () => {
  it("leaves ordinary text unchanged and redacts every URL userinfo form", () => {
    expect(sanitizeTextForDisplay("plain reason: provider/model")).toBe("plain reason: provider/model");
    expect(sanitizeTextForDisplay(
      "failed for https://user:EXAMPLE_SECRET@example.com/a?q=1 and ssh://token@host/repo",
    )).toBe("failed for https://***@example.com/a?q=1 and ssh://***@host/repo");
    expect(sanitizeTextForDisplay("see https:/user:EXAMPLE_SECRET@example.com/registry.yaml")).toBe(
      "see https:/***@example.com/registry.yaml",
    );
  });

  it("redacts credentials whose URL scheme was truncated away and leaves ordinary text alone", () => {
    expect(sanitizeTextForDisplay(
      "line 1 | ... aa:EXAMPLE_SECRET@example.com/registry.yaml\u001b",
    )).toBe("line 1 | ... ***@example.com/registry.yaml\\x1B");
    // Email addresses and ratios have no userinfo colon and must survive.
    expect(sanitizeTextForDisplay("contact user@example.com, ratio 3:4")).toBe(
      "contact user@example.com, ratio 3:4",
    );
  });

  it("redacts unparseable URLs embedded in a diagnostic sentence", () => {
    const output = sanitizeTextForDisplay(
      "reason: https://EXAMPLE_USER:EXAMPLE_SECRET@exa mple.com/a\u001b (retry)",
    );
    expect(output).not.toContain("EXAMPLE_USER");
    expect(output).not.toContain("EXAMPLE_SECRET");
    expect(RAW_CONTROL_RE.test(output)).toBe(false);
    expect(output).toBe("reason: https://***@exa mple.com/a\\x1B (retry)");
  });

  it("escapes C0/C1/U+2028/U+2029 after redaction", () => {
    const output = sanitizeTextForDisplay(
      "boom\u001b[31m\u0007 https://u:p@example.com/x\u2028next\u009f",
    );
    expect(RAW_CONTROL_RE.test(output)).toBe(false);
    expect(output).toContain("\\x1B[31m\\x07");
    expect(output).toContain("\\x2028");
    expect(output).toContain("\\x9F");
    expect(output).toContain("***@example.com");
    expect(output).not.toContain("u:p@");
  });

  it("redacts bare userinfo whose password is the mask characters without leaking the username", () => {
    const helpers = {
      escapeForDisplay,
      sanitizeTextForDisplay,
      redactCredentialsInText,
    };
    const cases: ReadonlyArray<readonly [string, string, string]> = [
      ["user:***@host/path", "***@host/path", "user"],
      ["endpoint:***@example.com", "***@example.com", "endpoint"],
    ];
    for (const [input, expected, username] of cases) {
      for (const [name, helper] of Object.entries(helpers)) {
        const output = helper(input);
        expect(output, `${name} ${input}`).toBe(expected);
        expect(output, `${name} ${input}`).not.toContain(username);
      }
      const parsedValue = JSON.parse(stringifyJsonForDisplay({ value: input })) as { value: string };
      expect(parsedValue.value, input).toBe(expected);
      expect(parsedValue.value, input).not.toContain(username);
      const parsedKey = JSON.parse(stringifyJsonForDisplay({ [input]: "kept" })) as Record<string, unknown>;
      expect(Object.keys(parsedKey), input).toEqual([expected]);
      expect(Object.keys(parsedKey).join(" "), input).not.toContain(username);
    }
  });

  it("is idempotent for already-masked labels and JSON", () => {
    for (const masked of [
      "***@example.com",
      "https://***@example.com/x",
      'source="***@example.com/hist"',
      '{"key":"***@example.com"}',
    ]) {
      expect(sanitizeTextForDisplay(masked), masked).toBe(masked);
      const once = sanitizeTextForDisplay(masked);
      expect(sanitizeTextForDisplay(once), masked).toBe(once);
    }

    const json = stringifyJsonForDisplay({
      "https://EXAMPLE_USER:EXAMPLE_SECRET@example.com/key": "credential",
      endpoint: "https://user:SECRET@example.com/x",
      normal: "ok",
    });
    expect(stringifyJsonForDisplay(JSON.parse(json))).toBe(json);
  });
});

describe("sanitizeErrorForDisplay", () => {
  it("keeps the diagnostic chain but strips raw fields, names, messages and stacks", () => {
    const inner = new Error("inner https://user:INNER_SECRET@example.com/x\u001b[0m\u2028");
    const outer = new Error("outer https://user:OUTER_SECRET@example.com/y\u0007", { cause: inner });
    outer.name = "Hostile\u001b[31mError";
    Object.assign(outer, { path: "/private/OUTER_SECRET/role.yaml", code: "EACCES" });

    const safe = sanitizeErrorForDisplay(outer);
    const text = visibleErrorText(safe);

    expect(RAW_CONTROL_RE.test(text)).toBe(false);
    expect(text).not.toContain("OUTER_SECRET");
    expect(text).not.toContain("INNER_SECRET");
    expect(text).not.toContain("/private/OUTER_SECRET/role.yaml");
    expect(text).toContain("outer https://***@example.com/y\\x07");
    expect(text).toContain("inner https://***@example.com/x\\x1B[0m\\x2028");
    expect(text).toContain("[cause]:");
    expect(safe.name).toBe("Hostile\\x1B[31mError");
    expect(safe.cause).toBeInstanceOf(Error);
    expect((safe.cause as Error).cause).toBeUndefined();
  });

  it("terminates on cyclic causes and truncates very deep chains", () => {
    const cyclicA = new Error("A https://user:CYCLE_SECRET@example.com/a");
    const cyclicB = new Error("B", { cause: cyclicA });
    Object.defineProperty(cyclicA, "cause", { value: cyclicB, writable: true, configurable: true });
    const cyclic = sanitizeErrorForDisplay(cyclicA);
    expect(RAW_CONTROL_RE.test(visibleErrorText(cyclic))).toBe(false);
    expect(visibleErrorText(cyclic)).not.toContain("CYCLE_SECRET");
    expect(visibleErrorText(cyclic)).toContain("***@example.com");

    let deep: Error = new Error("deep-0");
    for (let i = 1; i < 12; i++) deep = new Error(`deep-${i}`, { cause: deep });
    const safeDeep = sanitizeErrorForDisplay(deep);
    let depth = 0;
    for (let current: unknown = safeDeep; current !== undefined; current = (current as Error).cause) {
      depth++;
      expect(depth).toBeLessThanOrEqual(20);
    }
    // Depth cap stops expansion instead of throwing or looping forever.
    expect(depth).toBeLessThan(12);
  });

  it("rebuilds a safe chain for unparseable URLs and broken IPv6 causes", () => {
    const inner = new Error(
      "inner https://EXAMPLE_USER:EXAMPLE_SECRET@[bad]/a\u001b\u2028",
    );
    const outer = new Error(
      "outer https://EXAMPLE_USER:EXAMPLE_SECRET@exa mple.com/a\u0007",
      { cause: inner },
    );
    const safe = sanitizeErrorForDisplay(outer);
    const text = visibleErrorText(safe);
    expect(RAW_CONTROL_RE.test(text)).toBe(false);
    expect(text).not.toContain("EXAMPLE_USER");
    expect(text).not.toContain("EXAMPLE_SECRET");
    expect(text).toContain("https://***@exa mple.com/a\\x07");
    expect(text).toContain("https://***@[bad]/a\\x1B\\x2028");
    expect(text).toContain("[cause]:");
    expect(RAW_CONTROL_RE.test(visibleErrorText(safe.cause))).toBe(false);
  });

  it("preserves non-Error thrown values as a plain Error message", () => {
    const safe = sanitizeErrorForDisplay("boom https://u:SECRET@example.com\u0007");
    expect(safe).toBeInstanceOf(Error);
    expect(safe.message).not.toContain("SECRET");
    expect(safe.message).toContain("***@example.com");
    expect(safe.cause).toBeUndefined();
  });
});

describe("JSON display helpers", () => {
  it("redacts embedded URL userinfo without changing ordinary values or controls", () => {
    const output = stringifyJsonForDisplay({
      normal: "https://example.com/a?q=1",
      email: "user@example.com",
      ratio: "3:4",
      controls: "line\n\u001b",
      secret: "see https://EXAMPLE_USER:EXAMPLE_SECRET@example.com/a",
    });
    const parsed = JSON.parse(output);
    expect(parsed.normal).toBe("https://example.com/a?q=1");
    expect(parsed.email).toBe("user@example.com");
    expect(parsed.ratio).toBe("3:4");
    expect(parsed.controls).toBe("line\n\u001b");
    expect(parsed.secret).not.toContain("EXAMPLE_USER");
    expect(parsed.secret).not.toContain("EXAMPLE_SECRET");
    expect(parsed.secret).toContain("***@example.com/a");
  });

  it("redacts a whitespace-bearing username-only URL in JSON values", () => {
    const parsed = JSON.parse(stringifyJsonForDisplay({
      value: "https://EXAMPLE_USER NAME@example.com/a",
    }));
    expect(parsed.value).not.toContain("EXAMPLE_USER");
    expect(parsed.value).toContain("***@example.com/a");
  });

  it("redacts credential-shaped object keys at every depth and leaves ordinary keys unchanged", () => {
    const input = {
      normal: "ok",
      "user@example.com": "email-key",
      "my-registry:my-role@2.0.0": "spec-key",
      "https://example.com/plain": "plain-url",
      "https://EXAMPLE_USER:EXAMPLE_SECRET@example.com/top": "top",
      "https://ONLY_USER@example.com/username": "username",
      "https://:ONLY_PASSWORD@example.com/password": "password",
      nested: {
        "EXAMPLE_USER:EXAMPLE_SECRET@example.com/bare": "bare",
        "3:4": "ratio",
      },
      list: [
        { "https://EXAMPLE_USER:EXAMPLE_SECRET@example.com/in-array": "array" },
      ],
    };

    const output = stringifyJsonForDisplay(input);
    expect(output).not.toContain("EXAMPLE_USER");
    expect(output).not.toContain("EXAMPLE_SECRET");
    expect(output).not.toContain("ONLY_USER");
    expect(output).not.toContain("ONLY_PASSWORD");
    const parsed = JSON.parse(output) as Record<string, unknown>;
    expect(Object.keys(parsed).sort()).toEqual([
      "https://***@example.com/password",
      "https://***@example.com/top",
      "https://***@example.com/username",
      "https://example.com/plain",
      "list",
      "my-registry:my-role@2.0.0",
      "nested",
      "normal",
      "user@example.com",
    ].sort());
    expect(parsed.normal).toBe("ok");
    expect(parsed["user@example.com"]).toBe("email-key");
    expect(parsed["my-registry:my-role@2.0.0"]).toBe("spec-key");
    expect(parsed["https://example.com/plain"]).toBe("plain-url");
    expect(parsed["https://***@example.com/top"]).toBe("top");
    expect(parsed["https://***@example.com/username"]).toBe("username");
    expect(parsed["https://***@example.com/password"]).toBe("password");

    const nested = parsed.nested as Record<string, unknown>;
    expect(nested["***@example.com/bare"]).toBe("bare");
    expect(nested["3:4"]).toBe("ratio");
    const list = parsed.list as Array<Record<string, unknown>>;
    expect(list[0]!["https://***@example.com/in-array"]).toBe("array");
    expect(output).toBe(stringifyJsonForDisplay(input));
  });

  it("resolves colliding credential-shaped keys deterministically without dropping entries", () => {
    const input = {
      "https://EXAMPLE_USER:EXAMPLE_SECRET@example.com/shared": "credential-a",
      "https://OTHER_USER:OTHER_SECRET@example.com/shared": "credential-b",
      "https://***@example.com/shared": "literal",
      normal: "untouched",
    };

    const output = stringifyJsonForDisplay(input);
    expect(output).not.toContain("EXAMPLE_USER");
    expect(output).not.toContain("EXAMPLE_SECRET");
    expect(output).not.toContain("OTHER_USER");
    expect(output).not.toContain("OTHER_SECRET");
    expect(output).toBe(stringifyJsonForDisplay(input));

    const parsed = JSON.parse(output) as Record<string, unknown>;
    expect(Object.entries(parsed)).toHaveLength(4);
    const keyByValue = new Map<unknown, string>(
      Object.entries(parsed).map(([key, value]) => [value, key]),
    );
    expect(keyByValue.size).toBe(4);
    // An ordinary key that happens to equal the redacted spelling stays intact.
    expect(parsed["https://***@example.com/shared"]).toBe("literal");
    expect(parsed.normal).toBe("untouched");
    const keyA = keyByValue.get("credential-a");
    const keyB = keyByValue.get("credential-b");
    expect(keyA).toBeDefined();
    expect(keyB).toBeDefined();
    expect(keyA).not.toBe(keyB);
    expect(keyA).not.toBe("https://***@example.com/shared");
    expect(keyB).not.toBe("https://***@example.com/shared");
    expect(keyA).toContain("***@example.com/shared");
    expect(keyB).toContain("***@example.com/shared");
    for (const key of Object.keys(parsed)) {
      expect(key).not.toContain("EXAMPLE_USER");
      expect(key).not.toContain("EXAMPLE_SECRET");
      expect(key).not.toContain("OTHER_USER");
      expect(key).not.toContain("OTHER_SECRET");
    }
  });

  it("preserves JSON.stringify semantics for dates, arrays, omitted values, toJSON, cycles and BigInt", () => {
    const parsed = JSON.parse(stringifyJsonForDisplay({
      date: new Date("2025-01-01T00:00:00.000Z"),
      array: [1, undefined, "x"],
      skipped: undefined,
      custom: {
        toJSON: () => ({ "https://EXAMPLE_USER:EXAMPLE_SECRET@example.com/custom": "v" }),
      },
    })) as Record<string, unknown>;
    expect(parsed).toEqual({
      date: "2025-01-01T00:00:00.000Z",
      array: [1, null, "x"],
      custom: { "https://***@example.com/custom": "v" },
    });

    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(() => stringifyJsonForDisplay(cyclic)).toThrow(/circular/i);
    expect(() => stringifyJsonForDisplay({ big: 1n })).toThrow(/BigInt/i);
  });

  it("preserves surrounding key text when a scheme-less credential is embedded in a key", () => {
    const rawKey = 'task_duration_ms{source="EXAMPLE_USER:EXAMPLE_SECRET@example.com/hist"}';
    const output = stringifyJsonForDisplay({ [rawKey]: 1 });
    expect(output).not.toContain("EXAMPLE_USER");
    expect(output).not.toContain("EXAMPLE_SECRET");
    const parsed = JSON.parse(output) as Record<string, unknown>;
    expect(Object.keys(parsed)).toEqual(['task_duration_ms{source="***@example.com/hist"}']);
    expect(parsed['task_duration_ms{source="***@example.com/hist"}']).toBe(1);
  });

  it("matches JSON.stringify for boxed primitives and still redacts wrapped strings", () => {
    const boxed = {
      falseFlag: new Boolean(false),
      trueFlag: new Boolean(true),
      zero: new Number(0),
      text: new String("text"),
      nested: [new Boolean(false), new Number(0), new String("x")],
    };
    const parsed = JSON.parse(stringifyJsonForDisplay(boxed)) as Record<string, unknown>;
    expect(parsed.falseFlag).toBe(false);
    expect(parsed.trueFlag).toBe(true);
    expect(parsed.zero).toBe(0);
    expect(parsed.text).toBe("text");
    expect(parsed.nested).toEqual([false, 0, "x"]);
    expect(parsed).toEqual(JSON.parse(JSON.stringify(boxed)));

    const wrapped = stringifyJsonForDisplay({
      secret: new String("https://EXAMPLE_USER:EXAMPLE_SECRET@example.com/wrapped"),
    });
    expect(wrapped).not.toContain("EXAMPLE_USER");
    expect(wrapped).not.toContain("EXAMPLE_SECRET");
    expect((JSON.parse(wrapped) as { secret: string }).secret).toBe(
      "https://***@example.com/wrapped",
    );

    expect(() => stringifyJsonForDisplay({ big: Object(1n) })).toThrow(/BigInt/i);
  });
});

describe("formatUrlForDisplay / escapeErrorForDisplay", () => {
  it("combines redaction and escaping without changing normal URLs", () => {
    expect(formatUrlForDisplay("https://example.com/a")).toBe("https://example.com/a");
    const output = formatUrlForDisplay("https://u:p@example.com/\u2028");
    expect(output).not.toContain("p@");
    expect(output).toContain("***@example.com");
  });

  it("escapes error messages and stringifies other thrown values", () => {
    expect(escapeErrorForDisplay(new Error("boom\u001b[31m\nline"))).toBe("boom\\x1B[31m\\x0Aline");
    expect(escapeErrorForDisplay("plain string")).toBe("plain string");
    expect(escapeErrorForDisplay(42)).toBe("42");
    expect(escapeErrorForDisplay({ message: "x" })).toBe("[object Object]");
  });
});
