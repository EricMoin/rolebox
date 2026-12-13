import { readFile } from "node:fs/promises";
import { describe, it, expect } from "vitest";
import { parseFrontmatter } from "../../src/resolver/frontmatter.js";

describe("plan.md kernel function contract", () => {
  it("parses the kernel frontmatter fields and extracts a non-empty body from the local fixture", async () => {
    const content = await readFile(
      new URL("./fixtures/plan-kernel.md", import.meta.url),
      "utf8",
    );
    const { metadata, body, error } = parseFrontmatter(content);
    const meta = metadata as Record<string, any>;

    expect(error).toBeUndefined();
    expect(meta.produces).toBe("plan");
    expect(meta.gate).toEqual({
      all: ["artifact_exists(plan)", "user_approval"],
    });
    expect(meta.transitions).toBeDefined();
    expect(meta.transitions[0].activate).toContain("execute");
    expect(meta.transitions[0].deactivate).toContain("plan");
    expect(meta.body).toBeUndefined();
    expect(body.trim().length).toBeGreaterThan(0);
    expect(body).toContain("Local fixture body for the plan kernel contract.");
    expect(body).not.toContain("produces: plan");
  });
});
