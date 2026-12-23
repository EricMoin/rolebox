import { afterEach, describe, expect, it, vi } from "vitest";
import { chmod, link, lstat, mkdir, mkdtemp, readFile, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const faultState = vi.hoisted(() => ({
  unlinkFailures: 0,
  rmdirFailures: 0,
  unlinkCalls: 0,
  rmdirCalls: 0,
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const retryable = (): never => {
    throw Object.assign(new Error("transient fixture failure"), { code: "EBUSY" });
  };
  return {
    ...actual,
    unlink: async (path: Parameters<typeof actual.unlink>[0]): Promise<void> => {
      faultState.unlinkCalls += 1;
      if (faultState.unlinkFailures > 0) {
        faultState.unlinkFailures -= 1;
        retryable();
      }
      await actual.unlink(path);
    },
    rmdir: async (path: Parameters<typeof actual.rmdir>[0]): Promise<void> => {
      faultState.rmdirCalls += 1;
      if (faultState.rmdirFailures > 0) {
        faultState.rmdirFailures -= 1;
        retryable();
      }
      await actual.rmdir(path);
    },
  };
});

import {
  BENCHMARK_REMOVE_MAX_ATTEMPTS,
  BENCHMARK_REMOVE_MAX_DEPTH,
  BENCHMARK_REMOVE_RETRY_DELAY_MS,
  BenchmarkCleanupError,
  removeBenchmarkTree,
} from "../../src/benchmark/cleanup.ts";

const posix = process.platform !== "win32";
const canRestrict = posix && (typeof process.getuid !== "function" || process.getuid() !== 0);
const roots: string[] = [];
const restoreModes: string[] = [];

afterEach(async () => {
  faultState.unlinkFailures = 0;
  faultState.rmdirFailures = 0;
  for (const path of restoreModes.splice(0)) {
    try { await chmod(path, 0o700); } catch { /* the directory may already be gone */ }
  }
  for (const root of roots.splice(0)) {
    try { await removeBenchmarkTree(root, { maxDepth: 256 }); } catch { /* best-effort test cleanup */ }
  }
});

async function tempRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "bench-cleanup-test-"));
  roots.push(root);
  return root;
}

async function exists(path: string): Promise<boolean> {
  try { await lstat(path); return true; } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

describe("bounded benchmark tree removal", () => {
  it("removes nested read-only directories and files left by role or preset materialization", async () => {
    const root = await tempRoot();
    const tree = join(root, "tree");
    const locked = join(tree, "locked");
    const deepest = join(locked, "deepest");
    await mkdir(deepest, { recursive: true });
    await writeFile(join(deepest, "readonly.txt"), "read-only");
    await writeFile(join(deepest, "inaccessible.txt"), "inaccessible");
    await writeFile(join(locked, "root-level.txt"), "locked");
    await writeFile(join(tree, "plain.txt"), "plain");
    if (canRestrict) {
      await chmod(join(deepest, "readonly.txt"), 0o400);
      await chmod(join(deepest, "inaccessible.txt"), 0o000);
      await chmod(deepest, 0o500);
      await chmod(locked, 0o000);
      await chmod(tree, 0o500);
    }

    await removeBenchmarkTree(tree);

    expect(await exists(tree)).toBe(false);
  });

  it.skipIf(!canRestrict)("removes read-only regular files passed directly as the root", async () => {
    const root = await tempRoot();
    for (const mode of [0o400, 0o000]) {
      const file = join(root, `file-${mode.toString(8)}.txt`);
      await writeFile(file, "content");
      await chmod(file, mode);
      await removeBenchmarkTree(file);
      expect(await exists(file)).toBe(false);
    }
  });

  it("is idempotent for a missing root and a missing nested request", async () => {
    const root = await tempRoot();
    await removeBenchmarkTree(join(root, "missing"));
    await removeBenchmarkTree(join(root, "missing"));
    await removeBenchmarkTree(join(root, "missing", "deeper"));
  });

  it("removes a normal nested tree with files, empty directories and a root file", async () => {
    const root = await tempRoot();
    const tree = join(root, "tree");
    await mkdir(join(tree, "empty"), { recursive: true });
    await writeFile(join(tree, "a.txt"), "a");
    await writeFile(join(tree, "empty", "b.txt"), "b");
    await removeBenchmarkTree(tree);
    expect(await exists(tree)).toBe(false);

    const file = join(root, "single.txt");
    await writeFile(file, "single");
    await removeBenchmarkTree(file);
    expect(await exists(file)).toBe(false);
  });

  it.skipIf(!posix)("unlinks a symbolic-link root without touching its external target", async () => {
    const base = await tempRoot();
    const externalDirectory = join(base, "external-directory");
    const externalFile = join(base, "external-file.txt");
    await mkdir(externalDirectory, { recursive: true });
    await writeFile(join(externalDirectory, "keep.txt"), "keep directory");
    await writeFile(externalFile, "keep file");
    if (canRestrict) await chmod(externalDirectory, 0o500);

    const directoryLink = join(base, "link-to-directory");
    const fileLink = join(base, "link-to-file");
    await symlink(externalDirectory, directoryLink);
    await symlink(externalFile, fileLink);

    await removeBenchmarkTree(directoryLink);
    await removeBenchmarkTree(fileLink);

    expect(await exists(directoryLink)).toBe(false);
    expect(await exists(fileLink)).toBe(false);
    expect(await readFile(join(externalDirectory, "keep.txt"), "utf8")).toBe("keep directory");
    expect(await readFile(externalFile, "utf8")).toBe("keep file");
    if (canRestrict) expect((await stat(externalDirectory)).mode & 0o777).toBe(0o500);
  });

  it.skipIf(!posix)("unlinks entry symlinks without following them and keeps dangling links harmless", async () => {
    const base = await tempRoot();
    const externalDirectory = join(base, "external-directory");
    const externalFile = join(base, "external-file.txt");
    await mkdir(externalDirectory, { recursive: true });
    await writeFile(join(externalDirectory, "hidden.txt"), "external");
    await writeFile(externalFile, "external file");

    const tree = join(base, "tree");
    await mkdir(join(tree, "nested"), { recursive: true });
    await symlink(externalDirectory, join(tree, "nested", "dir-link"));
    await symlink(externalFile, join(tree, "file-link"));
    await symlink(join(base, "missing-target"), join(tree, "dangling-link"));
    await writeFile(join(tree, "nested", "regular.txt"), "regular");

    await removeBenchmarkTree(tree);

    expect(await exists(tree)).toBe(false);
    expect(await readFile(join(externalDirectory, "hidden.txt"), "utf8")).toBe("external");
    expect(await readFile(externalFile, "utf8")).toBe("external file");
  });

  it.skipIf(!posix)("unlinks a hard link inside the tree while preserving the external inode", async () => {
    const base = await tempRoot();
    const external = join(base, "external.txt");
    await writeFile(external, "hard-linked content");
    const tree = join(base, "tree");
    await mkdir(tree);
    await link(external, join(tree, "hard-link.txt"));

    await removeBenchmarkTree(tree);

    expect(await exists(tree)).toBe(false);
    expect(await readFile(external, "utf8")).toBe("hard-linked content");
  });

  it("rejects a tree deeper than maxDepth with depth_exceeded and leaves it in place", async () => {
    const root = await tempRoot();
    let current = join(root, "deep");
    await mkdir(current);
    for (let index = 0; index < 6; index++) {
      current = join(current, `d${index}`);
      await mkdir(current);
    }

    const limited = await removeBenchmarkTree(join(root, "deep"), { maxDepth: 2 }).catch(error => error);
    expect(limited).toBeInstanceOf(BenchmarkCleanupError);
    expect((limited as BenchmarkCleanupError).code).toBe("depth_exceeded");
    expect((limited as BenchmarkCleanupError).message).not.toContain(root);
    expect(await exists(join(root, "deep"))).toBe(true);

    // The default depth bound is the documented constant and refuses a tree
    // deeper than 64 levels instead of overflowing the stack.
    expect(BENCHMARK_REMOVE_MAX_DEPTH).toBe(64);
    expect(BENCHMARK_REMOVE_MAX_ATTEMPTS).toBe(3);
    expect(BENCHMARK_REMOVE_RETRY_DELAY_MS).toBe(25);
    let deepest = join(root, "default-deep");
    await mkdir(deepest);
    for (let index = 0; index <= BENCHMARK_REMOVE_MAX_DEPTH; index++) {
      deepest = join(deepest, "d");
      await mkdir(deepest);
    }
    const defaultLimited = await removeBenchmarkTree(join(root, "default-deep")).catch(error => error);
    expect(defaultLimited).toBeInstanceOf(BenchmarkCleanupError);
    expect((defaultLimited as BenchmarkCleanupError).code).toBe("depth_exceeded");
  });

  it("allows maxDepth 0 for an empty root but rejects one nested entry", async () => {
    const root = await tempRoot();
    const empty = join(root, "empty");
    await mkdir(empty);
    await removeBenchmarkTree(empty, { maxDepth: 0 });
    expect(await exists(empty)).toBe(false);

    const nested = join(root, "nested");
    await mkdir(join(nested, "child"), { recursive: true });
    const error = await removeBenchmarkTree(nested, { maxDepth: 0 }).catch(value => value);
    expect(error).toBeInstanceOf(BenchmarkCleanupError);
    expect((error as BenchmarkCleanupError).code).toBe("depth_exceeded");
  });

  it("retries bounded transient failures and succeeds without manual intervention", async () => {
    const root = await tempRoot();
    const tree = join(root, "retry");
    await mkdir(tree);
    await writeFile(join(tree, "file.txt"), "retry");
    faultState.unlinkCalls = 0;
    faultState.unlinkFailures = 1;
    try {
      await removeBenchmarkTree(tree, { retryDelayMs: 0 });
    } finally {
      faultState.unlinkFailures = 0;
    }
    expect(await exists(tree)).toBe(false);
    expect(faultState.unlinkCalls).toBeGreaterThanOrEqual(2);
  });

  it("classifies exhausted retryable failures as io and stops at maxAttempts", async () => {
    const root = await tempRoot();
    const tree = join(root, "exhausted");
    await mkdir(join(tree, "child"), { recursive: true });
    faultState.rmdirCalls = 0;
    faultState.rmdirFailures = 10;
    try {
      const error = await removeBenchmarkTree(tree, { maxAttempts: 2, retryDelayMs: 0 }).catch(value => value);
      expect(error).toBeInstanceOf(BenchmarkCleanupError);
      expect((error as BenchmarkCleanupError).code).toBe("io");
      expect((error as BenchmarkCleanupError).message).not.toContain(root);
      // One rmdir per pass: the bound is honored, not retried forever.
      expect(faultState.rmdirCalls).toBe(2);
    } finally {
      faultState.rmdirFailures = 0;
    }
  });

  it.skipIf(!canRestrict)("classifies an unrecoverable permission failure with a generic message and retained cause", async () => {
    const base = await tempRoot();
    const parent = join(base, "private-cleanup-marker-parent");
    await mkdir(parent);
    const tree = join(parent, "private-cleanup-marker-tree");
    await mkdir(tree);
    await writeFile(join(tree, "file.txt"), "content");
    await chmod(parent, 0o500);
    restoreModes.push(parent);

    const error = await removeBenchmarkTree(tree, { maxAttempts: 2, retryDelayMs: 0 }).catch(value => value);

    expect(error).toBeInstanceOf(BenchmarkCleanupError);
    const cleanup = error as BenchmarkCleanupError;
    expect(cleanup.code).toBe("permission");
    expect(cleanup.name).toBe("BenchmarkCleanupError");
    expect(cleanup.message).not.toContain("private-cleanup-marker");
    expect(cleanup.message).not.toContain(base);
    expect(cleanup.cause).toBeInstanceOf(Error);
    expect((cleanup.cause as NodeJS.ErrnoException).code).toBe("EACCES");
  });

  it.skipIf(process.platform === "win32")("classifies a non-retryable filesystem error as io without leaking the root path", async () => {
    const base = await tempRoot();
    const fileParent = join(base, "private-io-marker-file");
    await writeFile(fileParent, "not a directory");
    const impossible = join(fileParent, "child");

    const error = await removeBenchmarkTree(impossible).catch(value => value);

    expect(error).toBeInstanceOf(BenchmarkCleanupError);
    const cleanup = error as BenchmarkCleanupError;
    expect(cleanup.code).toBe("io");
    expect(cleanup.message).not.toContain("private-io-marker");
    expect(cleanup.message).not.toContain(base);
    expect((cleanup.cause as NodeJS.ErrnoException).code).toBe("ENOTDIR");
  });
});
