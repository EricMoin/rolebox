import { afterEach, describe, expect, it, vi } from "vitest";

const fsFailure = vi.hoisted(() => ({ rename: undefined as unknown, unlink: undefined as unknown }));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    renameSync: (...args: Parameters<typeof actual.renameSync>) => {
      if (fsFailure.rename !== undefined) throw fsFailure.rename;
      return actual.renameSync(...args);
    },
    unlinkSync: (...args: Parameters<typeof actual.unlinkSync>) => {
      if (fsFailure.unlink !== undefined) throw fsFailure.unlink;
      return actual.unlinkSync(...args);
    },
  };
});
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  ensureSkillsLink,
  linkPointsAt,
  readAgentManifest,
  readPackageVersion,
  resolvePackageRoot,
  sameManagedFile,
  sha256Digest,
  writeFileAtomic,
  writeJsonFile,
} from "../../../../src/platform/adapters/shared/installation-files.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function tmp(): string {
  const dir = mkdtempSync(join(tmpdir(), "rolebox-install-files-"));
  dirs.push(dir);
  return dir;
}

describe("shared installation file helpers (M-11)", () => {
  it("writes JSON/atomic files and verifies managed digest match", () => {
    const dir = tmp();
    const jsonPath = join(dir, "a.json");
    writeJsonFile(jsonPath, { a: 1 });
    expect(readFileSync(jsonPath, "utf-8")).toBe('{\n  "a": 1\n}\n');

    const target = join(dir, "agent.md");
    writeFileAtomic(target, "content");
    expect(readFileSync(target, "utf-8")).toBe("content");
    expect(readdirSync(dir).filter((name) => name.endsWith(".tmp"))).toEqual([]);
    expect(sameManagedFile(target, { name: "agent.md", sha256: sha256Digest("content") })).toBe(true);
    writeFileSync(target, "edited", "utf-8");
    expect(sameManagedFile(target, { name: "agent.md", sha256: sha256Digest("content") })).toBe(false);
  });

  it("never replaces a real skills directory with a symlink and re-points a stale link", () => {
    const dir = tmp();
    const target = join(dir, "skills");
    const link = join(dir, "plugin-skills");
    mkdirSync(target);
    mkdirSync(link);
    writeFileSync(join(link, "custom"), "keep");
    expect(ensureSkillsLink(link, target)).toBe("preserved-non-symlink");
    expect(readFileSync(join(link, "custom"), "utf-8")).toBe("keep");

    const fileLink = join(dir, "plugin-skills-file");
    writeFileSync(fileLink, "custom file");
    expect(ensureSkillsLink(fileLink, target)).toBe("preserved-non-symlink");
    expect(readFileSync(fileLink, "utf-8")).toBe("custom file");

    const link2 = join(dir, "link2");
    expect(ensureSkillsLink(link2, target)).toBe("linked");
    expect(linkPointsAt(link2, target)).toBe(true);
    const inode = lstatSync(link2).ino;
    expect(ensureSkillsLink(link2, target)).toBe("unchanged");
    expect(lstatSync(link2).ino).toBe(inode);
    const other = join(dir, "other-skills");
    mkdirSync(other);
    expect(ensureSkillsLink(link2, other)).toBe("linked");
    expect(linkPointsAt(link2, other)).toBe(true);
  });

  it.skipIf(process.platform === "win32")("resolves relative symlink targets from the link directory", () => {
    const dir = tmp();
    const target = join(dir, "skills");
    const other = join(dir, "other-skills");
    mkdirSync(target);
    mkdirSync(other);
    const pluginDir = join(dir, "plugin");
    mkdirSync(pluginDir);

    const relativeLink = join(pluginDir, "relative-skills");
    symlinkSync("../skills", relativeLink);
    expect(linkPointsAt(relativeLink, target)).toBe(true);
    expect(linkPointsAt(relativeLink, other)).toBe(false);
    const inode = lstatSync(relativeLink).ino;
    expect(ensureSkillsLink(relativeLink, target)).toBe("unchanged");
    expect(lstatSync(relativeLink).ino).toBe(inode);

    const staleLink = join(pluginDir, "stale-skills");
    symlinkSync("../other-skills", staleLink);
    expect(linkPointsAt(staleLink, target)).toBe(false);
    expect(ensureSkillsLink(staleLink, target)).toBe("linked");
    expect(linkPointsAt(staleLink, target)).toBe(true);
  });

  it("validates manifests with host-specific filename patterns and resolves package roots", () => {
    const dir = tmp();
    const manifest = join(dir, "rolebox-agents.json");
    writeJsonFile(manifest, { version: 1, files: [{ name: "rolebox--a.md", sha256: "a".repeat(64) }] });
    expect(readAgentManifest(manifest, { hostLabel: "Antigravity", fileNamePattern: /^rolebox--[a-z0-9_-]+\.md$/ })).toHaveLength(1);
    expect(() => readAgentManifest(manifest, { hostLabel: "Codex", fileNamePattern: /^rolebox--[a-z0-9_-]+\.toml$/ }))
      .toThrow("Invalid Codex rolebox agent manifest entry");

    writeJsonFile(join(dir, "package.json"), { name: "pkg" });
    const moduleUrl = new URL("./sub/module.ts", `file://${dir}/`).href;
    mkdirSync(join(dir, "sub"), { recursive: true });
    expect(resolvePackageRoot(moduleUrl)).toBe(dir);
  });

  it("validates the package version and names the manifest on failure", () => {
    const dir = tmp();
    const packagePath = join(dir, "package.json");
    writeJsonFile(packagePath, { version: "1.2.3" });
    expect(readPackageVersion(dir)).toBe("1.2.3");

    for (const manifest of [{ version: 3 }, { version: "" }, { name: "pkg" }, ["1.2.3"]]) {
      writeJsonFile(packagePath, manifest);
      expect(() => readPackageVersion(dir)).toThrow(`Invalid package version in ${packagePath}`);
    }
    writeFileSync(packagePath, "{broken", "utf-8");
    expect(() => readPackageVersion(dir)).toThrow(`Could not read the rolebox package manifest at ${packagePath}`);
  });

  it("leaves no temporary file when atomic replacement fails", () => {
    const dir = tmp();
    const target = join(dir, "occupied");
    mkdirSync(target);
    expect(() => writeFileAtomic(target, "content")).toThrow();
    expect(readdirSync(dir)).toEqual(["occupied"]);
  });

  it("preserves the original failure when temp cleanup also fails", () => {
    const dir = tmp();
    const target = join(dir, "agent.md");
    const primary = new Error("rename failed");
    fsFailure.rename = primary;
    fsFailure.unlink = Object.assign(new Error("cleanup failed"), { code: "EACCES" });
    try {
      let caught: unknown;
      try {
        writeFileAtomic(target, "content");
      } catch (error) {
        caught = error;
      }
      expect(caught).toBe(primary);
      expect(readdirSync(dir).some(name => name.endsWith(".tmp"))).toBe(true);
    } finally {
      fsFailure.rename = undefined;
      fsFailure.unlink = undefined;
    }
  });
});
