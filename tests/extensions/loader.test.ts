import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { clearExtensionModuleCache, loadExtensionModule } from "../../src/extensions/loader.ts";

const dirs: string[] = [];
afterEach(() => {
  clearExtensionModuleCache();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function tmpDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "ext-loader-"));
  dirs.push(dir);
  return dir;
}

describe("extension module loader", () => {
  it("caches modules until cleared and then imports fresh code", async () => {
    const dir = tmpDir();
    const path = join(dir, "ext.ts");
    writeFileSync(path, "export const value = 1;", "utf-8");
    const first = await loadExtensionModule("./ext.ts", dir) as { value: number };
    expect(first.value).toBe(1);
    writeFileSync(path, "export const value = 2;", "utf-8");
    const cached = await loadExtensionModule("./ext.ts", dir) as { value: number };
    expect(cached.value).toBe(1);
    clearExtensionModuleCache();
    const fresh = await loadExtensionModule("./ext.ts", dir) as { value: number };
    expect(fresh.value).toBe(2);
  });

  it("retries after a transient missing file", async () => {
    const dir = tmpDir();
    expect(await loadExtensionModule("./later.ts", dir)).toBeNull();
    writeFileSync(join(dir, "later.ts"), "export const value = 4;", "utf-8");
    expect((await loadExtensionModule("./later.ts", dir) as { value: number }).value).toBe(4);
  });
});
