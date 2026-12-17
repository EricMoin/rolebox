/**
 * Partial batch writes and the file-observation seam.
 *
 * A batch is not a cross-file transaction: a commit-phase rename failure leaves
 * earlier files updated and later files untouched. The observation report must
 * match that reality exactly — one `present` for every file that LANDED and
 * nothing for a file that failed or was never committed — so a failed call can
 * never fabricate a successful write observation for work that did not happen.
 *
 * The commit-phase failure is injected deterministically by intercepting
 * `rename` in `node:fs/promises` (the same seam the checked-in partial-write
 * regression uses), not by racing the filesystem.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { createRequire } from "node:module";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonicalizeFileContent, computeFileVersion } from "../../src/hashline/hash.ts";
import { makeToolContext } from "./fixtures/tool-context.ts";
import type { CanonicalFileObservation } from "../../src/platform/types.ts";

const require = createRequire(import.meta.url);

const renameState = {
  intercept: false,
  failOnCall: 0,
  calls: 0,
};

vi.doMock("node:fs/promises", () => {
  const real = require("node:fs/promises") as typeof import("node:fs/promises");
  const realRename = real.rename;
  return {
    ...real,
    rename: async (from: string, to: string) => {
      renameState.calls += 1;
      if (renameState.intercept && renameState.calls === renameState.failOnCall) {
        throw new Error(`EIO: simulated rename failure on ${to}`);
      }
      return realRename(from, to);
    },
  };
});

const { createHashlineEditTool } = await import("../../src/hashline/index.ts");

const roots: string[] = [];
afterEach(async () => {
  renameState.intercept = false;
  renameState.calls = 0;
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function temporaryDirectory(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "hashline-observation-partial-"));
  roots.push(root);
  return root;
}

function versionOf(content: string): string {
  return computeFileVersion(canonicalizeFileContent(content));
}

describe("hashline edit file observations on a partially written batch", () => {
  it("reports only the files whose rename actually landed after a commit-phase failure", async () => {
    const root = await temporaryDirectory();
    const first = join(root, "a.txt");
    const second = join(root, "b.txt");
    await writeFile(first, "alpha\n");
    await writeFile(second, "beta\n");
    const events: CanonicalFileObservation[] = [];
    const context = {
      ...makeToolContext(root),
      observeFile: (event: CanonicalFileObservation) => {
        events.push(event);
      },
    };
    const edit = createHashlineEditTool();

    // The first file's rename succeeds; the second throws before landing.
    renameState.calls = 0;
    renameState.intercept = true;
    renameState.failOnCall = 2;
    const output = await edit.execute({
      files: [
        { filePath: "a.txt", version: versionOf("alpha\n"), edits: [{ op: "append", lines: ["one"] }] },
        { filePath: "b.txt", version: versionOf("beta\n"), edits: [{ op: "append", lines: ["two"] }] },
      ],
    }, context);

    expect(output).toContain("Error: Write failed");
    expect(output).toContain("Failed file: " + second);
    expect(output).toContain("Files written before the failure: " + first);
    // ONLY the landed file is reported — the failed target produces no event.
    expect(events).toEqual([{ path: first, kind: "present" }]);
    expect(await readFile(first, "utf8")).toBe("alpha\none\n");
    expect(await readFile(second, "utf8")).toBe("beta\n");
  });

  it("reports nothing when a staging-phase failure leaves every file unwritten", async () => {
    const root = await temporaryDirectory();
    const first = join(root, "good.txt");
    await writeFile(first, "good\n");
    const events: CanonicalFileObservation[] = [];
    const context = {
      ...makeToolContext(root),
      observeFile: (event: CanonicalFileObservation) => {
        events.push(event);
      },
    };
    const edit = createHashlineEditTool();
    renameState.intercept = false;

    const output = await edit.execute({
      files: [
        { filePath: "good.txt", version: versionOf("good\n"), edits: [{ op: "append", lines: ["changed"] }] },
        {
          // The staging temp file cannot be created in a missing directory.
          filePath: "missing-dir/bad.txt",
          version: "",
          edits: [{ op: "append", lines: ["created"] }],
        },
      ],
    }, context);

    expect(output).toContain("Error: Write failed");
    expect(output).toContain("No files were written.");
    expect(events).toEqual([]);
    expect(await readFile(first, "utf8")).toBe("good\n");
  });

  it("reports nothing for a failing single-file write (an uncertain in-place write never claims success)", async () => {
    const root = await temporaryDirectory();
    const events: CanonicalFileObservation[] = [];
    const context = {
      ...makeToolContext(root),
      observeFile: (event: CanonicalFileObservation) => {
        events.push(event);
      },
    };
    const edit = createHashlineEditTool();
    renameState.intercept = false;

    // A single write into a missing directory fails; the tool cannot prove no
    // bytes landed, so it reports no successful observation.
    const output = await edit.execute({
      files: [{
        filePath: "missing-dir/new.txt",
        version: "",
        edits: [{ op: "append", lines: ["never"] }],
      }],
    }, context);

    expect(output).toContain("Error: Write failed");
    expect(events).toEqual([]);
  });
});
