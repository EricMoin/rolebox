import { beforeEach as resetBeforeEach } from "vitest";
import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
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
let savedCodexHome: string | undefined;
let savedAntigravityConfigDir: string | undefined;
let savedHome: string | undefined;
let savedOpencodeConfigDir: string | undefined;

beforeEach(() => {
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
