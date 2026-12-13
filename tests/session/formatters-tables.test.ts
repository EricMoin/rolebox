import { describe, it, expect } from "vitest";
import { formatSessionTable, formatSessionListTable } from "../../src/session/formatters.ts";

describe("formatSessionTable", () => {
  it('returns "No sessions found." for empty array', () => {
    expect(formatSessionTable([])).toBe("No sessions found.");
  });

  it("formats a single session row", () => {
    const result = formatSessionTable([
      {
        id: "ses_abc123def456",
        projectID: "proj1",
        directory: "/tmp",
        title: "Test Session",
        version: "1",
        time: { created: 1705314600000, updated: 1705318200000 },
      },
    ]);
    expect(result).toContain("| Session ID | Title | Date Range | Duration |");
    expect(result).toContain("ses_abc123def456");
    expect(result).not.toContain("ses_abc123de...");
    expect(result).toContain("Test Session");
    expect(result).toContain("2024-01-15");
    expect(result).toContain("1h 0m");
  });

  it("handles untitled sessions", () => {
    const result = formatSessionTable([
      {
        id: "ses_short",
        projectID: "proj1",
        directory: "/tmp",
        title: "",
        version: "1",
        time: { created: 0, updated: 0 },
      },
    ]);
    expect(result).toContain("(untitled)");
  });

  it("keeps a title containing a pipe and a newline inside one row", () => {
    const result = formatSessionTable([
      {
        id: "ses_row",
        projectID: "proj1",
        directory: "/tmp",
        title: "a|b\nc",
        version: "1",
        time: { created: 1705314600000, updated: 1705318200000 },
      },
    ]);
    const rows = result.split("\n");
    expect(rows.length).toBe(3); // header, separator, one data row
    expect(result).toContain("a\\|b<br>c");
    expect(rows[2].startsWith("| ses_row |")).toBe(true);
  });

  it("does not throw when a timestamp is missing or out of range", () => {
    const result = formatSessionTable([
      {
        id: "ses_bad",
        projectID: "proj1",
        directory: "/tmp",
        title: "Bad time",
        version: "1",
        time: { created: NaN, updated: Infinity },
      },
    ]);
    expect(result).toContain("ses_bad");
    expect(result).toContain("unknown -> unknown");
    expect(result).toContain("| 0s |");
  });
});

describe("formatSessionListTable", () => {
  it('returns "No sessions found." for empty array', () => {
    expect(formatSessionListTable([], {})).toBe("No sessions found.");
  });

  it("includes message count column", () => {
    const result = formatSessionListTable(
      [
        {
          id: "ses_1",
          projectID: "p1",
          directory: "/tmp",
          title: "Session A",
          version: "1",
          time: { created: 1705314600000, updated: 1705318200000 },
        },
      ],
      { ses_1: 5 },
    );
    expect(result).toContain("Messages");
    expect(result).toContain("5");
  });

  it("defaults missing message count to 0", () => {
    const result = formatSessionListTable(
      [
        {
          id: "ses_unknown",
          projectID: "p1",
          directory: "/tmp",
          title: "B",
          version: "1",
          time: { created: 0, updated: 0 },
        },
      ],
      {},
    );
    expect(result).toContain("0");
  });

  it("emits the full session id in the ID column when longer than 12 chars", () => {
    const longId = "ses_abcdef1234567890";
    const result = formatSessionListTable(
      [
        {
          id: longId,
          projectID: "p1",
          directory: "/tmp",
          title: "Long ID",
          version: "1",
          time: { created: 0, updated: 0 },
        },
      ],
      { [longId]: 1 },
    );
    expect(result).toContain(`| ${longId} |`);
    expect(result).not.toContain("...");
  });

  it("keeps a title containing a pipe and a newline inside one row", () => {
    const result = formatSessionListTable(
      [
        {
          id: "ses_row",
          projectID: "p1",
          directory: "/tmp",
          title: "a|b\nc",
          version: "1",
          time: { created: 1705314600000, updated: 1705318200000 },
        },
      ],
      { ses_row: 2 },
    );
    const rows = result.split("\n");
    expect(rows.length).toBe(3); // header, separator, one data row
    expect(result).toContain("a\\|b<br>c");
    expect(result).toContain("| 2 |");
  });
});
