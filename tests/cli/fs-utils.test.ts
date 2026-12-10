import { describe, it, expect, afterAll, vi } from "vitest";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  rmSync,
  existsSync,
  readFileSync,
  readlinkSync,
  symlinkSync,
  lstatSync,
  chmodSync,
  readdirSync,
} from "node:fs";
import { join, dirname, isAbsolute, resolve } from "node:path";
import { tmpdir, homedir } from "node:os";
import { normalizeWorkspaceDir } from "../../src/utils/state-paths.ts";
import * as realFs from "node:fs";


describe("moveDir", () => {
  it("moves a directory (recursively) and removes the source", () => {
    const base = mkdtempSync(join(tmpdir(), "rolebox-move-"));
    const src = join(base, "src");
    const dest = join(base, "dest");
    mkdirSync(join(src, "nested"), { recursive: true });
    writeFileSync(join(src, "nested", "f.txt"), "hello");

    moveDir(src, dest);

    expect(existsSync(src)).toBe(false);
    expect(readFileSync(join(dest, "nested", "f.txt"), "utf-8")).toBe("hello");

    rmSync(base, { recursive: true, force: true });
  });

  it("refuses an existing destination before the rename (same device)", () => {
    const base = mkdtempSync(join(tmpdir(), "rolebox-move-exists-"));
    try {
      const src = join(base, "src");
      const dest = join(base, "dest");
      mkdirSync(src, { recursive: true });
      mkdirSync(dest, { recursive: true });
      writeFileSync(join(src, "new.js"), "v2");
      writeFileSync(join(dest, "stale.js"), "v1");

      const err = capturedError(() => moveDir(src, dest));

      expect(err?.message).toContain(src);
      expect(err?.message).toContain(dest);
      expect(err?.message).toMatch(/destination already exists/);
      // The guard fires before rename(2), so an existing destination is never
      // merged with or overwritten: the raw ENOTEMPTY path is unreachable.
      expect(readdirSync(dest).sort()).toEqual(["stale.js"]);
      expect(readFileSync(join(dest, "stale.js"), "utf-8")).toBe("v1");
      expect(existsSync(join(src, "new.js"))).toBe(true);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  // Creating symlinks on Windows needs privileges this suite does not assume.
  it.skipIf(process.platform === "win32")(
    "refuses a dangling symlink destination and leaves the link intact",
    () => {
      const base = mkdtempSync(join(tmpdir(), "rolebox-move-dangling-"));
      try {
        const src = join(base, "src");
        const dest = join(base, "dest");
        mkdirSync(src, { recursive: true });
        writeFileSync(join(src, "new.js"), "v2");
        symlinkSync(join(base, "missing-target"), dest);

        const err = capturedError(() => moveDir(src, dest));

        expect(err?.message).toMatch(/destination already exists/);
        // lstatSync counts the dangling link as an existing destination.
        // existsSync follows it, sees no target, and lets rename(2) replace the
        // link (raw ENOTDIR on this device) or cpSync delete it on the EXDEV path.
        expect(lstatSync(dest).isSymbolicLink()).toBe(true);
        expect(readlinkSync(dest)).toBe(join(base, "missing-target"));
        expect(existsSync(join(src, "new.js"))).toBe(true);
      } finally {
        rmSync(base, { recursive: true, force: true });
      }
    },
  );

  it("propagates non-EXDEV rename errors", () => {
    const base = mkdtempSync(join(tmpdir(), "rolebox-move-err-"));
    const src = join(base, "src");
    mkdirSync(src, { recursive: true });
    writeFileSync(join(src, "f.txt"), "x");

    // Destination's parent does not exist → rename fails (ENOENT), not EXDEV.
    expect(() => moveDir(src, join(base, "missing", "dest"))).toThrow();

    // Source is left intact on failure.
    expect(existsSync(src)).toBe(true);
    rmSync(base, { recursive: true, force: true });
  });
});

describe("ensureWritableDir", () => {
  it("creates a nested dir and is a no-op once present", () => {
    const base = mkdtempSync(join(tmpdir(), "rolebox-ensure-"));
    const dir = join(base, "a", "b", "c");

    ensureWritableDir(dir);
    expect(existsSync(dir)).toBe(true);

    // Idempotent.
    ensureWritableDir(dir);
    expect(existsSync(dir)).toBe(true);

    rmSync(base, { recursive: true, force: true });
  });
});

// ── Fault-injected coverage for the EXDEV fallback and errno classification ──
//
// A cross-device rename (EXDEV) needs two filesystems and EPERM/EROFS need a
// read-only volume, so node:fs is mocked with delegating overrides driven by the
// "faults" object below. vi.doMock() overwrites the exports of the already
// loaded node:fs namespace in place, so the real implementations are captured
// first and each override delegates to them unless a fault is set. Faults are
// only ever set inside the tests below and reset in their finally blocks, so the
// two suites above keep their real behaviour, and vi.restoreAllMocks() in afterAll
// drops the mock again when the suite runs in a shared process.

const faults: { exdev: boolean; mkdirCode: string | undefined; rmFailures: number } = {
  exdev: false,
  mkdirCode: undefined,
  rmFailures: 0,
};

// Captured before vi.doMock() replaces the namespace exports (calling
// realFs.renameSync inside an override would otherwise re-enter the override).
const realRenameSync = realFs.renameSync;
const realMkdirSync = realFs.mkdirSync;
const realCpSync = realFs.cpSync;
const realRmSync = realFs.rmSync;

function errnoError(
  message: string,
  code: string,
  errno: number,
): Error & { code: string; errno: number } {
  return Object.assign(new Error(message), { code, errno });
}

function emulateNodeSymlinkDefault(src: string, dest: string): void {
  for (const entry of readdirSync(src, { withFileTypes: true })) {
    const srcChild = join(src, entry.name);
    const destChild = join(dest, entry.name);
    if (entry.isSymbolicLink()) {
      const target = readlinkSync(srcChild);
      if (!isAbsolute(target)) {
        rmSync(destChild, { force: true });
        symlinkSync(resolve(dirname(srcChild), target), destChild);
      }
    } else if (entry.isDirectory()) {
      emulateNodeSymlinkDefault(srcChild, destChild);
    }
  }
}

vi.doMock("node:fs", () => ({
  ...realFs,
  renameSync: (oldPath: string, newPath: string): void => {
    if (faults.exdev) {
      throw errnoError("EXDEV: cross-device link not permitted, rename", "EXDEV", -18);
    }
    realRenameSync(oldPath, newPath);
  },
  mkdirSync: (dir: string, options: { recursive?: boolean }): string | undefined => {
    if (faults.mkdirCode !== undefined) {
      const message = faults.mkdirCode + ": injected failure, mkdir '" + dir + "'";
      throw errnoError(message, faults.mkdirCode, -1);
    }
    return realMkdirSync(dir, options);
  },
  cpSync: (
    src: string,
    dest: string,
    options?: { recursive?: boolean; verbatimSymlinks?: boolean },
  ): void => {
    realCpSync(src, dest, options);
    if (options?.verbatimSymlinks !== true) emulateNodeSymlinkDefault(src, dest);
  },
  rmSync: (target: string, options?: unknown): void => {
    if (faults.rmFailures > 0) {
      faults.rmFailures--;
      throw errnoError("EACCES: injected removal failure", "EACCES", -1);
    }
    (realRmSync as (...args: unknown[]) => void)(target, options);
  },
}));
const {
  moveDir,
  ensureWritableDir,
  resolveProjectRoot,
  removeTreeBestEffort,
  linkPointsAtPath,
} = await import("../../src/cli/fs-utils.ts");

const EXDEV_MODULE = "../../src/cli/fs-utils.ts?exdev";
const exdevFsUtils: typeof import("../../src/cli/fs-utils.ts") = await import(EXDEV_MODULE);
const moveDirExdev = exdevFsUtils.moveDir;
const ensureWritableDirExdev = exdevFsUtils.ensureWritableDir;

afterAll(() => {
  vi.restoreAllMocks();
});

/** Run "fn" and return the Error it threw, or undefined when it did not throw. */
function capturedError(fn: () => void): Error | undefined {
  try {
    fn();
    return undefined;
  } catch (err) {
    return err instanceof Error ? err : new Error(String(err));
  }
}

describe("moveDir (EXDEV fallback)", () => {
  it("moves the tree recursively to an absent destination and removes the source", () => {
    const base = mkdtempSync(join(tmpdir(), "rolebox-exdev-move-"));
    try {
      const src = join(base, "src");
      const dest = join(base, "dest");
      mkdirSync(join(src, "nested"), { recursive: true });
      writeFileSync(join(src, "nested", "f.txt"), "hello");

      faults.exdev = true;
      moveDirExdev(src, dest);

      expect(existsSync(src)).toBe(false);
      expect(readFileSync(join(dest, "nested", "f.txt"), "utf-8")).toBe("hello");
    } finally {
      faults.exdev = false;
      rmSync(base, { recursive: true, force: true });
    }
  });

  it("refuses an existing destination instead of merging into it", () => {
    const base = mkdtempSync(join(tmpdir(), "rolebox-exdev-merge-"));
    try {
      const src = join(base, "src");
      const dest = join(base, "dest");
      mkdirSync(src, { recursive: true });
      mkdirSync(dest, { recursive: true });
      writeFileSync(join(src, "new.js"), "v2");
      writeFileSync(join(dest, "stale.js"), "v1");

      faults.exdev = true;
      const err = capturedError(() => moveDirExdev(src, dest));

      expect(err?.message).toContain(src);
      expect(err?.message).toContain(dest);
      expect(err?.message).toMatch(/destination already exists/);
      // Regression: the old EXDEV fallback merged the trees and reported success.
      expect(readdirSync(dest).sort()).toEqual(["stale.js"]);
      expect(readFileSync(join(dest, "stale.js"), "utf-8")).toBe("v1");
      expect(existsSync(join(src, "new.js"))).toBe(true);
    } finally {
      faults.exdev = false;
      rmSync(base, { recursive: true, force: true });
    }
  });

  // Windows symlink creation needs privileges this suite does not assume.
  it.skipIf(process.platform === "win32")("preserves a relative symlink target through the copy", () => {
    const base = mkdtempSync(join(tmpdir(), "rolebox-exdev-link-"));
    try {
      const src = join(base, "src");
      const dest = join(base, "dest");
      mkdirSync(join(src, "nested"), { recursive: true });
      writeFileSync(join(src, "nested", "real.txt"), "hi");
      symlinkSync("./real.txt", join(src, "nested", "link.txt"));

      faults.exdev = true;
      moveDirExdev(src, dest);

      const link = join(dest, "nested", "link.txt");
      expect(lstatSync(link).isSymbolicLink()).toBe(true);
      expect(readlinkSync(link)).toBe("./real.txt");
      expect(readFileSync(link, "utf-8")).toBe("hi");
      expect(existsSync(src)).toBe(false);
    } finally {
      faults.exdev = false;
      rmSync(base, { recursive: true, force: true });
    }
  });

  // chmod has no effect on Windows write permission (ACLs, not POSIX mode bits).
  it.skipIf(process.platform === "win32")(
    "removes the partial destination and keeps the source when the copy fails",
    () => {
      const base = mkdtempSync(join(tmpdir(), "rolebox-exdev-partial-"));
      const unreadable = join(base, "src", "secret.txt");
      try {
        const src = join(base, "src");
        const dest = join(base, "dest");
        mkdirSync(src, { recursive: true });
        writeFileSync(join(src, "readable.txt"), "ok");
        writeFileSync(unreadable, "no");
        chmodSync(unreadable, 0o000);

        faults.exdev = true;
        const err = capturedError(() => moveDirExdev(src, dest));

        expect(err).toBeInstanceOf(Error);
        expect(String(err)).toMatch(/EACCES|EPERM/);
        expect(existsSync(dest)).toBe(false);
        expect(existsSync(src)).toBe(true);
        expect(readFileSync(join(src, "readable.txt"), "utf-8")).toBe("ok");

        chmodSync(unreadable, 0o600);
        expect(readFileSync(unreadable, "utf-8")).toBe("no");
      } finally {
        faults.exdev = false;
        try { chmodSync(unreadable, 0o600); } catch { /* best-effort */ }
        rmSync(base, { recursive: true, force: true });
      }
    },
  );
});

describe("ensureWritableDir (errno classification)", () => {
  it("reports a regular file where a directory is expected (EEXIST)", () => {
    const base = mkdtempSync(join(tmpdir(), "rolebox-dir-eexist-"));
    try {
      const file = join(base, "afile");
      writeFileSync(file, "x");

      const err = capturedError(() => ensureWritableDirExdev(file));

      expect(err?.message).toContain(file);
      expect(err?.message).toMatch(/exists but is not a directory/);
      expect(err?.cause).toBeDefined();
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it("reports a file used as a path component (ENOTDIR)", () => {
    const base = mkdtempSync(join(tmpdir(), "rolebox-dir-enotdir-"));
    try {
      const file = join(base, "afile");
      writeFileSync(file, "x");
      const nested = join(file, "sub");

      const err = capturedError(() => ensureWritableDirExdev(nested));

      expect(err?.message).toContain(nested);
      expect(err?.message).toMatch(/a path component is not a directory/);
      expect(err?.cause).toBeDefined();
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  for (const code of ["EPERM", "EROFS"]) {
    it("classifies " + code + " from mkdir as the actionable not-writable error", () => {
      const base = mkdtempSync(join(tmpdir(), "rolebox-dir-code-"));
      try {
        faults.mkdirCode = code;
        const dir = join(base, "a", "b");

        const err = capturedError(() => ensureWritableDirExdev(dir));

        expect(err?.message).toMatch(
          /is not writable; set ROLEBOX_CONFIG_DIR \/ ROLEBOX_DATA_DIR or fix permissions/,
        );
        expect(err?.message).toContain(dir);
        expect(err?.cause).toBeDefined();
      } finally {
        faults.mkdirCode = undefined;
        rmSync(base, { recursive: true, force: true });
      }
    });
  }

  // chmod has no effect on Windows write permission (ACLs, not POSIX mode bits),
  // so the pre-check cannot fail there; the whole case is skipped.
  it.skipIf(process.platform === "win32")(
    "rejects a directory that is writable but not searchable (W_OK alone is not enough)",
    () => {
      const base = mkdtempSync(join(tmpdir(), "rolebox-dir-search-"));
      const dir = join(base, "d200");
      try {
        mkdirSync(dir, { recursive: true });
        chmodSync(dir, 0o200); // write only: creating an entry inside it needs search

        const err = capturedError(() => ensureWritableDir(dir));

        expect(err?.message).toMatch(/is not writable/);
      } finally {
        try { chmodSync(dir, 0o700); } catch { /* best-effort: restore search permission */ }
        rmSync(base, { recursive: true, force: true });
      }
    },
  );

  // chmod has no effect on Windows write permission (ACLs, not POSIX mode bits).
  it.skipIf(process.platform === "win32")(
    "names a path containing $& verbatim in the not-writable error",
    () => {
      const base = mkdtempSync(join(tmpdir(), "rolebox-dir-dollar-"));
      const dir = join(base, "ro$&lebox");
      try {
        mkdirSync(dir, { recursive: true });
        chmodSync(dir, 0o500); // read + execute only: not writable

        const err = capturedError(() => ensureWritableDir(dir));

        // String.replace("%s", dir) would expand $& to the matched substring.
        expect(err?.message).toContain(dir);
      } finally {
        try { chmodSync(dir, 0o700); } catch { /* best-effort: restore write permission */ }
        rmSync(base, { recursive: true, force: true });
      }
    },
  );
});



// ── M13: unified project root and cleanup ─────────────────────────

describe("resolveProjectRoot (M13)", () => {
  function mkTmp(prefix: string): string {
    return realFs.mkdtempSync(join(tmpdir(), prefix));
  }

  it("returns the nearest ancestor containing a .rolebox marker", () => {
    const root = mkTmp("rolebox-root-marker-");
    try {
      mkdirSync(join(root, "a", "b", ".rolebox", "state"), { recursive: true });
      mkdirSync(join(root, "a", ".rolebox"), { recursive: true });
      const start = join(root, "a", "b", "c", "d");
      mkdirSync(start, { recursive: true });
      expect(resolveProjectRoot(start)).toBe(normalizeWorkspaceDir(join(root, "a", "b")));
    } finally {
      realFs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("recognizes a .rolebox file marker and a state directory", () => {
    const root = mkTmp("rolebox-root-file-");
    try {
      const project = join(root, "project");
      mkdirSync(project, { recursive: true });
      writeFileSync(join(project, ".rolebox"), "marker\n");
      mkdirSync(join(project, "nested"), { recursive: true });
      expect(resolveProjectRoot(join(project, "nested"))).toBe(normalizeWorkspaceDir(project));
    } finally {
      realFs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("recognizes a project with only .rolebox/memory.db", () => {
    const root = mkTmp("rolebox-root-memory-");
    try {
      const project = join(root, "project");
      mkdirSync(join(project, ".rolebox"), { recursive: true });
      writeFileSync(join(project, ".rolebox", "memory.db"), "");
      expect(resolveProjectRoot(project)).toBe(normalizeWorkspaceDir(project));
    } finally {
      realFs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("returns the normalized start when no marker exists", () => {
    const root = mkTmp("rolebox-root-none-");
    try {
      const start = join(root, "missing", "deep");
      expect(resolveProjectRoot(start)).toBe(normalizeWorkspaceDir(start));
      expect(resolveProjectRoot("/")).toBe(normalizeWorkspaceDir("/"));
    } finally {
      realFs.rmSync(root, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32")("normalizes a symlinked start to the physical project", () => {
    const root = mkTmp("rolebox-root-link-");
    try {
      const project = join(root, "real-project");
      mkdirSync(join(project, ".rolebox", "state"), { recursive: true });
      const link = join(root, "linked");
      symlinkSync(project, link, "dir");
      expect(resolveProjectRoot(link)).toBe(normalizeWorkspaceDir(project));
    } finally {
      realFs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("excludes the shared role-memory directory from root detection", () => {
    const root = mkTmp("rolebox-root-memguard-");
    const saved = process.env.ROLEBOX_ROLE_MEMORY_DIR;
    try {
      const home = join(root, "home");
      const marker = join(home, ".rolebox");
      const start = join(home, "projects", "demo");
      mkdirSync(marker, { recursive: true });
      mkdirSync(start, { recursive: true });
      process.env.ROLEBOX_ROLE_MEMORY_DIR = marker;
      expect(resolveProjectRoot(start)).toBe(normalizeWorkspaceDir(start));
    } finally {
      if (saved === undefined) delete process.env.ROLEBOX_ROLE_MEMORY_DIR;
      else process.env.ROLEBOX_ROLE_MEMORY_DIR = saved;
      realFs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("excludes the user's home directory from root detection", () => {
    const root = mkTmp("rolebox-root-homeguard-");
    const savedHome = process.env.HOME;
    try {
      const home = join(root, "home");
      mkdirSync(join(home, ".rolebox"), { recursive: true });
      const start = join(home, "projects", "demo");
      mkdirSync(start, { recursive: true });
      process.env.HOME = home;
      if (normalizeWorkspaceDir(homedir()) !== normalizeWorkspaceDir(home)) {
        // Platform resolved homedir independently; fall back to the memory guard
        // seam so this path is still exercised meaningfully.
        process.env.ROLEBOX_ROLE_MEMORY_DIR = join(home, ".rolebox");
      }
      expect(resolveProjectRoot(start)).toBe(normalizeWorkspaceDir(start));
    } finally {
      if (savedHome === undefined) delete process.env.HOME;
      else process.env.HOME = savedHome;
      delete process.env.ROLEBOX_ROLE_MEMORY_DIR;
      realFs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("is the same function re-exported by memory and monitor readers", async () => {
    const memory = await import("../../src/cli/commands/memory/memory-helpers.ts");
    const monitorReader = await import("../../src/cli/commands/monitor/monitor-reader.ts");
    expect(memory.resolveProjectRoot).toBe(resolveProjectRoot);
    expect(monitorReader.resolveProjectRoot).toBe(resolveProjectRoot);
  });
});

describe("removeTreeBestEffort (M13)", () => {
  it("removes a normal tree and is a no-op for a missing path", () => {
    const root = realFs.mkdtempSync(join(tmpdir(), "rolebox-rtbe-"));
    const tree = join(root, "tree");
    mkdirSync(join(tree, "nested"), { recursive: true });
    writeFileSync(join(tree, "nested", "file.txt"), "x");
    removeTreeBestEffort(tree);
    expect(existsSync(tree)).toBe(false);
    expect(() => removeTreeBestEffort(join(root, "missing"))).not.toThrow();
    realFs.rmSync(root, { recursive: true, force: true });
  });

  it.skipIf(process.platform === "win32")(
    "repairs restrictive directory modes before removal",
    () => {
      const root = realFs.mkdtempSync(join(tmpdir(), "rolebox-rtbe-mode-"));
      const tree = join(root, "tree");
      try {
        mkdirSync(join(tree, "nested"), { recursive: true });
        writeFileSync(join(tree, "nested", "file.txt"), "x");
        chmodSync(join(tree, "nested"), 0o000);
        chmodSync(tree, 0o500);
        removeTreeBestEffort(tree);
        expect(existsSync(tree)).toBe(false);
      } finally {
        try { chmodSync(tree, 0o700); } catch { /* gone */ }
        try { chmodSync(join(tree, "nested"), 0o700); } catch { /* gone */ }
        realFs.rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform === "win32")("never follows a symlink inside the tree", () => {
    const root = realFs.mkdtempSync(join(tmpdir(), "rolebox-rtbe-link-"));
    try {
      const outside = join(root, "outside");
      mkdirSync(outside);
      writeFileSync(join(outside, "keep.txt"), "keep");
      const tree = join(root, "tree");
      mkdirSync(tree);
      symlinkSync(outside, join(tree, "link"), "dir");
      removeTreeBestEffort(tree);
      expect(existsSync(tree)).toBe(false);
      expect(readFileSync(join(outside, "keep.txt"), "utf-8")).toBe("keep");
    } finally {
      realFs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("never throws when both removal attempts fail", () => {
    const root = realFs.mkdtempSync(join(tmpdir(), "rolebox-rtbe-fail-"));
    const tree = join(root, "tree");
    mkdirSync(tree);
    writeFileSync(join(tree, "file.txt"), "x");
    try {
      faults.rmFailures = 2;
      expect(() => removeTreeBestEffort(tree)).not.toThrow();
      expect(existsSync(tree)).toBe(true);
    } finally {
      faults.rmFailures = 0;
      realFs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("linkPointsAtPath (M14 shared helper)", () => {
  it.skipIf(process.platform === "win32")("attributes live links inside the target and rejects others", () => {
    const root = realFs.mkdtempSync(join(tmpdir(), "rolebox-link-target-"));
    try {
      const target = join(root, "roles", "r@1");
      mkdirSync(join(target, "skills"), { recursive: true });
      const link = join(root, "role-link");
      symlinkSync(target, link, "dir");
      expect(linkPointsAtPath(link, target)).toBe(true);
      const inside = join(root, "inside-link");
      symlinkSync(join(target, "skills"), inside, "dir");
      expect(linkPointsAtPath(inside, target)).toBe(true);

      const outside = join(root, "outside");
      mkdirSync(outside);
      const other = join(root, "other-link");
      symlinkSync(outside, other, "dir");
      expect(linkPointsAtPath(other, target)).toBe(false);
      expect(linkPointsAtPath(link, outside)).toBe(false);
      expect(linkPointsAtPath(join(root, "missing"), target)).toBe(false);
    } finally {
      realFs.rmSync(root, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32")("attributes dangling absolute and relative links by stored target", () => {
    const root = realFs.mkdtempSync(join(tmpdir(), "rolebox-link-dangling-"));
    try {
      const target = join(root, "roles", "gone@1");
      const absolute = join(root, "absolute-link");
      symlinkSync(target, absolute, "dir");
      expect(linkPointsAtPath(absolute, target)).toBe(true);

      const relativeLink = join(root, "relative-link");
      symlinkSync(join("roles", "gone@1"), relativeLink, "dir");
      expect(linkPointsAtPath(relativeLink, target)).toBe(true);

      const otherTarget = join(root, "roles", "other@1");
      expect(linkPointsAtPath(absolute, otherTarget)).toBe(false);
    } finally {
      realFs.rmSync(root, { recursive: true, force: true });
    }
  });
});
