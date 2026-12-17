/**
 * File-observation seam of the hashline tools (src/hashline/observe.ts and the
 * read/edit tools that call it).
 *
 * The canonical context's `observeFile` port is OPTIONAL: a host that can see
 * file activity (DSH `fs/observed`) installs it; every other host leaves it
 * undefined. These tests pin WHAT the tools report — the resolved physical path
 * and `present`/`absent` only, after a real filesystem operation actually
 * happened — and what they must NOT report (validation failures, noops,
 * prewrite conflicts, non-ENOENT read errors) so no failed call can ever
 * fabricate a successful observation.
 */
import { afterEach, describe, expect, it } from "vitest";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonicalizeFileContent, computeFileVersion, computeLineHash } from "../../src/hashline/hash.ts";
import { createHashlineEditTool, createHashlineReadTool } from "../../src/hashline/index.ts";
import { reportHashlineFileObservation } from "../../src/hashline/observe.ts";
import type {
  CanonicalFileObservation,
  CanonicalToolContext,
} from "../../src/platform/types.ts";
import { makeToolContext } from "./fixtures/tool-context.ts";

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function temporaryDirectory(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "hashline-observation-"));
  roots.push(root);
  return root;
}

function versionOf(content: string): string {
  return computeFileVersion(canonicalizeFileContent(content));
}

/** A context whose host observation port records every report it receives. */
function observingContext(directory: string): {
  context: CanonicalToolContext;
  events: CanonicalFileObservation[];
} {
  const events: CanonicalFileObservation[] = [];
  const context: CanonicalToolContext = {
    ...makeToolContext(directory),
    observeFile: (event) => {
      events.push(event);
    },
  };
  return { context, events };
}

/** Every report is ONLY `{ path, kind }` — never content, args, versions or prompts. */
function expectBareObservation(event: CanonicalFileObservation, path: string, kind: string): void {
  expect(Object.keys(event).sort()).toEqual(["kind", "path"]);
  expect(event).toEqual({ path, kind });
}

describe("hashline tool file observations", () => {
  it("reports a present observation for full, windowed and cached reads of the same target", async () => {
    const root = await temporaryDirectory();
    await mkdir(join(root, "src"), { recursive: true });
    await writeFile(join(root, "src", "impl.ts"), "export const value = 1;\nexport const other = 2;\n");
    const read = createHashlineReadTool();
    const { context, events } = observingContext(root);
    const expected = join(root, "src", "impl.ts");

    const full = await read.execute({ filePath: "src/impl.ts" }, context);
    expect(full).toMatch(/^version: [a-f0-9]{64}\n/);
    expect(events).toHaveLength(1);
    expectBareObservation(events[0]!, expected, "present");

    // A windowed read reads the whole file to derive its version; it is one
    // observation of the target, with no offset/limit in the payload.
    const windowed = await read.execute({ filePath: "src/impl.ts", offset: 2, limit: 1 }, context);
    expect(windowed).toContain("startLine: 2");
    expect(events).toHaveLength(2);
    expectBareObservation(events[1]!, expected, "present");
    expect(events[1]).toEqual(events[0]);

    // The cache branch (a repeat read) still reports the real read it performed.
    const repeat = await read.execute({ filePath: "src/impl.ts" }, context);
    expect(repeat).toBe(full);
    expect(events).toHaveLength(3);
    expectBareObservation(events[2]!, expected, "present");

    // An absolute input resolves to itself and is reported as that path.
    const absolute = await read.execute({ filePath: expected, offset: 1, limit: 1 }, context);
    expect(absolute).toContain("startLine: 1");
    expect(events).toHaveLength(4);
    expectBareObservation(events[3]!, expected, "present");
    // The model-visible output never carries the observation payload.
    expect(full).not.toContain("observeFile");
  });

  it("reports an absent observation for a missing read and keeps the string error contract", async () => {
    const root = await temporaryDirectory();
    const read = createHashlineReadTool();
    const { context, events } = observingContext(root);
    const expected = join(root, "missing", "absent.txt");

    const output = await read.execute({ filePath: "missing/absent.txt" }, context);
    expect(output).toBe("Error: File not found: " + expected);
    expect(events).toHaveLength(1);
    expectBareObservation(events[0]!, expected, "absent");
    // An absent observation carries no version to fabricate.
    expect(events[0]).not.toHaveProperty("version");
  });

  it("reports nothing for a non-ENOENT read failure such as a directory", async () => {
    const root = await temporaryDirectory();
    const directory = join(root, "not-a-file");
    await mkdir(directory);
    const read = createHashlineReadTool();
    const { context, events } = observingContext(root);

    const output = await read.execute({ filePath: "not-a-file" }, context);
    expect(output).toMatch(/^Error reading file:/);
    // The read failed for a reason that proves neither presence nor absence.
    expect(events).toEqual([]);
  });

  it("reports one present observation per file a successful edit actually wrote, including a created file", async () => {
    const root = await temporaryDirectory();
    await writeFile(join(root, "a.txt"), "alpha\n");
    await writeFile(join(root, "b.txt"), "beta\n");
    const edit = createHashlineEditTool();
    const { context, events } = observingContext(root);
    const a = join(root, "a.txt");
    const b = join(root, "b.txt");
    const created = join(root, "created.txt");

    const output = String(await edit.execute({
      files: [
        {
          filePath: "a.txt",
          version: versionOf("alpha\n"),
          edits: [{ op: "replace", pos: "1#" + anchorHash("alpha", 2, 1), lines: ["alpha-2"] }],
        },
        {
          filePath: "b.txt",
          version: versionOf("beta\n"),
          edits: [{ op: "append", lines: ["gamma"] }],
        },
        {
          filePath: "created.txt",
          version: "",
          edits: [{ op: "append", lines: ["created by hashline"] }],
        },
      ],
    }, context));
    expect(output).toMatch(/^version: [a-f0-9]{64}\nfiles:/);
    expect(events.map((event) => event.path)).toEqual([a, b, created]);
    for (const event of events) {
      expect(event.kind).toBe("present");
      expect(Object.keys(event).sort()).toEqual(["kind", "path"]);
    }
    expect(await readFile(a, "utf8")).toBe("alpha-2\n");
    expect(await readFile(b, "utf8")).toBe("beta\ngamma\n");
    // A created file has no original trailing newline to preserve.
    expect(await readFile(created, "utf8")).toBe("created by hashline");

    // A single-file edit reports exactly its own target, once.
    events.length = 0;
    const nextVersion = output.match(/^version: ([a-f0-9]{64})$/m)?.[1];
    if (nextVersion === undefined) throw new Error("fixture: edit output carries no version");
    const single = String(await edit.execute({
      files: [{ filePath: "b.txt", version: versionOf("beta\ngamma\n"), edits: [{ op: "append", lines: ["delta"] }] }],
    }, context));
    expect(single).toMatch(/^version: /);
    expect(events).toHaveLength(1);
    expectBareObservation(events[0]!, b, "present");
    expect(await readFile(b, "utf8")).toBe("beta\ngamma\ndelta\n");
  });

  it("reports nothing for version mismatches, noops, anchor mismatches and prewrite conflicts", async () => {
    const root = await temporaryDirectory();
    const file = join(root, "file.txt");
    await writeFile(file, "one\ntwo\n");
    const version = versionOf("one\ntwo\n");
    const edit = createHashlineEditTool();
    const { context, events } = observingContext(root);

    // A stale version is refused before any write.
    const stale = String(await edit.execute({
      files: [{ filePath: "file.txt", version: "0".repeat(64), edits: [{ op: "replace", pos: "1#" + anchorHash("one", 2, 1), lines: ["gone"] }] }],
    }, context));
    expect(stale).toContain("version mismatch");
    expect(events).toEqual([]);
    expect(await readFile(file, "utf8")).toBe("one\ntwo\n");

    // A noop produces no write and no observation.
    const noop = String(await edit.execute({
      files: [{ filePath: "file.txt", version, edits: [{ op: "replace", pos: "1#" + anchorHash("one", 2, 1), lines: ["one"] }] }],
    }, context));
    expect(noop).toContain("No changes were made");
    expect(events).toEqual([]);

    // An anchor that matches no line is refused before any write.
    const badAnchor = String(await edit.execute({
      files: [{ filePath: "file.txt", version, edits: [{ op: "replace", pos: "1#zz", lines: ["x"] }] }],
    }, context));
    expect(badAnchor).toMatch(/hash|anchor|mismatch/i);
    expect(events).toEqual([]);
    expect(await readFile(file, "utf8")).toBe("one\ntwo\n");

    // A file changed between edit computation and the pre-write recheck fails
    // the batch without writing or reporting.
    const conflicting = createHashlineEditTool({
      beforeWrite: async () => {
        await writeFile(file, "changed externally\n");
      },
    });
    const conflict = String(await conflicting.execute({
      files: [{ filePath: "file.txt", version, edits: [{ op: "replace", pos: "1#" + anchorHash("one", 2, 1), lines: ["three"] }] }],
    }, context));
    expect(conflict).toContain("No files were written");
    expect(events).toEqual([]);
    expect(await readFile(file, "utf8")).toBe("changed externally\n");

    // One invalid file fails the whole batch before any write: the valid file
    // is not written, so nothing is reported for either path.
    await writeFile(file, "one\ntwo\n");
    const other = join(root, "other.txt");
    await writeFile(other, "three\n");
    const partialValidation = String(await edit.execute({
      files: [
        { filePath: "file.txt", version, edits: [{ op: "replace", pos: "1#" + anchorHash("one", 2, 1), lines: ["changed"] }] },
        { filePath: "other.txt", version: "0".repeat(64), edits: [{ op: "replace", pos: "1#" + anchorHash("three", 2, 1), lines: ["nope"] }] },
      ],
    }, context));
    expect(partialValidation).toContain("Edit failed for some files");
    expect(events).toEqual([]);
    expect(await readFile(file, "utf8")).toBe("one\ntwo\n");
    expect(await readFile(other, "utf8")).toBe("three\n");
  });

  it("forwards only path and kind, and an observing host that throws never fails the tool", async () => {
    const root = await temporaryDirectory();
    const file = join(root, "file.txt");
    await writeFile(file, "content\n");
    const seen: CanonicalFileObservation[] = [];
    const throwingContext: CanonicalToolContext = {
      ...makeToolContext(root),
      observeFile: (event) => {
        seen.push(event);
        throw new Error("observation listener exploded");
      },
    };
    const read = createHashlineReadTool();
    const readOutput = await read.execute({ filePath: "file.txt" }, throwingContext);
    expect(readOutput).toMatch(/^version: [a-f0-9]{64}\n/);
    expect(seen).toHaveLength(1);

    // A rejected observation promise is swallowed too; the edit still lands.
    const rejectingContext: CanonicalToolContext = {
      ...makeToolContext(root),
      observeFile: () => Promise.reject(new Error("host observation failed")),
    };
    const edit = createHashlineEditTool();
    const editOutput = String(await edit.execute({
      files: [{ filePath: "file.txt", version: versionOf("content\n"), edits: [{ op: "append", lines: ["more"] }] }],
    }, rejectingContext));
    expect(editOutput).toMatch(/^version: /);
    expect(await readFile(file, "utf8")).toBe("content\nmore\n");

    // The helper forwards a FROZEN bare object: extra fields a careless caller
    // might attach are stripped, and a missing port is a no-op.
    const captured: CanonicalFileObservation[] = [];
    await reportHashlineFileObservation(
      { observeFile: (event) => { captured.push(event); } },
      { path: "/tmp/x", kind: "present", content: "PRIVATE_CONTENT" } as never,
    );
    expect(captured).toHaveLength(1);
    expect(Object.keys(captured[0]!).sort()).toEqual(["kind", "path"]);
    expect(captured[0]).toEqual({ path: "/tmp/x", kind: "present" });
    expect(Object.isFrozen(captured[0]!)).toBe(true);
    await expect(reportHashlineFileObservation(undefined, { path: "/tmp/x", kind: "present" }))
      .resolves.toBeUndefined();
    await expect(reportHashlineFileObservation(null, { path: "/tmp/x", kind: "absent" }))
      .resolves.toBeUndefined();
  });

  it("keeps reads and edits unchanged for a host that installs no observation port", async () => {
    const root = await temporaryDirectory();
    const file = join(root, "plain.txt");
    await writeFile(file, "plain\n");
    const read = createHashlineReadTool();
    const edit = createHashlineEditTool();
    const context = makeToolContext(root);
    expect(context.observeFile).toBeUndefined();

    const output = await read.execute({ filePath: "plain.txt" }, context);
    expect(output).toMatch(/^version: [a-f0-9]{64}\nhashWidth: \d+\ntotalLines: 1\n/);
    const edited = String(await edit.execute({
      files: [{ filePath: "plain.txt", version: versionOf("plain\n"), edits: [{ op: "append", lines: ["ported"] }] }],
    }, context));
    expect(edited).toMatch(/^version: /);
    expect(await readFile(file, "utf8")).toBe("plain\nported\n");
  });
});

/**
 * The content-based anchor a read emits for one line: the tool's own hash
 * function, so the fixture never re-implements the anchor vocabulary.
 */
function anchorHash(line: string, width: number, lineNumber: number): string {
  return computeLineHash(line, width, lineNumber);
}
