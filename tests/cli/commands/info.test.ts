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


// ── H4: display escaping of manifest/lock fields ───────────────────

describe("info display safety", () => {
  it("redacts URL-shaped specs in not-installed errors", async () => {
    const RAW_CONTROL_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u2028\u2029]/;
    createLockFile([]);
    for (const spec of [
      "https://EXAMPLE_USER:EXAMPLE_SECRET@example.com/a\u001b\u2028",
      "https://EXAMPLE_USER:EXAMPLE_SECRET@exa mple.com/a",
    ]) {
      const { info } = await importInfo();
      let error: unknown;
      try {
        await info(spec, false, false);
      } catch (caught) {
        error = caught;
      }
      expect(error, spec).toBeInstanceOf(Error);
      const message = (error as Error).message;
      expect(RAW_CONTROL_RE.test(message), spec).toBe(false);
      expect(message, spec).not.toContain("EXAMPLE_USER");
      expect(message, spec).not.toContain("EXAMPLE_SECRET");
      expect(message, spec).toContain('Role "https://***@');
      expect(message, spec).toContain("is not installed");
    }
  });

  it("redacts whitespace-bearing username-only userinfo in URL-shaped specs", async () => {
    const RAW_CONTROL_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u2028\u2029]/;
    createLockFile([]);
    for (const spec of [
      "https://EXAMPLE_USER NAME@example.com/a",
      "https:// EXAMPLE_USER@example.com/a",
      "https:// EXAMPLE_USER NAME:EXAMPLE_SECRET@exa mple.com/a\u001b\u2029",
      "// EXAMPLE_USER@example.com/a",
    ]) {
      const { info } = await importInfo();
      let error: unknown;
      try {
        await info(spec, false, false);
      } catch (caught) {
        error = caught;
      }
      expect(error, spec).toBeInstanceOf(Error);
      const message = (error as Error).message;
      expect(RAW_CONTROL_RE.test(message), spec).toBe(false);
      expect(message, spec).not.toContain("EXAMPLE_USER");
      expect(message, spec).not.toContain("EXAMPLE_SECRET");
      expect(message, spec).toContain("***@");
      expect(message, spec).toContain("is not installed");
    }
  });

  it("redacts malformed URL specs and scheme-less credential fragments in errors", async () => {
    const RAW_CONTROL_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u2028\u2029]/;
    createLockFile([]);
    const specs: Array<{ spec: string; host: string }> = [
      { spec: "https://[bad/EXAMPLE_USER:EXAMPLE_SECRET@host/a", host: "host/a" },
      { spec: "https:\\\\EXAMPLE_USER:EXAMPLE_SECRET@host/a", host: "host/a" },
      { spec: "https:/EXAMPLE_USER:EXAMPLE_SECRET@host/a\u001b\u2029", host: "host/a" },
      { spec: "EXAMPLE_USER:EXAMPLE_SECRET@host/a", host: "host/a" },
      { spec: "EXAMPLE USER:EXAMPLE_SECRET@host/a", host: "host/a" },
    ];
    for (const { spec, host } of specs) {
      const { info } = await importInfo();
      let error: unknown;
      try {
        await info(spec, false, false);
      } catch (caught) {
        error = caught;
      }
      expect(error, spec).toBeInstanceOf(Error);
      const message = (error as Error).message;
      const stack = String((error as Error).stack ?? "");
      expect(RAW_CONTROL_RE.test(message), spec).toBe(false);
      expect(RAW_CONTROL_RE.test(stack), spec).toBe(false);
      expect(message, spec).not.toContain("EXAMPLE_USER");
      expect(message, spec).not.toContain("EXAMPLE_SECRET");
      expect(stack, spec).not.toContain("EXAMPLE_USER");
      expect(stack, spec).not.toContain("EXAMPLE_SECRET");
      expect(message, spec).toContain('Role "');
      expect(message, spec).toContain("***@");
      expect(message, spec).toContain(host);
      expect(message, spec).toContain("is not installed");
    }
  });

  it("keeps ordinary composite registry:role@version specs in errors", async () => {
    createLockFile([]);
    const { info } = await importInfo();
    let error: unknown;
    try {
      await info("my-registry:my-role@2.0.0", false, false);
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(Error);
    const message = (error as Error).message;
    expect(message).toContain('Role "my-role" is not installed');
    expect(message).not.toContain("***@");
  });

  it("escapes manifest and lock fields in human output", async () => {
    const roleDir = createRoleDir("oh-my-role", "evil-info", "1.0.0", {
      name: "Bad\u001b[31mName",
      description: "line1\nline2",
      model: "model\u0007name",
      mode: "primary\u001b[2J",
      skills: ["skill\u001b"],
      functions: ["fn\u0007"],
      disable_functions: ["disabled\u001b"],
      subagents: [{ name: "sub\u001b", description: "sub\ndesc" }],
    });
    const subDir = join(roleDir, "subagents", "child");
    mkdirSync(subDir, { recursive: true });
    writeFileSync(join(subDir, "role.yaml"), dump({ name: "Child\u001b", description: "child\ndesc" }), "utf-8");
    createLockFile([{
      role: "evil-info",
      registry: "oh-my-role",
      version: "1.0.0",
      installedAt: "2024-01-01T00:00:00Z\u001b[31m",
      integrity: "sha256-a",
    }]);

    const { info } = await importInfo();
    const { logs, run } = captureLogs(() => info("evil-info", false, false));
    await run();
    const output = logs.join("\n");

    const unstyled = output.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");
    expect(unstyled).not.toContain("\u001b");
    expect(output).not.toContain("\u0007");
    expect(output).not.toContain("line1\nline2");
    expect(output).toContain("Bad\\x1B[31mName");
    expect(output).toContain("line1\\x0Aline2");
    expect(output).toContain("model\\x07name");
    expect(output).toContain("primary\\x1B[2J");
    expect(output).toContain("skill\\x1B");
    expect(output).toContain("fn\\x07");
    expect(output).toContain("disabled\\x1B");
    expect(output).toContain("sub\\x1B");
    expect(output).toContain("child\\x0Adesc");
    expect(output).toContain("2024-01-01T00:00:00Z\\x1B[31m");
  });

  it("keeps manifest values unmodified in JSON output", async () => {
    createRoleDir("oh-my-role", "json-unsafe", "1.0.0", {
      name: "Bad\u001bName",
      description: "desc\nline",
      model: "m\u0007",
      skills: ["s\u001b"],
    });
    createLockFile([{
      role: "json-unsafe",
      registry: "oh-my-role",
      version: "1.0.0",
      installedAt: "2024-01-01T00:00:00Z",
      integrity: "sha256-a",
    }]);
    const { info } = await importInfo();
    const { logs, run } = captureLogs(() => info("json-unsafe", true, false));
    await run();
    const parsed = JSON.parse(logs.join("\n"));
    expect(parsed.name).toBe("Bad\u001bName");
    expect(parsed.description).toBe("desc\nline");
    expect(parsed.model).toBe("m\u0007");
    expect(parsed.skills).toEqual(["s\u001b"]);
  });
});


describe("info damaged lock handling (H4)", () => {
  it("shows escaped metadata instead of failing for an unusable role path", async () => {
    createLockFile([{
      role: "../evil",
      registry: "oh-my-role",
      version: "1.0.0",
      installedAt: "2024-01-01T00:00:00Z",
      integrity: "sha256-a",
    }]);
    const { info } = await importInfo();
    const { logs, run } = captureLogs(() => info("../evil", false, false));
    await run();
    const output = logs.join("\n");
    expect(output).toContain("(invalid role path)");
    expect(output).toContain("../evil");
  });

  it("keeps JSON for an unusable role path parseable", async () => {
    createLockFile([{
      role: "../evil",
      registry: "oh-my-role",
      version: "1.0.0",
      installedAt: "2024-01-01T00:00:00Z",
      integrity: "sha256-a",
    }]);
    const { info } = await importInfo();
    const { logs, run } = captureLogs(() => info("../evil", true, false));
    await run();
    const parsed = JSON.parse(logs.join("\n"));
    expect(parsed.path).toBe("(invalid role path)");
    expect(parsed.role).toBe("../evil");
  });
});
