import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { LockEntry, RegistryEntry } from "../../src/cli/types.ts";
import type { DownloadProgress } from "../../src/cli/download-progress.ts";

const h = vi.hoisted(() => ({
  downloadRole: vi.fn(),
  computeIntegrity: vi.fn(),
  addToLock: vi.fn(),
  moveFault: null as null | ((src: string, dest: string) => Error | undefined),
  skipRemoveFor: null as string | null,
}));

vi.mock("../../src/cli/registry-client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/cli/registry-client.ts")>()),
  downloadRole: h.downloadRole,
  computeIntegrity: h.computeIntegrity,
}));

vi.mock("../../src/cli/config", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/cli/config.ts")>()),
  addToLock: h.addToLock,
}));

vi.mock("../../src/cli/fs-utils", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/cli/fs-utils.ts")>();
  return {
    ...actual,
    moveDir(src: string, dest: string) {
      const fault = h.moveFault?.(src, dest);
      if (fault) throw fault;
      actual.moveDir(src, dest);
    },
    removeTreeBestEffort(dir: string) {
      if (h.skipRemoveFor !== null && dir === h.skipRemoveFor) return;
      actual.removeTreeBestEffort(dir);
    },
  };
});

const { installVerifiedRole } = await import("../../src/cli/install-role.ts");

const registry: RegistryEntry = { name: "oh-my-role", url: "https://github.com/example/registry" };

let root: string;
let dataDir: string;
let extractedIndex = 0;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "rolebox-install-role-"));
  dataDir = join(root, "data");
  process.env.ROLEBOX_DATA_DIR = dataDir;
  extractedIndex = 0;
  h.moveFault = null;
  h.skipRemoveFor = null;
  h.downloadRole.mockReset();
  h.computeIntegrity.mockReset();
  h.addToLock.mockReset();
  h.downloadRole.mockImplementation(async () => {
    const dir = mkdtempSync(join(tmpdir(), "rolebox-install-role-extracted-"));
    writeFileSync(join(dir, "role.yaml"), `name: role-${++extractedIndex}\nnew: true\n`);
    return dir;
  });
  h.computeIntegrity.mockResolvedValue("sha256-new");
  h.addToLock.mockImplementation((entry: LockEntry) => ({ version: 1, roles: [entry] }));
});

afterEach(() => {
  delete process.env.ROLEBOX_DATA_DIR;
  rmSync(root, { recursive: true, force: true });
});

function targetDir(roleId = "demo-role", version = "1.0.0", registryName = "oh-my-role"): string {
  return join(dataDir, "roles", registryName, `${roleId}@${version}`);
}

function leftovers(parent: string): string[] {
  if (!existsSync(parent)) return [];
  return readdirSync(parent).filter((entry) => entry.startsWith("."));
}

function makeOldVersion(roleId: string, version: string): string {
  const dir = targetDir(roleId, version);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "role.yaml"), "name: old-version\nold: true\n");
  return dir;
}

function progressSpy() {
  const events = {
    starts: [] as string[],
    completes: [] as string[],
    failures: [] as Array<{ phase: string; failure: Record<string, unknown> }>,
  };
  const progress = {
    phaseStart: (phase: string) => { events.starts.push(phase); },
    phaseComplete: (phase: string) => { events.completes.push(phase); },
    phaseFail: (phase: string, failure: Record<string, unknown>) => {
      events.failures.push({ phase, failure });
    },
    update: () => {},
  } as unknown as DownloadProgress;
  return { progress, events };
}

const baseInput = {
  registry,
  registryName: "oh-my-role",
  roleId: "demo-role",
  version: "1.0.0",
  operation: "install" as const,
};

describe("installVerifiedRole success", () => {
  it("downloads, verifies, places and records the lock atomically", async () => {
    const { progress, events } = progressSpy();
    const input = {
      ...baseInput,
      expectedIntegrity: "sha256-new",
      archivePath: "roles/demo-role.tar.gz",
      progress,
    };
    const result = await installVerifiedRole(input);

    expect(h.downloadRole).toHaveBeenCalledTimes(1);
    expect(h.downloadRole).toHaveBeenCalledWith(
      registry,
      "demo-role",
      "1.0.0",
      undefined,
      undefined,
      { progress, archivePath: "roles/demo-role.tar.gz" },
    );
    expect(h.computeIntegrity).toHaveBeenCalledWith(expect.any(String));
    expect(h.addToLock).toHaveBeenCalledTimes(1);
    const entry = h.addToLock.mock.calls[0]![0] as LockEntry;
    expect(entry).toMatchObject({
      role: "demo-role",
      registry: "oh-my-role",
      version: "1.0.0",
      integrity: "sha256-new",
    });
    if (!("registry" in entry)) throw new Error("expected a registry lock entry");
    expect(Number.isFinite(Date.parse(entry.installedAt))).toBe(true);

    expect(result.integrity).toBe("sha256-new");
    expect(result.targetDir).toBe(targetDir());
    expect(result.removedOldPath).toBeUndefined();
    expect(readFileSync(join(result.targetDir, "role.yaml"), "utf-8")).toContain("new: true");
    expect(leftovers(join(dataDir, "roles", "oh-my-role"))).toEqual([]);
    expect(events.starts).toEqual(expect.arrayContaining(["verifying", "installing"]));
    expect(events.completes).toEqual(expect.arrayContaining(["verifying", "installing"]));
    expect(events.failures).toEqual([]);
  });

  it("reports verifying progress failure only and never touches the target on mismatch", async () => {
    const old = makeOldVersion("demo-role", "0.9.0");
    const { progress, events } = progressSpy();
    h.computeIntegrity.mockResolvedValue("sha256-actual");

    const err = await installVerifiedRole({
      ...baseInput,
      expectedIntegrity: "sha256-expected",
      progress,
      existing: {
        role: "demo-role", registry: "oh-my-role", version: "0.9.0",
        installedAt: "x", integrity: "sha256-old",
      },
    }).catch((e: Error) => e);

    expect((err as Error).message).toContain("expected sha256-expected, computed sha256-actual");
    expect((err as Error).message).toContain("refusing to install");
    expect(events.failures).toHaveLength(1);
    expect(events.failures[0]!.phase).toBe("verifying");
    expect(events.failures[0]!.failure.asset).toBe("demo-role@1.0.0");
    expect(h.addToLock).not.toHaveBeenCalled();
    expect(existsSync(targetDir())).toBe(false);
    expect(readFileSync(join(old, "role.yaml"), "utf-8")).toContain("old: true");
    // The downloaded tree was removed by the helper.
    const extracted = h.computeIntegrity.mock.calls[0]![0] as string;
    expect(existsSync(extracted)).toBe(false);
  });

  it("uses the update wording for an integrity refusal", async () => {
    h.computeIntegrity.mockResolvedValue("sha256-actual");
    await expect(installVerifiedRole({
      ...baseInput,
      operation: "update",
      expectedIntegrity: "sha256-expected",
    })).rejects.toThrow(/refusing to update/);
  });

  it("cleans the extracted tree and reports verifying when computeIntegrity throws", async () => {
    const { progress, events } = progressSpy();
    h.computeIntegrity.mockRejectedValue(new Error("unreadable tree"));
    await expect(installVerifiedRole({ ...baseInput, progress })).rejects.toThrow(/unreadable tree/);
    const extracted = h.computeIntegrity.mock.calls[0]![0] as string;
    expect(existsSync(extracted)).toBe(false);
    expect(events.failures).toHaveLength(1);
    expect(events.failures[0]!.phase).toBe("verifying");
    expect(h.addToLock).not.toHaveBeenCalled();
    expect(existsSync(targetDir())).toBe(false);
  });

  it("leaves no staging or lock change when the download itself fails", async () => {
    h.downloadRole.mockRejectedValue(new Error("network down"));
    await expect(installVerifiedRole({ ...baseInput })).rejects.toThrow("network down");
    expect(h.computeIntegrity).not.toHaveBeenCalled();
    expect(h.addToLock).not.toHaveBeenCalled();
    expect(existsSync(join(dataDir, "roles"))).toBe(false);
  });

  it("removes the previous version directory after a successful update", async () => {
    const old = makeOldVersion("demo-role", "0.9.0");
    const result = await installVerifiedRole({
      ...baseInput,
      version: "1.0.0",
      existing: {
        role: "demo-role", registry: "oh-my-role", version: "0.9.0",
        installedAt: "x", integrity: "sha256-old",
      },
    });
    expect(result.removedOldPath).toBe(old);
    expect(existsSync(old)).toBe(false);
    expect(existsSync(targetDir())).toBe(true);
    expect(readdirSync(join(dataDir, "roles", "oh-my-role"))).toEqual(["demo-role@1.0.0"]);
  });

  it("only removes the old version of the same source", async () => {
    const otherRegistryOld = makeOldVersion("demo-role", "0.9.0").replace("oh-my-role", "other");
    // Put another source's copy at the same role/version layout.
    mkdirSync(join(dataDir, "roles", "other"), { recursive: true });
    const sibling = join(dataDir, "roles", "other", "demo-role@0.9.0");
    mkdirSync(sibling, { recursive: true });
    writeFileSync(join(sibling, "role.yaml"), "name: other\n");
    void otherRegistryOld;
    await installVerifiedRole({
      ...baseInput,
      existing: {
        role: "demo-role", registry: "oh-my-role", version: "0.9.0",
        installedAt: "x", integrity: "sha256-old",
      },
    });
    expect(existsSync(sibling)).toBe(true);
  });

  it("does not fail when old-version removal leaves the directory behind", async () => {
    const old = makeOldVersion("demo-role", "0.9.0");
    h.skipRemoveFor = old;
    const result = await installVerifiedRole({
      ...baseInput,
      existing: {
        role: "demo-role", registry: "oh-my-role", version: "0.9.0",
        installedAt: "x", integrity: "sha256-old",
      },
    });
    expect(result.removedOldPath).toBeUndefined();
    expect(result.oldVersionRemovalFailed).toBe(old);
    expect(existsSync(old)).toBe(true);
  });

  it("backs up and replaces an existing same-version target without residue", async () => {
    const target = targetDir();
    mkdirSync(target, { recursive: true });
    writeFileSync(join(target, "role.yaml"), "name: previous-install\n");
    const result = await installVerifiedRole({ ...baseInput, expectedIntegrity: "sha256-new" });
    expect(readFileSync(join(result.targetDir, "role.yaml"), "utf-8")).toContain("new: true");
    expect(leftovers(join(dataDir, "roles", "oh-my-role"))).toEqual([]);
  });
});

describe("installVerifiedRole rollback", () => {
  it("restores the previous same-version tree when the final placement fails", async () => {
    const target = targetDir();
    mkdirSync(target, { recursive: true });
    writeFileSync(join(target, "role.yaml"), "name: previous-install\nold: true\n");
    const { progress, events } = progressSpy();
    h.moveFault = (src, dest) =>
      dest === target && src.includes(".staging-")
        ? new Error("injected rename failure")
        : undefined;

    await expect(installVerifiedRole({ ...baseInput, progress })).rejects.toThrow(
      /install failed for role "demo-role@1\.0\.0" while placing the new version/,
    );

    expect(readFileSync(join(target, "role.yaml"), "utf-8")).toContain("old: true");
    expect(leftovers(join(dataDir, "roles", "oh-my-role"))).toEqual([]);
    expect(h.addToLock).not.toHaveBeenCalled();
    expect(events.failures.some((f) => f.phase === "installing")).toBe(true);
    const extracted = h.computeIntegrity.mock.calls[0]![0] as string;
    expect(existsSync(extracted)).toBe(false);
  });

  it("uses update wording and removes a new partial target on placement failure", async () => {
    const target = targetDir();
    h.moveFault = (src, dest) =>
      dest === target && src.includes(".staging-")
        ? new Error("injected rename failure")
        : undefined;

    await expect(installVerifiedRole({ ...baseInput, operation: "update" })).rejects.toThrow(
      /failed to place the updated version for "demo-role@1\.0\.0"/,
    );
    expect(existsSync(target)).toBe(false);
    expect(leftovers(join(dataDir, "roles", "oh-my-role")).filter((e) => e !== ".")).toEqual([]);
    expect(h.addToLock).not.toHaveBeenCalled();
  });

  it("rolls the new tree back when writing the lock fails", async () => {
    const target = targetDir();
    mkdirSync(target, { recursive: true });
    writeFileSync(join(target, "role.yaml"), "name: previous-install\nold: true\n");
    h.addToLock.mockImplementation(() => {
      throw new Error("lock is read-only");
    });

    await expect(installVerifiedRole({ ...baseInput })).rejects.toThrow(
      /failed to update the lock file.*lock is read-only/,
    );
    expect(readFileSync(join(target, "role.yaml"), "utf-8")).toContain("old: true");
    expect(leftovers(join(dataDir, "roles", "oh-my-role"))).toEqual([]);
  });

  it("leaves a fresh install absent when the lock write fails", async () => {
    h.addToLock.mockImplementation(() => {
      throw new Error("lock failure");
    });
    await expect(installVerifiedRole({ ...baseInput })).rejects.toThrow(/failed to update the lock file/);
    expect(existsSync(targetDir())).toBe(false);
    expect(leftovers(join(dataDir, "roles", "oh-my-role"))).toEqual([]);
  });

  it("rolls back to the previous same-version tree when carry-over cannot be applied", async () => {
    const target = targetDir();
    mkdirSync(target, { recursive: true });
    writeFileSync(join(target, "role.yaml"), "name: previous-install\nmodel: provider/configured\n");
    h.downloadRole.mockImplementationOnce(async () => {
      const dir = mkdtempSync(join(tmpdir(), "rolebox-install-role-extracted-"));
      writeFileSync(join(dir, "role.yaml"), "name: new-install\n[unterminated\n");
      return dir;
    });
    h.addToLock.mockImplementation(() => ({ version: 1, roles: [] }));

    await expect(installVerifiedRole({ ...baseInput })).rejects.toThrow(
      /failed to carry over the configured model/,
    );
    expect(readFileSync(join(target, "role.yaml"), "utf-8")).toContain("model: provider/configured");
    expect(existsSync(targetDir("demo-role", "1.0.0"))).toBe(true);
    expect(h.addToLock).not.toHaveBeenCalled();
    expect(leftovers(join(dataDir, "roles", "oh-my-role"))).toEqual([]);
  });

  it("succeeds when the previous role.yaml cannot be parsed", async () => {
    const old = makeOldVersion("demo-role", "0.9.0");
    writeFileSync(join(old, "role.yaml"), "name: broken\n[unterminated\n");
    const result = await installVerifiedRole({
      ...baseInput,
      version: "1.0.0",
      existing: {
        role: "demo-role", registry: "oh-my-role", version: "0.9.0",
        installedAt: "x", integrity: "sha256-old",
      },
    });
    expect(result.carriedOverModel).toBeUndefined();
    expect(readFileSync(join(result.targetDir, "role.yaml"), "utf-8")).toContain("new: true");
  });

  it("refuses unsafe path segments and cleans the extracted tree", async () => {
    const { progress, events } = progressSpy();
    await expect(installVerifiedRole({
      ...baseInput,
      roleId: "../escape",
      progress,
    })).rejects.toThrow(/path traversal|path separator|\.\./);
    expect(h.addToLock).not.toHaveBeenCalled();
    const extracted = h.computeIntegrity.mock.calls[0]![0] as string;
    expect(existsSync(extracted)).toBe(false);
    expect(events.failures).toEqual([]);
    expect(existsSync(join(dataDir, "escape@1.0.0"))).toBe(false);
  });
});
