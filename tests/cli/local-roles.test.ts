import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { dump } from "js-yaml";
import {
  discoverUnmanagedLocalRoles,
  findActiveRoleboxParent,
  findDiscoveredLocalRoles,
  isHarnessRoleboxRoot,
  listRuntimeRoleRoots,
  pathsReferToSameLocation,
  rolePathsEqual,
} from "../../src/cli/local-roles.ts";
import { createDirSymlink, createFileSymlink } from "../helpers/symlink.ts";

const ENV_KEYS = [
  "HOME",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "PI_CODING_AGENT_DIR",
  "DSH_HOME",
  "CODEX_HOME",
  "ANTIGRAVITY_CONFIG_DIR",
] as const;

let root: string;
let workspace: string;
let savedEnv: Record<string, string | undefined>;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "rolebox-local-roles-"));
  workspace = join(root, "workspace");
  mkdirSync(workspace, { recursive: true });
  savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  process.env.HOME = join(root, "home");
  process.env.XDG_CONFIG_HOME = join(root, "xdg-config");
  process.env.XDG_DATA_HOME = join(root, "xdg-data");
  process.env.PI_CODING_AGENT_DIR = join(root, "pi");
  process.env.DSH_HOME = join(root, "dsh");
  process.env.CODEX_HOME = join(root, "codex");
  process.env.ANTIGRAVITY_CONFIG_DIR = join(root, "antigravity");
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    const value = savedEnv[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(root, { recursive: true, force: true });
});

function harnessRoots(): Record<string, string> {
  return {
    opencode: join(root, "xdg-config", "opencode", "rolebox"),
    pi: join(root, "pi", "rolebox"),
    dsh: join(root, "dsh", "rolebox"),
    codex: join(root, "codex", "rolebox"),
    antigravity: join(root, "antigravity", "rolebox"),
  };
}

function lockPath(): string {
  return join(root, "xdg-config", "rolebox", "rolebox.lock");
}

function makeRoleDir(dir: string): string {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "role.yaml"), "name: fixture-role\n", "utf-8");
  return dir;
}

function writeLock(roles: unknown[]): void {
  mkdirSync(join(root, "xdg-config", "rolebox"), { recursive: true });
  writeFileSync(lockPath(), dump({ version: 1, roles }), "utf-8");
}

describe("discoverUnmanagedLocalRoles", () => {
  it("discovers authored role directories in harness and workspace roots in deterministic order", () => {
    const roots = harnessRoots();
    makeRoleDir(join(roots.opencode!, "zebra"));
    makeRoleDir(join(roots.opencode!, "alpha"));
    makeRoleDir(join(roots.pi!, "beta"));
    makeRoleDir(join(workspace, "rolebox", "gamma"));
    makeRoleDir(join(workspace, "rolebox", "aardvark"));

    // Non-role entries are ignored: no role.yaml, a plain file, an invalid
    // role ID, and a symlinked role directory.
    mkdirSync(join(roots.opencode!, "empty-dir"), { recursive: true });
    writeFileSync(join(roots.opencode!, "plain-file"), "notes\n", "utf-8");
    makeRoleDir(join(roots.opencode!, "bad--role"));
    const external = makeRoleDir(join(root, "external-role"));
    createDirSymlink(external, join(roots.opencode!, "linked-role"));

    expect(existsSync(join(root, "xdg-config", "rolebox"))).toBe(false);

    const discovered = discoverUnmanagedLocalRoles({ cwd: workspace });

    expect(
      discovered.map(({ role, location, locationKind, source, managed }) => ({
        role,
        location,
        locationKind,
        source,
        managed,
      })),
    ).toEqual([
      { role: "alpha", location: "opencode", locationKind: "harness", source: "local", managed: false },
      { role: "zebra", location: "opencode", locationKind: "harness", source: "local", managed: false },
      { role: "beta", location: "pi", locationKind: "harness", source: "local", managed: false },
      { role: "aardvark", location: "workspace", locationKind: "workspace", source: "local", managed: false },
      { role: "gamma", location: "workspace", locationKind: "workspace", source: "local", managed: false },
    ]);
    expect(discovered.map((entry) => entry.sourcePath)).toEqual([
      join(roots.opencode!, "alpha"),
      join(roots.opencode!, "zebra"),
      join(roots.pi!, "beta"),
      join(workspace, "rolebox", "aardvark"),
      join(workspace, "rolebox", "gamma"),
    ]);
    expect(findDiscoveredLocalRoles("beta", { cwd: workspace }).map((entry) => entry.sourcePath)).toEqual([
      join(roots.pi!, "beta"),
    ]);

    // Discovery is read-only: it neither creates nor rewrites the lock/config dir.
    expect(existsSync(lockPath())).toBe(false);
    expect(existsSync(join(root, "xdg-config", "rolebox"))).toBe(false);
  });

  it("excludes registered local entries and leaves the lock untouched", () => {
    const roots = harnessRoots();
    const managed = makeRoleDir(join(roots.opencode!, "managed-role"));
    const other = makeRoleDir(join(roots.opencode!, "other-role"));
    writeLock([
      {
        role: "managed-role",
        source: "local",
        sourcePath: managed,
        installedAt: "2025-01-01T00:00:00Z",
      },
    ]);
    const before = readFileSync(lockPath(), "utf-8");

    const discovered = discoverUnmanagedLocalRoles({ cwd: workspace });

    expect(discovered.map((entry) => ({ role: entry.role, sourcePath: entry.sourcePath }))).toEqual([
      { role: "other-role", sourcePath: other },
    ]);
    expect(readFileSync(lockPath(), "utf-8")).toBe(before);
  });

  it("excludes sync --relink backup directories while still discovering other unmanaged roles", () => {
    const stamp = "2026-12-21T12-34-56-789Z";
    const roots = harnessRoots();
    makeRoleDir(join(roots.opencode!, `alpha.backup-${stamp}`));
    makeRoleDir(join(roots.opencode!, `alpha.backup-${stamp}-1`));
    const realAlpha = makeRoleDir(join(roots.opencode!, "alpha"));
    const lookalike = makeRoleDir(join(roots.opencode!, "beta.backup-notes"));
    makeRoleDir(join(roots.pi!, `beta.backup-${stamp}`));
    const realBeta = makeRoleDir(join(roots.pi!, "beta"));
    makeRoleDir(join(workspace, "rolebox", `gamma.backup-${stamp}`));
    makeRoleDir(join(workspace, "rolebox", `gamma.backup-${stamp}-12`));
    const realGamma = makeRoleDir(join(workspace, "rolebox", "gamma"));

    const discovered = discoverUnmanagedLocalRoles({ cwd: workspace });

    expect(
      discovered.map(({ role, location, sourcePath }) => ({ role, location, sourcePath })),
    ).toEqual([
      { role: "alpha", location: "opencode", sourcePath: realAlpha },
      { role: "beta.backup-notes", location: "opencode", sourcePath: lookalike },
      { role: "beta", location: "pi", sourcePath: realBeta },
      { role: "gamma", location: "workspace", sourcePath: realGamma },
    ]);
    expect(findDiscoveredLocalRoles("alpha", { cwd: workspace }).map((entry) => entry.sourcePath)).toEqual([
      realAlpha,
    ]);
  });

  it.skipIf(process.platform === "win32")(
    "skips role directories whose role.yaml escapes through a symlink",
    () => {
      const rootDir = harnessRoots().opencode!;
      const roleDir = join(rootDir, "escaped-role");
      mkdirSync(roleDir, { recursive: true });
      const outside = join(root, "outside-role.yaml");
      writeFileSync(outside, "name: outside\n", "utf-8");
      createFileSymlink(outside, join(roleDir, "role.yaml"));

      expect(discoverUnmanagedLocalRoles({ cwd: workspace })).toEqual([]);
    },
  );
});

describe("runtime role roots and active detection", () => {
  it("lists harness roots in canonical order followed by the workspace root", () => {
    const roots = harnessRoots();
    const listed = listRuntimeRoleRoots(workspace);
    expect(listed.map((entry) => ({ location: entry.location, locationKind: entry.locationKind, dir: entry.dir }))).toEqual([
      { location: "opencode", locationKind: "harness", dir: resolve(roots.opencode!) },
      { location: "pi", locationKind: "harness", dir: resolve(roots.pi!) },
      { location: "dsh", locationKind: "harness", dir: resolve(roots.dsh!) },
      { location: "codex", locationKind: "harness", dir: resolve(roots.codex!) },
      { location: "antigravity", locationKind: "harness", dir: resolve(roots.antigravity!) },
      { location: "workspace", locationKind: "workspace", dir: resolve(join(workspace, "rolebox")) },
    ]);
    expect(isHarnessRoleboxRoot(roots.opencode!)).toBe(true);
    expect(isHarnessRoleboxRoot(roots.pi!)).toBe(true);
    expect(isHarnessRoleboxRoot(join(workspace, "rolebox"))).toBe(false);
  });

  it("recognizes harness and workspace active parents and rejects inactive trees", () => {
    const roots = harnessRoots();
    mkdirSync(roots.opencode!, { recursive: true });
    const harnessRole = join(roots.opencode!, "harness-role");
    mkdirSync(harnessRole, { recursive: true });
    expect(findActiveRoleboxParent(harnessRole, workspace)).toEqual({
      location: "opencode",
      locationKind: "harness",
      dir: resolve(roots.opencode!),
    });

    const workspaceRolebox = join(workspace, "rolebox");
    const workspaceRole = join(workspaceRolebox, "workspace-role");
    mkdirSync(workspaceRole, { recursive: true });
    expect(findActiveRoleboxParent(workspaceRole, workspace)).toEqual({
      location: "workspace",
      locationKind: "workspace",
      dir: resolve(workspaceRolebox),
    });

    const inactiveParent = join(workspace, "roles");
    const inactiveRole = join(inactiveParent, "inactive-role");
    mkdirSync(inactiveRole, { recursive: true });
    expect(findActiveRoleboxParent(inactiveRole, workspace)).toBeUndefined();
  });

  it("canonicalizes parent symlinks but treats a final symlink path as distinct", () => {
    const realParent = join(root, "real-parent");
    makeRoleDir(join(realParent, "my-role"));
    const aliasParent = join(root, "alias-parent");
    createDirSymlink(realParent, aliasParent);

    expect(
      pathsReferToSameLocation(join(realParent, "my-role"), join(aliasParent, "my-role")),
    ).toBe(true);
    expect(rolePathsEqual(join(realParent, "my-role"), join(aliasParent, "my-role"))).toBe(true);

    // A deployed symlink at the target path points at the authored directory;
    // it is a link to be synced, not the authored directory itself.
    const sourceParent = join(root, "source-parent");
    const sourceRole = makeRoleDir(join(sourceParent, "role"));
    const targetParent = join(root, "target-parent");
    mkdirSync(targetParent, { recursive: true });
    const linkedTarget = join(targetParent, "role");
    createDirSymlink(sourceRole, linkedTarget);

    expect(pathsReferToSameLocation(sourceRole, linkedTarget)).toBe(true);
    expect(rolePathsEqual(sourceRole, linkedTarget)).toBe(false);
  });
});
