import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { bootRoleboxMcp, resolveMcpPackageVersion } from "../../../src/entries/shared/mcp-entry.ts";
import { createSubLogger } from "../../../src/logger.ts";

let workspace: string;
let root: string;
const originalEnv = {
  CODEX_HOME: process.env.CODEX_HOME,
  ROLEBOX_DATA_DIR: process.env.ROLEBOX_DATA_DIR,
  ROLEBOX_CONFIG_DIR: process.env.ROLEBOX_CONFIG_DIR,
};

function roleYaml(name: string, description: string): string {
  return `name: ${name}\ndescription: ${description}\nprompt: You are ${name}.\n`;
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "rolebox-mcp-entry-"));
  workspace = join(root, "workspace");
  mkdirSync(join(workspace, "rolebox", "reviewer"), { recursive: true });
  mkdirSync(join(workspace, "rolebox", "builder"), { recursive: true });
  writeFileSync(join(workspace, "rolebox", "reviewer", "role.yaml"), roleYaml("Reviewer", "Reviews."));
  writeFileSync(join(workspace, "rolebox", "builder", "role.yaml"), roleYaml("Builder", "Builds."));
  mkdirSync(join(workspace, ".rolebox"), { recursive: true });
  writeFileSync(
    join(workspace, ".rolebox", "config.json"),
    JSON.stringify({ defaultRole: "reviewer" }),
  );
  process.env.CODEX_HOME = join(root, "codex-home");
  process.env.ROLEBOX_DATA_DIR = join(root, "data");
  process.env.ROLEBOX_CONFIG_DIR = join(root, "config");
  mkdirSync(process.env.CODEX_HOME, { recursive: true });
  mkdirSync(process.env.ROLEBOX_CONFIG_DIR, { recursive: true });
});

afterEach(() => {
  for (const [key, value] of Object.entries(originalEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(root, { recursive: true, force: true });
});

describe("shared MCP entry bootstrap", () => {
  it("applies project defaultRole before native sync for the Codex platform too", async () => {
    let syncedRoles: Array<{ id: string; mode: string | undefined }> = [];
    let warningsSeen = false;
    const boot = await bootRoleboxMcp({
      workingDir: workspace,
      platformId: "codex",
      computerUse: false,
      browseUse: false,
      log: createSubLogger("mcp-entry-test"),
      syncNativeAgents: input => {
        warningsSeen = input.projectDir;
        syncedRoles = input.resolvedRoles.map(role => ({
          id: role.id,
          mode: role.config.mode === undefined ? undefined : String(role.config.mode),
        }));
        return { warnings: ["native sync warning is logged, not fatal"] };
      },
    });
    expect(boot.discovered).toBe(2);
    expect(boot.resolved).toBe(2);
    const modes = Object.fromEntries(boot.resolvedRoles.map(role => [role.id, role.config.mode]));
    expect(modes).toEqual({ reviewer: "primary", builder: "all" });
    expect(syncedRoles).toEqual(expect.arrayContaining([
      { id: "reviewer", mode: "primary" },
      { id: "builder", mode: "all" },
    ]));
    expect(warningsSeen).toBe(true);
    expect(boot.computerUseGate.enabled).toBe(false);
    expect(boot.browseUseGate.enabled).toBe(false);
    expect(boot.directories.configDir).toBe(join(root, "codex-home"));
  });

  it("reports the package version and composes platform instructions", async () => {
    const packageVersion = (JSON.parse(readFileSync(join(import.meta.dirname, "../../../package.json"), "utf-8")) as { version: string }).version;
    expect(resolveMcpPackageVersion()).toBe(packageVersion);
    const { buildMcpToolInstructions } = await import("../../../src/entries/shared/mcp-entry.ts");
    const instructions = buildMcpToolInstructions({ computer_status: {}, browse_status: {} }, ["## Platform section"]);
    expect(instructions).toContain("## Platform section");
    expect(instructions).toContain("computer");
    expect(instructions).toContain("browse");
    expect(buildMcpToolInstructions({}, [])).toBe("");
  });

  it("keeps both MCP entries on the shared bootstrap", () => {
    const codex = readFileSync(join(import.meta.dirname, "../../../src/entries/codex.ts"), "utf-8");
    const antigravity = readFileSync(join(import.meta.dirname, "../../../src/entries/antigravity.ts"), "utf-8");
    for (const source of [codex, antigravity]) {
      expect(source).toContain("bootRoleboxMcp");
      expect(source).toContain("serveMcpStdio");
      expect(source).toContain("runDirectEntry");
      expect(source).not.toContain("function isDirectEntryPoint");
      expect(source).not.toContain("syncSkillSymlinks(");
    }
  });
});
