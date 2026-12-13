import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import {
  writeAntigravityPluginBundle,
  removeAntigravityPluginBundle,
  quoteHookArg,
  formatHookCommand,
  antigravitySkillsLinkWarning,
} from "../../../../../src/platform/adapters/antigravity/installation/plugin-bundle.ts";
import { ensureSkillsLink } from "../../../../../src/platform/adapters/shared/installation-files.ts";

const PACKAGE_ROOT = resolve(import.meta.dirname, "../../../../..");

let configDir: string;

beforeEach(() => {
  configDir = mkdtempSync(join(tmpdir(), "rolebox-agy-bundle-"));
});

afterEach(() => {
  rmSync(configDir, { recursive: true, force: true });
});

describe("Antigravity plugin bundle writer", () => {
  it("writes plugin.json, mcp_config.json, hooks.json, rules/AGENTS.md, and skills symlink", () => {
    const bundle = writeAntigravityPluginBundle({
      configDir,
      packageRoot: PACKAGE_ROOT,
      version: "2.5.0",
    });

    expect(bundle.pluginDir).toBe(join(configDir, "plugins", "rolebox"));

    // plugin.json uses only documented top-level fields.
    const manifest = JSON.parse(readFileSync(bundle.manifestPath, "utf-8")) as Record<string, unknown>;
    expect(manifest.name).toBe("rolebox");
    expect(manifest.displayName).toBe("Rolebox");
    expect(manifest.version).toBe("2.5.0");
    expect(typeof manifest.description).toBe("string");
    expect(manifest.homepage).toBe("https://github.com/EricMoin/rolebox");

    // mcp_config.json points at dist/entries/antigravity.js.
    const mcp = JSON.parse(readFileSync(bundle.mcpConfigPath, "utf-8")) as {
      mcpServers: { rolebox: { command: string; args: string[] } };
    };
    expect(mcp.mcpServers.rolebox.command).toBe("node");
    expect(mcp.mcpServers.rolebox.args).toEqual([
      join(PACKAGE_ROOT, "dist", "entries", "antigravity.js"),
    ]);

    // hooks.json registers all 5 lifecycle hooks in Antigravity's schema.
    const hooks = JSON.parse(readFileSync(bundle.hooksConfigPath, "utf-8")) as {
      rolebox: {
        SessionStart: Array<{ type: string; command: string }>;
        PreInvocation: Array<{ type: string; command: string }>;
        PreToolUse: Array<{ matcher: string; hooks: Array<{ type: string; command: string }> }>;
        PostToolUse: Array<{ matcher: string; hooks: Array<{ type: string; command: string }> }>;
        Stop: Array<{ type: string; command: string }>;
      };
    };
    expect(hooks.rolebox.SessionStart[0]?.type).toBe("command");
    expect(hooks.rolebox.SessionStart[0]?.command).toContain("hook-runner.js");
    expect(hooks.rolebox.PreInvocation[0]?.type).toBe("command");
    expect(hooks.rolebox.PreToolUse[0]?.matcher).toBe("*");
    expect(hooks.rolebox.PreToolUse[0]?.hooks[0]?.type).toBe("command");
    expect(hooks.rolebox.PostToolUse[0]?.matcher).toBe("*");
    expect(hooks.rolebox.Stop[0]?.type).toBe("command");

    // rules/AGENTS.md is plain Markdown (no YAML frontmatter) and well under 24 KB.
    const rules = readFileSync(bundle.rulesPath, "utf-8");
    expect(rules.startsWith("---")).toBe(false);
    expect(rules).toContain("# Rolebox for Antigravity");
    expect(Buffer.byteLength(rules, "utf-8")).toBeLessThan(24_000);

    // skills symlink -> <configDir>/skills.
    expect(lstatSync(bundle.skillsLinkPath).isSymbolicLink()).toBe(true);
    expect(resolve(readlinkSync(bundle.skillsLinkPath))).toBe(resolve(join(configDir, "skills")));

    // Never creates or touches config.json.
    expect(existsSync(join(configDir, "config.json"))).toBe(false);
  });

  it("is byte-identical across repeated runs and never destroys a real skills directory", () => {
    const opts = { configDir, packageRoot: PACKAGE_ROOT, version: "2.5.0" };
    const first = writeAntigravityPluginBundle(opts);
    const snapshot = {
      manifest: readFileSync(first.manifestPath, "utf-8"),
      mcp: readFileSync(first.mcpConfigPath, "utf-8"),
      hooks: readFileSync(first.hooksConfigPath, "utf-8"),
      rules: readFileSync(first.rulesPath, "utf-8"),
    };

    const second = writeAntigravityPluginBundle(opts);
    expect(readFileSync(second.manifestPath, "utf-8")).toBe(snapshot.manifest);
    expect(readFileSync(second.mcpConfigPath, "utf-8")).toBe(snapshot.mcp);
    expect(readFileSync(second.hooksConfigPath, "utf-8")).toBe(snapshot.hooks);
    expect(readFileSync(second.rulesPath, "utf-8")).toBe(snapshot.rules);

    // Replace symlink with a real directory and ensure re-sync preserves it.
    rmSync(second.skillsLinkPath);
    mkdirSync(second.skillsLinkPath, { recursive: true });
    writeFileSync(join(second.skillsLinkPath, "custom.txt"), "keep", "utf-8");

    writeAntigravityPluginBundle(opts);
    expect(lstatSync(second.skillsLinkPath).isSymbolicLink()).toBe(false);
    expect(readFileSync(join(second.skillsLinkPath, "custom.txt"), "utf-8")).toBe("keep");
    const preserved = ensureSkillsLink(second.skillsLinkPath, join(configDir, "skills"));
    expect(preserved).toBe("preserved-non-symlink");
    const warning = antigravitySkillsLinkWarning(second.skillsLinkPath, preserved);
    expect(warning).toContain(second.skillsLinkPath);
    expect(warning).toContain("rolebox sync antigravity");
    expect(antigravitySkillsLinkWarning(second.skillsLinkPath, "linked")).toBeUndefined();
  });

  it("removes the plugin bundle cleanly", () => {
    writeAntigravityPluginBundle({ configDir, packageRoot: PACKAGE_ROOT, version: "2.5.0" });
    expect(removeAntigravityPluginBundle(configDir)).toEqual({ removed: true });
    expect(removeAntigravityPluginBundle(configDir)).toEqual({ removed: false });
  });

  it("quotes hook arguments safely on POSIX and Windows", () => {
    expect(quoteHookArg("/simple/path/hook.js", "darwin")).toBe("/simple/path/hook.js");
    expect(quoteHookArg("/path with spaces/it's/hook.js", "darwin")).toBe(
      "'/path with spaces/it'\\''s/hook.js'",
    );
    expect(quoteHookArg("C:\\Program Files\\hook.js", "win32")).toBe(
      '"C:\\Program Files\\hook.js"',
    );
    expect(formatHookCommand("node", "/my dir/hook.js", "linux")).toBe("node '/my dir/hook.js'");
  });
});
