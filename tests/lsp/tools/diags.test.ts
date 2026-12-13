import { afterEach, describe, expect, it, vi } from "vitest";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { createLspDiagnosticsTool } from "../../../src/lsp/tools/diags.ts";
import type { Diagnostic } from "../../../src/lsp/types.ts";
import {
  cleanupToolBehaviorRoots,
  fixture,
  toolContext,
} from "../fixtures/tool-behavior-fixture.ts";

afterEach(cleanupToolBehaviorRoots);

const range = { start: { line: 1, character: 0 }, end: { line: 1, character: 4 } };

describe("lsp_diagnostics", () => {
  it("formats missing severity consistently and escapes markdown table cells", async () => {
    const { root, client, docs } = fixture(async () => null);
    const diags: Diagnostic[] = [
      { range, severity: 1, message: "bad|msg\nline", source: "src|a\nb" },
      { range, message: "no severity" },
    ];
    (client as unknown as { readDiagnostics: () => Promise<Diagnostic[]> }).readDiagnostics =
      vi.fn(async () => diags);
    const filePath = join(root, "index.ts");
    writeFileSync(filePath, "const x = 1;\n", "utf-8");

    const tool = createLspDiagnosticsTool(client, docs);
    const all = await tool.execute({ filePath, severity: "all" } as never, toolContext) as string;
    expect(all).toContain("Unknown(0)");
    expect(all).toContain("bad\\|msg<br>line");
    expect(all).toContain("src\\|a<br>b");

    const errors = await tool.execute({ filePath, severity: "error" } as never, toolContext) as string;
    expect(errors).toContain("bad\\|msg<br>line");
    expect(errors).not.toContain("no severity");

    // A missing severity displays as Unknown(0) under "all" but does not match
    // a concrete minimum-severity filter.
    const hints = await tool.execute({ filePath, severity: "hint" } as never, toolContext) as string;
    expect(hints).toContain("bad\\|msg");
    expect(hints).not.toContain("no severity");
  });

  it("skips URIs whose diagnostics are filtered out when aggregating", async () => {
    const { client, docs } = fixture(async () => null);
    const errorDiag: Diagnostic = { range, severity: 1, message: "error here" };
    const hintDiag: Diagnostic = { range, severity: 4, message: "hint here" };
    (client as unknown as { getAllDiagnostics: () => Map<string, Diagnostic[]> }).getAllDiagnostics =
      () => new Map([
        ["file:///a.ts", [errorDiag]],
        ["file:///b.ts", [hintDiag]],
      ]);
    const tool = createLspDiagnosticsTool(client, docs);
    const result = await tool.execute({ severity: "error" } as never, toolContext) as string;
    expect(result).toContain("file:///a.ts");
    expect(result).toContain("error here");
    expect(result).not.toContain("file:///b.ts");
    expect(result).not.toContain("hint here");
  });
});
