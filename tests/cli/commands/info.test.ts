import { beforeEach as resetBeforeEach } from "vitest";
import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir, homedir } from "node:os";
import { dump } from "js-yaml";
import type { LockEntry } from "../../../src/cli/types.ts";
import { createDirSymlink } from "../../helpers/symlink.ts";

const infoConfigDir = mkdtempSync(join(tmpdir(), "rolebox-info-config-"));
const infoDataDir = mkdtempSync(join(tmpdir(), "rolebox-info-data-"));
process.env.XDG_CONFIG_HOME = infoConfigDir;
process.env.XDG_DATA_HOME = infoDataDir;

import { createPathsMockPayload } from "../../helpers/paths-mock.ts";

// Redirect every sync target under XDG_CONFIG_HOME so tests never touch a
// developer's real ~/.pi/agent, ~/.dsh or ~/.codex directories.
function infoTargetBase(target: string): string {
  const xdg = process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config");
  if (target === "opencode") return join(xdg, "opencode");
  if (target === "pi") return join(xdg, "pi-agent");
  if (target === "dsh") return join(xdg, "dsh");
  if (target === "codex") return join(xdg, "codex");
  if (target === "antigravity") return join(xdg, "antigravity");
  throw new Error(`Unknown sync target: "${target}". Supported targets: opencode, pi, dsh, codex, antigravity`);
}

vi.doMock("../../../src/cli/paths", () => createPathsMockPayload({
  extra: {
    getSyncTarget: (target: string) => join(infoTargetBase(target), "rolebox"),
    getTargetConfigDir: (target: string) => infoTargetBase(target),
    getTargetSkillsDir: (target: string) => join(infoTargetBase(target), "skills"),
  },
}));

afterAll(() => {
  rmSync(infoConfigDir, { recursive: true, force: true });
  rmSync(infoDataDir, { recursive: true, force: true });
});

let tmpDir: string;

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), "rolebox-info-test-"));
  process.env.XDG_CONFIG_HOME = tmpDir;
  process.env.XDG_DATA_HOME = tmpDir;
});

afterEach(() => {
  delete process.env.XDG_CONFIG_HOME;
  delete process.env.XDG_DATA_HOME;
  rmSync(tmpDir, { recursive: true, force: true });
});

function configDir(): string {
  return join(tmpDir, "rolebox");
}

function lockPath(): string {
  return join(configDir(), "rolebox.lock");
}

function rolesDir(): string {
  return join(tmpDir, "rolebox", "roles");
}

function syncTarget(): string {
  return join(tmpDir, "opencode", "rolebox");
}

function createLockFile(entries: LockEntry[]): void {
  mkdirSync(configDir(), { recursive: true });
  writeFileSync(lockPath(), dump({ version: 1, roles: entries }), "utf-8");
}

function createRoleDir(registry: string, roleId: string, version: string, roleYaml: object): string {
  const dir = join(rolesDir(), registry, `${roleId}@${version}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "role.yaml"), dump(roleYaml), "utf-8");
  return dir;
}

function createSyncSymlink(roleId: string, target: string): void {
  const syncDir = syncTarget();
  mkdirSync(syncDir, { recursive: true });
  createDirSymlink(target, join(syncDir, roleId));
}

function createSyncSymlinkFor(syncTarget: string, roleId: string, roleDir: string): void {
  const syncDir = join(infoTargetBase(syncTarget), "rolebox");
  mkdirSync(syncDir, { recursive: true });
  createDirSymlink(roleDir, join(syncDir, roleId));
}

async function importInfo() {
  return await import("../../../src/cli/commands/info.ts");
}

function captureLogs(fn: () => Promise<void>): { logs: string[]; run: () => Promise<void> } {
  const logs: string[] = [];
  const origLog = console.log;
  console.log = (...args: any[]) => {
    logs.push(args.join(" "));
  };
  return {
    logs,
    run: async () => {
      try {
        await fn();
      } finally {
        console.log = origLog;
      }
    },
  };
}

describe("info", () => {
  it("shows error when no role specified", async () => {
    const { info } = await importInfo();
    await expect(info("", false, false)).rejects.toThrow(/not installed/);
  });

  it("shows error when role not installed", async () => {
    createLockFile([]);
    const { info } = await importInfo();
    await expect(info("nonexistent", false, false)).rejects.toThrow(/not installed/);
  });

  it("displays role details from role.yaml", async () => {
    const roleYaml = {
      name: "Software Architect",
      description: "System design advisor",
      model: "claude-sonnet-4-20250514",
      mode: "primary",
      skills: ["core-skill", "patterns-skill"],
      functions: ["plan", "execute", "review"],
    };

    const roleDir = createRoleDir("oh-my-role", "software-architect", "1.0.0", roleYaml);
    createLockFile([{
      role: "software-architect",
      registry: "oh-my-role",
      version: "1.0.0",
      installedAt: "2024-01-01T00:00:00Z",
      integrity: "sha256-abc123",
    }]);
    createSyncSymlink("software-architect", roleDir);

    const { info } = await importInfo();
    const { logs, run } = captureLogs(() => info("software-architect", false, false));
    await run();

    const allOutput = logs.join("\n");
    expect(allOutput).toContain("software-architect");
    expect(allOutput).toContain("Software Architect");
    expect(allOutput).toContain("System design advisor");
    expect(allOutput).toContain("claude-sonnet-4-20250514");
    expect(allOutput).toContain("core-skill");
    expect(allOutput).toContain("plan");
    expect(allOutput).toContain("review");
    expect(allOutput).toContain("Symlinked");
  });

  it("outputs valid JSON with --json flag", async () => {
    const roleYaml = {
      name: "Test Role",
      description: "Testing",
      skills: ["skill-a"],
      functions: ["plan"],
    };

    createRoleDir("oh-my-role", "test-role", "2.0.0", roleYaml);
    createLockFile([{
      role: "test-role",
      registry: "oh-my-role",
      version: "2.0.0",
      installedAt: "2024-06-01T00:00:00Z",
      integrity: "sha256-def",
    }]);

    const { info } = await importInfo();
    const { logs, run } = captureLogs(() => info("test-role", true, false));
    await run();

    const parsed = JSON.parse(logs[0]);
    expect(parsed.role).toBe("test-role");
    expect(parsed.name).toBe("Test Role");
    expect(parsed.version).toBe("2.0.0");
    expect(parsed.skills).toEqual(["skill-a"]);
    expect(parsed.functions).toEqual(["plan"]);
    expect(parsed.sync).toBeDefined();
  });

  it("does not borrow another target's sync state when opencode is absent", async () => {
    const roleDir = createRoleDir("oh-my-role", "pi-only", "1.0.0", { name: "Pi Only" });
    createLockFile([{
      role: "pi-only",
      registry: "oh-my-role",
      version: "1.0.0",
      installedAt: "2024-01-01T00:00:00Z",
      integrity: "sha256-pi",
    }]);
    // Deploy to pi only, and drop opencode from the platform registry entirely.
    createSyncSymlinkFor("pi", "pi-only", roleDir);

    vi.doMock("../../../src/platform/registry.ts", async (importOriginal) => {
      const actual = await importOriginal<typeof import("../../../src/platform/registry.ts")>();
      return {
        ...actual,
        PLATFORM_REGISTRY: actual.PLATFORM_REGISTRY.filter((p) => p.id !== "opencode"),
      };
    });
    try {
      const { info } = await importInfo();
      const { logs, run } = captureLogs(() => info("pi-only", true, false));
      await run();

      const parsed = JSON.parse(logs[0]);
      expect(parsed.sync).toEqual({ synced: false, symlinkValid: false });
      const pi = parsed.syncTargets.find((t: any) => t.target === "pi");
      expect(pi.synced).toBe(true);
      expect(pi.symlinkValid).toBe(true);
    } finally {
      vi.doUnmock("../../../src/platform/registry.ts");
    }
  });

  it("detects subagents from subdirectory", async () => {
    const roleYaml = { name: "Team Lead", description: "Coordinates work" };
    const roleDir = createRoleDir("oh-my-role", "team-lead", "1.0.0", roleYaml);

    const subDir = join(roleDir, "subagents", "researcher");
    mkdirSync(subDir, { recursive: true });
    writeFileSync(join(subDir, "role.yaml"), dump({ name: "Researcher", description: "Research specialist" }), "utf-8");

    createLockFile([{
      role: "team-lead",
      registry: "oh-my-role",
      version: "1.0.0",
      installedAt: "2024-01-01T00:00:00Z",
      integrity: "sha256-sub",
    }]);

    const { info } = await importInfo();
    const { logs, run } = captureLogs(() => info("team-lead", false, false));
    await run();

    const allOutput = logs.join("\n");
    expect(allOutput).toContain("Researcher");
    expect(allOutput).toContain("Research specialist");
  });

  it("shows unsynced status when no symlink exists", async () => {
    createRoleDir("oh-my-role", "unsynced", "1.0.0", { name: "Unsynced" });
    createLockFile([{
      role: "unsynced",
      registry: "oh-my-role",
      version: "1.0.0",
      installedAt: "2024-01-01T00:00:00Z",
      integrity: "sha256-ns",
    }]);

    const { info } = await importInfo();
    const { logs, run } = captureLogs(() => info("unsynced", false, false));
    await run();

    const allOutput = logs.join("\n");
    expect(allOutput).toContain("Not synced");
  });
});

describe("info across sources", () => {
  it("refuses to guess when the role is installed from more than one source", async () => {
    createRoleDir("oh-my-role", "shared-role", "1.0.0", { name: "Shared" });
    createRoleDir("custom", "shared-role", "2.0.0", { name: "Shared" });
    createLockFile([
      {
        role: "shared-role",
        registry: "oh-my-role",
        version: "1.0.0",
        installedAt: "2024-01-01T00:00:00Z",
        integrity: "sha256-a",
      },
      {
        role: "shared-role",
        registry: "custom",
        version: "2.0.0",
        installedAt: "2024-01-01T00:00:00Z",
        integrity: "sha256-b",
      },
    ]);

    const { info } = await importInfo();

    await expect(info("shared-role", false, false)).rejects.toThrow(
      /Role 'shared-role' is installed from more than one source: oh-my-role, custom/,
    );
    await expect(info("shared-role", false, false)).rejects.toThrow(
      /rolebox info oh-my-role:shared-role/,
    );
  });

  it("inspects the copy selected by a registry:role spec", async () => {
    createRoleDir("oh-my-role", "shared-role", "1.0.0", { name: "Shared" });
    createRoleDir("custom", "shared-role", "2.0.0", { name: "Shared" });
    createLockFile([
      {
        role: "shared-role",
        registry: "oh-my-role",
        version: "1.0.0",
        installedAt: "2024-01-01T00:00:00Z",
        integrity: "sha256-a",
      },
      {
        role: "shared-role",
        registry: "custom",
        version: "2.0.0",
        installedAt: "2024-01-01T00:00:00Z",
        integrity: "sha256-b",
      },
    ]);

    const { info } = await importInfo();
    const { logs, run } = captureLogs(() => info("custom:shared-role", false, false));
    await run();

    const allOutput = logs.join("\n");
    expect(allOutput).toContain("2.0.0");
    expect(allOutput).toContain("custom");
  });
});

resetBeforeEach(() => vi.resetModules());
