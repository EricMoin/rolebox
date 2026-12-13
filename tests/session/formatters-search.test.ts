import { describe, it, expect } from "vitest";
import { formatSearchResults } from "../../src/session/formatters.ts";

describe("formatSearchResults", () => {
  it('returns "No matches found." for empty matches', () => {
    expect(formatSearchResults([], 0, 0)).toBe("No matches found.");
  });

  it("renders match count header", () => {
    const result = formatSearchResults(
      [
        {
          sessionID: "ses_1", sessionTitle: "S1",
          messageID: "msg_1", role: "user",
          text: "search term", contextBefore: "", contextAfter: "",
        },
      ],
      1, 1,
    );
    expect(result).toContain("Found 1 match across 1 session");
  });

  it("pluralizes correctly", () => {
    const result = formatSearchResults(
      [
        {
          sessionID: "ses_1", sessionTitle: "S1",
          messageID: "msg_1", role: "user",
          text: "foo", contextBefore: "before ", contextAfter: " after",
        },
        {
          sessionID: "ses_2", sessionTitle: "S2",
          messageID: "msg_2", role: "assistant",
          text: "bar", contextBefore: "", contextAfter: "",
        },
      ],
      5, 2,
    );
    expect(result).toContain("Found 5 matches across 2 sessions");
  });

  it("emits full sessionID and messageID when longer than 12 chars", () => {
    const sessionID = "ses_abcdef1234567890";
    const messageID = "msg_abcdef1234567890";
    const result = formatSearchResults(
      [
        {
          sessionID, sessionTitle: "S1",
          messageID, role: "user",
          text: "term", contextBefore: "", contextAfter: "",
        },
      ],
      1, 1,
    );
    expect(result).toContain(`Session: ${sessionID} `);
    expect(result).toContain(`Message: ${messageID} |`);
    expect(result).not.toContain(`${sessionID.slice(0, 12)}...`);
    expect(result).not.toContain(`${messageID.slice(0, 12)}...`);
  });

  it("renders context with bold match", () => {
    const result = formatSearchResults(
      [
        {
          sessionID: "ses_1", sessionTitle: "S1",
          messageID: "msg_1", role: "user",
          text: "hello", contextBefore: "say ", contextAfter: " world",
        },
      ],
      1, 1,
    );
    expect(result).toContain("**hello**");
    expect(result).toContain("say ");
    expect(result).toContain(" world");
  });

  it("renders every supplied match instead of capping markdown at 20", () => {
    const manyMatches = Array.from({ length: 25 }, (_, i) => ({
      sessionID: `ses_${i}`, sessionTitle: `S${i}`,
      messageID: `msg_${i}`, role: "user" as const,
      text: "term", contextBefore: "", contextAfter: "",
    }));
    const result = formatSearchResults(manyMatches, 25, 25);
    expect(result).toContain("[25] Session: ses_24 (S24)");
    expect(result).not.toContain("more matches");
  });

  it("reports only matches omitted beyond the supplied list", () => {
    const supplied = Array.from({ length: 3 }, (_, i) => ({
      sessionID: `ses_${i}`, sessionTitle: `S${i}`,
      messageID: `msg_${i}`, role: "user" as const,
      text: "term", contextBefore: "", contextAfter: "",
    }));
    const result = formatSearchResults(supplied, 5, 4);
    expect(result).toContain("[3] Session: ses_2 (S2)");
    expect(result).toContain("... and 2 more matches.");
  });

  it("collapses newlines so one match cannot inject extra lines", () => {
    const result = formatSearchResults(
      [
        {
          sessionID: "ses_1", sessionTitle: "S|1\nX",
          messageID: "msg_1", role: "user",
          text: "a\nb", contextBefore: "p\nq", contextAfter: "r\ns",
        },
      ],
      1, 1,
    );
    expect(result).toContain("**a b**");
    expect(result).toContain("(S|1 X)");
    expect(result).toContain("Context: p q**a b**r s");
    // header (4 lines) + one 3-line match block; no injected rows.
    expect(result.split("\n").length).toBe(6);
  });

  it("does not duplicate ellipses or add them to short context", () => {
    const result = formatSearchResults(
      [
        {
          sessionID: "ses_1", sessionTitle: "S1",
          messageID: "msg_1", role: "user",
          text: "match",
          contextBefore: "..." + "a".repeat(120),
          contextAfter: "b".repeat(120) + "...",
        },
      ],
      1, 1,
    );
    expect(result).not.toContain("......");
    expect(result).toContain("...a");
    expect(result).toContain("b...");
    expect(result).toContain("**match**");
  });

  it("truncates very long match text", () => {
    const result = formatSearchResults(
      [
        {
          sessionID: "ses_1", sessionTitle: "S1",
          messageID: "msg_1", role: "user",
          text: "needle " + "x".repeat(800),
          contextBefore: "", contextAfter: "",
        },
      ],
      1, 1,
    );
    expect(result).toContain("**needle ");
    expect(result).toContain("...");
    expect(result).not.toContain("x".repeat(800));
  });
});
