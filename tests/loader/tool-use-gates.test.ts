import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  buildAgentConfig,
  clearAgentConfigCache,
  getAgentConfigWorkspace,
  setAgentConfigWorkspace,
} from "../../src/prompt/agent-config.ts";
import { resolveComputerUseGate } from "../../src/loader/computer-use-gate.ts";
import { resolveBrowseUseGate } from "../../src/loader/browse-use-gate.ts";
import type { ResolvedRole } from "../../src/types.ts";

const detectPlaywright = vi.hoisted(() => vi.fn(() => ({
  available: true,
  resolvedPath: "/tmp/fake-playwright-entry",
})));
vi.mock("../../src/browse/availability.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/browse/availability.ts")>();
  return { ...actual, detectPlaywright };
});

const originalConfigDir = process.env.ROLEBOX_CONFIG_DIR;
let root: string;
let workspace: string;

function role(): ResolvedRole {
  return {
    id: "tester",
    config: { name: "tester", description: "", prompt: "", tools: { "computer_*": false, "browse_*": false } },
    prompt: "", skills: [], functions: [], references: [], subagents: [],
  };
}

function writeProjectConfig(content: Record<string, unknown>): void {
  mkdirSync(join(workspace, ".rolebox"), { recursive: true });
  writeFileSync(join(workspace, ".rolebox", "config.json"), JSON.stringify(content, null, 2));
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "rolebox-tool-use-gates-"));
  workspace = join(root, "workspace");
  mkdirSync(workspace);
  process.env.ROLEBOX_CONFIG_DIR = join(root, "config");
  detectPlaywright.mockClear();
  clearAgentConfigCache();
  setAgentConfigWorkspace(undefined);
});

afterEach(() => {
  setAgentConfigWorkspace(undefined);
  clearAgentConfigCache();
  if (originalConfigDir === undefined) delete process.env.ROLEBOX_CONFIG_DIR;
  else process.env.ROLEBOX_CONFIG_DIR = originalConfigDir;
  rmSync(root, { recursive: true, force: true });
});

describe("shared feature-gate resolution cache", () => {
  it("reuses one parsed document but observes file changes", () => {
    const projectConfigPath = join(workspace, "project.json");
    writeFileSync(projectConfigPath, JSON.stringify({ computerUse: false }));
    const gateSources = {
      globalConfigPath: join(root, "missing.yaml"),
      projectConfigPath,
    };
    expect(resolveComputerUseGate(gateSources).enabled).toBe(false);
    writeFileSync(projectConfigPath, JSON.stringify({ computerUse: true, note: "changed size" }, null, 2));
    expect(resolveComputerUseGate(gateSources).enabled).toBe(true);
  });

  it("reuses the optional-driver probe until the explicit cache reset", () => {
    const sources = {
      globalConfigPath: join(root, "missing.yaml"),
      projectConfigPath: join(root, "missing.json"),
    };
    const first = resolveBrowseUseGate(sources);
    const second = resolveBrowseUseGate(sources);
    expect(first.enabled).toBe(true);
    expect(second.driver).toEqual(first.driver);
    expect(detectPlaywright).toHaveBeenCalledTimes(1);
    clearAgentConfigCache();
    resolveBrowseUseGate(sources);
    expect(detectPlaywright).toHaveBeenCalledTimes(2);
  });

  it("does not leak workspace hints between builds and supports explicit reset", () => {
    writeProjectConfig({ computerUse: false, browseUse: false });
    setAgentConfigWorkspace(workspace);
    expect(getAgentConfigWorkspace()).toBe(workspace);
    expect(buildAgentConfig(role()).tools?.computer_screenshot).toBeUndefined();
    expect(buildAgentConfig(role()).tools?.browse_open).toBeUndefined();

    setAgentConfigWorkspace(undefined);
    clearAgentConfigCache();
    expect(getAgentConfigWorkspace()).toBeUndefined();
    expect(buildAgentConfig(role(), { workspaceDir: workspace, computerUse: true, browseUse: true })
      .tools?.computer_screenshot).toBe(false);
  });

  it("invalidates Browser/desktop gate config on rewrite without manual cache clearing", () => {
    writeProjectConfig({ computerUse: false, browseUse: false });
    setAgentConfigWorkspace(workspace);
    expect(buildAgentConfig(role()).tools?.computer_screenshot).toBeUndefined();
    writeProjectConfig({ computerUse: true, browseUse: true, changed: true });
    const tools = buildAgentConfig(role()).tools!;
    expect(tools.computer_screenshot).toBe(false);
    expect(tools.browse_open).toBe(false);
    expect(buildAgentConfig(role(), { browseUse: false }).tools?.browse_open).toBeUndefined();
  });
});
