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
import { join } from "node:path";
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

beforeEach(() => {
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
  });

  it("removes stale broken symlinks", async () => {
    setupLock([]);

    const targetDir = syncTarget();
    mkdirSync(targetDir, { recursive: true });
    // Dangling link: the target is an absolute path that does not exist.
    // On Windows junctions require an absolute drive-path target, so build it
    // from tmpdir (absolute on both platforms) rather than a POSIX literal.
    createDirSymlink(
      join(targetDir, "dead-target-does-not-exist"),
      join(targetDir, "broken-link"),
    );

    const { sync } = await importSync();
    await sync("opencode");

    expect(existsSync(join(targetDir, "broken-link"))).toBe(false);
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
  });

  it("handles empty lock file gracefully — prints 0 roles", async () => {
    setupLock([]);

    const { sync } = await importSync();
    await sync("opencode");

    expect(logs.some((l) => l.includes("Synced 0 roles"))).toBe(true);
    expect(warns).toHaveLength(0);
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

resetBeforeEach(() => vi.resetModules());
