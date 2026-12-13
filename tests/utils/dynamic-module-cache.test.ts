import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ReloadableModuleCache } from "../../src/utils/dynamic-module-cache.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("ReloadableModuleCache", () => {
  it("does not cache a rejected load when onError throws and retries after the file appears", async () => {
    const dir = mkdtempSync(join(tmpdir(), "module-cache-"));
    dirs.push(dir);
    const file = join(dir, "hook.ts");
    const cache = new ReloadableModuleCache<{ value: number }>();
    const errors: unknown[] = [];

    const first = await cache.load(file, (error) => {
      errors.push(error);
      throw new Error("reporter failed");
    });
    expect(first).toBeNull();
    expect(errors).toHaveLength(1);

    writeFileSync(file, "export const value = 7;\n", "utf-8");
    const second = await cache.load(file, (error) => errors.push(error));
    expect(second?.value).toBe(7);
    expect(errors).toHaveLength(1);

    const third = await cache.load(file, (error) => errors.push(error));
    expect(third).toBe(second);
  });
});
