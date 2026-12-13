import { readFile } from "node:fs/promises";
import { describe, it, expect } from "vitest";
import { parseFrontmatter } from "../../src/resolver/frontmatter.js";

describe("execute.md kernel function contract", () => {
  it("parses the kernel frontmatter fields and extracts a non-empty body from the local fixture", async () => {
    const content = await readFile(
      new URL("./fixtures/execute-kernel.md", import.meta.url),
      "utf8",
    );
    const { metadata, body, error } = parseFrontmatter(content);
    const meta = metadata as Record<string, unknown>;

    expect(error).toBeUndefined();
    expect(meta.consumes).toBe("plan");
    expect(meta.requires_evidence).toEqual(["lsp_diagnostics", "test"]);
    expect(meta.continue_until).toEqual({ all: ["plan_todos_complete", "evidence_met"] });
    // The `requires` field must NOT be present
    expect(meta.requires).toBeUndefined();
    expect(body.trim().length).toBeGreaterThan(0);
    expect(body).toContain("Local fixture body for the execute kernel contract.");
    expect(body).not.toContain("consumes: plan");
  });
});
