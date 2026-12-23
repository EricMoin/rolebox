import { beforeEach as resetBeforeEach } from "vitest";
import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from "vitest";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir, homedir } from "node:os";
import { dump } from "js-yaml";
import type { LockEntry } from "../../../src/cli/types.ts";
import { createDirSymlink } from "../../helpers/symlink.ts";
import { isolatedCliEnv, runRoleboxCli } from "../../helpers/cli-process.ts";
import { computeIntegrity } from "../../../src/cli/registry-client.ts";

const infoConfigDir = mkdtempSync(join(tmpdir(), "rolebox-info-config-"));
const infoDataDir = mkdtempSync(join(tmpdir(), "rolebox-info-data-"));
process.env.XDG_CONFIG_HOME = infoConfigDir;
process.env.XDG_DATA_HOME = infoDataDir;

import { createPathsMockPayload } from "../../helpers/paths-mock.ts";
import { shortenPath } from "../../../src/cli/format.ts";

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
    expect(parsed.syncTargets.map((target: { target: string }) => target.target)).toEqual([
      "opencode",
      "pi",
      "dsh",
      "codex",
      "antigravity",
    ]);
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

  it("selects an exact @version copy and rejects an uninstalled version with the installed list", async () => {
    createRoleDir("oh-my-role", "shared-role", "1.0.0", { name: "Shared A", prompt: "A" });
    createRoleDir("custom", "shared-role", "2.0.0", { name: "Shared B", prompt: "B" });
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
    const { logs, run } = captureLogs(() => info("shared-role@2.0.0", true, false));
    await run();
    const parsed = JSON.parse(logs.join("\n"));
    expect(parsed.role).toBe("shared-role");
    expect(parsed.registry).toBe("custom");
    expect(parsed.version).toBe("2.0.0");

    const explicit = captureLogs(() => info("oh-my-role:shared-role@1.0.0", true, false));
    await explicit.run();
    const explicitParsed = JSON.parse(explicit.logs.join("\n"));
    expect(explicitParsed.registry).toBe("oh-my-role");
    expect(explicitParsed.version).toBe("1.0.0");

    await expect(info("shared-role@9.9.9", false, false)).rejects.toThrow(
      /Role 'shared-role' is installed at version\(s\) 1\.0\.0, 2\.0\.0, not requested version '9\.9\.9'/,
    );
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


// ── Integrity check exit codes and safe role.yaml parsing ──────────

describe("info integrity check and safe role.yaml parsing", () => {
  let origExitCode: typeof process.exitCode;

  beforeEach(() => {
    origExitCode = process.exitCode;
    process.exitCode = 0;
  });

  afterEach(() => {
    process.exitCode = origExitCode;
  });

  function captureOutput(fn: () => Promise<void>): {
    logs: string[];
    warnings: string[];
    run: () => Promise<void>;
  } {
    const logs: string[] = [];
    const warnings: string[] = [];
    const origLog = console.log;
    const origWarn = console.warn;
    console.log = (...args: unknown[]) => {
      logs.push(args.map(String).join(" "));
    };
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map(String).join(" "));
    };
    return {
      logs,
      warnings,
      run: async () => {
        try {
          await fn();
        } finally {
          console.log = origLog;
          console.warn = origWarn;
        }
      },
    };
  }

  it("passes --check in JSON when the recorded integrity matches", async () => {
    const roleDir = createRoleDir("oh-my-role", "good-role", "1.0.0", {
      name: "Good",
      prompt: "You are a good role.",
    });
    const integrity = await computeIntegrity(roleDir);
    createLockFile([{
      role: "good-role",
      registry: "oh-my-role",
      version: "1.0.0",
      installedAt: "2024-01-01T00:00:00Z",
      integrity,
    }]);

    const { info } = await importInfo();
    const { logs, run } = captureOutput(() => info("good-role", true, true));
    await run();
    expect(process.exitCode ?? 0).toBe(0);
    const parsed = JSON.parse(logs.join("\n"));
    expect(parsed.integrityCheck).toEqual({ passed: true, expected: integrity, actual: integrity });
    expect(parsed.resolution).toEqual({ passed: true, issues: [] });
  });

  it("sets exit code 1 and reports failure in JSON when integrity differs", async () => {
    const roleDir = createRoleDir("oh-my-role", "bad-role", "1.0.0", { name: "Bad" });
    const actual = await computeIntegrity(roleDir);
    createLockFile([{
      role: "bad-role",
      registry: "oh-my-role",
      version: "1.0.0",
      installedAt: "2024-01-01T00:00:00Z",
      integrity: "sha256-different",
    }]);

    const { info } = await importInfo();
    const { logs, run } = captureOutput(() => info("bad-role", true, true));
    await run();
    expect(process.exitCode).toBe(1);
    const parsed = JSON.parse(logs.join("\n"));
    expect(parsed.integrityCheck).toEqual({
      passed: false,
      expected: "sha256-different",
      actual,
    });
  });

  it("fails --check when the installed directory is missing (human and JSON)", async () => {
    createLockFile([{
      role: "missing-dir",
      registry: "oh-my-role",
      version: "1.0.0",
      installedAt: "2024-01-01T00:00:00Z",
      integrity: "sha256-expected",
    }]);

    const { info } = await importInfo();
    const human = captureOutput(() => info("missing-dir", false, true));
    await human.run();
    expect(process.exitCode).toBe(1);
    expect(human.logs.join("\n")).toContain("Integrity check");
    expect(human.logs.join("\n")).toContain("FAILED");
    expect(human.logs.join("\n")).toContain("(role directory missing)");

    process.exitCode = 0;
    const json = captureOutput(() => info("missing-dir", true, true));
    await json.run();
    expect(process.exitCode).toBe(1);
    const parsed = JSON.parse(json.logs.join("\n"));
    expect(parsed.integrityCheck).toEqual({
      passed: false,
      expected: "sha256-expected",
      actual: "",
    });
  });

  it("parses role.yaml without leaking the js-yaml source snippet", async () => {
    const raw = `x: [https://${"a".repeat(40)}:EXAMPLE_SECRET@example.com/\u001b[31m\u2028\n`;
    const roleDir = createRoleDir("oh-my-role", "hostile-yaml", "1.0.0", { name: "placeholder" });
    writeFileSync(join(roleDir, "role.yaml"), raw, "utf-8");
    const subDir = join(roleDir, "subagents", "child");
    mkdirSync(subDir, { recursive: true });
    writeFileSync(join(subDir, "role.yaml"), raw, "utf-8");
    createLockFile([{
      role: "hostile-yaml",
      registry: "oh-my-role",
      version: "1.0.0",
      installedAt: "2024-01-01T00:00:00Z",
      integrity: "sha256-a",
    }]);

    const { info } = await importInfo();
    const { logs, warnings, run } = captureOutput(() => info("hostile-yaml", true, false));
    await run();

    const warningText = warnings.join("\n");
    expect(warningText).toContain("Failed to load role YAML");
    expect(warningText).toContain("Failed to load subagent YAML");
    expect(warningText).toContain("invalid YAML:");
    expect(warningText).toMatch(/line \d+, column \d+/);
    expect(warningText).not.toContain("EXAMPLE_SECRET");
    expect(warningText).not.toContain("\u001b");
    expect(warningText).not.toContain("\u2028");
    const parsed = JSON.parse(logs.join("\n"));
    expect(parsed.role).toBe("hostile-yaml");
  });
});

describe("info through the real CLI process", () => {
  function setupRoot(): {
    root: string;
    env: NodeJS.ProcessEnv;
    roleDir: (registry: string, role: string, version: string) => string;
    writeLock: (entries: Array<Record<string, unknown>>) => void;
  } {
    const root = mkdtempSync(join(tmpdir(), "rolebox-info-cli-"));
    const env = isolatedCliEnv(root);
    const configDir = join(root, "config");
    mkdirSync(configDir, { recursive: true });
    return {
      root,
      env,
      roleDir: (registry, role, version) => {
        const dir = join(root, "data", "roles", registry, `${role}@${version}`);
        mkdirSync(dir, { recursive: true });
        return dir;
      },
      writeLock: (entries) => {
        writeFileSync(join(configDir, "rolebox.lock"), dump({ version: 1, roles: entries }), "utf-8");
      },
    };
  }

  it("exits 0 for a passing integrity check and 1 with parseable JSON on mismatch", async () => {
    const { root, env, roleDir, writeLock } = setupRoot();
    try {
      const goodDir = roleDir("hub", "good-role", "1.0.0");
      writeFileSync(join(goodDir, "role.yaml"), dump({
        name: "Good Role",
        prompt: "You are a good role.",
      }), "utf-8");
      const goodIntegrity = await computeIntegrity(goodDir);
      const badDir = roleDir("hub", "bad-role", "1.0.0");
      writeFileSync(join(badDir, "role.yaml"), dump({
        name: "Bad Role",
        prompt: "You are a bad role.",
      }), "utf-8");
      writeLock([
        {
          role: "good-role",
          registry: "hub",
          version: "1.0.0",
          installedAt: "2024-01-01T00:00:00Z",
          integrity: goodIntegrity,
        },
        {
          role: "bad-role",
          registry: "hub",
          version: "1.0.0",
          installedAt: "2024-01-01T00:00:00Z",
          integrity: "sha256-wrong",
        },
      ]);

      const pass = runRoleboxCli(["info", "good-role", "--check", "--json"], { cwd: root, env });
      expect(pass.exitCode, pass.stderr).toBe(0);
      const passJson = JSON.parse(pass.stdout);
      expect(passJson.integrityCheck).toEqual({
        passed: true,
        expected: goodIntegrity,
        actual: goodIntegrity,
      });
      expect(passJson.resolution).toEqual({ passed: true, issues: [] });
      expect(pass.stderr).toBe("");

      const failedJson = runRoleboxCli(["info", "bad-role", "--check", "--json"], { cwd: root, env });
      expect(failedJson.exitCode).toBe(1);
      const parsed = JSON.parse(failedJson.stdout);
      expect(parsed.integrityCheck.passed).toBe(false);
      expect(parsed.integrityCheck.expected).toBe("sha256-wrong");
      expect(parsed.integrityCheck.actual).toMatch(/^sha256-/);
      expect(failedJson.stderr).toBe("");

      const failedHuman = runRoleboxCli(["info", "bad-role", "--check"], { cwd: root, env });
      expect(failedHuman.exitCode).toBe(1);
      expect(failedHuman.stdout).toContain("Integrity check");
      expect(failedHuman.stdout).toContain("FAILED");
      expect(failedHuman.stderr).toBe("");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("exits 1 when the installed directory is missing for --check", () => {
    const { root, env, writeLock } = setupRoot();
    try {
      writeLock([{
        role: "ghost-role",
        registry: "hub",
        version: "1.0.0",
        installedAt: "2024-01-01T00:00:00Z",
        integrity: "sha256-ghost",
      }]);

      const human = runRoleboxCli(["info", "ghost-role", "--check"], { cwd: root, env });
      expect(human.exitCode).toBe(1);
      expect(human.stdout).toContain("(role directory missing)");
      expect(human.stderr).toBe("");

      const json = runRoleboxCli(["info", "ghost-role", "--check", "--json"], { cwd: root, env });
      expect(json.exitCode).toBe(1);
      const parsed = JSON.parse(json.stdout);
      expect(parsed.integrityCheck).toEqual({
        passed: false,
        expected: "sha256-ghost",
        actual: "",
      });
      expect(parsed.resolution.passed).toBe(false);
      expect(parsed.resolution.issues).toEqual(expect.arrayContaining([
        expect.objectContaining({
          severity: "error",
          code: "role-directory-missing",
          message: expect.stringContaining("Role directory not found"),
        }),
      ]));
      expect(json.stderr).toBe("");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("exits 1 with a clean error for a missing role", () => {
    const { root, env, writeLock } = setupRoot();
    try {
      writeLock([]);
      const result = runRoleboxCli(["info", "no-such-role", "--check"], { cwd: root, env });
      expect(result.exitCode).toBe(1);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain('Error: Role "no-such-role" is not installed');
      expect(result.stderr).not.toContain("[cause]");
      expect(result.stderr).not.toMatch(/\n\s+at /);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("honors @version selection and rejection through the real CLI process", () => {
    const { root, env, roleDir, writeLock } = setupRoot();
    try {
      const firstDir = roleDir("hub-a", "shared-role", "1.0.0");
      writeFileSync(
        join(firstDir, "role.yaml"),
        dump({ name: "Shared A", prompt: "Shared A." }),
        "utf-8",
      );
      const secondDir = roleDir("hub-b", "shared-role", "2.0.0");
      writeFileSync(
        join(secondDir, "role.yaml"),
        dump({ name: "Shared B", prompt: "Shared B." }),
        "utf-8",
      );
      writeLock([
        {
          role: "shared-role",
          registry: "hub-a",
          version: "1.0.0",
          installedAt: "2024-01-01T00:00:00Z",
          integrity: "sha256-a",
        },
        {
          role: "shared-role",
          registry: "hub-b",
          version: "2.0.0",
          installedAt: "2024-01-01T00:00:00Z",
          integrity: "sha256-b",
        },
      ]);

      const selected = runRoleboxCli(["info", "hub-b:shared-role@2.0.0", "--json"], {
        cwd: root,
        env,
      });
      expect(selected.exitCode, selected.stderr).toBe(0);
      expect(selected.stderr).toBe("");
      const parsed = JSON.parse(selected.stdout);
      expect(parsed).toMatchObject({
        role: "shared-role",
        registry: "hub-b",
        version: "2.0.0",
        name: "Shared B",
      });

      const mismatch = runRoleboxCli(["info", "shared-role@9.9.9", "--json"], {
        cwd: root,
        env,
      });
      expect(mismatch.exitCode).toBe(1);
      expect(mismatch.stdout).toBe("");
      expect(mismatch.stderr).toContain(
        "Role 'shared-role' is installed at version(s) 1.0.0, 2.0.0, not requested version '9.9.9'.",
      );

      const ambiguous = runRoleboxCli(["info", "shared-role", "--json"], {
        cwd: root,
        env,
      });
      expect(ambiguous.exitCode).toBe(1);
      expect(ambiguous.stdout).toBe("");
      expect(ambiguous.stderr).toContain(
        "Role 'shared-role' is installed from more than one source: hub-a, hub-b",
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("keeps malformed role.yaml parse errors free of the source snippet", () => {
    const { root, env, roleDir, writeLock } = setupRoot();
    try {
      const secret = "EXAMPLE_SECRET";
      const raw = `x: [https://${"a".repeat(40)}:${secret}@example.com/\u001b[31m\u2028\n`;
      const dir = roleDir("hub", "broken-yaml", "1.0.0");
      writeFileSync(join(dir, "role.yaml"), raw, "utf-8");
      writeLock([{
        role: "broken-yaml",
        registry: "hub",
        version: "1.0.0",
        installedAt: "2024-01-01T00:00:00Z",
        integrity: "sha256-a",
      }]);

      const result = runRoleboxCli(["info", "broken-yaml", "--json"], { cwd: root, env });
      expect(result.exitCode).toBe(0);
      expect(result.stdout).not.toContain(secret);
      expect(result.stderr).not.toContain(secret);
      expect(result.stderr).not.toContain("\u001b");
      expect(result.stderr).toContain("invalid YAML:");
      expect(result.stderr).toMatch(/line \d+, column \d+/);
      expect(result.stderr).not.toContain("[cause]");
      expect(result.stderr).not.toMatch(/\n\s+at /);
      const parsed = JSON.parse(result.stdout);
      expect(parsed.role).toBe("broken-yaml");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("no-role info fails with one clean TTY Error line on non-TTY stdin", () => {
    const { root, env } = setupRoot();
    try {
      const result = runRoleboxCli(["info"], { cwd: root, env });

      expect(result.exitCode).toBe(1);
      expect(result.stdout).toBe("");
      expect(result.stderr.trim()).toBe(
        "Error: Interactive role selection for `rolebox info` requires a TTY. Pass the role explicitly, e.g. `rolebox info software-architect`.",
      );
      expect(result.stderr).not.toContain("[cause]");
      expect(result.stderr).not.toMatch(/\n\s+at /);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("info effective resolution and complete JSON fields", () => {
  function setupRoot() {
    const root = mkdtempSync(join(tmpdir(), "rolebox-info-effective-"));
    const env = isolatedCliEnv(root);
    const configDir = join(root, "config");
    mkdirSync(configDir, { recursive: true });
    const opencodeDir = join(root, "xdg-config", "opencode");
    mkdirSync(opencodeDir, { recursive: true });
    return { root, env, configDir, opencodeDir };
  }

  function writeLock(configDir: string, entries: Array<Record<string, unknown>>): void {
    writeFileSync(
      join(configDir, "rolebox.lock"),
      dump({ version: 1, roles: entries }),
      "utf-8",
    );
  }

  function createInstalledRole(
    root: string,
    registry: string,
    roleId: string,
    version: string,
    roleYaml: Record<string, unknown>,
  ): string {
    const dir = join(root, "data", "roles", registry, `${roleId}@${version}`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "role.yaml"), dump(roleYaml), "utf-8");
    return dir;
  }

  it("resolves effective assets and emits every documented JSON field", () => {
    const { root, env, configDir, opencodeDir } = setupRoot();
    try {
      writeFileSync(
        join(opencodeDir, "opencode.json"),
        JSON.stringify({
          provider: {
            "example-provider": {
              models: {
                "family/model": { name: "Model" },
                "family/other": { name: "Other" },
              },
            },
          },
        }),
        "utf-8",
      );
      writeFileSync(
        join(opencodeDir, "role_config.yaml"),
        dump({
          model_aliases: {
            fast: "example-provider/family/model",
            other: "example-provider/family/other",
          },
        }),
        "utf-8",
      );
      const globalSkillDir = join(opencodeDir, "skills", "global-skill");
      mkdirSync(globalSkillDir, { recursive: true });
      writeFileSync(
        join(globalSkillDir, "SKILL.md"),
        "---\ndescription: Global skill\n---\nGlobal body\n",
        "utf-8",
      );

      const roleDir = createInstalledRole(root, "hub", "rich-role", "1.0.0", {
        name: "Rich Role",
        description: "Rich role with fields",
        prompt_file: "PROMPT.md",
        model: "fast",
        mode: "primary",
        temperature: 0.7,
        top_p: 0.5,
        variant: "fast-variant",
        color: "blue",
        skills: ["local-skill"],
        opencode_skills: ["global-skill"],
        functions: ["review"],
        disable_functions: ["loop"],
        subagents: [{
          name: "Helper",
          description: "Helps with work",
          prompt: "Help the parent.",
          model: "other",
        }],
        permission: { allow: ["read"], deny: ["bash"] },
        tools: { bash: false },
        memory: {
          inject: true,
          max_inject: 5,
          min_relevance: "high",
          scope: "both",
          session_focus: true,
          recall: true,
          recall_mode: "auto",
        },
        hooks: { builtin: { session_start: true } },
        extensions: {
          conditions: [{
            name: "custom-cond",
            module: "./cond.mjs",
            description: "Custom condition",
          }],
        },
        graph: { orchestration: "graph_v2" },
        dispatch: { syncPromptTimeoutMs: 300000 },
        notifications: { enabled: false },
        copilot: { draft: { enabled: true } },
        references: { guide: "references/guide.md" },
        tool_preload: ["read", "write"],
        auto_activate: ["plan"],
        exports: ["helper"],
        open_roles: ["helper"],
        locked: true,
        open: true,
        version: "1.2.3",
      });
      writeFileSync(join(roleDir, "PROMPT.md"), "# Prompt\nFollow the guide.\n", "utf-8");
      mkdirSync(join(roleDir, "skills", "local-skill"), { recursive: true });
      writeFileSync(
        join(roleDir, "skills", "local-skill", "SKILL.md"),
        "---\ndescription: Local skill\n---\nLocal body\n",
        "utf-8",
      );
      mkdirSync(join(roleDir, "functions"), { recursive: true });
      writeFileSync(
        join(roleDir, "functions", "review.md"),
        "---\nname: review\ndescription: Review function\n---\nReview body\n",
        "utf-8",
      );
      mkdirSync(join(roleDir, "references"), { recursive: true });
      writeFileSync(join(roleDir, "references", "guide.md"), "# Guide\n", "utf-8");
      writeLock(configDir, [{
        role: "rich-role",
        registry: "hub",
        version: "1.0.0",
        installedAt: "2024-01-01T00:00:00Z",
        integrity: "sha256-test",
      }]);

      const result = runRoleboxCli(["info", "rich-role", "--json"], { cwd: root, env });
      expect(result.exitCode, result.stderr).toBe(0);
      expect(result.stderr).toBe("");
      const parsed = JSON.parse(result.stdout);
      expect(parsed.role).toBe("rich-role");
      expect(parsed.name).toBe("Rich Role");
      expect(parsed.description).toBe("Rich role with fields");
      expect(parsed.version).toBe("1.0.0");
      expect(parsed.registry).toBe("hub");
      expect(parsed.installedAt).toBe("2024-01-01T00:00:00Z");
      expect(parsed.integrity).toBe("sha256-test");
      expect(parsed.path).toBe(roleDir);
      expect(parsed.model).toBe("example-provider/family/model");
      expect(parsed.mode).toBe("primary");
      expect(parsed.temperature).toBe(0.7);
      expect(parsed.top_p).toBe(0.5);
      expect(parsed.variant).toBe("fast-variant");
      expect(parsed.color).toBe("blue");
      expect(parsed.skills).toEqual(["local-skill", "global-skill"]);
      expect(parsed.functions).toEqual(["plan", "execute", "review"]);
      expect(parsed.disable_functions).toEqual(["loop"]);
      expect(parsed.subagents).toEqual([{
        name: "Helper",
        description: "Helps with work",
        id: "rich-role--helper",
        model: "example-provider/family/other",
      }]);
      expect(parsed.prompt).toBe("# Prompt\nFollow the guide.\n");
      expect(parsed.prompt_file).toBe("PROMPT.md");
      expect(parsed.permission).toEqual({ allow: ["read"], deny: ["bash"] });
      expect(parsed.tools).toEqual({ bash: false });
      expect(parsed.memory).toEqual({
        inject: true,
        max_inject: 5,
        min_relevance: "high",
        scope: "both",
        session_focus: true,
        recall: true,
        recall_mode: "auto",
      });
      expect(parsed.hooks).toEqual({ builtin: { session_start: true } });
      expect(parsed.extensions).toEqual({
        conditions: [{
          name: "custom-cond",
          module: "./cond.mjs",
          description: "Custom condition",
        }],
      });
      expect(parsed.graph).toEqual({ orchestration: "graph_v2" });
      expect(parsed.dispatch).toEqual({ syncPromptTimeoutMs: 300000 });
      expect(parsed.notifications).toMatchObject({
        enabled: false,
        mainSessionOnly: true,
        channels: [],
      });
      expect(parsed.copilot).toEqual({ draft: { enabled: true } });
      expect(parsed.references).toEqual({ guide: "references/guide.md" });
      expect(parsed.tool_preload).toEqual(["read", "write"]);
      expect(parsed.auto_activate).toEqual(["plan"]);
      expect(parsed.opencode_skills).toEqual(["global-skill"]);
      expect(parsed.exports).toEqual(["helper"]);
      expect(parsed.open_roles).toEqual(["helper"]);
      expect(parsed.locked).toBe(true);
      expect(parsed.open).toBe(true);
      expect(parsed.roleVersion).toBe("1.2.3");
      expect(parsed.resolution.passed).toBe(true);
      expect(parsed.resolution.issues).toEqual(expect.arrayContaining([
        expect.objectContaining({ severity: "warning", code: "graph-legacy" }),
      ]));
      expect(parsed.sync).toEqual({ synced: false, symlinkValid: false });
      expect(parsed.syncTargets.map((target: { target: string }) => target.target)).toEqual([
        "opencode",
        "pi",
        "dsh",
        "codex",
        "antigravity",
      ]);
      const expectedTargetDirs: Record<string, string> = {
        opencode: join("xdg-config", "opencode"),
        pi: join("home", ".pi", "agent"),
        dsh: join("home", ".dsh"),
        codex: join("home", ".codex"),
        antigravity: join("home", ".gemini", "config"),
      };
      for (const target of parsed.syncTargets) {
        expect(typeof target.label).toBe("string");
        expect(typeof target.present).toBe("boolean");
        expect(typeof target.synced).toBe("boolean");
        expect(typeof target.symlinkValid).toBe("boolean");
        expect(target.linkPath).toBe(
          join(root, expectedTargetDirs[target.target], "rolebox", "rich-role"),
        );
      }

      const human = runRoleboxCli(["info", "rich-role"], { cwd: root, env });
      expect(human.exitCode, human.stderr).toBe(0);
      expect(human.stderr).toBe("");
      expect(human.stdout).toContain("example-provider/family/model");
      expect(human.stdout).toContain("Skills (2)");
      expect(human.stdout).toContain("local-skill");
      expect(human.stdout).toContain("global-skill");
      expect(human.stdout).toContain("Functions (3)");
      expect(human.stdout).toContain("Helper");
      expect(human.stdout).toContain("Permissions");
      expect(human.stdout).toContain("[graph-legacy]");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("resolves the model and global assets for --target", () => {
    const { root, env, configDir, opencodeDir } = setupRoot();
    try {
      writeFileSync(
        join(opencodeDir, "role_config.yaml"),
        dump({ model_aliases: { fast: "example-provider/family/opencode-model" } }),
        "utf-8",
      );
      const piDir = join(root, "home", ".pi", "agent");
      mkdirSync(piDir, { recursive: true });
      writeFileSync(
        join(piDir, "role_config.yaml"),
        dump({ model_aliases: { fast: "example-provider/family/pi-model" } }),
        "utf-8",
      );
      const roleDir = createInstalledRole(root, "hub", "target-role", "1.0.0", {
        name: "Target Role",
        prompt: "You are a target-aware role.",
        model: "fast",
      });
      writeLock(configDir, [{
        role: "target-role",
        registry: "hub",
        version: "1.0.0",
        installedAt: "2024-01-01T00:00:00Z",
        integrity: "sha256-test",
      }]);

      const opencode = runRoleboxCli(["info", "target-role", "--json"], { cwd: root, env });
      expect(opencode.exitCode, opencode.stderr).toBe(0);
      expect(JSON.parse(opencode.stdout).model).toBe("example-provider/family/opencode-model");

      const pi = runRoleboxCli(["info", "target-role", "--json", "--target", "pi"], { cwd: root, env });
      expect(pi.exitCode, pi.stderr).toBe(0);
      const parsed = JSON.parse(pi.stdout);
      expect(parsed.model).toBe("example-provider/family/pi-model");
      expect(parsed.syncTargets.find((t: { target: string }) => t.target === "pi").linkPath)
        .toContain(join("pi", "agent", "rolebox", "target-role"));
      expect(parsed.path).toBe(roleDir);

      const unknown = runRoleboxCli(["info", "target-role", "--json", "--target", "nope"], {
        cwd: root,
        env,
      });
      expect(unknown.exitCode).toBe(1);
      expect(unknown.stdout).toBe("");
      expect(unknown.stderr.trim()).toBe(
        'Error: Unknown target: "nope". Supported targets: opencode, pi, dsh, codex, antigravity',
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("reports unresolved models as warnings in --check without failing", async () => {
    const { root, env, configDir } = setupRoot();
    try {
      const roleDir = createInstalledRole(root, "hub", "warning-model", "1.0.0", {
        name: "Warning Model",
        prompt: "You are a warning-only model role.",
        model: "unknown-provider/unknown-model",
      });
      const integrity = await computeIntegrity(roleDir);
      writeLock(configDir, [{
        role: "warning-model",
        registry: "hub",
        version: "1.0.0",
        installedAt: "2024-01-01T00:00:00Z",
        integrity,
      }]);

      const result = runRoleboxCli(["info", "warning-model", "--check", "--json"], {
        cwd: root,
        env,
      });
      expect(result.exitCode, result.stderr).toBe(0);
      expect(result.stderr).toBe("");
      const parsed = JSON.parse(result.stdout);
      expect(parsed.integrityCheck).toEqual({
        passed: true,
        expected: integrity,
        actual: integrity,
      });
      expect(parsed.resolution.passed).toBe(true);
      expect(parsed.resolution.issues).toEqual(expect.arrayContaining([
        expect.objectContaining({
          severity: "warning",
          code: "model-unresolved",
          message: expect.stringContaining("unknown-provider/unknown-model"),
        }),
      ]));
      expect(parsed.model).toBe("unknown-provider/unknown-model");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("fails --check with resolution details in JSON and human output", async () => {
    const { root, env, configDir } = setupRoot();
    try {
      const missingSkillDir = createInstalledRole(root, "hub", "bad-skill", "1.0.0", {
        name: "Bad Skill",
        prompt: "You are broken.",
        skills: ["missing-skill"],
      });
      const missingPromptDir = createInstalledRole(root, "hub", "bad-prompt", "1.0.0", {
        name: "Bad Prompt",
        description: "No prompt field at all",
      });
      const missingSkillIntegrity = await computeIntegrity(missingSkillDir);
      const missingPromptIntegrity = await computeIntegrity(missingPromptDir);
      writeLock(configDir, [
        {
          role: "bad-skill",
          registry: "hub",
          version: "1.0.0",
          installedAt: "2024-01-01T00:00:00Z",
          integrity: missingSkillIntegrity,
        },
        {
          role: "bad-prompt",
          registry: "hub",
          version: "1.0.0",
          installedAt: "2024-01-01T00:00:00Z",
          integrity: missingPromptIntegrity,
        },
      ]);

      const skillJson = runRoleboxCli(["info", "bad-skill", "--check", "--json"], { cwd: root, env });
      expect(skillJson.exitCode).toBe(1);
      expect(skillJson.stderr).toBe("");
      const skillParsed = JSON.parse(skillJson.stdout);
      expect(skillParsed.integrityCheck.passed).toBe(true);
      expect(skillParsed.resolution.passed).toBe(false);
      expect(skillParsed.resolution.issues).toEqual(expect.arrayContaining([
        expect.objectContaining({
          severity: "error",
          code: "skill-not-found",
          message: expect.stringContaining("missing-skill"),
        }),
      ]));

      const skillHuman = runRoleboxCli(["info", "bad-skill", "--check"], { cwd: root, env });
      expect(skillHuman.exitCode).toBe(1);
      expect(skillHuman.stderr).toBe("");
      expect(skillHuman.stdout).toContain("Resolution check FAILED");
      expect(skillHuman.stdout).toContain("[skill-not-found]");
      expect(skillHuman.stdout).toContain("missing-skill");

      const promptJson = runRoleboxCli(["info", "bad-prompt", "--check", "--json"], { cwd: root, env });
      expect(promptJson.exitCode).toBe(1);
      expect(promptJson.stderr).toBe("");
      const promptParsed = JSON.parse(promptJson.stdout);
      expect(promptParsed.integrityCheck.passed).toBe(true);
      expect(promptParsed.resolution.passed).toBe(false);
      expect(promptParsed.resolution.issues).toEqual(expect.arrayContaining([
        expect.objectContaining({
          severity: "error",
          code: "prompt",
          message: expect.stringContaining('"prompt" or "prompt_file"'),
        }),
      ]));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("fails --check for unresolved functions, references, subagents and asset-validation errors", async () => {
    const { root, env, configDir } = setupRoot();
    try {
      const functionDir = createInstalledRole(root, "hub", "bad-function", "1.0.0", {
        name: "Bad Function",
        prompt: "You declare a missing function.",
        functions: ["ghost-fn"],
      });
      const referenceDir = createInstalledRole(root, "hub", "bad-reference", "1.0.0", {
        name: "Bad Reference",
        prompt: "You declare a missing reference.",
        references: { guide: "references/nope.md" },
      });
      const subagentDir = createInstalledRole(root, "hub", "bad-subagent", "1.0.0", {
        name: "Bad Subagent",
        prompt: "You declare a subagent without a prompt.",
        subagents: [{ name: "Child" }],
      });
      const assetDir = createInstalledRole(root, "hub", "bad-asset", "1.0.0", {
        name: "Bad Asset",
        prompt: "You declare a function with a missing dependency.",
        functions: ["dependent-fn"],
      });
      mkdirSync(join(assetDir, "functions"), { recursive: true });
      writeFileSync(
        join(assetDir, "functions", "dependent-fn.md"),
        [
          "---",
          "name: dependent-fn",
          "description: Depends on another function",
          "requires:",
          "  - missing-dep",
          "---",
          "Run the dependent function.",
          "",
        ].join("\n"),
        "utf-8",
      );

      const cases = [
        {
          id: "bad-function",
          dir: functionDir,
          code: "function-not-found",
          messagePart: "ghost-fn",
        },
        {
          id: "bad-reference",
          dir: referenceDir,
          code: "reference-missing",
          messagePart: "references/nope.md",
        },
        {
          id: "bad-subagent",
          dir: subagentDir,
          code: "prompt",
          messagePart: "Child",
        },
        {
          id: "bad-asset",
          dir: assetDir,
          code: "function-requires-missing",
          messagePart: "missing-dep",
        },
      ];
      const entries = [];
      for (const item of cases) {
        const integrity = await computeIntegrity(item.dir);
        entries.push({
          role: item.id,
          registry: "hub",
          version: "1.0.0",
          installedAt: "2024-01-01T00:00:00Z",
          integrity,
        });
      }
      writeLock(configDir, entries);

      for (const item of cases) {
        const result = runRoleboxCli(["info", item.id, "--check", "--json"], {
          cwd: root,
          env,
        });
        expect(result.exitCode, item.id).toBe(1);
        expect(result.stderr, item.id).toBe("");
        const parsed = JSON.parse(result.stdout);
        expect(parsed.integrityCheck.passed, item.id).toBe(true);
        expect(parsed.resolution.passed, item.id).toBe(false);
        expect(parsed.resolution.issues, item.id).toEqual(expect.arrayContaining([
          expect.objectContaining({
            severity: "error",
            code: item.code,
            message: expect.stringContaining(item.messagePart),
          }),
        ]));
      }

      const human = runRoleboxCli(["info", "bad-function", "--check"], {
        cwd: root,
        env,
      });
      expect(human.exitCode).toBe(1);
      expect(human.stderr).toBe("");
      expect(human.stdout).toContain("Resolution check FAILED");
      expect(human.stdout).toContain("[function-not-found]");
      expect(human.stdout).toContain("ghost-fn");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("fails --check for registered local roles with resolution errors or a missing source", () => {
    const { root, env, configDir } = setupRoot();
    try {
      const badRoleDir = join(root, "authored", "bad-local");
      mkdirSync(badRoleDir, { recursive: true });
      writeFileSync(
        join(badRoleDir, "role.yaml"),
        dump({
          name: "Bad Local",
          prompt: "You are a broken local role.",
          functions: ["ghost-fn"],
        }),
        "utf-8",
      );
      const missingRoleDir = join(root, "authored", "missing-local");
      writeLock(configDir, [
        {
          role: "bad-local",
          source: "local",
          sourcePath: badRoleDir,
          installedAt: "2025-01-01T00:00:00Z",
        },
        {
          role: "missing-local",
          source: "local",
          sourcePath: missingRoleDir,
          installedAt: "2025-01-01T00:00:00Z",
        },
      ]);

      const badJson = runRoleboxCli(["info", "local:bad-local", "--check", "--json"], {
        cwd: root,
        env,
      });
      expect(badJson.exitCode, badJson.stderr).toBe(1);
      expect(badJson.stderr).toBe("");
      const badParsed = JSON.parse(badJson.stdout);
      expect(badParsed).toMatchObject({
        role: "bad-local",
        source: "local",
        managed: true,
        sourcePath: badRoleDir,
        resolution: { passed: false },
      });
      expect(badParsed).not.toHaveProperty("integrityCheck");
      expect(badParsed.resolution.issues).toEqual(expect.arrayContaining([
        expect.objectContaining({
          severity: "error",
          code: "function-not-found",
          message: expect.stringContaining("ghost-fn"),
        }),
      ]));

      const badHuman = runRoleboxCli(["info", "local:bad-local", "--check"], {
        cwd: root,
        env,
      });
      expect(badHuman.exitCode).toBe(1);
      expect(badHuman.stderr).toBe("");
      expect(badHuman.stdout).toContain("Resolution check FAILED");
      expect(badHuman.stdout).toContain("[function-not-found]");
      expect(badHuman.stdout).toContain("ghost-fn");
      expect(badHuman.stdout).not.toContain("Integrity check");

      const missingJson = runRoleboxCli(["info", "local:missing-local", "--check", "--json"], {
        cwd: root,
        env,
      });
      expect(missingJson.exitCode, missingJson.stderr).toBe(1);
      expect(missingJson.stderr).toBe("");
      const missingParsed = JSON.parse(missingJson.stdout);
      expect(missingParsed).toMatchObject({
        role: "missing-local",
        source: "local",
        managed: true,
        sourcePath: missingRoleDir,
        resolution: { passed: false },
      });
      expect(missingParsed).not.toHaveProperty("integrityCheck");
      expect(missingParsed.resolution.issues).toEqual(expect.arrayContaining([
        expect.objectContaining({
          severity: "error",
          code: "role-directory-missing",
          message: expect.stringContaining("Role directory not found"),
        }),
      ]));

      const missingHuman = runRoleboxCli(["info", "local:missing-local", "--check"], {
        cwd: root,
        env,
      });
      expect(missingHuman.exitCode).toBe(1);
      expect(missingHuman.stderr).toBe("");
      expect(missingHuman.stdout).toContain("Resolution check FAILED");
      expect(missingHuman.stdout).toContain("[role-directory-missing]");
      expect(missingHuman.stdout).toContain("Role directory not found");
      expect(missingHuman.stdout).not.toContain("Integrity check");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("discovers a workspace unmanaged local role read-only through the real CLI", () => {
    const { root, env } = setupRoot();
    try {
      const workspace = join(root, "workspace");
      const roleDir = join(workspace, "rolebox", "workspace-role");
      mkdirSync(roleDir, { recursive: true });
      writeFileSync(
        join(roleDir, "role.yaml"),
        dump({ name: "Workspace Role", prompt: "You are a workspace role." }),
        "utf-8",
      );
      const notesPath = join(roleDir, "NOTES.md");
      writeFileSync(notesPath, "workspace notes\n", "utf-8");
      const roleYamlBefore = readFileSync(join(roleDir, "role.yaml"), "utf-8");

      const result = runRoleboxCli(["info", "workspace-role", "--json"], {
        cwd: workspace,
        env,
      });

      expect(result.exitCode, result.stderr).toBe(0);
      expect(result.stderr).toBe("");
      const parsed = JSON.parse(result.stdout);
      expect(parsed).toMatchObject({
        role: "workspace-role",
        source: "local",
        managed: false,
        sourcePath: roleDir,
        location: "workspace",
        path: roleDir,
        resolution: { passed: true, issues: [] },
      });
      expect(parsed).not.toHaveProperty("installedAt");
      expect(parsed).not.toHaveProperty("version");
      expect(parsed).not.toHaveProperty("registry");
      expect(existsSync(join(root, "config", "rolebox.lock"))).toBe(false);
      expect(existsSync(join(root, "config", "config.yaml"))).toBe(false);
      expect(readFileSync(join(roleDir, "role.yaml"), "utf-8")).toBe(roleYamlBefore);
      expect(readFileSync(notesPath, "utf-8")).toBe("workspace notes\n");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("handles a registry literally named local when no local registration exists", () => {
    const { root, env, configDir } = setupRoot();
    try {
      const installedDir = createInstalledRole(root, "local", "x", "1.0.0", {
        name: "Registry Local X",
        prompt: "You are registry x.",
      });
      writeLock(configDir, [{
        role: "x",
        registry: "local",
        version: "1.0.0",
        installedAt: "2024-01-01T00:00:00Z",
        integrity: "sha256-x",
      }]);

      const result = runRoleboxCli(["info", "local:x", "--json"], { cwd: root, env });
      expect(result.exitCode, result.stderr).toBe(0);
      expect(result.stderr).toBe("");
      const parsed = JSON.parse(result.stdout);
      expect(parsed).toMatchObject({
        role: "x",
        source: "registry",
        managed: true,
        registry: "local",
        version: "1.0.0",
        path: installedDir,
        name: "Registry Local X",
      });
      expect(parsed).not.toHaveProperty("sourcePath");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("selects the matching registry copy by @version in a mixed local+registry lock", () => {
    const { root, env, configDir } = setupRoot();
    try {
      const localDir = join(root, "authored", "shared-role");
      mkdirSync(localDir, { recursive: true });
      writeFileSync(
        join(localDir, "role.yaml"),
        dump({ name: "Local Shared", prompt: "You are the local copy." }),
        "utf-8",
      );
      const registryDir = createInstalledRole(root, "hub", "shared-role", "1.0.0", {
        name: "Registry Shared",
        prompt: "You are the registry copy.",
      });
      writeLock(configDir, [
        {
          role: "shared-role",
          registry: "hub",
          version: "1.0.0",
          installedAt: "2024-01-01T00:00:00Z",
          integrity: "sha256-shared",
        },
        {
          role: "shared-role",
          source: "local",
          sourcePath: localDir,
          installedAt: "2025-01-01T00:00:00Z",
        },
      ]);

      const result = runRoleboxCli(["info", "shared-role@1.0.0", "--json"], {
        cwd: root,
        env,
      });
      expect(result.exitCode, result.stderr).toBe(0);
      expect(result.stderr).toBe("");
      const parsed = JSON.parse(result.stdout);
      expect(parsed).toMatchObject({
        role: "shared-role",
        source: "registry",
        managed: true,
        registry: "hub",
        version: "1.0.0",
        path: registryDir,
        name: "Registry Shared",
      });
      expect(parsed).not.toHaveProperty("sourcePath");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("info local roles", () => {
  function makeLocalRoleDir(
    roleId: string,
    parent: string = join(tmpDir, "authored"),
    roleYaml: Record<string, unknown> = {},
  ): string {
    const dir = join(parent, roleId);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "role.yaml"),
      dump({
        name: "Local Role",
        description: "A local role",
        prompt: "You are a local role.",
        ...roleYaml,
      }),
      "utf-8",
    );
    return dir;
  }

  it("reports a registered local role with source info, resolution checks and JSON", async () => {
    const roleDir = makeLocalRoleDir("local-role");
    createLockFile([{
      role: "local-role",
      source: "local",
      sourcePath: roleDir,
      installedAt: "2025-01-01T00:00:00Z",
    }]);
    createSyncSymlink("local-role", roleDir);

    const prevExit = process.exitCode;
    process.exitCode = 0;
    try {
      const { info } = await importInfo();
      const json = captureLogs(() => info("local-role", true, true));
      await json.run();
      const parsed = JSON.parse(json.logs.join("\n"));
      expect(parsed).toMatchObject({
        role: "local-role",
        source: "local",
        managed: true,
        sourcePath: roleDir,
        installedAt: "2025-01-01T00:00:00Z",
        path: roleDir,
        name: "Local Role",
        description: "A local role",
        resolution: { passed: true, issues: [] },
        sync: { synced: true, symlinkValid: true },
      });
      expect(parsed).not.toHaveProperty("version");
      expect(parsed).not.toHaveProperty("registry");
      expect(parsed).not.toHaveProperty("integrity");
      expect(parsed).not.toHaveProperty("integrityCheck");
      expect(parsed.syncTargets.find((target: { target: string }) => target.target === "opencode"))
        .toMatchObject({
          target: "opencode",
          synced: true,
          symlinkValid: true,
          linkPath: join(syncTarget(), "local-role"),
        });
      expect(process.exitCode ?? 0).toBe(0);

      const human = captureLogs(() => info("local:local-role", false, false));
      await human.run();
      const output = human.logs.join("\n");
      expect(output).toContain("Local Role");
      expect(output).toContain("Source");
      expect(output).toContain(shortenPath(roleDir));
      expect(output).toContain("Symlinked");
    } finally {
      process.exitCode = prevExit;
    }
  });

  it("reports an active local source equal to the target role path", async () => {
    const roleDir = makeLocalRoleDir("active-local", syncTarget());
    createLockFile([{
      role: "active-local",
      source: "local",
      sourcePath: roleDir,
      installedAt: "2025-01-01T00:00:00Z",
    }]);

    const { info } = await importInfo();
    const json = captureLogs(() => info("active-local", true, false));
    await json.run();
    const parsed = JSON.parse(json.logs.join("\n"));
    expect(parsed).toMatchObject({
      role: "active-local",
      source: "local",
      managed: true,
      sourcePath: roleDir,
      path: roleDir,
      sync: { synced: true, symlinkValid: false },
    });
    expect(parsed.syncTargets.find((target: { target: string }) => target.target === "opencode"))
      .toMatchObject({
        target: "opencode",
        synced: true,
        symlinkValid: false,
        active: true,
      });

    const human = captureLogs(() => info("active-local", false, false));
    await human.run();
    expect(human.logs.join("\n")).toContain("Active directory");
  });

  it("uses local: selectors when a registry copy shares the role ID and rejects local versions", async () => {
    const localDir = makeLocalRoleDir("shared-role");
    const registryDir = createRoleDir("oh-my-role", "shared-role", "1.0.0", {
      name: "Registry Shared",
      prompt: "You are the registry copy.",
    });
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
        source: "local",
        sourcePath: localDir,
        installedAt: "2025-01-01T00:00:00Z",
      },
    ]);

    const { info } = await importInfo();
    await expect(info("shared-role", false, false)).rejects.toThrow(
      /Role 'shared-role' is installed from more than one source: oh-my-role, local — specify one/,
    );
    await expect(info("local:shared-role@1.0.0", false, false)).rejects.toThrow(
      /is a local role and has no versions; remove the @version specifier/,
    );

    const localJson = captureLogs(() => info("local:shared-role", true, false));
    await localJson.run();
    const parsedLocal = JSON.parse(localJson.logs.join("\n"));
    expect(parsedLocal).toMatchObject({
      role: "shared-role",
      source: "local",
      managed: true,
      sourcePath: localDir,
      path: localDir,
      name: "Local Role",
    });
    expect(parsedLocal).not.toHaveProperty("version");
    expect(parsedLocal).not.toHaveProperty("registry");

    const registryJson = captureLogs(() => info("oh-my-role:shared-role", true, false));
    await registryJson.run();
    const parsedRegistry = JSON.parse(registryJson.logs.join("\n"));
    expect(parsedRegistry).toMatchObject({
      role: "shared-role",
      source: "registry",
      managed: true,
      registry: "oh-my-role",
      version: "1.0.0",
      integrity: "sha256-a",
      path: registryDir,
    });
    expect(parsedRegistry).not.toHaveProperty("sourcePath");
  });

  it("inspects unmanaged harness roles read-only without writing the lock", async () => {
    const roleDir = makeLocalRoleDir("unmanaged-role", syncTarget());
    const lockFile = join(configDir(), "rolebox.lock");
    expect(existsSync(lockFile)).toBe(false);

    const { info } = await importInfo();
    const json = captureLogs(() => info("unmanaged-role", true, false));
    await json.run();
    const parsed = JSON.parse(json.logs.join("\n"));
    expect(parsed).toMatchObject({
      role: "unmanaged-role",
      source: "local",
      managed: false,
      sourcePath: roleDir,
      location: "opencode",
      path: roleDir,
      resolution: { passed: true },
    });
    expect(parsed).not.toHaveProperty("installedAt");
    expect(parsed).not.toHaveProperty("version");
    expect(parsed).not.toHaveProperty("registry");
    expect(parsed.syncTargets.find((target: { target: string }) => target.target === "opencode"))
      .toMatchObject({ target: "opencode", synced: true, symlinkValid: false, active: true });
    expect(existsSync(lockFile)).toBe(false);

    const human = captureLogs(() => info("unmanaged-role", false, false));
    await human.run();
    expect(human.logs.join("\n")).toContain("local (unmanaged: opencode)");
    expect(existsSync(lockFile)).toBe(false);
  });
});
