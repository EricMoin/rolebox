import { describe, it, expect, afterEach } from "vitest";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  isRoleboxSyncBackupName,
  linkTargetIsWithin,
  removeStaleRoleLinks,
  syncBackupBaseName,
} from "../../src/sync/role-links.ts";
import { createDirSymlink } from "../helpers/symlink.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tmpDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "role-links-"));
  dirs.push(dir);
  return dir;
}

describe("sync backup names", () => {
  it("generates a timestamped backup base name recognized as a rolebox backup", () => {
    const name = syncBackupBaseName("my-role", new Date("2026-12-21T12:34:56.789Z"));

    expect(name).toBe("my-role.backup-2026-12-21T12-34-56-789Z");
    expect(isRoleboxSyncBackupName(name)).toBe(true);
    expect(isRoleboxSyncBackupName(`${name}-1`)).toBe(true);
    expect(isRoleboxSyncBackupName(`${name}-12`)).toBe(true);
  });

  it("matches only exact timestamp-shaped backups and rejects other directory names", () => {
    const matching = [
      "role.backup-2026-12-21T12-34-56-789Z",
      "role-with-dots.v2.backup-2026-12-21T12-34-56-789Z-3",
    ];
    for (const name of matching) expect(isRoleboxSyncBackupName(name), name).toBe(true);

    const nonMatching = [
      "role",
      "role.backup",
      "role.backup-notes",
      "role.backup-2026-12-21",
      "role.backup-2026-12-21T12-34-56Z",
      "role.backup-2026-12-21T12-34-56-789",
      "role.backup-2026-12-21T12-34-56-789Z-",
      "role.backup-2026-12-21T12-34-56-789Z-x",
      "role.backup-2026-12-21T12-34-56-789Z-1-extra",
      "role-backup-2026-12-21T12-34-56-789Z",
      "backup-2026-12-21T12-34-56-789Z",
    ];
    for (const name of nonMatching) expect(isRoleboxSyncBackupName(name), name).toBe(false);
  });
});

describe("linkTargetIsWithin", () => {
  it("recognizes the root and descendants but not a sibling with the same prefix", () => {
    const root = tmpDir();
    const rolesDir = join(root, "roles");
    const siblingDir = join(root, "roles-other");
    mkdirSync(rolesDir, { recursive: true });
    mkdirSync(siblingDir, { recursive: true });

    const rootLink = join(root, "link-root");
    const childLink = join(root, "link-child");
    const siblingLink = join(root, "link-sibling");
    createDirSymlink(rolesDir, rootLink);
    createDirSymlink(join(rolesDir, "hub", "role@1.0.0"), childLink);
    createDirSymlink(join(siblingDir, "role@1.0.0"), siblingLink);

    expect(linkTargetIsWithin(rootLink, rolesDir)).toBe(true);
    expect(linkTargetIsWithin(childLink, rolesDir)).toBe(true);
    expect(linkTargetIsWithin(siblingLink, rolesDir)).toBe(false);
  });
});

describe("removeStaleRoleLinks", () => {
  it("removes only dangling links owned by the rolebox roles directory", () => {
    const root = tmpDir();
    const targetDir = join(root, "target");
    const rolesDir = join(root, "data", "roles");
    const siblingRoles = join(root, "data", "roles-other");
    mkdirSync(targetDir, { recursive: true });
    mkdirSync(join(rolesDir, "hub", "active@1.0.0"), { recursive: true });
    mkdirSync(siblingRoles, { recursive: true });
    const activeRole = join(rolesDir, "hub", "active@1.0.0");
    writeFileSync(join(activeRole, "role.yaml"), "name: active\n", "utf-8");

    const validRoleLink = join(targetDir, "active-role");
    createDirSymlink(activeRole, validRoleLink);
    const danglingOwned = join(targetDir, "stale-rolebox-link");
    createDirSymlink(join(rolesDir, "hub", "gone@1.0.0"), danglingOwned);
    const danglingSibling = join(targetDir, "stale-sibling-link");
    createDirSymlink(join(siblingRoles, "hub", "gone@1.0.0"), danglingSibling);
    const danglingUnrelated = join(targetDir, "unrelated-link");
    createDirSymlink(join(root, "elsewhere", "gone"), danglingUnrelated);
    const regularFile = join(targetDir, "notes.txt");
    writeFileSync(regularFile, "keep\n", "utf-8");
    const regularDir = join(targetDir, "manual");
    mkdirSync(regularDir, { recursive: true });

    expect(removeStaleRoleLinks(targetDir, rolesDir)).toBe(1);

    expect(existsSync(danglingOwned)).toBe(false);
    expect(lstatSync(danglingSibling).isSymbolicLink()).toBe(true);
    expect(lstatSync(danglingUnrelated).isSymbolicLink()).toBe(true);
    expect(lstatSync(validRoleLink).isSymbolicLink()).toBe(true);
    expect(existsSync(join(validRoleLink, "role.yaml"))).toBe(true);
    expect(existsSync(regularFile)).toBe(true);
    expect(existsSync(regularDir)).toBe(true);

    expect(removeStaleRoleLinks(targetDir, rolesDir)).toBe(0);
  });

  it("returns zero for a missing target directory without creating it", () => {
    const root = tmpDir();
    const targetDir = join(root, "missing-target");
    const rolesDir = join(root, "data", "roles");

    expect(removeStaleRoleLinks(targetDir, rolesDir)).toBe(0);
    expect(existsSync(targetDir)).toBe(false);
  });
});
