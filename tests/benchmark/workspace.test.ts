import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  describeBenchmarkWorkspace,
  describePartialBenchmarkWorkspace,
  materializeBenchmarkFiles,
  safeBenchmarkRelativePath,
  snapshotBenchmarkFiles,
  snapshotBenchmarkFilesPartial,
  snapshotContainsSecretValue,
  strongerPartialReason,
  writeBenchmarkWorkspaceArtifacts,
} from "../../src/benchmark/workspace.ts";
import type { BenchmarkFileSnapshot } from "../../src/benchmark/types.ts";

let directory: string;
let source: string;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "rolebox-benchmark-workspace-"));
  source = join(directory, "source");
  await mkdir(source);
});

afterEach(async () => { await rm(directory, { recursive: true, force: true }); });

async function write(path: string, content: string | Uint8Array): Promise<void> {
  const target = join(source, path);
  await mkdir(join(target, ".."), { recursive: true });
  await writeFile(target, content);
}

describe("benchmark workspace snapshots", () => {
  it("freezes bytes, preserves executable intent and hashes independently of source path", async () => {
    await write("src/main.ts", "export const value = 1;\n");
    await write("run", "#!/bin/sh\nexit 0\n");
    await chmod(join(source, "run"), 0o755);
    const snapshot = await snapshotBenchmarkFiles(source);
    expect(snapshot.files.map(file => file.path)).toEqual(["run", "src/main.ts"]);
    expect(snapshot.files[0]!.executable).toBe(process.platform !== "win32");
    await materializeBenchmarkFiles(snapshot, join(directory, "copy"));
    expect((await snapshotBenchmarkFiles(join(directory, "copy"))).digest).toBe(snapshot.digest);
    await write("src/main.ts", "export const value = 2;\n");
    expect(Buffer.from(snapshot.files[1]!.content, "base64").toString()).toContain("value = 1");
    expect((await snapshotBenchmarkFiles(source)).digest).not.toBe(snapshot.digest);
  });

  it("materializes independent mutable workspaces into a new or empty directory", async () => {
    await write("file.txt", "original");
    const snapshot = await snapshotBenchmarkFiles(source);
    const left = join(directory, "left");
    const right = join(directory, "right");
    await mkdir(right);
    await materializeBenchmarkFiles(snapshot, left);
    await materializeBenchmarkFiles(snapshot, right);
    await writeFile(join(left, "file.txt"), "changed");
    expect(await readFile(join(source, "file.txt"), "utf8")).toBe("original");
    expect(await readFile(join(right, "file.txt"), "utf8")).toBe("original");
    expect((await stat(join(right, "file.txt"))).mode & 0o200).toBe(0o200);
    await expect(materializeBenchmarkFiles(snapshot, left)).rejects.toThrow("empty directory");
  });

  it("tracks supported executable permission changes in its digest and evidence", async () => {
    await write("script", "echo example\n");
    await chmod(join(source, "script"), 0o600);
    const before = await snapshotBenchmarkFiles(source);
    await chmod(join(source, "script"), 0o700);
    const after = await snapshotBenchmarkFiles(source);
    const diff = describeBenchmarkWorkspace(before, after, "artifacts/trial");
    if (process.platform === "win32") {
      expect(after.files[0]!.executable).toBe(false);
      expect(after.digest).toBe(before.digest);
      expect(diff.changes).toEqual([]);
    } else {
      expect(after.digest).not.toBe(before.digest);
      expect(diff.changes[0]).toMatchObject({ kind: "modified", beforeExecutable: false, afterExecutable: true, contentOmitted: false });
      expect(diff.changes[0]!.beforeDigest).toBe(diff.changes[0]!.afterDigest);
    }
  });

  it("rejects symlinks both as a source and inside its tree", async () => {
    await write("file.txt", "example");
    await symlink(source, join(directory, "linked"));
    await expect(snapshotBenchmarkFiles(join(directory, "linked"))).rejects.toThrow("symlinks");
    await symlink(join(source, "file.txt"), join(source, "link"));
    await expect(snapshotBenchmarkFiles(source)).rejects.toThrow("symlinks");
    await rm(join(source, "link"));
    const snapshot = await snapshotBenchmarkFiles(source);
    await expect(materializeBenchmarkFiles(snapshot, join(directory, "linked"))).rejects.toThrow("empty directory");
  });

  it("can omit only the top-level runtime namespace without reading or following it", async () => {
    await write("src/main.ts", "example");
    await write("nested/.rolebox/file.txt", "nested user file");
    const before = await snapshotBenchmarkFiles(source);
    await symlink(join(directory, "missing-private-state"), join(source, ".rolebox"));
    expect((await snapshotBenchmarkFiles(source, { omitRoleboxState: true })).digest).toBe(before.digest);
    await expect(snapshotBenchmarkFiles(source)).rejects.toThrow("symlinks");
    await rm(join(source, ".rolebox"));
    await write(".rolebox/state/active.json", "{}");
    expect((await snapshotBenchmarkFiles(source, { omitRoleboxState: true })).digest).toBe(before.digest);
    expect((await snapshotBenchmarkFiles(source)).digest).not.toBe(before.digest);
  });

  it("rejects unsafe paths without exposing their source names", async () => {
    for (const path of ["", "/absolute", "../outside", "a/../outside", "./file", "a//file", "a/", "C:/file", "a\\file", "a\nfile", "a\u202efile", "a/\ud800", "a/" + "x".repeat(256)]) {
      expect(safeBenchmarkRelativePath(path)).toBe(false);
    }
    expect(safeBenchmarkRelativePath("src/文件 name.ts")).toBe(true);
    await write("private\u200bname", "example");
    try { await snapshotBenchmarkFiles(source); throw new Error("accepted invalid path"); }
    catch (error) {
      expect(String(error)).toContain("unsafe relative path");
      expect(String(error)).not.toContain("private");
    }
  });

  it("rejects malformed snapshots before creating the destination", async () => {
    const valid = await snapshotBenchmarkFiles(source);
    for (const changed of [
      { digest: "bad", files: [] },
      { ...valid, files: [{ path: "../outside", content: "", executable: false }] },
      { ...valid, files: [{ path: "file", content: "not base64", executable: false }] },
      { ...valid, files: [{ path: "file", content: "", executable: false }, { path: "file", content: "", executable: false }] },
      { ...valid, files: [{ path: "file", content: "", executable: false }, { path: "file/child", content: "", executable: false }] },
    ] satisfies BenchmarkFileSnapshot[]) {
      await expect(materializeBenchmarkFiles(changed, join(directory, "destination"))).rejects.toThrow("Benchmark workspace");
    }
    await expect(stat(join(directory, "destination"))).rejects.toThrow();
  });

  it("enforces the individual file and total byte limits", async () => {
    await write("large", Buffer.alloc(1_048_577));
    await expect(snapshotBenchmarkFiles(source)).rejects.toThrow("byte limit");
    await rm(join(source, "large"));
    for (let index = 0; index < 17; index++) await write(`file-${index}`, Buffer.alloc(1_048_576));
    await expect(snapshotBenchmarkFiles(source)).rejects.toThrow("byte limit");
  });

  it("bounds file count and directory traversal depth", async () => {
    for (let index = 0; index < 1_001; index++) await write(`file-${index}`, "");
    await expect(snapshotBenchmarkFiles(source)).rejects.toThrow("file or byte limit");
    await rm(source, { recursive: true });
    await mkdir(join(source, ...Array.from({ length: 65 }, () => "nested")), { recursive: true });
    await expect(snapshotBenchmarkFiles(source)).rejects.toThrow("directory traversal limit");
  });
});

describe("benchmark workspace evidence", () => {
  it("records ordered additions, changes and deletions with bounded UTF-8 content", async () => {
    await write("deleted.txt", "old");
    await write("modified.txt", "before");
    await write("untouched.txt", "same");
    const before = await snapshotBenchmarkFiles(source);
    await rm(join(source, "deleted.txt"));
    await write("modified.txt", "after");
    await write("added.txt", "new");
    const after = await snapshotBenchmarkFiles(source);
    const evidence = describeBenchmarkWorkspace(before, after, "artifacts/trial");
    expect(evidence).toMatchObject({ fixtureDigest: before.digest, resultDigest: after.digest, artifactDirectory: "artifacts/trial" });
    expect(evidence.changes.map(change => [change.path, change.kind])).toEqual([["added.txt", "added"], ["deleted.txt", "deleted"], ["modified.txt", "modified"]]);
    expect(evidence.changes[0]).toMatchObject({ beforeDigest: null, beforeText: null, afterText: "new", beforeExecutable: null, contentOmitted: false });
    expect(evidence.changes[1]).toMatchObject({ beforeText: "old", afterDigest: null, afterText: null, afterExecutable: null });
    expect(evidence.changes[2]).toMatchObject({ beforeText: "before", afterText: "after" });
  });

  it("omits binary, invalid UTF-8 and oversized text but retains digests", async () => {
    const before = await snapshotBenchmarkFiles(source);
    await write("binary", Buffer.from([0, 1, 2]));
    await write("invalid", Buffer.from([0xff]));
    await write("large", "文".repeat(6_000));
    const evidence = describeBenchmarkWorkspace(before, await snapshotBenchmarkFiles(source), "artifacts/trial");
    for (const change of evidence.changes) {
      expect(change).toMatchObject({ afterText: null, contentOmitted: true });
      expect(change.afterDigest).toMatch(/^[a-f0-9]{64}$/);
    }
  });

  it("limits total preview bytes across all changed files", async () => {
    for (let index = 0; index < 3; index++) await write(`file-${index}`, "文".repeat(5_000));
    const before = await snapshotBenchmarkFiles(source);
    for (let index = 0; index < 3; index++) await write(`file-${index}`, "字".repeat(5_000));
    const evidence = describeBenchmarkWorkspace(before, await snapshotBenchmarkFiles(source), "artifacts/trial");
    const bytes = evidence.changes.reduce((total, change) => total + Buffer.byteLength(change.beforeText ?? "") + Buffer.byteLength(change.afterText ?? ""), 0);
    expect(bytes).toBe(60_000);
    expect(evidence.changes[2]).toMatchObject({ beforeText: null, afterText: null, contentOmitted: true });
  });
});


describe("benchmark partial workspace snapshots", () => {
  it("returns a complete capture for a clean workspace and matches the full snapshot digest", async () => {
    await write("src/main.ts", "export const value = 1;\n");
    await write("README.md", "example");
    const full = await snapshotBenchmarkFiles(source);
    const partial = await snapshotBenchmarkFilesPartial(source);
    expect(partial.snapshot).toEqual(full);
    expect(partial.capture).toEqual({
      completeness: "complete", files: 2, bytes: full.files.reduce((total, file) => total + Buffer.from(file.content, "base64").length, 0),
      omittedFiles: 0, omittedBytes: 0,
    });
  });

  it("skips symlinks and unsafe entries with exact omission counts and never follows links", async () => {
    await write("safe.txt", "kept");
    const outside = join(directory, "outside.txt");
    await writeFile(outside, "external secret content");
    await symlink(outside, join(source, "link.txt"));
    if (process.platform !== "win32") await writeFile(join(source, "private\u200bname"), "unsafe name");
    const partial = await snapshotBenchmarkFilesPartial(source);
    expect(partial.snapshot.files.map((file) => file.path)).toEqual(["safe.txt"]);
    expect(partial.capture).toMatchObject({
      completeness: "partial",
      files: 1, bytes: 4,
      omittedFiles: process.platform === "win32" ? 1 : 2,
      reason: process.platform === "win32" ? "symlink" : "unsafe_entry",
    });
    expect(partial.capture.omittedPaths).toContain("link.txt");
    expect(partial.capture.omittedPaths?.some((path) => path.includes("private"))).toBe(false);
    expect(JSON.stringify(partial.snapshot)).not.toContain("external secret content");
    expect(JSON.stringify(partial)).not.toContain("private");
  });

  it("skips an oversized file with known omitted bytes and keeps the remaining bounded subset", async () => {
    await write("small.txt", "ok");
    await write("large.bin", Buffer.alloc(1_048_577, 1));
    const partial = await snapshotBenchmarkFilesPartial(source);
    expect(partial.snapshot.files.map((file) => file.path)).toEqual(["small.txt"]);
    expect(partial.capture).toMatchObject({
      completeness: "partial", files: 1, bytes: 2, omittedFiles: 1, omittedBytes: 1_048_577, reason: "bounds",
    });
    expect(partial.capture.omittedPaths).toEqual(["large.bin"]);
    await materializeBenchmarkFiles(partial.snapshot, join(directory, "materialized"));
    expect(await readFile(join(directory, "materialized", "small.txt"), "utf8")).toBe("ok");
  });

  it("stops enumeration at the file-count limit with null omitted counts instead of fabricating them", async () => {
    for (let index = 0; index < 1_001; index++) await write(`file-${String(index).padStart(4, "0")}`, "");
    const partial = await snapshotBenchmarkFilesPartial(source);
    expect(partial.snapshot.files).toHaveLength(1_000);
    expect(partial.snapshot.files.map((file) => file.path)).toEqual(
      Array.from({ length: 1_000 }, (_, index) => `file-${String(index).padStart(4, "0")}`),
    );
    expect(partial.capture).toMatchObject({
      completeness: "partial", files: 1_000, bytes: 0, omittedFiles: null, omittedBytes: null, reason: "bounds",
    });
    expect(partial.capture.omittedPaths).toBeUndefined();
    // The bounded subset is always materializable.
    expect(partial.snapshot.digest).toMatch(/^[a-f0-9]{64}$/);
  });

  it("stops enumeration when the total byte budget would be exceeded", async () => {
    for (let index = 0; index < 17; index++) await write(`big-${index}`, Buffer.alloc(1_048_576, 2));
    const partial = await snapshotBenchmarkFilesPartial(source);
    expect(partial.snapshot.files).toHaveLength(16);
    expect(partial.capture).toMatchObject({
      completeness: "partial", files: 16, bytes: 16_777_216, omittedFiles: null, omittedBytes: null, reason: "bounds",
    });
  });

  it("stops at the traversal depth limit and keeps files captured before it", async () => {
    await write("a.txt", "early");
    await mkdir(join(source, ...Array.from({ length: 65 }, () => "nested")), { recursive: true });
    await writeFile(join(source, ...Array.from({ length: 65 }, () => "nested"), "deep.txt"), "deep");
    const partial = await snapshotBenchmarkFilesPartial(source);
    expect(partial.snapshot.files.map((file) => file.path)).toEqual(["a.txt"]);
    expect(partial.capture).toMatchObject({
      completeness: "partial", files: 1, bytes: 5, omittedFiles: null, omittedBytes: null, reason: "bounds",
    });
  });

  it("drops secret-named and secret-content files (including JSON-escaped forms) before saving anything", async () => {
    const secret = 'fixture-"quoted"\\secret';
    const escaped = JSON.stringify(secret).slice(1, -1);
    const pathSecret = process.platform === "win32" ? "fixture~quoted~secret" : secret;
    await write("safe.txt", "public");
    await write("credential.txt", `token=${secret}`);
    await write("json-escaped.json", `{"token":"${escaped}"}`);
    await write(`name-${pathSecret}.txt`, "path leak");
    const partial = await snapshotBenchmarkFilesPartial(source, {
      secretValues: pathSecret === secret ? [secret] : [secret, pathSecret],
    });
    expect(partial.snapshot.files.map((file) => file.path)).toEqual(["safe.txt"]);
    expect(partial.capture).toMatchObject({
      completeness: "partial", files: 1, bytes: 6, omittedFiles: 3, reason: "secret_redacted",
    });
    expect(partial.capture.omittedBytes).toBeGreaterThan(0);
    expect(partial.capture.omittedPaths ?? []).not.toContain("credential.txt");
    expect(partial.capture.omittedPaths ?? []).not.toContain("json-escaped.json");
    expect(JSON.stringify(partial)).not.toContain(secret);
    expect(JSON.stringify(partial)).not.toContain(escaped);
    expect(JSON.stringify(partial)).not.toContain(pathSecret);
    const materialized = join(directory, "clean");
    await materializeBenchmarkFiles(partial.snapshot, materialized);
    expect((await snapshotBenchmarkFiles(materialized)).files.map((file) => file.path)).toEqual(["safe.txt"]);
  });

  it("detects raw and JSON-escaped allowed environment values in full snapshots", () => {
    const secret = 'fixture-"quoted"\\secret';
    const escaped = JSON.stringify(secret).slice(1, -1);
    expect(escaped).not.toBe(secret);
    const snapshotOf = (path: string, content: string): BenchmarkFileSnapshot => ({
      digest: "a".repeat(64),
      files: [{ path, content: Buffer.from(content).toString("base64"), executable: false }],
    });
    expect(snapshotContainsSecretValue(snapshotOf("clean.txt", "public"), [secret])).toBe(false);
    expect(snapshotContainsSecretValue(snapshotOf("clean.txt", "public"), [])).toBe(false);
    // Content matches raw and JSON-escaped forms identically on completion and partial paths.
    expect(snapshotContainsSecretValue(snapshotOf("content.txt", `token=${secret}`), [secret])).toBe(true);
    expect(snapshotContainsSecretValue(snapshotOf("content.json", `{"token":"${escaped}"}`), [secret])).toBe(true);
    // Path matches the raw form (an escaped form with backslashes is rejected as an unsafe path earlier).
    expect(snapshotContainsSecretValue(snapshotOf(`name-${secret}.txt`, "clean"), [secret])).toBe(true);
    // An unrelated allowed value in the same snapshot cannot mask a leaking file.
    expect(snapshotContainsSecretValue(snapshotOf("content.json", `{"token":"${escaped}"}`), ["unrelated-value", secret])).toBe(true);
  });

  it("omits the top-level runtime state namespace when asked without touching it", async () => {
    await write("src/main.ts", "example");
    await write(".rolebox/state.json", "{}");
    const partial = await snapshotBenchmarkFilesPartial(source, { omitRoleboxState: true });
    expect(partial.snapshot.files.map((file) => file.path)).toEqual(["src/main.ts"]);
    expect(partial.capture.completeness).toBe("complete");
  });

  it("uses deterministic reason precedence", () => {
    expect(strongerPartialReason("bounds", "secret_redacted")).toBe("secret_redacted");
    expect(strongerPartialReason("symlink", "unreadable")).toBe("symlink");
    expect(strongerPartialReason("trial_incomplete", "bounds")).toBe("trial_incomplete");
    expect(strongerPartialReason(undefined, "bounds")).toBe("bounds");
    expect(strongerPartialReason("bounds", undefined)).toBe("bounds");
    expect(strongerPartialReason(undefined, undefined)).toBeUndefined();
  });
});

describe("benchmark partial workspace evidence", () => {
  it("never claims deletions it could not observe when entries were omitted", async () => {
    await write("kept.txt", "old");
    await write("modified.txt", "before");
    await write("deleted.txt", "old");
    const before = await snapshotBenchmarkFiles(source);
    const subsetDir = join(directory, "subset");
    await mkdir(subsetDir);
    await writeFile(join(subsetDir, "kept.txt"), "old");
    await writeFile(join(subsetDir, "modified.txt"), "after");
    const captured = await snapshotBenchmarkFiles(subsetDir);
    const partial = describePartialBenchmarkWorkspace(before, captured, "artifacts/000000/workspace", {
      completeness: "partial", trialStatus: "completed", files: 2, bytes: 7,
      omittedFiles: 1, omittedBytes: 3, reason: "bounds", omittedPaths: ["deleted.txt"],
    });
    expect(partial.capture).toMatchObject({
      completeness: "partial", trialStatus: "completed", files: 2, bytes: 7,
      omittedFiles: 1, omittedBytes: 3, reason: "bounds", omittedPaths: ["deleted.txt"],
    });
    expect(partial.fixtureDigest).toBe(before.digest);
    expect(partial.resultDigest).toBe(captured.digest);
    expect(partial.changes.map((change) => [change.path, change.kind])).toEqual([["modified.txt", "modified"]]);
    // When every entry was scanned (no omissions) deletions remain observable.
    const scanned = describePartialBenchmarkWorkspace(before, captured, "artifacts/000000/workspace", {
      completeness: "partial", trialStatus: "task_timeout", files: 2, bytes: 7,
      omittedFiles: 0, omittedBytes: 0, reason: "trial_incomplete",
    });
    expect(scanned.changes.map((change) => [change.path, change.kind])).toEqual([
      ["deleted.txt", "deleted"], ["modified.txt", "modified"],
    ]);
    // A complete capture always observes deletions too.
    const complete = describePartialBenchmarkWorkspace(before, captured, "artifacts/000000/workspace", {
      completeness: "complete", trialStatus: "completed", files: 2, bytes: 7, omittedFiles: 0, omittedBytes: 0,
    });
    expect(complete.changes.map((change) => change.kind)).toContain("deleted");
  });

  it("writes artifacts atomically under artifacts/<trialId>/workspace and replaces old evidence without mixing", async () => {
    await write("src/main.ts", "new content");
    const snapshot = await snapshotBenchmarkFiles(source);
    const runDirectory = join(directory, "run");
    await mkdir(runDirectory);
    await writeBenchmarkWorkspaceArtifacts(runDirectory, "000001", snapshot);
    const artifactRoot = join(runDirectory, "artifacts", "000001", "workspace");
    expect(await readFile(join(artifactRoot, "src", "main.ts"), "utf8")).toBe("new content");
    expect((await readdir(join(runDirectory, "artifacts"))).filter((name) => name.startsWith(".staging-"))).toEqual([]);
    // Replace with a snapshot that no longer has the old file.
    await rm(join(source, "src", "main.ts"));
    await write("fresh.txt", "fresh");
    const replacement = await snapshotBenchmarkFiles(source);
    await writeBenchmarkWorkspaceArtifacts(runDirectory, "000001", replacement);
    const entries = await readdir(join(runDirectory, "artifacts"));
    expect(entries).toEqual(["000001"]);
    expect(await readFile(join(artifactRoot, "fresh.txt"), "utf8")).toBe("fresh");
    await expect(readFile(join(artifactRoot, "src", "main.ts"))).rejects.toThrow();
    // Malformed snapshots leave no staging directory and no partial destination.
    await expect(writeBenchmarkWorkspaceArtifacts(runDirectory, "000002", { digest: "bad", files: [] }))
      .rejects.toThrow("Benchmark workspace");
    expect(await readdir(join(runDirectory, "artifacts"))).toEqual(["000001"]);
  });
});
