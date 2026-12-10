import { describe, it, expect } from "vitest";
import { truncateByBytes } from "../../src/web/text-truncate.ts";

function check(label: string, result: { text: string; truncated: boolean }, maxBytes: number) {
  const bytes = Buffer.byteLength(result.text, "utf8");
  expect(bytes, `${label}: byte budget`).toBeLessThanOrEqual(maxBytes);
  expect(result.text.includes("\uFFFD"), `${label}: no replacement glyph`).toBe(false);
  // The result must round-trip through UTF-8 without losing characters.
  expect(Buffer.from(result.text, "utf8").toString("utf8"), `${label}: valid UTF-8`).toBe(result.text);
}

describe("truncateByBytes", () => {
  it("returns the original text unchanged when it fits exactly", () => {
    const text = "hello 中文";
    const result = truncateByBytes(text, Buffer.byteLength(text));
    expect(result).toEqual({ text, truncated: false });
  });

  it("returns the original text when under the budget", () => {
    expect(truncateByBytes("short", 100)).toEqual({ text: "short", truncated: false });
  });

  it("counts the marker against the byte budget", () => {
    const result = truncateByBytes("abcdefghijklmnopqrstuvwxyz", 12, { marker: "..." });
    expect(result.truncated).toBe(true);
    expect(result.text.endsWith("...")).toBe(true);
    expect(Buffer.byteLength(result.text)).toBeLessThanOrEqual(12);
    expect(result.text).toBe("abcdefghi...");
  });

  it("never splits a CJK or emoji character", () => {
    const text = "中文😀".repeat(50);
    const maxBytes = 37;
    const result = truncateByBytes(text, maxBytes, { marker: "…" });
    expect(result.truncated).toBe(true);
    check("multibyte", result, maxBytes);
    expect(result.text.endsWith("…")).toBe(true);
    // Re-decode with a fatal decoder: any split sequence would throw.
    expect(() => new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(result.text))).not.toThrow();
  });

  it("returns a safe prefix when the marker alone exceeds the budget", () => {
    const result = truncateByBytes("abcdef", 2, { marker: "TRUNCATED" });
    expect(result.truncated).toBe(true);
    expect(result.text).toBe("ab");
    check("marker too large", result, 2);
  });

  it("normalizes invalid budgets to zero", () => {
    for (const cap of [0, -10, Number.NaN, Number.POSITIVE_INFINITY]) {
      const result = truncateByBytes("anything", cap, { marker: "" });
      expect(result.truncated).toBe(true);
      expect(result.text).toBe("");
    }
  });

  it("returns empty (not a lone replacement glyph) for tiny budgets on emoji", () => {
    for (const cap of [0, 1, 2, 3, 4]) {
      const result = truncateByBytes("😀😀😀", cap, { marker: "..." });
      check(`emoji cap ${cap}`, result, cap);
      expect(result.truncated).toBe(true);
    }
  });

  it("counts a multi-byte marker in the budget", () => {
    const result = truncateByBytes("中".repeat(30), 22, { marker: "……" });
    check("multibyte marker", result, 22);
    expect(result.text.endsWith("……")).toBe(true);
  });

  it("prefers a paragraph boundary on the decoded character prefix", () => {
    const text = "第一段内容内容内容\n\n第二段内容内容内容\n\n第三段";
    const maxBytes = Buffer.byteLength("第一段内容内容内容\n\n第二段内容内容内容", "utf8") + 5;
    const result = truncateByBytes(text, maxBytes, {
      marker: "[cut]",
      boundary: "paragraph",
      minBoundaryRatio: 0.2,
    });
    expect(result.truncated).toBe(true);
    expect(result.text.startsWith("第一段内容内容内容")).toBe(true);
    expect(result.text.endsWith("[cut]")).toBe(true);
    check("paragraph", result, maxBytes);
  });

  it("uses a newline boundary when it passes the ratio", () => {
    const text = "a".repeat(40) + "\n" + "b".repeat(40);
    const maxBytes = 60;
    const result = truncateByBytes(text, maxBytes, {
      marker: "...",
      boundary: "newline",
      minBoundaryRatio: 0.5,
    });
    expect(result.text).toBe("a".repeat(40) + "...");
    check("newline", result, maxBytes);
  });

  it("ignores an early boundary that fails the ratio", () => {
    const text = "short\n" + "b".repeat(100);
    const maxBytes = 60;
    const result = truncateByBytes(text, maxBytes, {
      marker: "...",
      boundary: "newline",
      minBoundaryRatio: 0.5,
    });
    expect(result.truncated).toBe(true);
    expect(result.text).not.toBe("short...");
    expect(Buffer.byteLength(result.text)).toBe(maxBytes);
    check("ratio", result, maxBytes);
  });

  it("uses the last matching boundary in order and falls through", () => {
    const text = "intro paragraph here\n\nline\nmore text " + "x".repeat(100);
    const maxBytes = 60;
    const result = truncateByBytes(text, maxBytes, {
      marker: "[m]",
      boundary: ["paragraph", "newline", "space"],
      minBoundaryRatio: 0.9,
    });
    check("boundary chain", result, maxBytes);
    expect(result.text).toContain("[m]");
  });

  it("treats space boundaries with their default ratio", () => {
    const result = truncateByBytes("hello world again", 12, {
      marker: "...",
      boundary: "space",
    });
    expect(result.text).toBe("hello...");
    check("space", result, 12);
  });

  it("preserves a literal U+FFFD already present in the input prefix", () => {
    const text = "a\uFFFDbcdefghijklmnopqrstuvwxyz";
    const result = truncateByBytes(text, 10, { marker: "..." });
    expect(Buffer.byteLength(result.text)).toBeLessThanOrEqual(10);
    expect(result.text).toContain("\uFFFD");
    expect(result.text.endsWith("...")).toBe(true);
    expect(Buffer.from(result.text, "utf8").toString("utf8")).toBe(result.text);
  });
});
