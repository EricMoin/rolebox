import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import type { ResolvedRole } from "../../src/types.core.ts";
import type { ResolvedReference } from "../../src/types.core.ts";
import { createReferenceSearchTool } from "../../src/utils/reference-search.ts";

let tmpDir: string;

beforeEach(() => {
  tmpDir = mkdtempSync(path.join(tmpdir(), "ref-search-test-"));
});

afterEach(() => {
  rmSync(tmpDir, { recursive: true, force: true });
});

async function writeRef(relPath: string, content: string): Promise<string> {
  const fullPath = path.join(tmpDir, relPath);
  mkdirSync(path.dirname(fullPath), { recursive: true });
  await writeFile(fullPath, content, "utf-8");
  return fullPath;
}

function makeRole(
  id: string,
  refFiles: { name: string; filePath: string; description: string }[],
): ResolvedRole {
  const references: ResolvedReference[] = refFiles.map((r) => ({
    name: r.name,
    filePath: r.filePath,
    description: r.description,
    scope: "role" as const,
    relativePath: path.relative(tmpDir, r.filePath),
  }));

  return {
    id,
    config: {} as any,
    prompt: "",
    skills: [],
    functions: [],
    references,
    subagents: [],
  };
}

/** Execute tool and extract the string output */
async function execTool(
  tool: ReturnType<typeof createReferenceSearchTool>,
  input: Record<string, unknown>,
): Promise<string> {
  const result = await tool.execute(input as any, {} as any);
  return typeof result === "string" ? result : result.output;
}

describe("reference-search across many files", () => {
  let tool: ReturnType<typeof createReferenceSearchTool>;

  beforeEach(async () => {
    const files: { relPath: string; name: string; roleId: string }[] = [];
    for (let i = 0; i < 22; i++) {
      const roleId = i < 8 ? "role-a" : i < 16 ? "role-b" : "role-c";
      files.push({
        relPath: `refs/${roleId}/doc-${String(i).padStart(2, "0")}.md`,
        name: `doc-${i}`,
        roleId,
      });
    }
    for (const f of files) {
      const idx = parseInt(f.name.split("-")[1]!, 10);
      await writeRef(
        f.relPath,
        `# Document ${idx}\n\nThis is a common reference file.\n\nThe unique identifier is zebra-${idx}.\n\nAdditional line for context.\n`,
      );
    }
    const roles = ["role-a", "role-b", "role-c"].map((roleId) =>
      makeRole(
        roleId,
        files
          .filter((f) => f.roleId === roleId)
          .map((f) => ({
            name: f.name,
            filePath: path.join(tmpDir, f.relPath),
            description: `Document ${f.name}`,
          })),
      ),
    );
    tool = createReferenceSearchTool(roles);
  });

  it("returns matches from all 22 reference files", async () => {
    const result = await execTool(tool, {
      query: "common",
      case_sensitive: false,
      limit: 50,
      context_lines: 1,
    });
    expect(result).toContain("Found 22 match(es) across 22 file(s).");
    for (let i = 0; i < 22; i++) {
      expect(result).toContain(`doc-${i}`);
    }
  });

  it("finds a unique matching line", async () => {
    const result = await execTool(tool, {
      query: "zebra-5",
      case_sensitive: false,
      limit: 10,
      context_lines: 1,
    });
    expect(result).toContain("Found 1 match(es) across 1 file(s).");
    expect(result).toContain("doc-5");
    expect(result).toContain("zebra-5");
  });

  it("respects case-sensitive search", async () => {
    const result = await execTool(tool, {
      query: "COMMON",
      case_sensitive: true,
      limit: 10,
      context_lines: 1,
    });
    expect(result).toContain('No matches for "COMMON"');
  });

  it("filters matches by role_id", async () => {
    const result = await execTool(tool, {
      query: "common",
      case_sensitive: false,
      limit: 50,
      context_lines: 0,
      role_id: "role-a",
    });
    expect(result).toContain("Found 8 match(es) across 8 file(s).");
    expect(result).toContain("role-a");
    expect(result).not.toContain("role-b");
    expect(result).not.toContain("role-c");
  });
});

describe("reference-search edge cases", () => {
  it("handles 0 reference files gracefully", async () => {
    const tool = createReferenceSearchTool([]);
    const output = await execTool(tool, {
      query: "anything",
      case_sensitive: false,
      limit: 10,
    });
    expect(output).toContain("No reference documents found");
  });

  it("counts every matched file in the header even when output is limited", async () => {
    const fileA = await writeRef("file-a.md", "alpha\n");
    const fileB = await writeRef("file-b.md", "alpha\n");
    const role = makeRole("test-role", [
      { name: "file-a", filePath: fileA, description: "File A" },
      { name: "file-b", filePath: fileB, description: "File B" },
    ]);
    const tool = createReferenceSearchTool([role]);
    const output = await execTool(tool, {
      query: "alpha",
      limit: 1,
      context_lines: 0,
    });
    expect(output).toContain("Found 2 match(es) (showing first 1) across 2 file(s).");
  });

  it("normalizes CRLF, truncates long lines and escapes inline markdown in matched lines", async () => {
    const longTail = "x".repeat(400);
    const file = await writeRef(
      "doc.md",
      "first\r\n**bold** `code` target " + longTail + "\r\nlast\r\n",
    );
    const role = makeRole("test-role", [{ name: "doc", filePath: file, description: "Doc" }]);
    const tool = createReferenceSearchTool([role]);
    const output = await execTool(tool, {
      query: "target",
      limit: 10,
      context_lines: 1,
    });
    expect(output).not.toContain("\r");
    expect(output).toContain("\\*\\*bold\\*\\* \\`code\\` target ");
    expect(output).toContain("\u2026");
    expect(output).not.toContain(longTail);
    // line numbers follow the CRLF-split lines (still line 2)
    expect(output).toContain("doc.md:2");
  });

  it("orders matches by filePath then lineNumber", async () => {
    const fileB = await writeRef("file-b.md", "alpha\nbeta\nalpha\ngamma\n");
    const fileA = await writeRef("file-a.md", "beta\nalpha\n");

    const role = makeRole("test-role", [
      { name: "file-b", filePath: fileB, description: "File B" },
      { name: "file-a", filePath: fileA, description: "File A" },
    ]);

    const tool = createReferenceSearchTool([role]);
    const output = await execTool(tool, {
      query: "alpha",
      case_sensitive: false,
      limit: 10,
      context_lines: 0,
    });

    const fileAIndex = output.indexOf("file-a.md:");
    const fileBMatches = [...output.matchAll(/File: .*file-b\.md:(\d+)/g)].map((match) => Number(match[1]));
    expect(output).toContain("Found 3 match(es) across 2 file(s).");
    expect(fileAIndex).toBeGreaterThan(0);
    expect(fileBMatches).toEqual([1, 3]);
    expect(fileAIndex).toBeLessThan(output.indexOf("file-b.md:"));
  });
});
