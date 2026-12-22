import { beforeEach as resetBeforeEach } from "vitest";
import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from "vitest";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir, homedir } from "node:os";
import { dump } from "js-yaml";
import type { LockEntry } from "../../../src/cli/types.ts";
import { createDirSymlink } from "../../helpers/symlink.ts";

const statusConfigDir = mkdtempSync(join(tmpdir(), "rolebox-status-config-"));
const statusDataDir = mkdtempSync(join(tmpdir(), "rolebox-status-data-"));
process.env.XDG_CONFIG_HOME = statusConfigDir;
process.env.XDG_DATA_HOME = statusDataDir;

import { createPathsMockPayload } from "../../helpers/paths-mock.ts";

// Redirect every sync target under XDG_CONFIG_HOME so tests never touch a
// developer's real ~/.pi/agent, ~/.dsh or ~/.codex directories.
function targetBase(target: string): string {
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
    getSyncTarget: (target: string) => join(targetBase(target), "rolebox"),
    getTargetConfigDir: (target: string) => targetBase(target),
    getTargetSkillsDir: (target: string) => join(targetBase(target), "skills"),
  },
}));

afterAll(() => {
  rmSync(statusConfigDir, { recursive: true, force: true });
  rmSync(statusDataDir, { recursive: true, force: true });
});

let tmpDir: string;
let origExitCode: typeof process.exitCode;
let savedCodexHome: string | undefined;
let savedAntigravityConfigDir: string | undefined;
let savedHome: string | undefined;
let savedOpencodeConfigDir: string | undefined;

beforeEach(() => {
  origExitCode = process.exitCode;
  process.exitCode = 0;
  tmpDir = mkdtempSync(join(tmpdir(), "rolebox-status-test-"));
  process.env.XDG_CONFIG_HOME = tmpDir;
  process.env.XDG_DATA_HOME = tmpDir;
  // status() asks every platform descriptor for its integration status; the
  // codex descriptor reads <configDir>/config.toml, so point CODEX_HOME at the
  // temp dir and never at a developer's real ~/.codex. The opencode descriptor
  // resolves HOME's .opencode pair and OPENCODE_CONFIG_DIR at call time, so
  // redirect both away from a developer's real home too.
  savedCodexHome = process.env.CODEX_HOME;
  process.env.CODEX_HOME = join(tmpDir, "codex");
  savedAntigravityConfigDir = process.env.ANTIGRAVITY_CONFIG_DIR;
  process.env.ANTIGRAVITY_CONFIG_DIR = join(tmpDir, "antigravity");
  savedHome = process.env.HOME;
  process.env.HOME = join(tmpDir, "home");
  savedOpencodeConfigDir = process.env.OPENCODE_CONFIG_DIR;
  process.env.OPENCODE_CONFIG_DIR = join(tmpDir, "opencode-config-dir");
});

afterEach(() => {
  process.exitCode = origExitCode;
  delete process.env.XDG_CONFIG_HOME;
  delete process.env.XDG_DATA_HOME;
  if (savedCodexHome === undefined) delete process.env.CODEX_HOME;
  else process.env.CODEX_HOME = savedCodexHome;
  if (savedAntigravityConfigDir === undefined) delete process.env.ANTIGRAVITY_CONFIG_DIR;
  else process.env.ANTIGRAVITY_CONFIG_DIR = savedAntigravityConfigDir;
  if (savedHome === undefined) delete process.env.HOME;
  else process.env.HOME = savedHome;
  if (savedOpencodeConfigDir === undefined) delete process.env.OPENCODE_CONFIG_DIR;
  else process.env.OPENCODE_CONFIG_DIR = savedOpencodeConfigDir;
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

function opencodeConfigPath(): string {
  return join(tmpDir, "opencode", "opencode.jsonc");
}

function createLockFile(entries: LockEntry[]): void {
  mkdirSync(configDir(), { recursive: true });
  writeFileSync(lockPath(), dump({ version: 1, roles: entries }), "utf-8");
}

function createRoleDir(registry: string, roleId: string, version: string): string {
  const dir = join(rolesDir(), registry, `${roleId}@${version}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function createSyncSymlink(roleId: string, target: string): void {
  const syncDir = syncTarget();
  mkdirSync(syncDir, { recursive: true });
  createDirSymlink(target, join(syncDir, roleId));
}

function createSyncSymlinkFor(syncTarget: string, roleId: string, roleDir: string): void {
  const syncDir = join(targetBase(syncTarget), "rolebox");
  mkdirSync(syncDir, { recursive: true });
  createDirSymlink(roleDir, join(syncDir, roleId));
}

function createOpencodeConfig(plugins: string[]): void {
  const dir = join(tmpDir, "opencode");
  mkdirSync(dir, { recursive: true });
  writeFileSync(opencodeConfigPath(), JSON.stringify({ plugin: plugins }, null, 2), "utf-8");
}

async function importStatus() {
  return await import("../../../src/cli/commands/status.ts");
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

describe("status", () => {
  it("shows no roles message when lock is empty", async () => {
    createLockFile([]);
    const { status } = await importStatus();
    const { logs, run } = captureLogs(() => status(false, false));
    await run();
    expect(logs.some((l) => l.includes("No roles installed"))).toBe(true);
  });

  it("shows installed roles with sync status", async () => {
    const roleDir = createRoleDir("oh-my-role", "test-role", "1.0.0");
    writeFileSync(join(roleDir, "role.yaml"), dump({ name: "Test Role", description: "A test" }), "utf-8");
    createLockFile([{
      role: "test-role",
      registry: "oh-my-role",
      version: "1.0.0",
      installedAt: "2024-01-01T00:00:00Z",
      integrity: "sha256-abc",
    }]);
    createSyncSymlink("test-role", roleDir);

    const { status } = await importStatus();
    const { logs, run } = captureLogs(() => status(false, false));
    await run();

    const allOutput = logs.join("\n");
    expect(allOutput).toContain("test-role");
    expect(allOutput).toContain("1.0.0");
    expect(allOutput).toContain("synced");
  });

  it("detects unsynced roles", async () => {
    createRoleDir("oh-my-role", "unsynced-role", "1.0.0");
    createLockFile([{
      role: "unsynced-role",
      registry: "oh-my-role",
      version: "1.0.0",
      installedAt: "2024-01-01T00:00:00Z",
      integrity: "sha256-abc",
    }]);

    const { status } = await importStatus();
    const { logs, run } = captureLogs(() => status(false, false));
    await run();

    const allOutput = logs.join("\n");
    expect(allOutput).toContain("not synced");
  });

  it("detects plugin registration in opencode config", async () => {
    createLockFile([]);
    createOpencodeConfig(["rolebox@latest"]);

    const { status } = await importStatus();
    const { logs, run } = captureLogs(() => status(false, false));
    await run();

    const allOutput = logs.join("\n");
    expect(allOutput).toContain("registered");
  });

  it("warns when plugin is not registered", async () => {
    createLockFile([]);
    createOpencodeConfig(["some-other-plugin"]);

    const { status } = await importStatus();
    const { logs, run } = captureLogs(() => status(false, false));
    await run();

    const allOutput = logs.join("\n");
    expect(allOutput).toContain("not found");
  });

  it("outputs valid JSON with --json flag", async () => {
    createLockFile([{
      role: "json-test",
      registry: "oh-my-role",
      version: "2.0.0",
      installedAt: "2024-06-01T00:00:00Z",
      integrity: "sha256-xyz",
    }]);

    const { status } = await importStatus();
    const { logs, run } = captureLogs(() => status(false, true));
    await run();

    const parsed = JSON.parse(logs[0]);
    expect(parsed.roles).toBeInstanceOf(Array);
    expect(parsed.roles[0].role).toBe("json-test");
    expect(parsed.roles[0].version).toBe("2.0.0");
    expect(parsed.opencode).toBeDefined();
    expect(parsed.opencode.pluginRegistered).toBeDefined();
    // Every registered sync target must be reported.
    expect(parsed.targets).toBeInstanceOf(Array);
    const targetNames = parsed.targets.map((t: any) => t.target).sort();
    expect(targetNames).toEqual(["antigravity", "codex", "dsh", "opencode", "pi"]);
    for (const t of parsed.targets) {
      expect(typeof t.syncTarget).toBe("string");
      expect(typeof t.present).toBe("boolean");
      expect(t.roles).toBeInstanceOf(Array);
    }
  });

  it("shows pi and dsh integration sections, not just opencode", async () => {
    const roleDir = createRoleDir("oh-my-role", "multi-role", "1.0.0");
    createLockFile([{
      role: "multi-role",
      registry: "oh-my-role",
      version: "1.0.0",
      installedAt: "2024-01-01T00:00:00Z",
      integrity: "sha256-abc",
    }]);
    createSyncSymlink("multi-role", roleDir);

    const { status } = await importStatus();
    const { logs, run } = captureLogs(() => status(false, false));
    await run();

    const allOutput = logs.join("\n");
    expect(allOutput).toContain("OpenCode Integration");
    expect(allOutput).toContain("pi Integration");
    expect(allOutput).toContain("dsh Integration");
  });

  it("reports per-target sync counts in JSON", async () => {
    const roleDir = createRoleDir("oh-my-role", "count-role", "1.0.0");
    createLockFile([{
      role: "count-role",
      registry: "oh-my-role",
      version: "1.0.0",
      installedAt: "2024-01-01T00:00:00Z",
      integrity: "sha256-abc",
    }]);
    // Sync only to opencode; pi/dsh should report 0 synced.
    createSyncSymlink("count-role", roleDir);

    const { status } = await importStatus();
    const { logs, run } = captureLogs(() => status(false, true));
    await run();

    const parsed = JSON.parse(logs[0]);
    const oc = parsed.targets.find((t: any) => t.target === "opencode");
    const pi = parsed.targets.find((t: any) => t.target === "pi");
    expect(oc.syncedCount).toBe(1);
    expect(oc.totalCount).toBe(1);
    expect(pi.syncedCount).toBe(0);
    expect(pi.totalCount).toBe(1);
  });

  it("reports a role as synced when any registered target has it", async () => {
    const roleDir = createRoleDir("oh-my-role", "pi-only", "1.0.0");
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
      const { status } = await importStatus();
      const { logs, run } = captureLogs(() => status(false, true));
      await run();

      const parsed = JSON.parse(logs[0]);
      const role = parsed.roles.find((r: any) => r.role === "pi-only");
      expect(role.synced).toBe(true);
      expect(role.symlinkValid).toBe(true);
      const pi = parsed.targets.find((t: any) => t.target === "pi");
      expect(pi.syncedCount).toBe(1);
      // The deprecated opencode block must fall back to empty/false, not to
      // another target's state.
      expect(parsed.opencode).toEqual({
        syncTarget: "",
        pluginRegistered: false,
        skillSymlinks: [],
      });
    } finally {
      vi.doUnmock("../../../src/platform/registry.ts");
    }
  });

  it("handles missing config dir gracefully", async () => {
    const { status } = await importStatus();
    const { logs, run } = captureLogs(() => status(false, false));
    await run();

    const allOutput = logs.join("\n");
    expect(allOutput).toContain("Rolebox");
    expect(allOutput).toContain("No roles installed");
  });
});


// ── M14: multi-source identity, latest versions and link attribution ──

describe("status across sources (M14)", () => {
  function writeTwoSources(): void {
    mkdirSync(configDir(), { recursive: true });
    writeFileSync(
      join(configDir(), "config.yaml"),
      dump({
        registries: [
          { name: "source-a", url: "https://github.com/example/a", default: true },
          { name: "source-b", url: "https://github.com/example/b" },
        ],
      }),
      "utf-8",
    );
  }

  function manifestFor(name: string, version: string) {
    return {
      name,
      description: "d",
      url: "https://example.com",
      roles: {
        "shared-role": { version, description: "shared", tags: [] },
      },
    };
  }

  it("reports each copy's own latest version and link ownership", async () => {
    writeTwoSources();
    const dirA = createRoleDir("source-a", "shared-role", "1.0.0");
    createRoleDir("source-b", "shared-role", "2.5.0");
    createLockFile([
      { role: "shared-role", registry: "source-a", version: "1.0.0", installedAt: "2024-01-01T00:00:00Z", integrity: "sha256-a" },
      { role: "shared-role", registry: "source-b", version: "2.5.0", installedAt: "2024-01-01T00:00:00Z", integrity: "sha256-b" },
    ]);
    createSyncSymlink("shared-role", dirA);

    const fetchManifest = vi.fn(async (registry: { name: string }) =>
      registry.name === "source-a"
        ? manifestFor("source-a", "2.0.0")
        : manifestFor("source-b", "3.0.0"),
    );
    vi.doMock("../../../src/cli/registry-client", async (importOriginal) => ({
      ...(await importOriginal<typeof import("../../../src/cli/registry-client.ts")>()),
      fetchRegistryManifest: fetchManifest,
    }));
    try {
      const { status } = await importStatus();
      const { logs, run } = captureLogs(() => status(true, true));
      await run();
      const parsed = JSON.parse(logs.join("\n"));

      expect(parsed.roles).toHaveLength(2);
      const a = parsed.roles.find((r: any) => r.registry === "source-a");
      const b = parsed.roles.find((r: any) => r.registry === "source-b");
      expect(a.latestVersion).toBe("2.0.0");
      expect(b.latestVersion).toBe("3.0.0");
      expect(a.synced).toBe(true);
      expect(a.symlinkValid).toBe(true);
      expect(b.synced).toBe(false);
      expect(b.symlinkValid).toBe(false);

      const opencode = parsed.targets.find((t: any) => t.target === "opencode");
      expect(opencode.roles.filter((r: any) => r.role === "shared-role")).toHaveLength(2);
      const targetA = opencode.roles.find((r: any) => r.registry === "source-a");
      const targetB = opencode.roles.find((r: any) => r.registry === "source-b");
      expect(targetA).toMatchObject({ version: "1.0.0", synced: true, symlinkValid: true });
      expect(targetB).toMatchObject({ version: "2.5.0", synced: false, symlinkValid: false });

      expect(fetchManifest.mock.calls.map((call: any[]) => call[0].name)).toEqual(["source-a", "source-b"]);
      expect(process.exitCode ?? 0).toBe(0);
    } finally {
      vi.doUnmock("../../../src/cli/registry-client");
    }
  });

  it("shows both sources and their own update notices in human output", async () => {
    writeTwoSources();
    const dirA = createRoleDir("source-a", "shared-role", "1.0.0");
    createRoleDir("source-b", "shared-role", "2.5.0");
    createLockFile([
      { role: "shared-role", registry: "source-a", version: "1.0.0", installedAt: "2024-01-01T00:00:00Z", integrity: "sha256-a" },
      { role: "shared-role", registry: "source-b", version: "2.5.0", installedAt: "2024-01-01T00:00:00Z", integrity: "sha256-b" },
    ]);
    createSyncSymlink("shared-role", dirA);

    vi.doMock("../../../src/cli/registry-client", async (importOriginal) => ({
      ...(await importOriginal<typeof import("../../../src/cli/registry-client.ts")>()),
      fetchRegistryManifest: vi.fn(async (registry: { name: string }) =>
        registry.name === "source-a" ? manifestFor("source-a", "2.0.0") : manifestFor("source-b", "3.0.0"),
      ),
    }));
    try {
      const { status } = await importStatus();
      const { logs, run } = captureLogs(() => status(true, false));
      await run();
      const lines = logs.join("\n").split("\n").filter((line) => line.includes("shared-role"));
      // One installed-row per lock entry (plus maybe target hints avoid role names here).
      const installed = lines.filter((line) => line.includes("↑") || line.includes("not synced") || line.includes("synced"));
      expect(installed).toHaveLength(2);
      const aLine = installed.find((line) => line.includes("(source-a)"))!;
      const bLine = installed.find((line) => line.includes("(source-b)"))!;
      expect(aLine).toContain("1.0.0");
      expect(aLine).toContain("2.0.0 available");
      expect(bLine).toContain("2.5.0");
      expect(bLine).toContain("3.0.0 available");
    } finally {
      vi.doUnmock("../../../src/cli/registry-client");
    }
  });
});

resetBeforeEach(() => vi.resetModules());


// ── H4: display escaping and URL redaction ─────────────────────────

describe("status display safety", () => {
  function writeConfigWithHostileRegistry(): void {
    mkdirSync(configDir(), { recursive: true });
    writeFileSync(
      join(configDir(), "config.yaml"),
      dump({
        registries: [
          {
            name: "private\u001b[31mreg",
            url: "https://user:s3cret@example.com/roles",
          },
        ],
      }),
      "utf-8",
    );
  }

  function createHostileLock(): void {
    createLockFile([{
      role: "evil\u001b[31mrole",
      registry: "private\u001b[31mreg",
      version: "1.0\u0007",
      installedAt: "2024-01-01\u001bT00:00:00Z",
      integrity: "sha256-a",
    }]);
  }

  it("escapes lock/config fields in human output without raw controls", async () => {
    writeConfigWithHostileRegistry();
    createHostileLock();
    const { status } = await importStatus();
    const { logs, run } = captureLogs(() => status(false, false));
    await run();
    const output = logs.join("\n");

    // Strip the CLI's own ANSI styling before checking for injected controls.
    const unstyled = output.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");
    expect(unstyled).not.toContain("\u001b");
    expect(unstyled).not.toContain("\u0007");
    expect(output).toContain("evil\\x1B[31mrole");
    expect(output).toContain("private\\x1B[31mreg");
    expect(output).toContain("1.0\\x07");
  });

  it("redacts registry URLs in JSON while keeping lock fields parseable", async () => {
    writeConfigWithHostileRegistry();
    createHostileLock();
    const { status } = await importStatus();
    const { logs, run } = captureLogs(() => status(false, true));
    await run();
    const raw = logs.join("\n");
    expect(raw).not.toContain("s3cret");
    const parsed = JSON.parse(raw);
    const privateRegistry = parsed.registries.find((r: any) => r.name === "private\u001b[31mreg");
    expect(privateRegistry).toBeDefined();
    expect(privateRegistry.url).not.toContain("s3cret");
    expect(privateRegistry.url).toContain("***@example.com");
    expect(parsed.roles[0].role).toBe("evil\u001b[31mrole");
    expect(parsed.roles[0].version).toBe("1.0\u0007");
  });

  it("redacts unparseable registry URLs in JSON and escapes their controls", async () => {
    const RAW_CONTROL_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u2028\u2029]/;
    mkdirSync(configDir(), { recursive: true });
    writeFileSync(
      join(configDir(), "config.yaml"),
      dump({
        registries: [
          { name: "space-host", url: "https://EXAMPLE_USER:EXAMPLE_SECRET@exa mple.com/path" },
          { name: "broken-ipv6", url: "https://EXAMPLE_USER:EXAMPLE_SECRET@[bad]/path" },
          {
            name: "control",
            url: "https://EXAMPLE_USER:EXAMPLE_SECRET@exa\u001bmple.com/path\u2028",
          },
          { name: "space-username", url: "https://EXAMPLE_USER NAME@exa mple.com/path" },
          {
            name: "leading-authority-space",
            url: "https:// EXAMPLE_USER NAME:EXAMPLE_SECRET@exa mple.com/path",
          },
          { name: "normal", url: "https://github.com/acme/normal" },
        ],
      }),
      "utf-8",
    );
    createLockFile([]);
    const { status } = await importStatus();
    const { logs, run } = captureLogs(() => status(false, true));
    await run();
    const raw = logs.join("\n");
    expect(RAW_CONTROL_RE.test(raw)).toBe(false);
    expect(raw).not.toContain("EXAMPLE_USER");
    expect(raw).not.toContain("EXAMPLE_SECRET");
    const parsed = JSON.parse(raw);
    const byName = (name: string) => {
      const found = parsed.registries.find((r: any) => r.name === name);
      if (!found) throw new Error(`missing registry ${name}`);
      return found;
    };
    for (const name of [
      "space-host",
      "broken-ipv6",
      "control",
      "space-username",
      "leading-authority-space",
    ]) {
      const entry = byName(name);
      expect(entry.url, name).not.toContain("EXAMPLE_USER");
      expect(entry.url, name).not.toContain("EXAMPLE_SECRET");
      expect(entry.url, name).toContain("***@");
      expect(RAW_CONTROL_RE.test(entry.url), name).toBe(false);
    }
    expect(byName("space-host").url).toContain("exa mple.com/path");
    expect(byName("broken-ipv6").url).toContain("[bad]/path");
    expect(byName("control").url).toContain("\\x1B");
    expect(byName("control").url).toContain("\\x2028");
    expect(byName("space-username").url).toContain("https://***@exa mple.com/path");
    expect(byName("leading-authority-space").url).toContain("exa mple.com/path");
    expect(byName("normal").url).toBe("https://github.com/acme/normal");
  });

  it("redacts embedded URL credentials in non-URL JSON fields and keeps ordinary values", async () => {
    createLockFile([{
      role: "normal-role",
      registry: "https://EXAMPLE_USER:EXAMPLE_SECRET@example.com/a",
      version: "1.0.0",
      installedAt: "2024-01-01T00:00:00Z",
      integrity: "sha256-a",
    }]);
    const { status } = await importStatus();
    const { logs, run } = captureLogs(() => status(false, true));
    await run();
    const raw = logs.join("\n");
    expect(raw).not.toContain("EXAMPLE_USER");
    expect(raw).not.toContain("EXAMPLE_SECRET");
    const parsed = JSON.parse(raw);
    expect(parsed.roles[0].role).toBe("normal-role");
    expect(parsed.roles[0].version).toBe("1.0.0");
    expect(parsed.roles[0].registry).toContain("***@example.com/a");
    for (const target of parsed.targets) {
      expect(target.roles[0].registry).toContain("***@example.com/a");
      expect(target.roles[0].role).toBe("normal-role");
    }
  });
});

describe("status damaged lock handling (H4 advisory)", () => {
  const hostileRole = "../evil\u001b[31mrole";
  const hostileRegistry = "private\u0007reg";
  const hostileVersion = "1.0.0\u2028";
  const RAW_CONTROL_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u2028\u2029]/;

  function createUnusablePathLock(): void {
    createLockFile([{
      role: hostileRole,
      registry: hostileRegistry,
      version: hostileVersion,
      installedAt: "2024-01-01T00:00:00Z",
      integrity: "sha256-a",
    }]);
  }

  it("does not fail on an invalid role path segment and escapes human fields", async () => {
    createUnusablePathLock();
    const { status } = await importStatus();
    const { logs, run } = captureLogs(() => status(false, false));
    await run();
    const output = logs.join("\n");
    const unstyled = output.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");
    expect(RAW_CONTROL_RE.test(unstyled)).toBe(false);
    expect(output).toContain("../evil\\x1B[31mrole");
    expect(output).toContain("private\\x07reg");
    expect(output).toContain("1.0.0\\x2028");
    expect(output).toContain("not synced");
  });

  it("keeps JSON output parseable with raw fields for an invalid role path segment", async () => {
    createUnusablePathLock();
    const { status } = await importStatus();
    const { logs, run } = captureLogs(() => status(false, true));
    await run();
    const parsed = JSON.parse(logs.join("\n"));
    expect(parsed.roles).toHaveLength(1);
    expect(parsed.roles[0]).toMatchObject({
      role: hostileRole,
      registry: hostileRegistry,
      version: hostileVersion,
    });
    expect(parsed.targets.length).toBeGreaterThan(0);
    for (const target of parsed.targets) {
      expect(target.roles[0]).toMatchObject({
        role: hostileRole,
        registry: hostileRegistry,
        version: hostileVersion,
        synced: false,
        symlinkValid: false,
      });
    }
  });
});

describe("status concurrent registry fetches", () => {
  function deferred<T>(): {
    promise: Promise<T>;
    resolve: (value: T) => void;
    reject: (reason?: unknown) => void;
  } {
    let resolve!: (value: T) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

  function writeSources(): void {
    mkdirSync(configDir(), { recursive: true });
    writeFileSync(
      join(configDir(), "config.yaml"),
      dump({
        registries: [
          { name: "oh-my-role", url: "https://github.com/EricMoin/oh-my-role", default: true },
          { name: "source-a", url: "https://github.com/example/source-a" },
          { name: "source-b", url: "https://github.com/example/source-b" },
          { name: "source-c", url: "https://github.com/example/source-c" },
        ],
      }),
      "utf-8",
    );
  }

  function manifestFor(
    name: string,
    versions: Record<string, string>,
  ) {
    return {
      name,
      description: "d",
      url: `https://example.com/${name}`,
      roles: Object.fromEntries(
        Object.entries(versions).map(([roleId, version]) => [
          roleId,
          { version, description: roleId, tags: [] },
        ]),
      ),
    };
  }

  function captureBoth(): {
    events: Array<{ stream: "out" | "warn"; text: string }>;
    restore: () => void;
  } {
    const events: Array<{ stream: "out" | "warn"; text: string }> = [];
    const origLog = console.log;
    const origWarn = console.warn;
    console.log = (...args: unknown[]) => {
      events.push({ stream: "out", text: args.map(String).join(" ") });
    };
    console.warn = (...args: unknown[]) => {
      events.push({ stream: "warn", text: args.map(String).join(" ") });
    };
    return {
      events,
      restore: () => {
        console.log = origLog;
        console.warn = origWarn;
      },
    };
  }

  it("starts each unique registry fetch once concurrently and keeps out-of-order results attributed", async () => {
    writeSources();
    createLockFile([
      {
        role: "role-c1",
        registry: "source-c",
        version: "1.0.0",
        installedAt: "2024-01-01T00:00:00Z",
        integrity: "sha256-c1",
      },
      {
        role: "role-a1",
        registry: "source-a",
        version: "1.0.0",
        installedAt: "2024-01-01T00:00:00Z",
        integrity: "sha256-a1",
      },
      {
        role: "role-b1",
        registry: "source-b",
        version: "1.0.0",
        installedAt: "2024-01-01T00:00:00Z",
        integrity: "sha256-b1",
      },
      {
        role: "role-a2",
        registry: "source-a",
        version: "1.0.0",
        installedAt: "2024-01-01T00:00:00Z",
        integrity: "sha256-a2",
      },
    ]);
    const gates = new Map<string, ReturnType<typeof deferred<ReturnType<typeof manifestFor>>>>();
    const calls: string[] = [];
    const fetchManifest = vi.fn((registry: { name: string }) => {
      calls.push(registry.name);
      const gate = deferred<ReturnType<typeof manifestFor>>();
      gates.set(registry.name, gate);
      return gate.promise;
    });
    vi.doMock("../../../src/cli/registry-client", async (importOriginal) => ({
      ...(await importOriginal<typeof import("../../../src/cli/registry-client.ts")>()),
      fetchRegistryManifest: fetchManifest,
    }));
    const capture = captureBoth();
    try {
      const { status } = await importStatus();
      const pending = status(true, true);
      await Promise.resolve();
      expect(calls).toEqual(["source-c", "source-a", "source-b"]);
      expect(fetchManifest).toHaveBeenCalledTimes(3);

      gates.get("source-b")!.resolve(manifestFor("source-b", { "role-b1": "9.0.0" }));
      await Promise.resolve();
      gates.get("source-c")!.resolve(manifestFor("source-c", { "role-c1": "7.0.0" }));
      await Promise.resolve();
      gates
        .get("source-a")!
        .resolve(manifestFor("source-a", { "role-a1": "8.0.0", "role-a2": "8.5.0" }));
      await pending;
    } finally {
      capture.restore();
      vi.doUnmock("../../../src/cli/registry-client");
    }

    expect(process.exitCode ?? 0).toBe(0);
    expect(capture.events.filter((event) => event.stream === "warn")).toEqual([]);
    const stdout = capture.events
      .filter((event) => event.stream === "out")
      .map((event) => event.text)
      .join("\n");
    const parsed = JSON.parse(stdout);
    const latest = Object.fromEntries(
      parsed.roles.map((role: { registry: string; role: string; latestVersion?: string }) => [
        `${role.registry}:${role.role}`,
        role.latestVersion,
      ]),
    );
    expect(latest).toEqual({
      "source-c:role-c1": "7.0.0",
      "source-a:role-a1": "8.0.0",
      "source-b:role-b1": "9.0.0",
      "source-a:role-a2": "8.5.0",
    });
  });

  it("emits update-check warnings in first-appearance source order despite out-of-order failures", async () => {
    writeSources();
    createLockFile([
      {
        role: "role-a1",
        registry: "source-a",
        version: "1.0.0",
        installedAt: "2024-01-01T00:00:00Z",
        integrity: "sha256-a1",
      },
      {
        role: "role-b1",
        registry: "source-b",
        version: "1.0.0",
        installedAt: "2024-01-01T00:00:00Z",
        integrity: "sha256-b1",
      },
      {
        role: "role-a2",
        registry: "source-a",
        version: "1.0.0",
        installedAt: "2024-01-01T00:00:00Z",
        integrity: "sha256-a2",
      },
    ]);
    const gateA = deferred<ReturnType<typeof manifestFor>>();
    const calls: string[] = [];
    const fetchManifest = vi.fn((registry: { name: string }) => {
      calls.push(registry.name);
      if (registry.name === "source-a") return gateA.promise;
      return Promise.reject(new Error("source-b down"));
    });
    vi.doMock("../../../src/cli/registry-client", async (importOriginal) => ({
      ...(await importOriginal<typeof import("../../../src/cli/registry-client.ts")>()),
      fetchRegistryManifest: fetchManifest,
    }));
    const capture = captureBoth();
    try {
      const { status } = await importStatus();
      const pending = status(true, true);
      await Promise.resolve();
      expect(calls).toEqual(["source-a", "source-b"]);

      // source-b rejects immediately; source-a rejects afterwards. Warnings
      // must still follow lock first-appearance order (source-a, source-b).
      gateA.reject(new Error("source-a down"));
      await pending;
    } finally {
      capture.restore();
      vi.doUnmock("../../../src/cli/registry-client");
    }

    expect(process.exitCode).toBe(1);
    const warnings = capture.events
      .filter((event) => event.stream === "warn")
      .map((event) => event.text);
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toContain("source-a down");
    expect(warnings[1]).toContain("source-b down");
    const stdout = capture.events
      .filter((event) => event.stream === "out")
      .map((event) => event.text)
      .join("\n");
    const parsed = JSON.parse(stdout);
    expect(parsed.roles).toHaveLength(3);
    expect(parsed.roles.every((role: { latestVersion?: string }) => role.latestVersion === undefined)).toBe(true);
  });
});

describe("status --check-updates exit codes", () => {
  function writeConfig(registries: Array<{ name: string; url: string; default?: boolean }>): void {
    mkdirSync(configDir(), { recursive: true });
    writeFileSync(join(configDir(), "config.yaml"), dump({ registries }), "utf-8");
  }

  function captureWarns<T>(fn: () => Promise<T>): { warnings: string[]; run: () => Promise<T> } {
    const warnings: string[] = [];
    const origWarn = console.warn;
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map(String).join(" "));
    };
    return {
      warnings,
      run: async () => {
        try {
          return await fn();
        } finally {
          console.warn = origWarn;
        }
      },
    };
  }

  const cases: Array<{
    name: string;
    setup: () => void;
    warning: RegExp;
  }> = [
    {
      name: "a lock entry whose source is not configured",
      setup: () => {
        writeConfig([{ name: "oh-my-role", url: "https://example.com/registry.yaml" }]);
        createLockFile([{
          role: "orphan-role",
          registry: "missing-source",
          version: "1.0.0",
          installedAt: "2024-01-01T00:00:00Z",
          integrity: "sha256-a",
        }]);
      },
      warning: /could not check registry 'missing-source'.*source is not configured/,
    },
    {
      name: "a configured source whose check fails",
      setup: () => {
        writeConfig([{ name: "oh-my-role", url: "not-a-url" }]);
        createLockFile([{
          role: "checked-role",
          registry: "oh-my-role",
          version: "1.0.0",
          installedAt: "2024-01-01T00:00:00Z",
          integrity: "sha256-a",
        }]);
      },
      warning: /could not check oh-my-role for role updates/,
    },
  ];

  it.each(cases)("exits 1 while printing JSON for $name", async ({ setup, warning }) => {
    setup();
    const { status } = await importStatus();
    const { logs, run } = captureLogs(() => status(true, true));
    const { warnings, run: withWarn } = captureWarns(run);
    await withWarn();

    expect(process.exitCode).toBe(1);
    expect(warnings.some((line) => warning.test(line))).toBe(true);
    const parsed = JSON.parse(logs.join("\n"));
    expect(Array.isArray(parsed.roles)).toBe(true);
    expect(parsed.roles).toHaveLength(1);
  });

  it.each(cases)("exits 1 while printing human output for $name", async ({ setup, warning }) => {
    setup();
    process.exitCode = 0;
    const { status } = await importStatus();
    const { logs, run } = captureLogs(() => status(true, false));
    const { warnings, run: withWarn } = captureWarns(run);
    await withWarn();

    expect(process.exitCode).toBe(1);
    expect(warnings.some((line) => warning.test(line))).toBe(true);
    expect(logs.join("\n")).toContain("Installed Roles");
    expect(logs.join("\n")).toContain("Rolebox");
  });

  it("keeps exit code 0 when every requested update check succeeds", async () => {
    writeConfig([{ name: "oh-my-role", url: "https://github.com/EricMoin/oh-my-role", default: true }]);
    createLockFile([{
      role: "shared-role",
      registry: "oh-my-role",
      version: "1.0.0",
      installedAt: "2024-01-01T00:00:00Z",
      integrity: "sha256-a",
    }]);
    vi.doMock("../../../src/cli/registry-client", async (importOriginal) => ({
      ...(await importOriginal<typeof import("../../../src/cli/registry-client.ts")>()),
      fetchRegistryManifest: vi.fn(async () => ({
        name: "oh-my-role",
        description: "d",
        url: "https://example.com",
        roles: { "shared-role": { version: "2.0.0", description: "shared", tags: [] } },
      })),
    }));
    try {
      const { status } = await importStatus();
      const { logs, run } = captureLogs(() => status(true, true));
      await run();
      expect(process.exitCode ?? 0).toBe(0);
      const parsed = JSON.parse(logs.join("\n"));
      expect(parsed.roles[0].latestVersion).toBe("2.0.0");
    } finally {
      vi.doUnmock("../../../src/cli/registry-client");
    }
  });
});

describe("status --check-updates --no-cache", () => {
  function writeConfig(registries: Array<{ name: string; url: string; default?: boolean }>): void {
    mkdirSync(configDir(), { recursive: true });
    writeFileSync(join(configDir(), "config.yaml"), dump({ registries }), "utf-8");
  }

  it("passes noCache to each unique source fetch while preserving default behavior", async () => {
    writeConfig([
      { name: "oh-my-role", url: "https://github.com/EricMoin/oh-my-role", default: true },
      { name: "custom", url: "https://github.com/custom/registry" },
    ]);
    createLockFile([
      {
        role: "role-a",
        registry: "oh-my-role",
        version: "1.0.0",
        installedAt: "2024-01-01T00:00:00Z",
        integrity: "sha256-a",
      },
      {
        role: "role-b",
        registry: "custom",
        version: "1.0.0",
        installedAt: "2024-01-01T00:00:00Z",
        integrity: "sha256-b",
      },
    ]);
    const fetchMock = vi.fn(async (
      registry: { name: string },
      _ref?: string,
      _options?: { noCache?: boolean },
    ) => ({
      name: registry.name,
      description: `${registry.name} registry`,
      url: "https://example.com/registry.yaml",
      roles: {
        "role-a": { version: "2.0.0", description: "A", tags: [] },
        "role-b": { version: "2.0.0", description: "B", tags: [] },
      },
    }));
    vi.doMock("../../../src/cli/registry-client", async (importOriginal) => ({
      ...(await importOriginal<typeof import("../../../src/cli/registry-client.ts")>()),
      fetchRegistryManifest: fetchMock,
    }));
    try {
      const { status } = await importStatus();

      const defaultJson = captureLogs(() => status(true, true));
      await defaultJson.run();
      expect(fetchMock).toHaveBeenCalledTimes(2);
      for (const call of fetchMock.mock.calls) {
        expect(call[2]).toBeUndefined();
      }
      expect(JSON.parse(defaultJson.logs.join("\n")).roles).toEqual(expect.arrayContaining([
        expect.objectContaining({ role: "role-a", latestVersion: "2.0.0" }),
        expect.objectContaining({ role: "role-b", latestVersion: "2.0.0" }),
      ]));

      fetchMock.mockClear();
      process.exitCode = 0;
      const noCacheJson = captureLogs(() => status(true, true, true));
      await noCacheJson.run();
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(fetchMock.mock.calls.map((call) => call[0].name)).toEqual(["oh-my-role", "custom"]);
      for (const call of fetchMock.mock.calls) {
        expect(call[2]).toEqual({ noCache: true });
      }
      expect(JSON.parse(noCacheJson.logs.join("\n")).roles[0].latestVersion).toBe("2.0.0");

      fetchMock.mockClear();
      process.exitCode = 0;
      const human = captureLogs(() => status(true, false, true));
      await human.run();
      expect(human.logs.join("\n")).toContain("2.0.0 available");
      for (const call of fetchMock.mock.calls) {
        expect(call[2]).toEqual({ noCache: true });
      }
    } finally {
      vi.doUnmock("../../../src/cli/registry-client");
    }
  });
});

describe("status local roles", () => {
  function makeLocalRoleDir(name: string, parent: string): string {
    const dir = join(parent, name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "role.yaml"), dump({ name, description: "Local role" }), "utf-8");
    return dir;
  }

  it("reports a synced registered local role with source info in JSON and human output", async () => {
    const roleDir = makeLocalRoleDir("local-role", join(tmpDir, "authored"));
    createLockFile([{
      role: "local-role",
      source: "local",
      sourcePath: roleDir,
      installedAt: "2025-01-01T00:00:00Z",
    }]);
    createSyncSymlink("local-role", roleDir);

    const { status } = await importStatus();
    const json = captureLogs(() => status(false, true));
    await json.run();
    const parsed = JSON.parse(json.logs.join("\n"));
    expect(parsed.roles).toEqual([{
      role: "local-role",
      source: "local",
      managed: true,
      sourcePath: roleDir,
      installedAt: "2025-01-01T00:00:00Z",
      synced: true,
      symlinkValid: true,
    }]);
    const opencode = parsed.targets.find((target: { target: string }) => target.target === "opencode");
    expect(opencode.roles).toEqual([{
      role: "local-role",
      source: "local",
      managed: true,
      sourcePath: roleDir,
      synced: true,
      symlinkValid: true,
    }]);
    expect(opencode.syncedCount).toBe(1);
    expect(opencode.totalCount).toBe(1);

    const human = captureLogs(() => status(false, false));
    await human.run();
    const output = human.logs.join("\n");
    expect(output).toContain("local-role");
    expect(output).toContain("(local)");
    expect(output).toContain("synced");
    expect(output).toContain(roleDir);
  });

  it("reports an active local source equal to the target role path", async () => {
    const roleDir = makeLocalRoleDir("active-local", syncTarget());
    createLockFile([{
      role: "active-local",
      source: "local",
      sourcePath: roleDir,
      installedAt: "2025-01-01T00:00:00Z",
    }]);

    const { status } = await importStatus();
    const json = captureLogs(() => status(false, true));
    await json.run();
    const parsed = JSON.parse(json.logs.join("\n"));
    expect(parsed.roles[0]).toMatchObject({
      role: "active-local",
      source: "local",
      managed: true,
      sourcePath: roleDir,
      synced: true,
      symlinkValid: false,
      active: true,
    });
    const opencode = parsed.targets.find((target: { target: string }) => target.target === "opencode");
    expect(opencode.roles[0]).toMatchObject({
      role: "active-local",
      source: "local",
      managed: true,
      sourcePath: roleDir,
      synced: true,
      symlinkValid: false,
      active: true,
    });
    expect(opencode.syncedCount).toBe(1);

    const human = captureLogs(() => status(false, false));
    await human.run();
    const output = human.logs.join("\n");
    expect(output).toContain("(local)");
    expect(output).toContain("active");
    expect(output).toContain(roleDir);
  });

  it("shows discovered harness roles with location and without registering them", async () => {
    const roleDir = makeLocalRoleDir("unmanaged-role", syncTarget());
    createLockFile([]);
    const before = readFileSync(lockPath(), "utf-8");

    const { status } = await importStatus();
    const json = captureLogs(() => status(false, true));
    await json.run();
    const parsed = JSON.parse(json.logs.join("\n"));
    expect(parsed.roles).toHaveLength(1);
    expect(parsed.roles[0]).toMatchObject({
      role: "unmanaged-role",
      source: "local",
      managed: false,
      sourcePath: roleDir,
      location: "opencode",
      active: true,
    });
    expect(parsed.roles[0]).not.toHaveProperty("installedAt");
    const opencode = parsed.targets.find((target: { target: string }) => target.target === "opencode");
    expect(opencode.roles).toContainEqual(expect.objectContaining({
      role: "unmanaged-role",
      source: "local",
      managed: false,
      sourcePath: roleDir,
      active: true,
    }));
    expect(opencode.syncedCount).toBe(1);

    const human = captureLogs(() => status(false, false));
    await human.run();
    expect(human.logs.join("\n")).toContain("(local, unmanaged: opencode)");
    expect(readFileSync(lockPath(), "utf-8")).toBe(before);
  });

  it("shows discovered workspace roles in the top-level role list without registering them", async () => {
    const savedCwd = process.cwd();
    const workspace = join(tmpDir, "workspace");
    const roleDir = makeLocalRoleDir("workspace-role", join(workspace, "rolebox"));
    process.chdir(workspace);
    try {
      createLockFile([]);
      const before = readFileSync(lockPath(), "utf-8");
      const { status } = await importStatus();
      const json = captureLogs(() => status(false, true));
      await json.run();
      const parsed = JSON.parse(json.logs.join("\n"));
      expect(parsed.roles).toHaveLength(1);
      expect(parsed.roles[0]).toMatchObject({
        role: "workspace-role",
        source: "local",
        managed: false,
        sourcePath: roleDir,
        location: "workspace",
        active: true,
      });
      expect(readFileSync(lockPath(), "utf-8")).toBe(before);
    } finally {
      process.chdir(savedCwd);
    }
  });

  it("does not fetch registries when --check-updates only has local entries", async () => {
    const roleDir = makeLocalRoleDir("local-only", join(tmpDir, "authored"));
    createLockFile([{
      role: "local-only",
      source: "local",
      sourcePath: roleDir,
      installedAt: "2025-01-01T00:00:00Z",
    }]);
    const fetchManifest = vi.fn(async () => {
      throw new Error("local entries must not fetch registries");
    });
    vi.doMock("../../../src/cli/registry-client", async (importOriginal) => ({
      ...(await importOriginal<typeof import("../../../src/cli/registry-client.ts")>()),
      fetchRegistryManifest: fetchManifest,
    }));
    try {
      const { status } = await importStatus();
      const json = captureLogs(() => status(true, true));
      await json.run();
      expect(fetchManifest).not.toHaveBeenCalled();
      expect(process.exitCode ?? 0).toBe(0);
      const parsed = JSON.parse(json.logs.join("\n"));
      expect(parsed.roles[0]).toMatchObject({
        role: "local-only",
        source: "local",
        managed: true,
        sourcePath: roleDir,
      });
      expect(parsed.roles[0]).not.toHaveProperty("latestVersion");
    } finally {
      vi.doUnmock("../../../src/cli/registry-client");
    }
  });
});
