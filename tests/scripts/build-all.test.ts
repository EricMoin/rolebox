/**
 * Build wiring contract: the legacy entry aliases (`dist/pi-extension.js`,
 * `dist/dsh-plugin.js`) and their compatibility build step are removed while
 * the canonical Pi/DSH entries and build steps remain.
 *
 * Full build output and packed publication are exercised by
 * `scripts/test-package.ts` after `npm run build`.
 */

import { describe, expect, it } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dirname, "../..");

function readManifest(): {
  scripts: Record<string, string>;
  exports: Record<string, unknown>;
  files: string[];
} {
  return JSON.parse(readFileSync(join(ROOT, "package.json"), "utf-8")) as {
    scripts: Record<string, string>;
    exports: Record<string, unknown>;
    files: string[];
  };
}

describe("build wiring", () => {
  it("does not expose or run the legacy entry alias build step", () => {
    const manifest = readManifest();
    expect(manifest.scripts).not.toHaveProperty("build:entry-aliases");
    expect(manifest.scripts.build).toBe("node --import tsx scripts/build-all.ts");
    expect(existsSync(join(ROOT, "scripts", "build-entry-aliases.ts"))).toBe(false);

    const buildAll = readFileSync(join(ROOT, "scripts", "build-all.ts"), "utf-8");
    expect(buildAll).not.toMatch(/build-entry-aliases|build:entry-aliases/);
    for (const step of [
      "scripts/clean-dist.ts",
      "node_modules/typescript/bin/tsc",
      "scripts/build-computer-scripts.ts",
      "scripts/mark-bin-executable.ts",
      "scripts/build-tui.ts",
      "scripts/build-dsh-web-client.ts",
    ]) {
      expect(buildAll).toContain(step);
    }
  });

  it("keeps the canonical Pi and DSH package entry points", () => {
    const manifest = readManifest();
    expect(manifest.exports["./pi"]).toEqual({
      types: "./dist/entries/pi.d.ts",
      import: "./dist/entries/pi.js",
    });
    expect(manifest.exports["./dsh"]).toEqual({
      types: "./dist/entries/dsh.d.ts",
      import: "./dist/entries/dsh.js",
    });
    expect(manifest.files).toContain("dist");
  });
});
