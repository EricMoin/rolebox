import { beforeEach as resetBeforeEach } from "vitest";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  mkdirSync,
  writeFileSync,
  rmSync,
  mkdtempSync,
  existsSync,
  lstatSync,
  readlinkSync,
  readdirSync,
  readFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { dump } from "js-yaml";
import type { LockEntry } from "../../../src/cli/types.ts";
import { createPathsMockPayload } from "../../helpers/paths-mock.ts";
import { createDirSymlink } from "../../helpers/symlink.ts";

let configTmp: string;
let dataTmp: string;
let logs: string[];
let warns: string[];
let errors: string[];
let mockedPlaceholderRoles: Array<{ path: string; name: string; model: string }> = [];

let origLog: typeof console.log;
let origWarn: typeof console.warn;
let origError: typeof console.error;
let origExitCode: typeof process.exitCode;

beforeEach(() => {
  origExitCode = process.exitCode;
  process.exitCode = 0;
  configTmp = mkdtempSync(join(tmpdir(), "rolebox-sync-config-"));
  dataTmp = mkdtempSync(join(tmpdir(), "rolebox-sync-data-"));
  process.env.XDG_CONFIG_HOME = configTmp;
  process.env.XDG_DATA_HOME = dataTmp;

  // Re-register paths with the full real export surface (including
  // assertSafePathSegment / getRolePath) via the shared helper so a
  // limited-export mock from another test file cannot silently bypass
  // roleId path-traversal sanitization. Only getDataDir/getConfigDir
  // and getSyncTarget are overridden; everything else stays real.
  vi.doMock("../../../src/cli/paths", () => createPathsMockPayload({
    getDataDir: () => join(dataTmp, "rolebox"),
    getConfigDir: () => join(configTmp, "rolebox"),
    extra: {
      getSyncTarget: (target: string) => {
        if (target === "opencode") return join(configTmp, "opencode", "rolebox");
        throw new Error(`Unknown sync target: "${target}". Supported targets: opencode`);
      },
    },
  }));

  // Mock the model catalog and the role scanner to suppress placeholder
  // detection (no real opencode config in tests). BOTH module specifiers must
  // be mocked: a partial mock of the consumer's import makes it fail with
  // `SyntaxError: Export named ... not found`.
  vi.doMock("../../../src/platform/model-catalog/index", () => ({
    scanModelsForTarget: () => [],
  }));
  mockedPlaceholderRoles = [];
  vi.doMock("../../../src/cli/role-models", () => ({
    findPlaceholderRoles: () => mockedPlaceholderRoles,
  }));

  logs = [];
  warns = [];
  errors = [];
  origLog = console.log;
  origWarn = console.warn;
  origError = console.error;
  console.log = (...args: unknown[]) => logs.push(args.join(" "));
  console.warn = (...args: unknown[]) => warns.push(args.join(" "));
  console.error = (...args: unknown[]) => errors.push(args.join(" "));
});

afterEach(() => {
  console.log = origLog;
  console.warn = origWarn;
  console.error = origError;
  process.exitCode = origExitCode;
  delete process.env.XDG_CONFIG_HOME;
  delete process.env.XDG_DATA_HOME;
  rmSync(configTmp, { recursive: true, force: true });
  rmSync(dataTmp, { recursive: true, force: true });
});

function lockDir(): string {
  return join(configTmp, "rolebox");
}

function setupLock(entries: LockEntry[]): void {
  const dir = lockDir();
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "rolebox.lock"),
    dump({ version: 1, roles: entries }),
    "utf-8",
  );
}

function roleSourcePath(registry: string, roleId: string, version: string): string {
  return join(dataTmp, "rolebox", "roles", registry, `${roleId}@${version}`);
}

function setupRoleSource(
  registry: string,
  roleId: string,
  version: string,
): string {
  const sourcePath = roleSourcePath(registry, roleId, version);
  mkdirSync(sourcePath, { recursive: true });
  writeFileSync(
    join(sourcePath, "role.yaml"),
    `name: ${roleId}\ndescription: Test role\n`,
    "utf-8",
  );
  return sourcePath;
}

function syncTarget(): string {
  return join(configTmp, "opencode", "rolebox");
}

async function importSync() {
  return await import("../../../src/cli/commands/sync.ts");
}

describe("sync", () => {
  it("deploys the built-in guide even when no registry roles are installed", async () => {
    setupLock([]);
    const { sync } = await importSync();
    await sync("opencode");
    const skill = join(configTmp, "opencode", "skills", "rolebox-config");
    expect(lstatSync(skill).isSymbolicLink()).toBe(true);
    expect(existsSync(join(skill, "SKILL.md"))).toBe(true);
    expect(existsSync(join(skill, "references/roles.md"))).toBe(true);
    expect(logs.some(line => line.includes("Synced 0 roles"))).toBe(true);
  });

  it("creates symlinks for installed roles", async () => {
    setupLock([
      {
        role: "test-role",
        registry: "hub",
        version: "1.0.0",
        installedAt: "2025-01-01T00:00:00Z",
        integrity: "sha256-abc",
      },
    ]);
    const sourcePath = setupRoleSource("hub", "test-role", "1.0.0");

    const { sync } = await importSync();
    await sync("opencode");

    const targetPath = join(syncTarget(), "test-role");
    expect(existsSync(targetPath)).toBe(true);
    expect(lstatSync(targetPath).isSymbolicLink()).toBe(true);
    expect(readlinkSync(targetPath)).toBe(sourcePath);
    expect(logs.some((l) => l.includes("Synced 1 roles"))).toBe(true);
    expect(process.exitCode ?? 0).toBe(0);
  });

  it("skips manual directories with warning", async () => {
    setupLock([
      {
        role: "manual-role",
        registry: "hub",
        version: "1.0.0",
        installedAt: "2025-01-01T00:00:00Z",
        integrity: "sha256-abc",
      },
    ]);
    setupRoleSource("hub", "manual-role", "1.0.0");

    const manualDir = join(syncTarget(), "manual-role");
    mkdirSync(manualDir, { recursive: true });
    writeFileSync(join(manualDir, "role.yaml"), "name: manual\n", "utf-8");

    const { sync } = await importSync();
    await sync("opencode");

    expect(lstatSync(manualDir).isDirectory()).toBe(true);
    expect(lstatSync(manualDir).isSymbolicLink()).toBe(false);
    expect(warns.some((w) => w.includes("regular directory"))).toBe(true);
    expect(logs.some((l) => l.includes("1 skipped"))).toBe(true);
    expect(process.exitCode).toBe(1);
  });

  it("removes stale rolebox-owned dangling symlinks and leaves unrelated ones", async () => {
    setupLock([]);

    const targetDir = syncTarget();
    mkdirSync(targetDir, { recursive: true });
    // A dangling link into this rolebox data tree's roles directory is a
    // leftover from a removed/upgraded installation and must be cleaned.
    const ownedDangling = join(dataTmp, "rolebox", "roles", "hub", "gone-role@1.0.0");
    createDirSymlink(
      ownedDangling,
      join(targetDir, "broken-rolebox-link"),
    );
    // A dangling link pointing anywhere else is outside rolebox ownership and
    // must survive cleanup.
    const unrelatedDangling = join(targetDir, "dead-target-does-not-exist");
    createDirSymlink(
      unrelatedDangling,
      join(targetDir, "broken-unrelated-link"),
    );

    const { sync } = await importSync();
    await sync("opencode");

    expect(() => lstatSync(join(targetDir, "broken-rolebox-link"))).toThrow();
    expect(lstatSync(join(targetDir, "broken-unrelated-link")).isSymbolicLink()).toBe(true);
    expect(logs.some((l) => l.includes("1 cleaned"))).toBe(true);
  });

  it("replaces broken symlink from old version with new version", async () => {
    setupLock([
      {
        role: "upgraded-role",
        registry: "hub",
        version: "2.0.0",
        installedAt: "2025-01-01T00:00:00Z",
        integrity: "sha256-abc",
      },
    ]);
    const newSource = setupRoleSource("hub", "upgraded-role", "2.0.0");

    // Simulate a leftover broken symlink from a previous version (1.0.0)
    // that was uninstalled — the symlink target no longer exists
    const targetDir = syncTarget();
    mkdirSync(targetDir, { recursive: true });
    const oldVersionPath = roleSourcePath("hub", "upgraded-role", "1.0.0");
    // Dangling link: oldVersionPath was uninstalled and no longer exists. It is
    // an absolute drive-path target on Windows, so createDirSymlink (junction)
    // can build it as a dangling link without admin rights.
    createDirSymlink(oldVersionPath, join(targetDir, "upgraded-role"));

    const { sync } = await importSync();
    await sync("opencode");

    const targetPath = join(syncTarget(), "upgraded-role");
    expect(lstatSync(targetPath).isSymbolicLink()).toBe(true);
    expect(readlinkSync(targetPath)).toBe(newSource);
    expect(logs.some((l) => l.includes("Synced 1 roles"))).toBe(true);
  });

  it("is idempotent — running twice produces same result", async () => {
    setupLock([
      {
        role: "idem-role",
        registry: "hub",
        version: "1.0.0",
        installedAt: "2025-01-01T00:00:00Z",
        integrity: "sha256-abc",
      },
    ]);
    setupRoleSource("hub", "idem-role", "1.0.0");

    const { sync } = await importSync();
    await sync("opencode");

    logs = [];
    warns = [];
    errors = [];
    await sync("opencode");

    expect(logs.some((l) => l.includes("Synced 1 roles"))).toBe(true);
    expect(warns).toHaveLength(0);
    expect(errors).toHaveLength(0);
  });

  it("errors on unknown target", async () => {
    const { sync } = await importSync();
    await expect(sync("unknown-target")).rejects.toThrow(/Unknown sync target/);
  });

  it("warns when source directory is missing", async () => {
    setupLock([
      {
        role: "missing-role",
        registry: "hub",
        version: "1.0.0",
        installedAt: "2025-01-01T00:00:00Z",
        integrity: "sha256-abc",
      },
    ]);

    const { sync } = await importSync();
    await sync("opencode");

    expect(
      warns.some((w) => w.includes("source for 'missing-role' not found")),
    ).toBe(true);
    expect(logs.some((l) => l.includes("1 skipped"))).toBe(true);
    expect(logs.some((l) => l.includes("Synced 0 roles"))).toBe(true);
    expect(process.exitCode).toBe(1);
  });

  it("handles empty lock file gracefully — prints 0 roles", async () => {
    setupLock([]);

    const { sync } = await importSync();
    await sync("opencode");

    expect(logs.some((l) => l.includes("Synced 0 roles"))).toBe(true);
    expect(warns).toHaveLength(0);
    expect(process.exitCode ?? 0).toBe(0);
  });

  it("defaults target to opencode when args is empty", async () => {
    setupLock([
      {
        role: "default-role",
        registry: "hub",
        version: "1.0.0",
        installedAt: "2025-01-01T00:00:00Z",
        integrity: "sha256-abc",
      },
    ]);
    const sourcePath = setupRoleSource("hub", "default-role", "1.0.0");

    const { sync } = await importSync();
    await sync("opencode");

    const targetPath = join(syncTarget(), "default-role");
    expect(existsSync(targetPath)).toBe(true);
    expect(readlinkSync(targetPath)).toBe(sourcePath);
    expect(logs.some((l) => l.includes("Synced 1 roles to opencode"))).toBe(
      true,
    );
  });

  it("keeps valid symlinks that are not in the lock", async () => {
    setupLock([]);

    const targetDir = syncTarget();
    mkdirSync(targetDir, { recursive: true });
    const manualSource = join(dataTmp, "manual-source");
    mkdirSync(manualSource, { recursive: true });
    createDirSymlink(manualSource, join(targetDir, "manual-symlink"));

    const { sync } = await importSync();
    await sync("opencode");

    expect(existsSync(join(targetDir, "manual-symlink"))).toBe(true);
  });

  it("summarizes unlinked real-directory roles after the sync counts", async () => {
    setupLock([
      {
        role: "diverged-role",
        registry: "hub",
        version: "1.0.0",
        installedAt: "2025-01-01T00:00:00Z",
        integrity: "sha256-abc",
      },
    ]);
    setupRoleSource("hub", "diverged-role", "1.0.0");

    // A real directory at the target shadows the shared source: this role is
    // NOT tracked by rolebox and must be named in the summary block.
    const manualDir = join(syncTarget(), "diverged-role");
    mkdirSync(manualDir, { recursive: true });

    const { sync } = await importSync();
    await sync("opencode");

    const output = [...logs, ...warns].join("\n");
    expect(output).toContain("diverged-role");
    expect(output).toContain(manualDir);
    expect(output).toContain("NOT tracked by rolebox");
    expect(output).toContain("never receive");
    expect(output).toContain("rolebox sync opencode --relink");

    // Read-only: the directory must be left untouched.
    expect(lstatSync(manualDir).isDirectory()).toBe(true);
    expect(lstatSync(manualDir).isSymbolicLink()).toBe(false);
    expect(process.exitCode).toBe(1);
  });

  it("default sync leaves a divergent real directory untouched and creates no backup", async () => {
    setupLock([
      {
        role: "untouched-role",
        registry: "hub",
        version: "1.0.0",
        installedAt: "2025-01-01T00:00:00Z",
        integrity: "sha256-abc",
      },
    ]);
    setupRoleSource("hub", "untouched-role", "1.0.0");

    const manualDir = join(syncTarget(), "untouched-role");
    mkdirSync(manualDir, { recursive: true });
    writeFileSync(join(manualDir, "role.yaml"), "name: manual\n", "utf-8");

    const { sync } = await importSync();
    // relink omitted — MUST default to false.
    await sync("opencode");

    expect(lstatSync(manualDir).isDirectory()).toBe(true);
    expect(lstatSync(manualDir).isSymbolicLink()).toBe(false);
    expect(readFileSync(join(manualDir, "role.yaml"), "utf-8")).toBe(
      "name: manual\n",
    );
    // No backup was created: default sync is strictly read-only for diverged dirs.
    const backups = readdirSync(syncTarget()).filter((e) =>
      e.startsWith("untouched-role.backup-"),
    );
    expect(backups).toHaveLength(0);
    expect(process.exitCode).toBe(1);
  });

  it("sync --relink backs up the real directory first, then replaces it with the symlink", async () => {
    setupLock([
      {
        role: "relink-role",
        registry: "hub",
        version: "1.0.0",
        installedAt: "2025-01-01T00:00:00Z",
        integrity: "sha256-abc",
      },
    ]);
    const sourcePath = setupRoleSource("hub", "relink-role", "1.0.0");

    const manualDir = join(syncTarget(), "relink-role");
    mkdirSync(manualDir, { recursive: true });
    writeFileSync(join(manualDir, "role.yaml"), "name: manual-relink\n", "utf-8");
    writeFileSync(join(manualDir, "LOCAL_NOTES.md"), "keep me\n", "utf-8");

    const { sync } = await importSync();
    await sync("opencode", true);

    // 1. Target is now the correct symlink to the shared source.
    expect(lstatSync(manualDir).isSymbolicLink()).toBe(true);
    expect(readlinkSync(manualDir)).toBe(sourcePath);

    // 2. Exactly one timestamped backup exists BESIDE the target and holds the
    //    original contents (proving the copy happened before the swap).
    const backups = readdirSync(syncTarget()).filter((e) =>
      e.startsWith("relink-role.backup-"),
    );
    expect(backups).toHaveLength(1);
    const backupPath = join(syncTarget(), backups[0]);
    expect(existsSync(join(backupPath, "role.yaml"))).toBe(true);
    expect(readFileSync(join(backupPath, "role.yaml"), "utf-8")).toBe(
      "name: manual-relink\n",
    );
    expect(readFileSync(join(backupPath, "LOCAL_NOTES.md"), "utf-8")).toBe(
      "keep me\n",
    );

    // 3. Both paths are reported.
    const output = [...logs, ...warns].join("\n");
    expect(output).toContain(backupPath);
    expect(output).toContain(manualDir);
    expect(process.exitCode ?? 0).toBe(0);
  });

  it("sync --relink backups are excluded from unmanaged discovery while other unmanaged roles stay discovered", async () => {
    setupLock([
      {
        role: "relink-role",
        registry: "hub",
        version: "1.0.0",
        installedAt: "2025-01-01T00:00:00Z",
        integrity: "sha256-abc",
      },
    ]);
    setupRoleSource("hub", "relink-role", "1.0.0");
    const manualDir = join(syncTarget(), "relink-role");
    mkdirSync(manualDir, { recursive: true });
    writeFileSync(join(manualDir, "role.yaml"), "name: manual-relink\n", "utf-8");
    const unmanagedDir = join(syncTarget(), "unmanaged-extra");
    mkdirSync(unmanagedDir, { recursive: true });
    writeFileSync(join(unmanagedDir, "role.yaml"), "name: unmanaged\n", "utf-8");

    const { sync } = await importSync();
    await sync("opencode", true);

    const backups = readdirSync(syncTarget()).filter((entry) =>
      entry.startsWith("relink-role.backup-"),
    );
    expect(backups).toHaveLength(1);
    const backupPath = join(syncTarget(), backups[0]!);
    expect(existsSync(join(backupPath, "role.yaml"))).toBe(true);

    const { discoverUnmanagedLocalRoles } = await import("../../../src/cli/local-roles.ts");
    const discovered = discoverUnmanagedLocalRoles({ cwd: join(dataTmp, "workspace") });
    expect(
      discovered.map(({ role, location, sourcePath }) => ({ role, location, sourcePath })),
    ).toEqual([
      { role: "unmanaged-extra", location: "opencode", sourcePath: unmanagedDir },
    ]);
  });

  it("sync --relink reports the backup location when creating the replacement symlink fails", async () => {
    setupLock([
      {
        role: "relink-fail",
        registry: "hub",
        version: "1.0.0",
        installedAt: "2025-01-01T00:00:00Z",
        integrity: "sha256-abc",
      },
    ]);
    setupRoleSource("hub", "relink-fail", "1.0.0");

    const manualDir = join(syncTarget(), "relink-fail");
    mkdirSync(manualDir, { recursive: true });
    writeFileSync(join(manualDir, "role.yaml"), "name: manual-fail\n", "utf-8");
    writeFileSync(join(manualDir, "LOCAL_NOTES.md"), "keep this copy\n", "utf-8");

    vi.doMock("../../../src/utils/symlink.ts", async (importOriginal) => {
      const actual = await importOriginal<typeof import("../../../src/utils/symlink.ts")>();
      return {
        ...actual,
        createDirSymlink: (target: string, link: string) => {
          if (link.endsWith("relink-fail")) {
            throw new Error("injected symlink failure");
          }
          return actual.createDirSymlink(target, link);
        },
      };
    });
    try {
      const { sync } = await importSync();
      const error = await sync("opencode", true).catch((e: Error) => e);

      expect(error).toBeInstanceOf(Error);
      const message = (error as Error).message;
      expect(message).toContain("Failed to relink 'relink-fail'");
      expect(message).toContain("injected symlink failure");
      expect(message).toContain("backed up at");

      const backups = readdirSync(syncTarget()).filter((entry) =>
        entry.startsWith("relink-fail.backup-"),
      );
      expect(backups).toHaveLength(1);
      const backupPath = join(syncTarget(), backups[0]!);
      expect(message).toContain(backupPath);
      expect(warns.join("\n")).toContain("failed to relink 'relink-fail'");
      expect(warns.join("\n")).toContain(backupPath);
      expect(readFileSync(join(backupPath, "role.yaml"), "utf-8")).toBe("name: manual-fail\n");
      expect(readFileSync(join(backupPath, "LOCAL_NOTES.md"), "utf-8")).toBe("keep this copy\n");
      expect(existsSync(manualDir)).toBe(false);
      expect(logs.join("\n")).not.toContain("Synced");
    } finally {
      vi.doUnmock("../../../src/utils/symlink.ts");
    }
  });

  it("sync --relink leaves a non-divergent symlink untouched", async () => {
    setupLock([
      {
        role: "already-linked",
        registry: "hub",
        version: "1.0.0",
        installedAt: "2025-01-01T00:00:00Z",
        integrity: "sha256-abc",
      },
    ]);
    const sourcePath = setupRoleSource("hub", "already-linked", "1.0.0");

    const { sync } = await importSync();
    await sync("opencode", true);

    const targetPath = join(syncTarget(), "already-linked");
    expect(lstatSync(targetPath).isSymbolicLink()).toBe(true);
    expect(readlinkSync(targetPath)).toBe(sourcePath);
    const backups = readdirSync(syncTarget()).filter((e) =>
      e.startsWith("already-linked.backup-"),
    );
    expect(backups).toHaveLength(0);
  });
});


// ── H4: display escaping in sync output ───────────────────────────

describe("sync display safety", () => {
  it("escapes control characters in path-validation errors", async () => {
    setupLock([{
      role: "../../evil\u001b[31m",
      registry: "hub",
      version: "1.0.0",
      installedAt: "2025-01-01T00:00:00Z",
      integrity: "sha256-a",
    }]);
    const { sync } = await importSync();
    const err = await sync("opencode").catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).not.toContain("\u001b");
    expect((err as Error).message).toContain("\\x1B");
    expect((err as Error).message).toMatch(/path separator|traversal/);
  });

  it("escapes role/source paths in missing-source warnings", async () => {
    setupLock([{
      role: "role\u2028bad",
      registry: "hub",
      version: "1.0\u2029bad",
      installedAt: "2025-01-01T00:00:00Z",
      integrity: "sha256-a",
    }]);
    const { sync } = await importSync();
    await sync("opencode");
    const warnings = warns.join("\n");
    expect(warnings).not.toContain("\u2028");
    expect(warnings).not.toContain("\u2029");
    expect(warnings).toContain("role\\x2028bad");
    expect(warnings).toContain("1.0\\x2029bad");
    expect(warnings).toContain("source for");
  });

  it("escapes placeholder model values", async () => {
    setupLock([{
      role: "placeholder-role",
      registry: "hub",
      version: "1.0.0",
      installedAt: "2025-01-01T00:00:00Z",
      integrity: "sha256-a",
    }]);
    setupRoleSource("hub", "placeholder-role", "1.0.0");
    mockedPlaceholderRoles = [
      { path: "/tmp/x", name: "x", model: "bad\u001b[31m\nmodel" },
    ];
    const { sync } = await importSync();
    await sync("opencode");
    const output = warns.join("\n");
    expect(output).not.toContain("\u001b");
    expect(output).not.toContain("\nmodel");
    expect(output).toContain("bad\\x1B[31m\\x0Amodel");
    // Placeholder-model warnings alone are not a sync failure.
    expect(process.exitCode ?? 0).toBe(0);
  });
});


describe("sync multi-source conflicts (M14)", () => {
  it("refuses before touching targets or built-in skills when a role has two sources", async () => {
    setupLock([
      { role: "shared-role", registry: "a", version: "1.0.0", installedAt: "2025-01-01T00:00:00Z", integrity: "sha256-a" },
      { role: "shared-role", registry: "b", version: "2.0.0", installedAt: "2025-01-01T00:00:00Z", integrity: "sha256-b" },
    ]);
    const sourceA = setupRoleSource("a", "shared-role", "1.0.0");
    setupRoleSource("b", "shared-role", "2.0.0");
    const target = syncTarget();
    mkdirSync(target, { recursive: true });
    createDirSymlink(sourceA, join(target, "shared-role"));
    const before = readlinkSync(join(target, "shared-role"));

    const { sync } = await importSync();
    const err = await sync("opencode").catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    const message = (err as Error).message;
    expect(message).toContain("installed from more than one source");
    expect(message).toContain("a:shared-role");
    expect(message).toContain("b:shared-role");
    expect(message).toContain("rolebox uninstall");
    expect(readlinkSync(join(target, "shared-role"))).toBe(before);
    expect(readdirSync(target)).toEqual(["shared-role"]);
    expect(existsSync(join(configTmp, "opencode", "skills", "rolebox-config"))).toBe(false);
    expect(logs.join("\n")).not.toContain("Synced");
  });

  it("rejects a corrupt lock with duplicate same-source entries without creating the target", async () => {
    setupLock([
      { role: "shared-role", registry: "a", version: "1.0.0", installedAt: "2025-01-01T00:00:00Z", integrity: "sha256-a" },
      { role: "shared-role", registry: "a", version: "2.0.0", installedAt: "2025-01-01T00:00:00Z", integrity: "sha256-b" },
    ]);
    const { sync } = await importSync();
    await expect(sync("opencode")).rejects.toThrow(/installed from more than one source/);
    expect(existsSync(syncTarget())).toBe(false);
  });

  it("validates every lock entry path before creating the target or builtin skills", async () => {
    setupLock([
      { role: "valid-role", registry: "hub", version: "1.0.0", installedAt: "2025-01-01T00:00:00Z", integrity: "sha256-a" },
      { role: "../escape", registry: "hub", version: "1.0.0", installedAt: "2025-01-01T00:00:00Z", integrity: "sha256-b" },
    ]);
    setupRoleSource("hub", "valid-role", "1.0.0");

    const { sync } = await importSync();
    const error = await sync("opencode").catch((e: Error) => e);

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toMatch(/path traversal|path separator/);
    expect(existsSync(syncTarget())).toBe(false);
    expect(existsSync(join(configTmp, "opencode", "skills", "rolebox-config"))).toBe(false);
    expect(logs).toEqual([]);
  });

  it("escapes hostile role names in the conflict error", async () => {
    setupLock([
      { role: "shared\u001b[31m", registry: "a", version: "1.0.0", installedAt: "2025-01-01T00:00:00Z", integrity: "sha256-a" },
      { role: "shared\u001b[31m", registry: "b", version: "2.0.0", installedAt: "2025-01-01T00:00:00Z", integrity: "sha256-b" },
    ]);
    const { sync } = await importSync();
    const err = await sync("opencode").catch((e: Error) => e);
    expect((err as Error).message).not.toContain("\u001b");
    expect((err as Error).message).toContain("\\x1B");
  });
});

describe("sync --json output", () => {
  it("prints one JSON summary and preserves exit 0 on a clean sync", async () => {
    setupLock([{
      role: "good-role",
      registry: "hub",
      version: "1.0.0",
      installedAt: "2025-01-01T00:00:00Z",
      integrity: "sha256-a",
    }]);
    setupRoleSource("hub", "good-role", "1.0.0");

    const { sync } = await importSync();
    await sync("opencode", false, { json: true });

    expect(process.exitCode ?? 0).toBe(0);
    expect(warns).toEqual([]);
    expect(logs).toHaveLength(1);
    expect(JSON.parse(logs[0]!)).toEqual({
      target: "opencode",
      synced: 1,
      skipped: 0,
      cleaned: 0,
      relinked: [],
      unlinked: [],
      placeholderModels: [],
      messages: [],
    });
    expect(lstatSync(join(syncTarget(), "good-role")).isSymbolicLink()).toBe(true);
  });

  it("includes unlinked/placeholder findings in JSON and exits 1 when roles are skipped", async () => {
    setupLock([{
      role: "manual-role",
      registry: "hub",
      version: "1.0.0",
      installedAt: "2025-01-01T00:00:00Z",
      integrity: "sha256-a",
    }]);
    setupRoleSource("hub", "manual-role", "1.0.0");
    const targetPath = join(syncTarget(), "manual-role");
    mkdirSync(targetPath, { recursive: true });
    writeFileSync(join(targetPath, "role.yaml"), "name: manual-role\n", "utf-8");
    mockedPlaceholderRoles = [{
      path: join(targetPath, "role.yaml"),
      name: "manual-role",
      model: "PLACEHOLDER",
    }];

    const { sync } = await importSync();
    await sync("opencode", false, { json: true });

    expect(process.exitCode).toBe(1);
    expect(logs).toHaveLength(1);
    expect(JSON.parse(logs[0]!)).toEqual({
      target: "opencode",
      synced: 0,
      skipped: 1,
      cleaned: 0,
      relinked: [],
      unlinked: [{ role: "manual-role", path: targetPath }],
      placeholderModels: [{ role: "manual-role", models: ["PLACEHOLDER"] }],
      messages: [],
    });
    expect(warns.some((line) => line.includes("is a regular directory, skipping"))).toBe(true);
    expect(warns.some((line) => line.includes("unconfigured models"))).toBe(true);
  });

  it("reports relinked directories and backup paths in JSON", async () => {
    setupLock([{
      role: "manual-role",
      registry: "hub",
      version: "1.0.0",
      installedAt: "2025-01-01T00:00:00Z",
      integrity: "sha256-a",
    }]);
    setupRoleSource("hub", "manual-role", "1.0.0");
    const targetPath = join(syncTarget(), "manual-role");
    mkdirSync(targetPath, { recursive: true });
    writeFileSync(join(targetPath, "role.yaml"), "name: manual-role\n", "utf-8");

    const { sync } = await importSync();
    await sync("opencode", true, { json: true });

    expect(process.exitCode ?? 0).toBe(0);
    expect(logs).toHaveLength(1);
    const parsed = JSON.parse(logs[0]!);
    expect(parsed).toMatchObject({
      target: "opencode",
      synced: 1,
      skipped: 0,
      cleaned: 0,
      unlinked: [],
      placeholderModels: [],
      messages: [],
    });
    expect(parsed.relinked).toHaveLength(1);
    expect(parsed.relinked[0].role).toBe("manual-role");
    expect(parsed.relinked[0].target).toBe(targetPath);
    expect(existsSync(join(parsed.relinked[0].backup, "role.yaml"))).toBe(true);
    expect(lstatSync(targetPath).isSymbolicLink()).toBe(true);
  });
});

describe("sync local roles", () => {
  function setupLocalSource(roleId: string): string {
    const dir = join(configTmp, "authored", roleId);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "role.yaml"),
      `name: ${roleId}\ndescription: Local role\n`,
      "utf-8",
    );
    return resolve(dir);
  }

  it("links a registered local role to its authored source without moving or copying it", async () => {
    const sourcePath = setupLocalSource("local-role");
    writeFileSync(join(sourcePath, "NOTES.md"), "authored notes\n", "utf-8");
    setupLock([{
      role: "local-role",
      source: "local",
      sourcePath,
      installedAt: "2025-01-01T00:00:00Z",
    }]);

    const { sync } = await importSync();
    await sync("opencode");

    const targetPath = join(syncTarget(), "local-role");
    expect(lstatSync(targetPath).isSymbolicLink()).toBe(true);
    expect(readlinkSync(targetPath)).toBe(sourcePath);
    expect(lstatSync(sourcePath).isDirectory()).toBe(true);
    expect(lstatSync(sourcePath).isSymbolicLink()).toBe(false);
    expect(readFileSync(join(sourcePath, "NOTES.md"), "utf-8")).toBe("authored notes\n");
    expect(existsSync(join(sourcePath, "role.yaml"))).toBe(true);
    expect(logs.some((line) => line.includes("Synced 1 roles"))).toBe(true);
    expect(process.exitCode ?? 0).toBe(0);
  });

  it("treats a local source equal to the target role path as an active no-op", async () => {
    const sourcePath = resolve(join(syncTarget(), "in-place-role"));
    mkdirSync(sourcePath, { recursive: true });
    writeFileSync(join(sourcePath, "role.yaml"), "name: In Place\n", "utf-8");
    writeFileSync(join(sourcePath, "NOTES.md"), "keep\n", "utf-8");
    setupLock([{
      role: "in-place-role",
      source: "local",
      sourcePath,
      installedAt: "2025-01-01T00:00:00Z",
    }]);

    const { sync } = await importSync();
    await sync("opencode");

    expect(lstatSync(sourcePath).isDirectory()).toBe(true);
    expect(lstatSync(sourcePath).isSymbolicLink()).toBe(false);
    expect(readFileSync(join(sourcePath, "NOTES.md"), "utf-8")).toBe("keep\n");
    const output = logs.join("\n");
    expect(output).toContain("Synced 0 roles to opencode, 1 active");
    expect(output).toContain("Already active in this target (no sync needed):");
    expect(output).toContain(`in-place-role: ${sourcePath}`);
    expect(warns).toEqual([]);
    expect(process.exitCode ?? 0).toBe(0);
  });

  it("emits the active entry in sync --json only when a local role is already active", async () => {
    const sourcePath = resolve(join(syncTarget(), "json-active-role"));
    mkdirSync(sourcePath, { recursive: true });
    writeFileSync(join(sourcePath, "role.yaml"), "name: JSON Active\n", "utf-8");
    setupLock([{
      role: "json-active-role",
      source: "local",
      sourcePath,
      installedAt: "2025-01-01T00:00:00Z",
    }]);

    const { sync } = await importSync();
    await sync("opencode", false, { json: true });

    expect(logs).toHaveLength(1);
    expect(JSON.parse(logs[0]!)).toEqual({
      target: "opencode",
      synced: 0,
      skipped: 0,
      cleaned: 0,
      active: [{ role: "json-active-role", path: sourcePath }],
      relinked: [],
      unlinked: [],
      placeholderModels: [],
      messages: [],
    });
    expect(process.exitCode ?? 0).toBe(0);
  });

  it("never registers, overwrites or deletes an unmanaged directory in the target", async () => {
    const managedSource = setupLocalSource("managed-role");
    setupLock([{
      role: "managed-role",
      source: "local",
      sourcePath: managedSource,
      installedAt: "2025-01-01T00:00:00Z",
    }]);
    const unmanagedDir = join(syncTarget(), "unmanaged-role");
    mkdirSync(unmanagedDir, { recursive: true });
    writeFileSync(join(unmanagedDir, "role.yaml"), "name: Unmanaged\n", "utf-8");
    writeFileSync(join(unmanagedDir, "NOTES.md"), "keep me\n", "utf-8");
    const lockFile = join(configTmp, "rolebox", "rolebox.lock");
    const lockBefore = readFileSync(lockFile, "utf-8");

    const { sync } = await importSync();
    await sync("opencode");

    expect(lstatSync(unmanagedDir).isDirectory()).toBe(true);
    expect(lstatSync(unmanagedDir).isSymbolicLink()).toBe(false);
    expect(readFileSync(join(unmanagedDir, "NOTES.md"), "utf-8")).toBe("keep me\n");
    expect(readFileSync(join(unmanagedDir, "role.yaml"), "utf-8")).toBe("name: Unmanaged\n");
    expect(readFileSync(lockFile, "utf-8")).toBe(lockBefore);
    expect(readlinkSync(join(syncTarget(), "managed-role"))).toBe(managedSource);
    expect(readdirSync(syncTarget()).filter((entry) => entry.includes(".backup-"))).toEqual([]);
    expect(logs.some((line) => line.includes("Synced 1 roles"))).toBe(true);
    expect(process.exitCode ?? 0).toBe(0);
  });

  it("leaves a real directory at a locked local role target path untouched by default", async () => {
    const sourcePath = setupLocalSource("collide-role");
    setupLock([{
      role: "collide-role",
      source: "local",
      sourcePath,
      installedAt: "2025-01-01T00:00:00Z",
    }]);
    const manualDir = join(syncTarget(), "collide-role");
    mkdirSync(manualDir, { recursive: true });
    writeFileSync(join(manualDir, "role.yaml"), "name: Manual\n", "utf-8");
    writeFileSync(join(manualDir, "NOTES.md"), "do not lose\n", "utf-8");

    const { sync } = await importSync();
    await sync("opencode");

    expect(lstatSync(manualDir).isDirectory()).toBe(true);
    expect(lstatSync(manualDir).isSymbolicLink()).toBe(false);
    expect(readFileSync(join(manualDir, "NOTES.md"), "utf-8")).toBe("do not lose\n");
    expect(warns.some((warning) => warning.includes("is a regular directory, skipping"))).toBe(true);
    expect(logs.some((line) => line.includes("1 skipped"))).toBe(true);
    expect(readdirSync(syncTarget()).filter((entry) => entry.includes(".backup-"))).toEqual([]);
    expect(process.exitCode).toBe(1);
  });

  it("sync --relink backs up a divergent target directory for a local role and preserves its source", async () => {
    const sourcePath = setupLocalSource("local-relink");
    writeFileSync(join(sourcePath, "NOTES.md"), "authored notes\n", "utf-8");
    setupLock([{
      role: "local-relink",
      source: "local",
      sourcePath,
      installedAt: "2025-01-01T00:00:00Z",
    }]);
    const manualDir = join(syncTarget(), "local-relink");
    mkdirSync(manualDir, { recursive: true });
    writeFileSync(join(manualDir, "role.yaml"), "name: Manual Local\n", "utf-8");
    writeFileSync(join(manualDir, "LOCAL_NOTES.md"), "keep manual edits\n", "utf-8");

    const { sync } = await importSync();
    await sync("opencode", true);

    expect(lstatSync(manualDir).isSymbolicLink()).toBe(true);
    expect(readlinkSync(manualDir)).toBe(sourcePath);
    expect(lstatSync(sourcePath).isDirectory()).toBe(true);
    expect(lstatSync(sourcePath).isSymbolicLink()).toBe(false);
    expect(readFileSync(join(sourcePath, "role.yaml"), "utf-8")).toBe(
      "name: local-relink\ndescription: Local role\n",
    );
    expect(readFileSync(join(sourcePath, "NOTES.md"), "utf-8")).toBe("authored notes\n");

    const backups = readdirSync(syncTarget()).filter((entry) =>
      entry.startsWith("local-relink.backup-"),
    );
    expect(backups).toHaveLength(1);
    const backupPath = join(syncTarget(), backups[0]!);
    expect(readFileSync(join(backupPath, "role.yaml"), "utf-8")).toBe("name: Manual Local\n");
    expect(readFileSync(join(backupPath, "LOCAL_NOTES.md"), "utf-8")).toBe("keep manual edits\n");

    const output = [...logs, ...warns].join("\n");
    expect(output).toContain("Relinked divergent role directories");
    expect(output).toContain(backupPath);
    expect(output).toContain(manualDir);
    expect(process.exitCode ?? 0).toBe(0);
  });

  it("reports a local role relink backup in sync --json", async () => {
    const sourcePath = setupLocalSource("local-relink-json");
    writeFileSync(join(sourcePath, "NOTES.md"), "authored notes\n", "utf-8");
    setupLock([{
      role: "local-relink-json",
      source: "local",
      sourcePath,
      installedAt: "2025-01-01T00:00:00Z",
    }]);
    const manualDir = join(syncTarget(), "local-relink-json");
    mkdirSync(manualDir, { recursive: true });
    writeFileSync(join(manualDir, "role.yaml"), "name: Manual JSON\n", "utf-8");
    writeFileSync(join(manualDir, "LOCAL_NOTES.md"), "json manual edits\n", "utf-8");

    const { sync } = await importSync();
    await sync("opencode", true, { json: true });

    expect(logs).toHaveLength(1);
    const parsed = JSON.parse(logs[0]!);
    expect(parsed.relinked).toEqual([{
      role: "local-relink-json",
      target: manualDir,
      backup: expect.any(String),
    }]);
    const backupPath = parsed.relinked[0].backup as string;
    expect(backupPath).toContain("local-relink-json.backup-");
    expect(readFileSync(join(backupPath, "LOCAL_NOTES.md"), "utf-8")).toBe("json manual edits\n");
    expect(lstatSync(manualDir).isSymbolicLink()).toBe(true);
    expect(readlinkSync(manualDir)).toBe(sourcePath);
    expect(readFileSync(join(sourcePath, "NOTES.md"), "utf-8")).toBe("authored notes\n");
    expect(process.exitCode ?? 0).toBe(0);
  });

  it("warns and skips a local role whose authored source is missing", async () => {
    const missingSource = resolve(join(configTmp, "missing-local-source"));
    setupLock([{
      role: "missing-local",
      source: "local",
      sourcePath: missingSource,
      installedAt: "2025-01-01T00:00:00Z",
    }]);

    const { sync } = await importSync();
    await sync("opencode");

    expect(warns.some((warning) =>
      warning.includes(`source for local role 'missing-local' not found at ${missingSource}, skipping`)
    )).toBe(true);
    expect(warns.some((warning) =>
      warning.includes("rolebox uninstall missing-local --yes")
    )).toBe(true);
    expect(logs.some((line) => line.includes("Synced 0 roles"))).toBe(true);
    expect(logs.some((line) => line.includes("1 skipped"))).toBe(true);
    expect(process.exitCode).toBe(1);
  });

  it("refuses a role ID shared by a registry and a local registration before touching the target", async () => {
    const localSource = setupLocalSource("shared-role");
    setupRoleSource("hub", "shared-role", "1.0.0");
    setupLock([
      {
        role: "shared-role",
        registry: "hub",
        version: "1.0.0",
        installedAt: "2025-01-01T00:00:00Z",
        integrity: "sha256-a",
      },
      {
        role: "shared-role",
        source: "local",
        sourcePath: localSource,
        installedAt: "2025-01-01T00:00:00Z",
      },
    ]);

    const { sync } = await importSync();
    const error = await sync("opencode").catch((caught: Error) => caught);

    expect(error).toBeInstanceOf(Error);
    const message = (error as Error).message;
    expect(message).toContain("installed from more than one source");
    expect(message).toContain("hub:shared-role");
    expect(message).toContain("local:shared-role");
    expect(message).toContain("rolebox uninstall");
    expect(existsSync(syncTarget())).toBe(false);
    expect(existsSync(join(configTmp, "opencode", "skills", "rolebox-config"))).toBe(false);
  });
});

resetBeforeEach(() => vi.resetModules());
