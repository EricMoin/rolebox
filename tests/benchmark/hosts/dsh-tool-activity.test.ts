import { describe, expect, it } from "vitest";
import { DshToolActivity } from "../../../src/benchmark/hosts/dsh-tool-activity.ts";

describe("DSH utility measurements", () => {
  it("compares normalized reads only within a session and omits payloads", () => {
    const current = new DshToolActivity();
    const independent = new DshToolActivity();
    const first = { filePath: "private-file", offset: 1 };
    const second = { offset: 1, filePath: "private-file" };
    const observe = (tracker: DshToolActivity, args: unknown, content: string, isError = false) =>
      tracker.result({ name: "rb_hashline_read", arguments: args }, { isError, content: [{ type: "text", text: content }] });
    observe(current, first, "private-result");
    observe(current, second, "private-result");
    observe(current, first, "changed");
    observe(independent, first, "changed");
    observe(current, first, "missing", true);
    observe(current, second, "missing", true);
    for (let i = 0; i < 25; i++) {
      current.result({ name: "interactive_terminal", arguments: { action: "run" } }, { isError: false, content: [] });
    }
    expect(current.totals).toMatchObject({ repeatedReads: 1, repeatedFailures: 1, terminal: { run: 25 } });
    expect(independent.totals.repeatedReads).toBe(0);
    expect(current.totals.samples).toHaveLength(16);
    expect(JSON.stringify(current.totals)).not.toContain("private-");
  });
});
