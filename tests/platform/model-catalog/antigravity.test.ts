import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { readAntigravityCatalog } from "../../../src/platform/model-catalog/antigravity.ts";
import { scanModelsForTarget } from "../../../src/platform/model-catalog/index.ts";

let configDir: string;

beforeEach(() => {
  configDir = mkdtempSync(join(tmpdir(), "rolebox-agy-catalog-"));
});

afterEach(() => {
  rmSync(configDir, { recursive: true, force: true });
});

describe("readAntigravityCatalog", () => {
  it("returns built-in Antigravity tier aliases when models.json is absent", () => {
    const models = readAntigravityCatalog({ configDir });
    expect(models.map((m) => m.id)).toEqual(["flash", "flash_lite", "pro"]);
    expect(models.every((m) => m.provider === "antigravity")).toBe(true);
  });

  it("merges custom provider entries from optional models.json", () => {
    writeFileSync(
      join(configDir, "models.json"),
      JSON.stringify({
        providers: {
          "example-provider": {
            models: [
              { id: "model-a", name: "Model A" },
              "model-b",
            ],
          },
        },
      }),
      "utf-8",
    );

    const models = readAntigravityCatalog({ configDir });
    expect(models.map((m) => m.id)).toEqual([
      "example-provider/model-a",
      "example-provider/model-b",
      "flash",
      "flash_lite",
      "pro",
    ]);
  });

  it("degrades to built-in tiers when models.json is malformed", () => {
    writeFileSync(join(configDir, "models.json"), "{ invalid json", "utf-8");

    const models = readAntigravityCatalog({ configDir });
    expect(models.map((m) => m.id)).toEqual(["flash", "flash_lite", "pro"]);
  });

  it("integrates with scanModelsForTarget('antigravity')", () => {
    const models = scanModelsForTarget("antigravity", {
      configDirs: { antigravity: configDir },
    });
    expect(models.map((m) => m.id)).toEqual(["flash", "flash_lite", "pro"]);
  });
});
