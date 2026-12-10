import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  roleboxConfigDir,
  roleboxConfigPath,
  roleboxDataDir,
} from "../../src/platform/paths.ts";
import { getConfigDir, getDataDir } from "../../src/cli/paths.ts";
import { getConfigPath } from "../../src/cli/config.ts";

const saved = {
  config: process.env.ROLEBOX_CONFIG_DIR,
  data: process.env.ROLEBOX_DATA_DIR,
};

afterEach(() => {
  for (const [key, value] of [["ROLEBOX_CONFIG_DIR", saved.config], ["ROLEBOX_DATA_DIR", saved.data]] as const) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

describe("shared platform config/data paths", () => {
  it("is the single implementation used by the CLI and computer delivery", () => {
    const root = mkdtempSync(join(tmpdir(), "rolebox-shared-paths-"));
    try {
      process.env.ROLEBOX_CONFIG_DIR = join(root, "config");
      process.env.ROLEBOX_DATA_DIR = join(root, "data");
      expect(getConfigDir()).toBe(roleboxConfigDir());
      expect(getDataDir()).toBe(roleboxDataDir());
      expect(getConfigPath).toBe(roleboxConfigPath);
      expect(roleboxConfigPath()).toBe(join(root, "config", "config.yaml"));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
