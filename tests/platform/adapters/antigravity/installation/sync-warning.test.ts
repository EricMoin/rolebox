/**
 * Antigravity sync surfaces a preserved non-symlink plugin skills entry.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { syncAntigravityTarget } from "../../../../../src/platform/adapters/antigravity/installation/sync.ts";

const ENV_KEYS = [
  "ANTIGRAVITY_CONFIG_DIR",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "ROLEBOX_CONFIG_DIR",
  "ROLEBOX_DATA_DIR",
] as const;
const original = new Map<string, string | undefined>();
let root: string;

beforeEach(() => {
  for (const key of ENV_KEYS) original.set(key, process.env[key]);
  root = mkdtempSync(join(tmpdir(), "rolebox-agy-sync-warning-"));
  process.env.ANTIGRAVITY_CONFIG_DIR = join(root, "config");
  process.env.XDG_CONFIG_HOME = join(root, "xdg-config");
  process.env.XDG_DATA_HOME = join(root, "xdg-data");
  delete process.env.ROLEBOX_CONFIG_DIR;
  delete process.env.ROLEBOX_DATA_DIR;
});
afterEach(() => {
  for (const [key, value] of original) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  original.clear();
  rmSync(root, { recursive: true, force: true });
});

describe("Antigravity sync warning", () => {
  it("warns when the plugin skills link is preserved for a real directory", async () => {
    const configDir = process.env.ANTIGRAVITY_CONFIG_DIR!;
    const pluginSkills = join(configDir, "plugins", "rolebox", "skills");
    mkdirSync(pluginSkills, { recursive: true });
    writeFileSync(join(pluginSkills, "custom.txt"), "keep", "utf-8");
    const syncTarget = join(configDir, "rolebox");
    mkdirSync(syncTarget, { recursive: true });

    const reports: Array<{ line: string; level?: "info" | "warn" }> = [];
    await syncAntigravityTarget({
      syncTarget,
      report: (line, level) => reports.push({ line, ...(level === undefined ? {} : { level }) }),
    });

    const warning = reports.find((entry) =>
      entry.level === "warn" && entry.line.includes("non-symlink entry already exists"),
    );
    expect(warning?.line).toContain(pluginSkills);
    expect(warning?.line).toContain("rolebox sync antigravity");
    expect(readFileSync(join(pluginSkills, "custom.txt"), "utf-8")).toBe("keep");
    expect(existsSync(join(configDir, "plugins", "rolebox", "plugin.json"))).toBe(true);
  });
});
