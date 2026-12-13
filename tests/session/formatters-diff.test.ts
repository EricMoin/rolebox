import { describe, it, expect } from "vitest";
import { formatDiff } from "../../src/session/formatters.ts";

/**
 * Body lines of the first file block, i.e. everything after its `+++ b/`
 * header. Returns `[]` when the file produced no block.
 */
function diffBody(result: string): string[] {
  const lines = result.split("\n");
  const header = lines.findIndex((line) => line.startsWith("+++ "));
  return header === -1 ? [] : lines.slice(header + 1);
}

describe("formatDiff", () => {
  it('returns "No file changes" for empty array', () => {
    expect(formatDiff([])).toBe("No file changes in this session.");
  });

  it("renders summary line", () => {
    const result = formatDiff([
      { file: "a.ts", before: "old", after: "new", additions: 5, deletions: 3 },
    ]);
    expect(result).toContain("Files changed: 1");
    expect(result).toContain("Additions: 5");
    expect(result).toContain("Deletions: 3");
  });

  it("renders per-file diff with +/- markers", () => {
    const result = formatDiff([
      { file: "src/index.ts", before: "hello\nworld", after: "hello\neveryone", additions: 1, deletions: 1 },
    ]);
    expect(result).toContain("--- a/src/index.ts");
    expect(result).toContain("+++ b/src/index.ts");
    expect(result).toContain("-world");
    expect(result).toContain("+everyone");
    expect(result).toContain(" hello");
  });

  it("handles added file (empty before)", () => {
    const result = formatDiff([
      { file: "new.ts", before: "", after: "content", additions: 1, deletions: 0 },
    ]);
    expect(result).toContain("+content");
  });

  it("handles deleted file (empty after)", () => {
    const result = formatDiff([
      { file: "gone.ts", before: "old", after: "", additions: 0, deletions: 1 },
    ]);
    expect(result).toContain("-old");
  });

  it("handles multiple diffs with separator", () => {
    const result = formatDiff([
      { file: "a.ts", before: "x", after: "y", additions: 1, deletions: 1 },
      { file: "b.ts", before: "a", after: "b", additions: 1, deletions: 1 },
    ]);
    const blocks = result.split("--- a/");
    expect(blocks.length >= 3).toBe(true); // summary + 2 file blocks
  });

  it("treats an inserted top line as one addition, not every line as changed", () => {
    const result = formatDiff([
      { file: "a.ts", before: "1\n2\n3", after: "0\n1\n2\n3", additions: 1, deletions: 0 },
    ]);
    const body = diffBody(result);
    expect(body).toContain("@@ -1,3 +1,4 @@");
    expect(body.filter((line) => line.startsWith("+"))).toEqual(["+0"]);
    expect(body.filter((line) => line.startsWith("-"))).toEqual([]);
    expect(body).toContain(" 1");
    expect(body).toContain(" 2");
    expect(body).toContain(" 3");
  });

  it("emits exactly one - and one + for a one-line change in a single hunk", () => {
    const result = formatDiff([
      { file: "a.ts", before: "1\n2\n3", after: "1\nX\n3", additions: 1, deletions: 1 },
    ]);
    const body = diffBody(result);
    expect(body.filter((line) => line.startsWith("@@"))).toEqual(["@@ -1,3 +1,3 @@"]);
    expect(body.filter((line) => line.startsWith("-"))).toEqual(["-2"]);
    expect(body.filter((line) => line.startsWith("+"))).toEqual(["+X"]);
  });

  it("skips a file block when the content is unchanged", () => {
    const result = formatDiff([
      { file: "same.ts", before: "a\nb\n", after: "a\nb\n", additions: 0, deletions: 0 },
    ]);
    expect(result).not.toContain("--- a/");
    expect(result).not.toContain("+++ b/");
    expect(result).toContain("Files changed: 1");
  });

  it("skips only the unchanged file and keeps the block separator", () => {
    const result = formatDiff([
      { file: "a.ts", before: "x", after: "y", additions: 1, deletions: 1 },
      { file: "same.ts", before: "a\n", after: "a\n", additions: 0, deletions: 0 },
      { file: "b.ts", before: "a", after: "b", additions: 1, deletions: 1 },
    ]);
    expect(result).not.toContain("--- a/same.ts");
    expect(result.split("--- a/").length).toBe(3); // summary + a.ts + b.ts
    expect(result).toContain("\n\n--- a/b.ts");
  });

  it("renders a trailing-newline-only change instead of treating the file as unchanged", () => {
    const result = formatDiff([
      { file: "newline.ts", before: "a\nb", after: "a\nb\n", additions: 0, deletions: 0 },
    ]);
    expect(result).toContain("--- a/newline.ts");
    expect(result).toContain("-b");
    expect(result).toContain("+b");
    expect(result).toContain("\\ No newline at end of file");
  });

  it("marks a side that does not end in a newline", () => {
    const result = formatDiff([
      { file: "a.ts", before: "a\nb", after: "a\nc", additions: 1, deletions: 1 },
    ]);
    const body = diffBody(result);
    expect(body).toContain("-b");
    expect(body).toContain("+c");
    expect(body.filter((line) => line === "\\ No newline at end of file").length).toBe(2);
  });

  it("does not emit a phantom trailing line for content ending in a newline", () => {
    const result = formatDiff([
      { file: "a.ts", before: "a\n", after: "a\nb\n", additions: 1, deletions: 0 },
    ]);
    const body = diffBody(result);
    expect(body).toContain("+b");
    expect(body.some((line) => line === "+")).toBe(false);
    expect(body).not.toContain("\\ No newline at end of file");
  });

  it("caps a large file body and reports the dropped line count", () => {
    const before = `${Array.from({ length: 500 }, (_, i) => `old-${i}`).join("\n")}\n`;
    const after = `${Array.from({ length: 500 }, (_, i) => `new-${i}`).join("\n")}\n`;
    const result = formatDiff([
      { file: "big.ts", before, after, additions: 500, deletions: 500 },
    ]);
    const body = diffBody(result);
    expect(body.length).toBe(401); // 400 body lines + the cap marker
    expect(body[400]).toBe("... (601 more lines)");
  });

  it("falls back to a bounded coarse diff past the matrix guard", () => {
    // 200_000 x 200_000 lines would need a 4e10-cell LCS table; the guard keeps
    // the shared prefix/suffix as context and presents the middle as one removed
    // block plus one added block.
    const before = [...Array(100_000).fill("A"), "P", "X", "Y", ...Array(99_997).fill("A")].join("\n");
    const after = [...Array(100_000).fill("A"), "Q", "X", "W", ...Array(99_997).fill("A")].join("\n");
    const result = formatDiff([
      { file: "huge.ts", before, after, additions: 2, deletions: 2 },
    ]);
    const body = diffBody(result);
    expect(body).toContain("-P");
    expect(body).toContain("-X");
    expect(body).toContain("+Q");
    expect(body).toContain("+X"); // an LCS diff would keep X as context, not re-add it
    expect(result.split("\n").length).toBeLessThan(30); // bounded, not 200k lines
  });
});
