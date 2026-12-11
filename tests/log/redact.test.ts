/**
 * KEY-NAME REDACTION: the last line of the privacy rule.
 *
 * Three things have to be true at once:
 *
 * 1. EVERY LISTED KEY IS WITHHELD, in any spelling a call site uses —
 *    `credential`, `attemptCredential`, `api_key`, `API_KEY`, `accessToken`.
 *    Containment (not equality) is what catches the prefixed forms a credential
 *    actually travels under.
 * 2. THE IDS SURVIVE. `executionId`, `attemptId` and friends are exactly what
 *    this log exists to carry, and no value-shaped heuristic may touch them —
 *    which is why stage 1 matches names only.
 * 3. THE SHAPE IS UNTOUCHED. Keys, their order, the value shapes and even an
 *    undefined value stay exactly as the caller wrote them; only the value of a
 *    matching key is replaced.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { __resetLoggingForTest, configureLogging, createLogger, withLogScope } from "../../src/log/index.ts";
import {
  REDACTED_VALUE,
  SENSITIVE_KEY_TERMS,
  hasUrlCredentials,
  isSensitiveFieldKey,
  isSensitiveUrlParam,
  redactFields,
  redactText,
  redactUrl,
} from "../../src/log/redact.ts";
import { createMemorySink, type MemorySink } from "../../src/log/sinks/memory.ts";
import { beginLogTest, endLogTest } from "../helpers/log.ts";

/** The words the brief lists as sensitive key names. */
const LISTED_TERMS: readonly string[] = [
  "credential",
  "token",
  "secret",
  "password",
  "passwd",
  "authorization",
  "api_key",
  "apikey",
  "cookie",
  "bearer",
];

let state: { env: Record<string, string | undefined>; dir: string };
let memory: MemorySink;

beforeEach(() => {
  state = beginLogTest();
  memory = createMemorySink({ capacity: 20 });
  configureLogging({ sinks: [memory], level: "debug" });
});

afterEach(() => {
  __resetLoggingForTest();
  endLogTest(state);
});

describe("key-name redaction", () => {
  it("covers every listed term, in the terms table and in a lookup", () => {
    for (const term of LISTED_TERMS) {
      expect(isSensitiveFieldKey(term)).toBe(true);
      expect(SENSITIVE_KEY_TERMS).toContain(term.replace(/[^a-z0-9]/g, ""));
    }
  });

  it("withholds a listed key whatever its case or separators", () => {
    for (const key of ["credential", "CREDENTIAL", "token", "Token", "api_key", "API_KEY", "apiKey", "apikey", "Authorization", "cookie", "Bearer", "passwd", "PASSWORD", "secret"]) {
      expect(isSensitiveFieldKey(key)).toBe(true);
      expect(redactFields({ [key]: "sk-live-do-not-log" })).toEqual({ [key]: REDACTED_VALUE });
    }
  });

  it("withholds the prefixed and suffixed forms a credential actually travels under", () => {
    for (const key of [
      "attemptCredential",
      "accessToken",
      "refresh_token",
      "authToken",
      "bearerToken",
      "userPassword",
      "authorizationHeader",
      "sessionCookie",
      "clientSecret",
      "credentialId",
    ]) {
      expect(isSensitiveFieldKey(key)).toBe(true);
    }
  });

  it("does not withhold the ids and states this log exists to carry", () => {
    for (const key of [
      "executionId",
      "sessionId",
      "graphId",
      "runId",
      "nodeId",
      "attemptId",
      "effectId",
      "tool",
      "reason",
      "status",
      "count",
      "message",
      "id",
      "channel",
    ]) {
      expect(isSensitiveFieldKey(key)).toBe(false);
    }
  });

  it("ignores a key with nothing to compare", () => {
    expect(isSensitiveFieldKey("")).toBe(false);
    expect(isSensitiveFieldKey("---")).toBe(false);
  });

  it("preserves keys, order, value shapes and undefined values", () => {
    const fields = {
      reason: "denied",
      credential: "sk-live-do-not-log",
      count: 2,
      ids: ["g1", "g2"],
      missing: undefined,
    };
    const redacted = redactFields(fields);

    expect(Object.keys(redacted)).toEqual(["reason", "credential", "count", "ids", "missing"]);
    expect(redacted.reason).toBe("denied");
    expect(redacted.credential).toBe(REDACTED_VALUE);
    expect(redacted.count).toBe(2);
    expect(redacted.ids).toEqual(["g1", "g2"]);
    expect("missing" in redacted).toBe(true);
    expect(redacted.missing).toBeUndefined();
  });

  it("returns a new object and never mutates the caller's fields", () => {
    const fields = { credential: "sk-live-do-not-log", reason: "denied" };
    const redacted = redactFields(fields);
    expect(redacted).not.toBe(fields);
    expect(fields.credential).toBe("sk-live-do-not-log");
    expect(redacted.credential).toBe(REDACTED_VALUE);
  });

  it("redacts on the way out of the pipeline, whatever sink is watching", async () => {
    await withLogScope({ attemptId: "a1" }, async () => {
      createLogger("dispatch").warn("delivery failed", {
        attemptCredential: "sk-live-do-not-log",
        authorization: "Bearer sk-live-do-not-log",
        executionId: "3f2a-9c11",
        reason: "unknown",
      });
    });

    const fields = memory.last()?.fields;
    expect(fields?.attemptCredential).toBe(REDACTED_VALUE);
    expect(fields?.authorization).toBe(REDACTED_VALUE);
    expect(fields?.executionId).toBe("3f2a-9c11");
    expect(fields?.reason).toBe("unknown");
    // Identity is not a field at all, so it cannot be redacted away.
    expect(memory.last()?.scope).toEqual({ attemptId: "a1" });
  });

  it("redacts a failure report's own fields without touching the sink name", () => {
    const boom = (): never => {
      throw new Error("sink exploded");
    };
    configureLogging({ sinks: [boom, memory] });
    createLogger("dispatch").warn("anything");

    const report = memory.records().find((record) => record.code === "log.sink.failed");
    expect(report?.fields.sink).toBe("sink#0");
    expect(report?.fields.error).toBe("Error");
  });
});


describe("IT-03 URL-aware redaction", () => {
  it("withholds URL userinfo and credential-shaped query parameters under a plain url key", () => {
    const raw = "https://user:pass@example.com/path?access_token=SECRET123&q=keep&x-amz-signature=SIG123#frag";
    const fields = redactFields({ url: raw, reason: "ok", nested: undefined });
    const redactedUrl = String(fields.url);
    expect(redactedUrl).not.toContain("user");
    expect(redactedUrl).not.toContain("pass");
    expect(redactedUrl).not.toContain("SECRET123");
    expect(redactedUrl).not.toContain("SIG123");
    expect(redactedUrl).toContain("example.com/path");
    expect(redactedUrl).toContain("q=keep");
    expect(redactedUrl).toContain(REDACTED_VALUE);
    expect(fields.reason).toBe("ok");
    expect("nested" in fields).toBe(true);
    expect(fields.nested).toBeUndefined();
  });

  it("covers signed-URL and API-key query parameter spellings", () => {
    for (const param of ["token", "access_token", "api_key", "apiKey", "api-key", "signature", "sig", "password", "private-token", "x-amz-credential", "X-Amz-Signature", "x-goog-signature", "key"]) {
      const redacted = redactUrl(`https://example.com/file?${param}=SUPERSECRET&page=2`);
      expect(redacted, param).not.toContain("SUPERSECRET");
      expect(redacted, param).toContain("page=2");
    }
  });

  it("leaves credential-free URLs and ordinary fields untouched", () => {
    const clean = "https://example.com/path?q=hello&page=2#section";
    expect(redactUrl(clean)).toBe(clean);
    expect(redactText(clean)).toBe(clean);
    expect(redactFields({ url: clean, executionId: "exec-1" })).toEqual({ url: clean, executionId: "exec-1" });
    expect(redactText("nothing sensitive here")).toBe("nothing sensitive here");
  });

  it("sanitizes embedded URLs and free-text bearer/basic values in strings and arrays", () => {
    const text = "curl -H 'Authorization: Bearer SECRET123' https://user:pass@example.com/a?token=TOKEN123&page=2";
    const sanitized = redactText(text);
    expect(sanitized).not.toContain("SECRET123");
    expect(sanitized).not.toContain("TOKEN123");
    expect(sanitized).not.toContain("user:pass");
    expect(sanitized).toContain("example.com/a");
    expect(sanitized).toContain("page=2");
    const fields = redactFields({
      text,
      urls: ["https://example.com/?token=T1", "https://example.org/ok"],
    });
    expect(String(fields.text)).not.toContain("SECRET123");
    expect((fields.urls as string[])[0]).not.toContain("T1");
    expect((fields.urls as string[])[1]).toBe("https://example.org/ok");
  });

  it("detects credential-bearing URLs for third-party forwarding checks", () => {
    expect(hasUrlCredentials("https://user:pass@example.com/")).toBe(true);
    expect(hasUrlCredentials("https://example.com/?access_token=SECRET")).toBe(true);
    expect(hasUrlCredentials("https://example.com/?X-Amz-Signature=SIG")).toBe(true);
    expect(hasUrlCredentials("https://example.com/#access_token=SECRET")).toBe(true);
    expect(hasUrlCredentials("https://example.com/?q=hello&page=2")).toBe(false);
    expect(hasUrlCredentials("not a url")).toBe(false);
    expect(isSensitiveUrlParam("access_token")).toBe(true);
    expect(isSensitiveUrlParam("page")).toBe(false);
  });

  it("redacts the url field and message on the way out of the pipeline", async () => {
    createLogger("web:fetch").warn(
      "Fetching URL https://user:pass@example.com/?access_token=SECRET123",
      {
        url: "https://user:pass@example.com/path?access_token=SECRET123&q=ok",
        reason: "blocked",
      },
    );
    const record = memory.last();
    expect(record?.fields.reason).toBe("blocked");
    const url = String(record?.fields.url ?? "");
    expect(url).not.toContain("user");
    expect(url).not.toContain("pass");
    expect(url).not.toContain("SECRET123");
    expect(url).toContain("example.com/path");
    expect(record?.message).not.toContain("user:pass");
    expect(record?.message).not.toContain("SECRET123");
  });
});
