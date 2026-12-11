import { afterEach, describe, expect, it } from "vitest";
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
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

  it.skipIf(process.platform === "win32")("preserves executable and private mode bits through hashline_edit", async () => {
    const root = await temporaryDirectory();
    const script = join(root, "run.sh");
    const secret = join(root, "secret.env");
    await writeFile(script, "#!/bin/sh\necho hi\n");
    await writeFile(secret, "TOKEN=old\n");
    await chmod(script, 0o755);
    await chmod(secret, 0o600);
    const tool = createHashlineEditTool();
    const result = await tool.execute({
      files: [
        {
          filePath: script,
          version: computeFileVersion(canonicalizeFileContent("#!/bin/sh\necho hi\n")),
          edits: [{ op: "append", lines: "echo done" }],
        },
        {
          filePath: secret,
          version: computeFileVersion(canonicalizeFileContent("TOKEN=old\n")),
          edits: [{ op: "append", lines: "KEY=new" }],
        },
      ],
    }, makeToolContext(root));
    expect(result).toMatch(/^version: /);
    expect((await stat(script)).mode & 0o777).toBe(0o755);
    expect((await stat(secret)).mode & 0o777).toBe(0o600);
  });

  it("documents the permission-preservation guarantee in the tool description", () => {
    const tool = createHashlineEditTool();
    expect(tool.description).toMatch(/permission bits/i);
  });
});
