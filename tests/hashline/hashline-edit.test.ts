import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonicalizeFileContent, computeFileVersion } from "../../src/hashline/hash.ts";
import { createHashlineEditTool } from "../../src/hashline/index.ts";
import { makeToolContext } from "./fixtures/tool-context.ts";

const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });
async function temporaryDirectory(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "hashline-edit-hotspot-"));
  roots.push(root);
  return root;
}

describe("hashline edit pipeline seams", () => {
  it("reports read failures as per-file errors and never writes", async () => {
    const root = await temporaryDirectory();
    const tool = createHashlineEditTool();
    const result = await tool.execute({
      files: [{ filePath: root, version: "unused", edits: [{ op: "append", lines: "content" }] }],
    }, makeToolContext(root));
    expect(result).toContain("Error: Edit failed for some files.");
    expect(result).toContain("Error reading file");
    expect(result).not.toContain("Succeeded files");
  });

  it("keeps the string error contract when the pre-write seam fails", async () => {
    const root = await temporaryDirectory();
    const filePath = join(root, "file.txt");
    await writeFile(filePath, "hello\n");
    const tool = createHashlineEditTool({
      beforeWrite: () => { throw new Error("seam exploded"); },
    });
    const result = await tool.execute({
      files: [{
        filePath,
        version: computeFileVersion(canonicalizeFileContent("hello\n")),
        edits: [{ op: "append", lines: "world" }],
      }],
    }, makeToolContext(root));
    expect(result).toBe("Error: Edit failed: seam exploded.");
    expect(await readFile(filePath, "utf8")).toBe("hello\n");
  });

  it("formats a successful batch with one header version and per-file diffs", async () => {
    const root = await temporaryDirectory();
    const first = join(root, "a.txt");
    const second = join(root, "b.txt");
    await writeFile(first, "alpha\n");
    await writeFile(second, "beta\n");
    const tool = createHashlineEditTool();
    const result = await tool.execute({
      files: [
        {
          filePath: first,
          version: computeFileVersion(canonicalizeFileContent("alpha\n")),
          edits: [{ op: "append", lines: "one" }],
        },
        {
          filePath: second,
          version: computeFileVersion(canonicalizeFileContent("beta\n")),
          edits: [{ op: "append", lines: "two" }],
        },
      ],
    }, makeToolContext(root));
    expect(result).toMatch(/^version: [0-9a-f]+\nfiles:/);
    expect(result).toContain("filePath: " + first);
    expect(result).toContain("filePath: " + second);
    expect(result).toContain("+one");
    expect(result).toContain("+two");
    expect(await readFile(first, "utf8")).toBe("alpha\none\n");
    expect(await readFile(second, "utf8")).toBe("beta\ntwo\n");
  });
});
