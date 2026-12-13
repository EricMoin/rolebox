import { describe, expect, it } from "vitest";
import { parseFrontmatter } from "../../src/resolver/frontmatter.js";

describe("parseFrontmatter delimiter boundaries", () => {
  it("requires a standalone opening delimiter line", () => {
    for (const content of [
      "----\ndescription: x\n---\nbody",
      "---foo\ndescription: x\n---\nbody",
      "--- trailing\ndescription: x\n---\nbody",
    ]) {
      const result = parseFrontmatter(content);
      expect(result).toEqual({ metadata: {}, body: content });
    }
  });

  it("requires a standalone closing delimiter line", () => {
    const trailingText = "---\nname: x\n--- trailing\nbody";
    expect(parseFrontmatter(trailingText)).toEqual({
      metadata: {},
      body: trailingText,
    });
    const extraDashes = "---\nname: x\n----\nbody";
    expect(parseFrontmatter(extraDashes)).toEqual({
      metadata: {},
      body: extraDashes,
    });
  });

  it("accepts CRLF endings and trailing spaces on delimiter lines", () => {
    const content = "---  \r\nname: crlf\r\ndescription: windows\r\n---\t\r\n# Body\r\nline";
    const result = parseFrontmatter(content);
    expect(result.error).toBeUndefined();
    expect(result.metadata).toEqual({ name: "crlf", description: "windows" });
    expect(result.body).toBe("# Body\nline");
  });

  it("does not treat indented --- inside a YAML block scalar as closing", () => {
    const content = [
      "---",
      "description: |",
      "  first line",
      "  ---",
      "  second line",
      "---",
      "# Body",
    ].join("\n");
    const result = parseFrontmatter(content);
    expect(result.error).toBeUndefined();
    expect(result.metadata.description).toContain("first line");
    expect(result.metadata.description).toContain("second line");
    expect(result.body).toBe("# Body");
  });

  it("handles an empty body and closing delimiter at EOF", () => {
    const result = parseFrontmatter("---\nname: x\n---");
    expect(result.metadata).toEqual({ name: "x" });
    expect(result.body).toBe("");
  });

  it("returns the body after the closing delimiter when YAML fails to parse", () => {
    const result = parseFrontmatter("---\nname: [unterminated\n---\nbody text");
    expect(result.metadata).toEqual({});
    expect(result.error).toMatch(/invalid YAML frontmatter/);
    expect(result.body).toBe("body text");
  });
});
