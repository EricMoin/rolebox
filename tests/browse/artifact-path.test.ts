import fs from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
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

const hook = vi.hoisted(() => ({ afterNextLstat: undefined as (() => void) | undefined }));
vi.mock("node:fs", async importOriginal => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    lstatSync: (...args: Parameters<typeof actual.lstatSync>) => {
      const result = fs.lstatSync(...args);
      const run = hook.afterNextLstat;
      if (run) {
        hook.afterNextLstat = undefined;
        run();
      }
      return result;
    },
  };
});

const { checkedArtifactPath, ensureArtifactDirectory, writeArtifactFile } = await import("../../src/browse/artifact-path.ts");

const roots: string[] = [];

function temporaryDirectory(prefix: string): string {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  roots.push(directory);
  return directory;
}

afterEach(() => {
  hook.afterNextLstat = undefined;
  while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true });
});

describe("checkedArtifactPath", () => {
  it("rejects escaping paths and symbolic-link components", () => {
    if (process.platform === "win32") return;
    const worktree = temporaryDirectory("rolebox-artifact-wt-");
    const outside = temporaryDirectory("rolebox-artifact-out-");
    expect(() => checkedArtifactPath(worktree, join(outside, "escape.png"))).toThrow(/escapes the worktree/);
    expect(() => checkedArtifactPath(worktree, join(worktree, "..", "escape.png"))).toThrow(/escapes the worktree/);
    mkdirSync(join(worktree, "linked-dir"));
    rmSync(join(worktree, "linked-dir"), { recursive: true });
    symlinkSync(outside, join(worktree, "linked-dir"), "dir");
    symlinkSync(join(outside, "file.png"), join(worktree, "linked-file.png"));
    expect(() => checkedArtifactPath(worktree, join(worktree, "linked-dir", "a.png"))).toThrow(/symbolic link/);
    expect(() => checkedArtifactPath(worktree, join(worktree, "linked-file.png"))).toThrow(/symbolic link/);
  });


  it.skipIf(process.platform === "win32")("accepts paths below a worktree root that is itself a symlink", () => {
    const parent = temporaryDirectory("rolebox-artifact-parent-");
    const realRoot = join(parent, "real");
    mkdirSync(realRoot);
    const linkRoot = join(parent, "link");
    symlinkSync(realRoot, linkRoot, "dir");

    expect(checkedArtifactPath(linkRoot, join(linkRoot, "capture.png"))).toBe(join(linkRoot, "capture.png"));
    writeArtifactFile(linkRoot, join(linkRoot, "capture.png"), new TextEncoder().encode("top-level"));
    expect(readFileSync(join(realRoot, "capture.png"), "utf8")).toBe("top-level");
    expect(statSync(join(realRoot, "capture.png")).mode & 0o777).toBe(0o600);

    writeArtifactFile(linkRoot, join(linkRoot, ".rolebox", "browse", "shot.png"), new TextEncoder().encode("nested"));
    expect(existsSync(join(realRoot, ".rolebox", "browse", "shot.png"))).toBe(true);
    ensureArtifactDirectory(linkRoot, join(linkRoot, "shots"));
    expect(statSync(join(realRoot, "shots")).mode & 0o777).toBe(0o700);

    const outside = temporaryDirectory("rolebox-artifact-out-");
    symlinkSync(outside, join(realRoot, "bad"), "dir");
    expect(() => writeArtifactFile(linkRoot, join(linkRoot, "bad", "escape.png"), new TextEncoder().encode("x")))
      .toThrow(/symbolic link/);
  });

  it("rejects an intermediate directory swapped to a symlink after the lstat walk", () => {
    if (process.platform === "win32") return;
    const worktree = temporaryDirectory("rolebox-artifact-wt-");
    const outside = temporaryDirectory("rolebox-artifact-out-");
    const middle = join(worktree, "mid");
    mkdirSync(middle);
    hook.afterNextLstat = () => {
      rmSync(middle, { recursive: true, force: true });
      symlinkSync(outside, middle, "dir");
    };
    expect(() => checkedArtifactPath(worktree, join(middle, "capture.png"))).toThrow(/symbolic link/);
    expect(hook.afterNextLstat).toBeUndefined();
  });
});

describe("secure artifact writes", () => {
  it.skipIf(process.platform === "win32")("writes and trims owner-only files and trims the capture directory", () => {
    const worktree = temporaryDirectory("rolebox-artifact-wt-");
    const path = join(worktree, "shots", "one.png");
    writeArtifactFile(worktree, path, new TextEncoder().encode("longer-bytes"));
    expect(readFileSync(path, "utf8")).toBe("longer-bytes");
    expect(statSync(path).mode & 0o777).toBe(0o600);
    writeArtifactFile(worktree, path, new TextEncoder().encode("short"));
    expect(readFileSync(path, "utf8")).toBe("short");
    expect(statSync(path).mode & 0o777).toBe(0o600);

    const directory = join(worktree, "capture-dir");
    mkdirSync(directory, { mode: 0o755 });
    chmodSync(directory, 0o755);
    ensureArtifactDirectory(worktree, directory);
    expect(statSync(directory).mode & 0o777).toBe(0o700);
  });

  it.skipIf(process.platform === "win32")("refuses symlink and hardlink targets without touching their contents", () => {
    const worktree = temporaryDirectory("rolebox-artifact-wt-");
    const outside = temporaryDirectory("rolebox-artifact-out-");
    const outsideFile = join(outside, "target.png");
    writeFileSync(outsideFile, "outside-keep", { mode: 0o644 });
    chmodSync(outsideFile, 0o644);
    const link = join(worktree, "linked.png");
    symlinkSync(outsideFile, link);
    expect(() => writeArtifactFile(worktree, link, new TextEncoder().encode("new-bytes"))).toThrow(/symbolic link/);
    expect(readFileSync(outsideFile, "utf8")).toBe("outside-keep");
    expect(statSync(outsideFile).mode & 0o777).toBe(0o644);

    const base = join(worktree, "base.png");
    writeArtifactFile(worktree, base, new TextEncoder().encode("base-keep"));
    const hardlink = join(worktree, "hard.png");
    linkSync(base, hardlink);
    expect(() => writeArtifactFile(worktree, hardlink, new TextEncoder().encode("new"))).toThrow(/private regular/);
    expect(readFileSync(base, "utf8")).toBe("base-keep");
    expect(existsSync(base)).toBe(true);
  });
});
