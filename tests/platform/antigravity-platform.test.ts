import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { homedir, tmpdir } from "node:os";
import { antigravityAppDataDirs, antigravityPlatformPaths } from "../../src/platform/paths.ts";
import {
  PLATFORM_REGISTRY,
  getPlatformDescriptor,
  resolvePlatformCapabilities,
} from "../../src/platform/registry.ts";
import { antigravityCapabilities } from "../../src/platform/capabilities.ts";

let agyConfigDir: string;
const ORIGINAL_AGY_DIR = process.env.ANTIGRAVITY_CONFIG_DIR;

function restoreEnv(key: string, value: string | undefined): void {
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

beforeEach(() => {
  agyConfigDir = mkdtempSync(join(tmpdir(), "rolebox-agy-config-"));
  process.env.ANTIGRAVITY_CONFIG_DIR = agyConfigDir;
});

afterEach(() => {
  restoreEnv("ANTIGRAVITY_CONFIG_DIR", ORIGINAL_AGY_DIR);
  rmSync(agyConfigDir, { recursive: true, force: true });
});

describe("antigravityPlatformPaths", () => {
  it("resolves every path under ANTIGRAVITY_CONFIG_DIR when set", () => {
    const paths = antigravityPlatformPaths();

    expect(paths.platformId).toBe("antigravity");
    expect(paths.configDir).toBe(agyConfigDir);
    expect(paths.agentsDir).toBe(join(agyConfigDir, "agents"));
    expect(paths.skillsDir).toBe(join(agyConfigDir, "skills"));
    expect(paths.extensionsDir).toBe(join(agyConfigDir, "plugins"));
    expect(paths.sessionsDir).toBeUndefined();
  });

  it("treats blank ANTIGRAVITY_CONFIG_DIR as unset and falls back to ~/.gemini/config", () => {
    const fallback = join(homedir(), ".gemini", "config");

    process.env.ANTIGRAVITY_CONFIG_DIR = "";
    expect(antigravityPlatformPaths().configDir).toBe(fallback);

    process.env.ANTIGRAVITY_CONFIG_DIR = "   ";
    expect(antigravityPlatformPaths().configDir).toBe(fallback);
  });

  it("falls back to ~/.gemini/config when ANTIGRAVITY_CONFIG_DIR is unset", () => {
    delete process.env.ANTIGRAVITY_CONFIG_DIR;
    const fallback = join(homedir(), ".gemini", "config");

    const paths = antigravityPlatformPaths();
    expect(paths.configDir).toBe(fallback);
    expect(paths.agentsDir).toBe(join(fallback, "agents"));
    expect(paths.skillsDir).toBe(join(fallback, "skills"));
    expect(paths.extensionsDir).toBe(join(fallback, "plugins"));
  });

  it("reads ANTIGRAVITY_CONFIG_DIR at call time", () => {
    const first = antigravityPlatformPaths().configDir;
    const second = mkdtempSync(join(tmpdir(), "rolebox-agy-config2-"));
    try {
      process.env.ANTIGRAVITY_CONFIG_DIR = second;
      expect(antigravityPlatformPaths().configDir).toBe(second);
      expect(antigravityPlatformPaths().configDir).not.toBe(first);
    } finally {
      rmSync(second, { recursive: true, force: true });
    }
  });
});

describe("antigravityAppDataDirs", () => {
  it("derives product roots from a custom ANTIGRAVITY_CONFIG_DIR's parent and trims it", () => {
    const root = join(agyConfigDir, "gemini-root");
    process.env.ANTIGRAVITY_CONFIG_DIR = `  ${join(root, "config")}  `;
    expect(antigravityAppDataDirs()).toEqual([
      join(root, "antigravity"),
      join(root, "antigravity-cli"),
      join(root, "antigravity-ide"),
    ]);
  });
});

describe("antigravity registry descriptor", () => {
  it("is registered in PLATFORM_REGISTRY with Antigravity label", () => {
    expect(PLATFORM_REGISTRY.map((p) => p.id)).toEqual([
      "opencode",
      "pi",
      "dsh",
      "codex",
      "antigravity",
    ]);

    const descriptor = getPlatformDescriptor("antigravity");
    expect(descriptor.id).toBe("antigravity");
    expect(descriptor.label).toBe("Antigravity");
    expect(descriptor.paths).toBe(antigravityPlatformPaths);
    expect(descriptor.paths().configDir).toBe(agyConfigDir);
  });

  it("reports not registered when neither plugin nor mcp_config exists", () => {
    const integration = getPlatformDescriptor("antigravity").detectIntegration();

    expect(integration?.mechanism).toBe("Plugin + MCP + Hooks");
    expect(integration?.registered).toBe(false);
    expect(integration?.detail).toBe("not found in antigravity config");
    expect(integration?.hint).toContain("rolebox sync antigravity");
  });

  it("detects an enabled rolebox plugin manifest", () => {
    const pluginDir = join(agyConfigDir, "plugins", "rolebox");
    mkdirSync(pluginDir, { recursive: true });
    writeFileSync(join(pluginDir, "plugin.json"), JSON.stringify({ name: "rolebox" }), "utf-8");

    const integration = getPlatformDescriptor("antigravity").detectIntegration();
    expect(integration?.mechanism).toBe("Plugin + MCP + Hooks");
    expect(integration?.registered).toBe(true);
    expect(integration?.detail).toBe("registered");
    expect(integration?.hint).toBeUndefined();
  });

  it("reports disabled when user config.json disables plugins.rolebox", () => {
    const pluginDir = join(agyConfigDir, "plugins", "rolebox");
    mkdirSync(pluginDir, { recursive: true });
    writeFileSync(join(pluginDir, "plugin.json"), JSON.stringify({ name: "rolebox" }), "utf-8");
    writeFileSync(
      join(agyConfigDir, "config.json"),
      JSON.stringify({ plugins: { rolebox: { enabled: false } } }),
      "utf-8",
    );

    const integration = getPlatformDescriptor("antigravity").detectIntegration();
    expect(integration?.registered).toBe(false);
    expect(integration?.detail).toBe("disabled in antigravity config");
    expect(integration?.hint).toContain("Customizations");
  });

  it("lets config.json enabled: true override plugin.json disabled: true", () => {
    const pluginDir = join(agyConfigDir, "plugins", "rolebox");
    mkdirSync(pluginDir, { recursive: true });
    writeFileSync(
      join(pluginDir, "plugin.json"),
      JSON.stringify({ name: "rolebox", disabled: true }),
      "utf-8",
    );
    writeFileSync(
      join(agyConfigDir, "config.json"),
      JSON.stringify({ plugins: { rolebox: { enabled: true } } }),
      "utf-8",
    );

    expect(getPlatformDescriptor("antigravity").detectIntegration()?.registered).toBe(true);
  });

  it("detects standalone mcp_config.json registration", () => {
    writeFileSync(
      join(agyConfigDir, "mcp_config.json"),
      JSON.stringify({ mcpServers: { rolebox: { command: "node", args: ["/tmp/antigravity.js"] } } }),
      "utf-8",
    );

    const integration = getPlatformDescriptor("antigravity").detectIntegration();
    expect(integration?.mechanism).toBe("MCP");
    expect(integration?.registered).toBe(true);
  });

  it("treats disabled standalone mcp_config.json server as disabled", () => {
    writeFileSync(
      join(agyConfigDir, "mcp_config.json"),
      JSON.stringify({ mcpServers: { rolebox: { command: "node", disabled: true } } }),
      "utf-8",
    );

    const integration = getPlatformDescriptor("antigravity").detectIntegration();
    expect(integration?.registered).toBe(false);
    expect(integration?.detail).toBe("disabled in antigravity config");
  });
});

describe("antigravityCapabilities", () => {
  it("declares honest Antigravity capabilities", () => {
    expect(antigravityCapabilities()).toEqual({
      platformId: "antigravity",
      hasBackgroundTasks: true,
      hasSessionFork: false,
      hasSessionCreate: true,
      hasSessionAbort: false,
      hasAgentFileSync: true,
      hasMultiStepTools: true,
      hasEventStream: false,
      hasSessionStatus: true,
      hasRoleSwitch: true,
    });
    expect(resolvePlatformCapabilities("antigravity")).toEqual(antigravityCapabilities());
  });
});
