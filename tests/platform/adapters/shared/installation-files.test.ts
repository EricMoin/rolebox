import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  ensureSkillsLink,
  linkPointsAt,
  readAgentManifest,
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
    ensureSkillsLink(link, target);
    expect(readFileSync(join(link, "custom"), "utf-8")).toBe("keep");

    const link2 = join(dir, "link2");
    ensureSkillsLink(link2, target);
    expect(linkPointsAt(link2, target)).toBe(true);
    const other = join(dir, "other-skills");
    mkdirSync(other);
    ensureSkillsLink(link2, other);
    expect(linkPointsAt(link2, other)).toBe(true);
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
});
