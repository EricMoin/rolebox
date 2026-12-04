import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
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

let agyConfigDir: string;
let xdgConfig: string;
let xdgData: string;

const ORIGINAL_ENV = {
  ANTIGRAVITY_CONFIG_DIR: process.env.ANTIGRAVITY_CONFIG_DIR,
  XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
  XDG_DATA_HOME: process.env.XDG_DATA_HOME,
  ROLEBOX_CONFIG_DIR: process.env.ROLEBOX_CONFIG_DIR,
  ROLEBOX_DATA_DIR: process.env.ROLEBOX_DATA_DIR,
};

function restoreEnv(key: string, value: string | undefined): void {
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

beforeEach(() => {
  agyConfigDir = mkdtempSync(join(tmpdir(), "rolebox-agy-sync-home-"));
  xdgConfig = mkdtempSync(join(tmpdir(), "rolebox-agy-sync-xdg-cfg-"));
  xdgData = mkdtempSync(join(tmpdir(), "rolebox-agy-sync-xdg-data-"));

  process.env.ANTIGRAVITY_CONFIG_DIR = agyConfigDir;
  process.env.XDG_CONFIG_HOME = xdgConfig;
  process.env.XDG_DATA_HOME = xdgData;
  delete process.env.ROLEBOX_CONFIG_DIR;
  delete process.env.ROLEBOX_DATA_DIR;
});

afterEach(() => {
  for (const [key, value] of Object.entries(ORIGINAL_ENV)) restoreEnv(key, value);
  rmSync(agyConfigDir, { recursive: true, force: true });
  rmSync(xdgConfig, { recursive: true, force: true });
  rmSync(xdgData, { recursive: true, force: true });
});

describe("rolebox sync antigravity", () => {
  it("writes the plugin bundle, syncs built-in skill, and exports public native agents without touching private children", async () => {
    const roleDir = join(agyConfigDir, "rolebox", "reviewer");
    const childDir = join(roleDir, "subagents", "researcher");
    mkdirSync(childDir, { recursive: true });
    writeFileSync(
      join(roleDir, "role.yaml"),
      "name: Reviewer\ndescription: Reviews changes.\nprompt: Review with evidence.\nmodel: pro\n",
      "utf-8",
    );
    writeFileSync(
      join(childDir, "role.yaml"),
      "name: Researcher\ndescription: Private child.\nprompt: Research privately.\n",
      "utf-8",
    );

    const logs: string[] = [];
    const logSpy = vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(" "));
    });
    const warnSpy = vi.spyOn(console, "warn").mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(" "));
    });

    try {
      const { sync } = await import("../../src/cli/commands/sync.ts");
      await sync("antigravity");
    } finally {
      logSpy.mockRestore();
      warnSpy.mockRestore();
    }

    const output = logs.join("\n");
    expect(output).toContain("Synced 0 roles to antigravity");
    expect(output).toContain("Antigravity plugin: wrote bundle at");
    expect(output).toContain("1 public roles, 1 private children");

    const pluginDir = join(agyConfigDir, "plugins", "rolebox");
    expect(existsSync(join(pluginDir, "plugin.json"))).toBe(true);
    expect(existsSync(join(pluginDir, "mcp_config.json"))).toBe(true);
    expect(existsSync(join(pluginDir, "hooks.json"))).toBe(true);
    expect(existsSync(join(pluginDir, "rules", "AGENTS.md"))).toBe(true);
    expect(lstatSync(join(pluginDir, "skills")).isSymbolicLink()).toBe(true);
    expect(resolve(readlinkSync(join(pluginDir, "skills")))).toBe(
      resolve(join(agyConfigDir, "skills")),
    );

    // Public role exported; private child excluded from native agents directory.
    const nativeAgent = join(pluginDir, "agents", "rolebox--reviewer.md");
    expect(existsSync(nativeAgent)).toBe(true);
    expect(readFileSync(nativeAgent, "utf-8")).toContain("Review with evidence.");
    expect(existsSync(join(pluginDir, "agents", "rolebox--reviewer--researcher.md"))).toBe(false);

    // Built-in rolebox-config skill symlinked into global skills dir.
    expect(existsSync(join(agyConfigDir, "skills", "rolebox-config", "SKILL.md"))).toBe(true);

    // Never edits config.json.
    expect(existsSync(join(agyConfigDir, "config.json"))).toBe(false);
  });

  it("does not emit false placeholder warnings for locked roles using Antigravity tier models", async () => {
    // Seed a locked role in the shared data dir using bare `pro` and prefixed `antigravity/flash`.
    const roleSource = join(xdgData, "rolebox", "roles", "oh-my-role", "reviewer@1.0.0");
    const childSource = join(roleSource, "subagents", "researcher");
    mkdirSync(childSource, { recursive: true });
    writeFileSync(
      join(roleSource, "role.yaml"),
      "name: Reviewer\ndescription: Reviews changes.\nprompt: Review with evidence.\nmodel: pro\n",
      "utf-8",
    );
    writeFileSync(
      join(childSource, "role.yaml"),
      "name: Researcher\ndescription: Private child.\nprompt: Research privately.\nmodel: antigravity/flash\n",
      "utf-8",
    );

    const roleboxCfgDir = join(xdgConfig, "rolebox");
    mkdirSync(roleboxCfgDir, { recursive: true });
    writeFileSync(
      join(roleboxCfgDir, "rolebox.lock"),
      JSON.stringify({
        version: 1,
        roles: [
          {
            role: "reviewer",
            registry: "oh-my-role",
            version: "1.0.0",
            installedAt: "2026-12-01T00:00:00Z",
            integrity: "sha256:test",
          },
        ],
      }),
      "utf-8",
    );

    const logs: string[] = [];
    const logSpy = vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(" "));
    });
    const warnSpy = vi.spyOn(console, "warn").mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(" "));
    });

    try {
      const { sync } = await import("../../src/cli/commands/sync.ts");
      await sync("antigravity");
    } finally {
      logSpy.mockRestore();
      warnSpy.mockRestore();
    }

    const output = logs.join("\n");
    expect(output).toContain("Synced 1 roles to antigravity");
    expect(output).not.toContain("Roles with unconfigured models detected");
  });
});
