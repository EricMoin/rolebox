import { describe, it, expect } from "vitest";
import { formatTodoList } from "../../src/session/formatters.ts";

describe("formatTodoList", () => {
  it('returns "No todos" for empty array', () => {
    expect(formatTodoList([])).toBe("  No todos for this session.");
  });

  it("renders header with completion count", () => {
    const result = formatTodoList([
      { content: "Task A", status: "completed", priority: "high", id: "1" },
      { content: "Task B", status: "pending", priority: "low", id: "2" },
    ]);
    expect(result).toContain("1/2 completed");
  });

  it("renders [x] for completed, [~] for in_progress, [ ] for others", () => {
    const result = formatTodoList([
      { content: "Done", status: "completed", priority: "high", id: "1" },
      { content: "Doing", status: "in_progress", priority: "medium", id: "2" },
      { content: "Todo", status: "pending", priority: "low", id: "3" },
    ]);
    expect(result).toContain("[x] [high] Done");
    expect(result).toContain("[~] [medium] Doing");
    expect(result).toContain("[ ] [low] Todo");
  });

  it("collapses newlines so one todo cannot inject extra lines", () => {
    const result = formatTodoList([
      { content: "Do\nthis", status: "pending", priority: "low", id: "1" },
      { content: "Done", status: "completed", priority: "high", id: "2" },
    ]);
    expect(result.split("\n").length).toBe(3);
    expect(result).toContain("  [ ] [low] Do this");
  });
});
