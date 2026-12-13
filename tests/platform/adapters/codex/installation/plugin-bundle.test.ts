import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { codexSkillsLinkWarning, registerCodexPlugin, unregisterCodexPlugin, writeCodexPluginBundle } from "../../../../../src/platform/adapters/codex/installation/plugin-bundle.ts";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function temporaryConfig(content?: string): { root: string; configPath: string; marketplaceDir: string } {
  const root = mkdtempSync(join(tmpdir(), "rolebox-codex-config-"));
  roots.push(root);
  const configPath = join(root, "config.toml");
  if (content !== undefined) writeFileSync(configPath, content, "utf-8");
  return { root, configPath, marketplaceDir: join(root, "marketplace") };
}

describe("Codex config.toml atomic replacement", () => {
  it("preserves the existing file mode and leaves no temporary files behind", () => {
    const { root, configPath, marketplaceDir } = temporaryConfig('model = "gpt-5"\n');
    if (process.platform !== "win32") chmodSync(configPath, 0o640);
    const expectedMode = process.platform === "win32" ? undefined : 0o640;

    expect(registerCodexPlugin(configPath, marketplaceDir)).toEqual({ changed: true });
    expect(readFileSync(configPath, "utf-8")).toContain('model = "gpt-5"');
    if (expectedMode !== undefined) expect(statSync(configPath).mode & 0o777).toBe(expectedMode);
    expect(readdirSync(root).sort()).toEqual(["config.toml"]);

    expect(unregisterCodexPlugin(configPath)).toEqual({ changed: true });
    expect(readFileSync(configPath, "utf-8")).toBe('model = "gpt-5"\n');
    if (expectedMode !== undefined) expect(statSync(configPath).mode & 0o777).toBe(expectedMode);
    expect(readdirSync(root).sort()).toEqual(["config.toml"]);
  });

  it.skipIf(process.platform === "win32")("creates a new config with owner-only permissions", () => {
    const { configPath, marketplaceDir } = temporaryConfig();
    expect(registerCodexPlugin(configPath, marketplaceDir).changed).toBe(true);
    expect(statSync(configPath).mode & 0o777).toBe(0o600);
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "keeps the original config bytes intact when the atomic write cannot create a temporary file",
    () => {
      const original = 'model = "gpt-5"\n# preserve me\n';
      const { root, configPath, marketplaceDir } = temporaryConfig(original);
      chmodSync(root, 0o500);
      try {
        expect(() => registerCodexPlugin(configPath, marketplaceDir)).toThrow();
        expect(readFileSync(configPath, "utf-8")).toBe(original);
        expect(readdirSync(root)).toEqual(["config.toml"]);
      } finally {
        chmodSync(root, 0o700);
      }
    },
  );

  it("leaves the original bytes untouched when the config has a stray marker", () => {
    const original = 'model = "gpt-5"\n# >>> rolebox (managed) — do not edit; `rolebox sync codex` rewrites this block >>>\n';
    const { root, configPath, marketplaceDir } = temporaryConfig(original);
    expect(() => registerCodexPlugin(configPath, marketplaceDir)).toThrow(/without a matching end marker/);
    expect(readFileSync(configPath, "utf-8")).toBe(original);
    expect(readdirSync(root)).toEqual(["config.toml"]);
  });
});

describe("Codex plugin bundle skills link visibility", () => {
  it("preserves a non-symlink skills entry and explains the preserved layout", () => {
    const codexHome = mkdtempSync(join(tmpdir(), "rolebox-codex-bundle-"));
    roots.push(codexHome);
    const skillsPath = join(codexHome, "rolebox-marketplace", "plugins", "rolebox", "skills");
    mkdirSync(skillsPath, { recursive: true });
    writeFileSync(join(skillsPath, "custom.txt"), "keep");

    const bundle = writeCodexPluginBundle({ codexHome, packageRoot: codexHome, version: "1.0.0" });
    expect(lstatSync(bundle.skillsLinkPath).isDirectory()).toBe(true);
    expect(lstatSync(bundle.skillsLinkPath).isSymbolicLink()).toBe(false);
    expect(readFileSync(join(bundle.skillsLinkPath, "custom.txt"), "utf-8")).toBe("keep");

    const warning = codexSkillsLinkWarning(bundle.skillsLinkPath, "preserved-non-symlink");
    expect(warning).toContain(bundle.skillsLinkPath);
    expect(warning).toContain("not see rolebox skills");
    expect(codexSkillsLinkWarning(bundle.skillsLinkPath, "linked")).toBeUndefined();
    expect(codexSkillsLinkWarning(bundle.skillsLinkPath, "unchanged")).toBeUndefined();
  });
});
