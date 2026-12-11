import { afterEach, describe, expect, it } from "vitest";
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  prepareCaptureDestination,
  resolveCapturePath,
  restrictCaptureFile,
} from "../../src/computer/capture-path.ts";
import { captureResult } from "../../src/computer/capture.ts";
import { createComputerScreenshotTool } from "../../src/computer/tools.ts";
import { setPlatformForTest } from "../../src/platform/system/index.ts";
import type { CanonicalToolContext } from "../../src/platform/types.ts";

const roots: string[] = [];

function temporaryDirectory(prefix: string): string {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  roots.push(directory);
  return directory;
}

function context(worktree: string): CanonicalToolContext {
  return {
    sessionID: "capture-path-test",
    messageID: "m1",
    agent: "test",
    directory: worktree,
    worktree,
    abort: new AbortController().signal,
    metadata() {},
    async ask() {},
  };
}

afterEach(() => {
  setPlatformForTest(undefined);
  while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true });
});

describe("computer capture path confinement", () => {
  it("accepts paths inside the worktree and refuses absolute or relative escapes", () => {
    const worktree = temporaryDirectory("rolebox-capture-wt-");
    const outside = temporaryDirectory("rolebox-capture-out-");
    mkdirSync(join(worktree, "shots"));
    expect(resolveCapturePath(worktree, "shot.png")).toBe(join(worktree, "shot.png"));
    expect(resolveCapturePath(worktree, join(worktree, "shots", "one.png"))).toBe(join(worktree, "shots", "one.png"));
    expect(() => resolveCapturePath(worktree, join(outside, "escape.png"))).toThrow(/escapes the worktree/);
    expect(() => resolveCapturePath(worktree, "../escape.png")).toThrow(/escapes the worktree/);
  });

  it.skipIf(process.platform === "win32")("refuses symlinked files and directories", () => {
    const worktree = temporaryDirectory("rolebox-capture-wt-");
    const outside = temporaryDirectory("rolebox-capture-out-");
    const target = join(outside, "secret.png");
    writeFileSync(target, "keep");
    symlinkSync(outside, join(worktree, "linked"), "dir");
    symlinkSync(target, join(worktree, "linked-file.png"));
    expect(() => resolveCapturePath(worktree, "linked/capture.png")).toThrow(/symbolic link/);
    expect(() => resolveCapturePath(worktree, "linked-file.png")).toThrow(/symbolic link/);
  });

  it.skipIf(process.platform === "win32")("tightens captured files through a descriptor and refuses symlink/hardlink targets", () => {
    const worktree = temporaryDirectory("rolebox-capture-wt-");
    const outside = temporaryDirectory("rolebox-capture-out-");
    const outsideFile = join(outside, "outside.png");
    writeFileSync(outsideFile, "keep", { mode: 0o644 });
    chmodSync(outsideFile, 0o644);
    symlinkSync(outsideFile, join(worktree, "link.png"));
    expect(() => prepareCaptureDestination(worktree, join(worktree, "link.png"))).toThrow(/symbolic link/);
    expect(() => restrictCaptureFile(worktree, join(worktree, "link.png"))).toThrow(/symbolic link/);
    expect(statSync(outsideFile).mode & 0o777).toBe(0o644);
    expect(readFileSync(outsideFile, "utf8")).toBe("keep");

    const insideFile = join(worktree, "capture.png");
    writeFileSync(insideFile, "image-bytes", { mode: 0o644 });
    chmodSync(insideFile, 0o644);
    restrictCaptureFile(worktree, insideFile);
    expect(statSync(insideFile).mode & 0o777).toBe(0o600);
    expect(readFileSync(insideFile, "utf8")).toBe("image-bytes");

    const hardlink = join(worktree, "hard.png");
    linkSync(insideFile, hardlink);
    expect(() => prepareCaptureDestination(worktree, hardlink)).toThrow(/hard links/);
    expect(() => restrictCaptureFile(worktree, hardlink)).toThrow(/private regular file/);
    expect(statSync(insideFile).mode & 0o777).toBe(0o600);
  });


  it.skipIf(process.platform === "win32")("accepts paths below a worktree root that is itself a symlink", () => {
    const parent = temporaryDirectory("rolebox-capture-parent-");
    const realRoot = join(parent, "real");
    mkdirSync(realRoot, { mode: 0o755 });
    const linkRoot = join(parent, "link");
    symlinkSync(realRoot, linkRoot, "dir");
    const lexicalTarget = join(linkRoot, "shot.png");
    expect(resolveCapturePath(linkRoot, "shot.png")).toBe(lexicalTarget);
    expect(prepareCaptureDestination(linkRoot, lexicalTarget, true)).toBe(lexicalTarget);
    writeFileSync(join(realRoot, "shot.png"), "image", { mode: 0o644 });
    chmodSync(join(realRoot, "shot.png"), 0o644);
    restrictCaptureFile(linkRoot, lexicalTarget);
    expect(readFileSync(join(realRoot, "shot.png"), "utf8")).toBe("image");
    expect(statSync(join(realRoot, "shot.png")).mode & 0o777).toBe(0o600);

    prepareCaptureDestination(linkRoot, join(linkRoot, ".rolebox", "computer", "nested.png"), true);
    expect(existsSync(join(realRoot, ".rolebox", "computer"))).toBe(true);
  });

  it("creates missing capture directories before capture", () => {
    const worktree = temporaryDirectory("rolebox-capture-wt-");
    const target = join(worktree, "shots", "nested", "capture.png");
    expect(prepareCaptureDestination(worktree, target)).toBe(target);
    expect(existsSync(join(worktree, "shots", "nested"))).toBe(true);
  });

  it("refuses to read a capture through a symlink", () => {
    if (process.platform === "win32") return;
    const worktree = temporaryDirectory("rolebox-capture-wt-");
    const outside = temporaryDirectory("rolebox-capture-out-");
    const outsideFile = join(outside, "not-a-png.png");
    writeFileSync(outsideFile, "not a png");
    const link = join(worktree, "capture.png");
    symlinkSync(outsideFile, link);
    const result = captureResult(link, "linux", "import") as { output: string; attachments?: unknown };
    expect(result.output).toContain("could not be read");
    expect(result.attachments).toBeUndefined();
  });

  it("rejects escaping or symlinked paths in computer_screenshot dry_run", async () => {
    if (process.platform === "win32") return;
    setPlatformForTest("darwin");
    const worktree = temporaryDirectory("rolebox-capture-wt-");
    const outside = temporaryDirectory("rolebox-capture-out-");
    writeFileSync(join(outside, "target.png"), "x");
    symlinkSync(join(outside, "target.png"), join(worktree, "linked.png"));
    const tool = createComputerScreenshotTool();
    const escaped = await tool.execute({ dry_run: true, path: "../escape.png" }, context(worktree)) as { output: string; metadata?: Record<string, unknown> };
    expect(escaped.output).toMatch(/escapes the worktree/);
    expect(escaped.metadata?.error).toBe(true);
    const linked = await tool.execute({ dry_run: true, path: "linked.png" }, context(worktree)) as { output: string; metadata?: Record<string, unknown> };
    expect(linked.output).toMatch(/symbolic link/);
    expect(linked.metadata?.error).toBe(true);
  });
});
