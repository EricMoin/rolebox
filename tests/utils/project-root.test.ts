import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveProjectRoot } from "../../src/utils/project-root.ts";
import { normalizeWorkspaceDir } from "../../src/utils/state-paths.ts";

const dirs: string[] = [];
const savedRoleMemoryDir = process.env.ROLEBOX_ROLE_MEMORY_DIR;

afterEach(() => {
  if (savedRoleMemoryDir === undefined) delete process.env.ROLEBOX_ROLE_MEMORY_DIR;
  else process.env.ROLEBOX_ROLE_MEMORY_DIR = savedRoleMemoryDir;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

describe("resolveProjectRoot", () => {
  it("finds the nearest ancestor with a .rolebox marker", () => {
    const project = tempDir("project-root-project-");
    const nested = join(project, "src", "deep");
    mkdirSync(nested, { recursive: true });
    mkdirSync(join(project, ".rolebox"), { recursive: true });
    expect(resolveProjectRoot(nested)).toBe(normalizeWorkspaceDir(project));
  });

  it("never treats the configured shared role memory directory as a project root", () => {
    const roleMemoryDir = tempDir("project-root-memory-");
    mkdirSync(join(roleMemoryDir, ".rolebox"), { recursive: true });
    const nested = join(roleMemoryDir, "workspace", "src");
    mkdirSync(nested, { recursive: true });
    process.env.ROLEBOX_ROLE_MEMORY_DIR = roleMemoryDir;

    expect(resolveProjectRoot(nested)).toBe(normalizeWorkspaceDir(nested));
  });
});
