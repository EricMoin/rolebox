import { beforeEach as resetBeforeEach } from "vitest";
import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir, homedir } from "node:os";
import { load, dump } from "js-yaml";
import type { RegistryManifest } from "../../../src/cli/types.ts";

const updConfigDir = mkdtempSync(join(tmpdir(), "rolebox-update-mod-config-"));
const updDataDir = mkdtempSync(join(tmpdir(), "rolebox-update-mod-data-"));
process.env.XDG_CONFIG_HOME = updConfigDir;
process.env.XDG_DATA_HOME = updDataDir;

import { createPathsMockPayload } from "../../helpers/paths-mock.ts";

vi.doMock("../../../src/cli/paths", () => createPathsMockPayload({
  extra: {
    getSyncTarget: (target: string) => {
      if (target === "opencode") {
        const xdg = process.env.XDG_CONFIG_HOME;
        if (xdg) return join(xdg, "opencode", "rolebox");
        return join(homedir(), ".config", "opencode", "rolebox");
      }
      throw new Error(`Unknown sync target: "${target}". Supported targets: opencode`);
    },
  },
}));
const { compareVersions } = await import("../../../src/cli/commands/update.ts");

afterAll(() => {
  rmSync(updConfigDir, { recursive: true, force: true });
  rmSync(updDataDir, { recursive: true, force: true });
});



const mockFetchManifest = vi.fn();
const mockDownloadRole = vi.fn();
const mockComputeIntegrity = vi.fn();

const sampleManifest: RegistryManifest = {
  name: "oh-my-role",
  description: "Official role registry",
  url: "https://github.com/EricMoin/oh-my-role",
  roles: {
    "software-architect": {
      version: "2.0.0",
      description: "Software architect role",
      tags: ["architecture"],
    },
    "code-reviewer": {
      version: "2.0.0",
      description: "Code reviewer role",
      tags: ["review"],
    },
  },
};

let tmpConfigDir: string;
let tmpDataDir: string;
let tmpExtractedDir: string;
let origExitCode: typeof process.exitCode;

beforeEach(() => {
  origExitCode = process.exitCode;
  process.exitCode = 0;
  tmpConfigDir = mkdtempSync(join(tmpdir(), "rolebox-update-config-"));
  tmpDataDir = mkdtempSync(join(tmpdir(), "rolebox-update-data-"));
  tmpExtractedDir = mkdtempSync(join(tmpdir(), "rolebox-update-extracted-"));

  process.env.XDG_CONFIG_HOME = tmpConfigDir;
  process.env.XDG_DATA_HOME = tmpDataDir;

  vi.doMock("../../../src/cli/registry-client", async () => ({
    ...await vi.importActual<typeof import("../../../src/cli/registry-client.ts")>("../../../src/cli/registry-client.ts"),
    fetchRegistryManifest: mockFetchManifest,
    downloadRole: mockDownloadRole,
    computeIntegrity: mockComputeIntegrity,
  }));

  const unimplemented = (name: string) => () => {
    throw new Error(`${name} called without mock implementation`);
  };
  mockFetchManifest.mockImplementation(unimplemented("fetchRegistryManifest"));
  mockDownloadRole.mockImplementation(unimplemented("downloadRole"));
  mockComputeIntegrity.mockImplementation(unimplemented("computeIntegrity"));
});

afterEach(() => {
  process.exitCode = origExitCode;
  delete process.env.XDG_CONFIG_HOME;
  delete process.env.XDG_DATA_HOME;
  rmSync(tmpConfigDir, { recursive: true, force: true });
  rmSync(tmpDataDir, { recursive: true, force: true });
  try {
    rmSync(tmpExtractedDir, { recursive: true, force: true });
  } catch {
    /* already gone */
  }
});

function createMockExtractedDir(roleId: string): string {
  const dir = join(tmpExtractedDir, `mock-${roleId}-${Date.now()}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "role.yaml"), `name: ${roleId}\ndescription: Test role\n`, "utf-8");
  return dir;
}

async function importUpdate() {
  return await import("../../../src/cli/commands/update.ts");
}

function setupConfig(registries: Array<{ name: string; url: string; default?: boolean }>) {
  const configDir = join(tmpConfigDir, "rolebox");
  mkdirSync(configDir, { recursive: true });
  writeFileSync(join(configDir, "config.yaml"), dump({ registries }), "utf-8");
}

function setupLock(entries: Array<{
  role: string;
  registry: string;
  version: string;
  installedAt?: string;
  integrity?: string;
}>) {
  const configDir = join(tmpConfigDir, "rolebox");
  mkdirSync(configDir, { recursive: true });
  writeFileSync(
    join(configDir, "rolebox.lock"),
    dump({
      version: 1,
      roles: entries.map((e) => ({
        role: e.role,
        registry: e.registry,
        version: e.version,
        installedAt: e.installedAt ?? "2025-01-01T00:00:00.000Z",
        integrity: e.integrity ?? "sha256-abc123",
      })),
    }),
    "utf-8",
  );
}

function setupLockEntries(entries: Array<Record<string, unknown>>): void {
  const configDir = join(tmpConfigDir, "rolebox");
  mkdirSync(configDir, { recursive: true });
  writeFileSync(
    join(configDir, "rolebox.lock"),
    dump({ version: 1, roles: entries }),
    "utf-8",
  );
}

function captureLogs(fn: () => Promise<void>): { logs: string[]; run: () => Promise<void> } {
  const logs: string[] = [];
  const origLog = console.log;
  const origWarn = console.warn;
  console.log = (...args: any[]) => {
    logs.push(args[0]);
    origLog.apply(console, args as any);
  };
  console.warn = (...args: any[]) => {
    logs.push(args[0]);
    origWarn.apply(console, args as any);
  };
  return {
    logs,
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

describe("compareVersions", () => {
  it("returns negative when a < b", () => {
    expect(compareVersions("1.0.0", "1.1.0")).toBeLessThan(0);
  });

  it("returns positive when a > b", () => {
    expect(compareVersions("1.1.0", "1.0.0")).toBeGreaterThan(0);
  });

  it("returns 0 when versions are equal", () => {
    expect(compareVersions("1.0.0", "1.0.0")).toBe(0);
  });

  it("detects major version difference", () => {
    expect(compareVersions("2.0.0", "1.9.9")).toBeGreaterThan(0);
    expect(compareVersions("1.9.9", "2.0.0")).toBeLessThan(0);
  });

  it("compares minor/patch correctly even with different digit counts", () => {
    expect(compareVersions("1.0.5", "1.0.10")).toBeLessThan(0);
    expect(compareVersions("1.10.0", "1.2.0")).toBeGreaterThan(0);
  });

  it("treats missing version parts as 0", () => {
    expect(compareVersions("1.0", "1.0.0")).toBe(0);
    expect(compareVersions("1.0.1", "1.0")).toBeGreaterThan(0);
  });

  it("orders prereleases below the corresponding release", () => {
    expect(compareVersions("1.2.0", "1.2.0-beta.1")).toBeGreaterThan(0);
    expect(compareVersions("1.2.0-beta.1", "1.2.0")).toBeLessThan(0);
  });

  it("compares prerelease identifiers numerically and lexically per semver", () => {
    const ordered = [
      "1.0.0-alpha",
      "1.0.0-alpha.1",
      "1.0.0-alpha.beta",
      "1.0.0-beta",
      "1.0.0-beta.2",
      "1.0.0-beta.11",
      "1.0.0-rc.1",
      "1.0.0",
    ];
    for (let i = 0; i < ordered.length - 1; i++) {
      expect(compareVersions(ordered[i]!, ordered[i + 1]!)).toBeLessThan(0);
      expect(compareVersions(ordered[i + 1]!, ordered[i]!)).toBeGreaterThan(0);
    }
    expect(compareVersions("1.0.0-rc.10", "1.0.0-rc.2")).toBeGreaterThan(0);
    expect(compareVersions("1.0.0-beta.2", "1.0.0-beta.1")).toBeGreaterThan(0);
    expect(compareVersions("1.0.0-beta.1", "1.0.0-beta.1")).toBe(0);
  });

  it("tolerates a leading v and ignores build metadata", () => {
    expect(compareVersions("v1.0.0", "1.0.0")).toBe(0);
    expect(compareVersions("V2.1.0", "2.1.0")).toBe(0);
    expect(compareVersions("v1.2.0", "1.2.0-beta.1")).toBeGreaterThan(0);
    expect(compareVersions("1.0.0+abc", "1.0.0+xyz")).toBe(0);
    expect(compareVersions("1.0.0-beta.1+build", "1.0.0-beta.1")).toBe(0);
  });
});

describe("update", () => {
  it("updates role when newer version available in manifest", async () => {
    setupConfig([{ name: "oh-my-role", url: "https://github.com/EricMoin/oh-my-role" }]);
    setupLock([{ role: "software-architect", registry: "oh-my-role", version: "1.0.0" }]);

    mockFetchManifest.mockImplementation(async () => sampleManifest);
    mockDownloadRole.mockImplementation(async () => createMockExtractedDir("software-architect"));
    mockComputeIntegrity.mockImplementation(async () => "sha256-abc123");

    const { update } = await importUpdate();
    await update(undefined, false);

    const expectedPath = join(tmpDataDir, "rolebox", "roles", "oh-my-role", "software-architect@2.0.0");
    expect(existsSync(expectedPath)).toBe(true);

    const lockPath = join(tmpConfigDir, "rolebox", "rolebox.lock");
    const parsed = load(readFileSync(lockPath, "utf-8")) as any;
    expect(parsed.roles).toHaveLength(1);
    expect(parsed.roles[0].version).toBe("2.0.0");
    expect(process.exitCode ?? 0).toBe(0);
  });

  it("does not update when already at latest version", async () => {
    setupConfig([{ name: "oh-my-role", url: "https://github.com/EricMoin/oh-my-role" }]);
    setupLock([{ role: "software-architect", registry: "oh-my-role", version: "2.0.0" }]);

    mockFetchManifest.mockImplementation(async () => sampleManifest);
    // downloadRole should NOT be called

    const { update } = await importUpdate();
    const { logs, run } = captureLogs(async () => {
      await update(undefined, false);
    });
    await run();

    expect(logs.some((c) => c.includes("already up to date"))).toBe(true);
    expect(logs.some((c) => c.includes("Updated"))).toBe(false);
  });

  it("shows message when specific role is not installed", async () => {
    setupConfig([{ name: "oh-my-role", url: "https://github.com/EricMoin/oh-my-role" }]);

    const { update } = await importUpdate();
    const { logs, run } = captureLogs(async () => {
      await update("nonexistent-role", false);
    });
    await run();

    expect(logs.some((c) => c.includes("not installed"))).toBe(true);
    expect(process.exitCode).toBe(1);
  });

  it("shows message when no roles are installed at all", async () => {
    setupConfig([{ name: "oh-my-role", url: "https://github.com/EricMoin/oh-my-role" }]);

    const { update } = await importUpdate();
    const { logs, run } = captureLogs(async () => {
      await update(undefined, false);
    });
    await run();

    expect(logs.some((c) => c.includes("No roles installed"))).toBe(true);
    expect(process.exitCode ?? 0).toBe(0);
  });

  it("updates only the specified role", async () => {
    setupConfig([{ name: "oh-my-role", url: "https://github.com/EricMoin/oh-my-role" }]);
    setupLock([
      { role: "software-architect", registry: "oh-my-role", version: "1.0.0" },
      { role: "code-reviewer", registry: "oh-my-role", version: "1.0.0" },
    ]);

    mockFetchManifest.mockImplementation(async () => sampleManifest);
    mockDownloadRole.mockImplementation(async () => createMockExtractedDir("software-architect"));
    mockComputeIntegrity.mockImplementation(async () => "sha256-abc123");

    const { update } = await importUpdate();
    await update("software-architect", false);

    const archPath = join(tmpDataDir, "rolebox", "roles", "oh-my-role", "software-architect@2.0.0");
    expect(existsSync(archPath)).toBe(true);

    const reviewerPath = join(tmpDataDir, "rolebox", "roles", "oh-my-role", "code-reviewer@2.0.0");
    expect(existsSync(reviewerPath)).toBe(false);

    const lockPath = join(tmpConfigDir, "rolebox", "rolebox.lock");
    const parsed = load(readFileSync(lockPath, "utf-8")) as any;
    const arch = parsed.roles.find((r: any) => r.role === "software-architect");
    const reviewer = parsed.roles.find((r: any) => r.role === "code-reviewer");

    expect(arch.version).toBe("2.0.0");
    expect(reviewer.version).toBe("1.0.0");
  });

  it("updates all roles when no arg (mixed: some newer, some not)", async () => {
    setupConfig([{ name: "oh-my-role", url: "https://github.com/EricMoin/oh-my-role" }]);
    setupLock([
      { role: "software-architect", registry: "oh-my-role", version: "1.0.0" },
      { role: "code-reviewer", registry: "oh-my-role", version: "2.0.0" },
    ]);

    mockFetchManifest.mockImplementation(async () => sampleManifest);
    mockDownloadRole.mockImplementation(async () => createMockExtractedDir("any-role"));
    mockComputeIntegrity.mockImplementation(async () => "sha256-abc123");

    const { update } = await importUpdate();
    const { logs, run } = captureLogs(async () => {
      await update(undefined, false);
    });
    await run();

    expect(logs.some((c) => c.includes("Updated 1 roles"))).toBe(true);
    expect(logs.some((c) => c.includes("1 already up to date"))).toBe(true);
  });

  it("prints sync hint after successful update", async () => {
    setupConfig([{ name: "oh-my-role", url: "https://github.com/EricMoin/oh-my-role" }]);
    setupLock([{ role: "software-architect", registry: "oh-my-role", version: "1.0.0" }]);

    mockFetchManifest.mockImplementation(async () => sampleManifest);
    mockDownloadRole.mockImplementation(async () => createMockExtractedDir("software-architect"));
    mockComputeIntegrity.mockImplementation(async () => "sha256-abc123");

    const { update } = await importUpdate();
    const { logs, run } = captureLogs(async () => {
      await update(undefined, false);
    });
    await run();

    expect(logs.some((c) => c.includes("rolebox sync"))).toBe(true);
  });

  it("skips role when registry not found in config", async () => {
    setupConfig([{ name: "oh-my-role", url: "https://github.com/EricMoin/oh-my-role" }]);
    setupLock([{ role: "old-role", registry: "deleted-registry", version: "1.0.0" }]);

    const { update } = await importUpdate();
    const { logs, run } = captureLogs(async () => {
      await update(undefined, false);
    });
    await run();

    expect(logs.some((c) => c.includes("not found in config"))).toBe(true);
    expect(process.exitCode).toBe(1);
  });

  it("sets exit code 1 when a locked role is missing from the fetched manifest", async () => {
    setupConfig([{ name: "oh-my-role", url: "https://github.com/EricMoin/oh-my-role" }]);
    setupLock([{ role: "removed-role", registry: "oh-my-role", version: "1.0.0" }]);
    mockFetchManifest.mockImplementation(async () => sampleManifest);

    const { update } = await importUpdate();
    const { logs, run } = captureLogs(async () => {
      await update(undefined, false);
    });
    await run();

    expect(process.exitCode).toBe(1);
    expect(
      logs.some((line) =>
        line.includes("Warning: role 'removed-role' not found in registry 'oh-my-role', skipping"),
      ),
    ).toBe(true);
    expect(logs.some((line) => line.includes("Updated"))).toBe(false);
  });

  it("keeps exit code 1 on a partial failure while still updating the healthy role", async () => {
    setupConfig([{ name: "oh-my-role", url: "https://github.com/EricMoin/oh-my-role" }]);
    setupLock([
      { role: "software-architect", registry: "oh-my-role", version: "1.0.0" },
      { role: "orphaned-role", registry: "deleted-registry", version: "1.0.0" },
    ]);

    mockFetchManifest.mockImplementation(async () => sampleManifest);
    mockDownloadRole.mockImplementation(async () => createMockExtractedDir("software-architect"));
    mockComputeIntegrity.mockImplementation(async () => "sha256-abc123");

    const { update } = await importUpdate();
    const { logs, run } = captureLogs(async () => {
      await update(undefined, false);
    });
    await run();

    expect(process.exitCode).toBe(1);
    expect(logs.some((line) => line.includes("not found in config"))).toBe(true);
    expect(logs.some((line) => line.includes("Updated software-architect"))).toBe(true);
    expect(existsSync(join(tmpDataDir, "rolebox", "roles", "oh-my-role", "software-architect@2.0.0"))).toBe(true);
  });
});

describe("update across sources", () => {
  const customManifest: RegistryManifest = {
    name: "custom",
    description: "Custom registry",
    url: "https://github.com/custom/registry",
    roles: {
      "software-architect": {
        version: "3.0.0",
        description: "Software architect role",
        tags: ["architecture"],
      },
    },
  };

  function twoSources(): void {
    setupConfig([
      { name: "oh-my-role", url: "https://github.com/EricMoin/oh-my-role", default: true },
      { name: "custom", url: "https://github.com/custom/registry" },
    ]);
  }

  function lockPath(): string {
    return join(tmpConfigDir, "rolebox", "rolebox.lock");
  }

  function versionsBySource(): Record<string, string> {
    const parsed = load(readFileSync(lockPath(), "utf-8")) as any;
    return Object.fromEntries(parsed.roles.map((r: any) => [r.registry, r.version]));
  }

  it("updates every installed copy when a bare role is named", async () => {
    twoSources();
    setupLock([
      { role: "software-architect", registry: "oh-my-role", version: "1.0.0" },
      { role: "software-architect", registry: "custom", version: "2.0.0" },
    ]);

    mockFetchManifest.mockImplementation(async (registry: { name: string }) =>
      registry.name === "custom" ? customManifest : sampleManifest,
    );
    mockDownloadRole.mockImplementation(async () => createMockExtractedDir("software-architect"));
    mockComputeIntegrity.mockImplementation(async () => "sha256-abc123");

    const { update } = await importUpdate();
    const { logs, run } = captureLogs(async () => {
      await update("software-architect", false);
    });
    await run();

    expect(
      logs.some((l) => l.includes("✓ Updated software-architect (oh-my-role) from 1.0.0 to 2.0.0")),
    ).toBe(true);
    expect(
      logs.some((l) => l.includes("✓ Updated software-architect (custom) from 2.0.0 to 3.0.0")),
    ).toBe(true);

    expect(versionsBySource()).toEqual({ "oh-my-role": "2.0.0", custom: "3.0.0" });
    expect(
      existsSync(join(tmpDataDir, "rolebox", "roles", "custom", "software-architect@3.0.0")),
    ).toBe(true);
  });

  it("updates only the copy named by a registry:role spec", async () => {
    twoSources();
    setupLock([
      { role: "software-architect", registry: "oh-my-role", version: "1.0.0" },
      { role: "software-architect", registry: "custom", version: "2.0.0" },
    ]);

    mockFetchManifest.mockImplementation(async (registry: { name: string }) =>
      registry.name === "custom" ? customManifest : sampleManifest,
    );
    mockDownloadRole.mockImplementation(async () => createMockExtractedDir("software-architect"));
    mockComputeIntegrity.mockImplementation(async () => "sha256-abc123");

    const { update } = await importUpdate();
    const { logs, run } = captureLogs(async () => {
      await update("custom:software-architect", false);
    });
    await run();

    expect(logs.some((l) => l.includes("✓ Updated software-architect (custom) from 2.0.0 to 3.0.0"))).toBe(true);
    expect(logs.some((l) => l.includes("Updated 1 roles"))).toBe(true);

    expect(versionsBySource()).toEqual({ "oh-my-role": "1.0.0", custom: "3.0.0" });
  });
});

describe("update install transaction regressions", () => {
  function installedPath(registry: string, role: string, version: string): string {
    return join(tmpDataDir, "rolebox", "roles", registry, `${role}@${version}`);
  }

  function createInstalled(registry: string, role: string, version: string): string {
    const dir = installedPath(registry, role, version);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "role.yaml"), `name: ${role}\nold: ${version}\n`, "utf-8");
    return dir;
  }

  function manifestWithIntegrity(integrity: string): RegistryManifest {
    return {
      ...sampleManifest,
      roles: {
        ...sampleManifest.roles,
        "software-architect": {
          ...sampleManifest.roles["software-architect"]!,
          integrity,
        },
      },
    };
  }

  function lockVersions(): Array<{ role: string; registry: string; version: string }> {
    const lockPath = join(tmpConfigDir, "rolebox", "rolebox.lock");
    return (load(readFileSync(lockPath, "utf-8")) as any).roles;
  }

  it("removes the previous version directory after a successful update", async () => {
    setupConfig([{ name: "oh-my-role", url: "https://github.com/EricMoin/oh-my-role" }]);
    setupLock([{ role: "software-architect", registry: "oh-my-role", version: "1.0.0" }]);
    const oldDir = createInstalled("oh-my-role", "software-architect", "1.0.0");

    mockFetchManifest.mockImplementation(async () => sampleManifest);
    mockDownloadRole.mockImplementation(async () => createMockExtractedDir("software-architect"));
    mockComputeIntegrity.mockImplementation(async () => "sha256-abc123");

    const { update } = await importUpdate();
    await update(undefined, false);

    expect(existsSync(oldDir)).toBe(false);
    expect(existsSync(installedPath("oh-my-role", "software-architect", "2.0.0"))).toBe(true);
    expect(lockVersions()).toEqual([
      expect.objectContaining({ role: "software-architect", registry: "oh-my-role", version: "2.0.0" }),
    ]);
  });

  it("reports a verifying failure and leaves the old version and lock intact", async () => {
    setupConfig([{ name: "oh-my-role", url: "https://github.com/EricMoin/oh-my-role" }]);
    setupLock([{
      role: "software-architect",
      registry: "oh-my-role",
      version: "1.0.0",
      integrity: "sha256-old",
    }]);
    const oldDir = createInstalled("oh-my-role", "software-architect", "1.0.0");
    const downloaded: string[] = [];

    mockFetchManifest.mockImplementation(async () => manifestWithIntegrity("sha256-expected"));
    mockDownloadRole.mockImplementation(async () => {
      const dir = createMockExtractedDir("software-architect");
      downloaded.push(dir);
      return dir;
    });
    mockComputeIntegrity.mockImplementation(async () => "sha256-actual");

    const writes: string[] = [];
    const originalWrite = process.stdout.write;
    process.stdout.write = ((chunk: unknown) => {
      writes.push(String(chunk));
      return true;
    }) as typeof process.stdout.write;
    const { update } = await importUpdate();
    const { logs, run } = captureLogs(async () => {
      await update(undefined, false);
    });
    try {
      await run();
    } finally {
      process.stdout.write = originalWrite;
    }

    expect(oldDir).toBeDefined();
    expect(existsSync(oldDir)).toBe(true);
    expect(existsSync(installedPath("oh-my-role", "software-architect", "2.0.0"))).toBe(false);
    expect(lockVersions()).toEqual([
      expect.objectContaining({ version: "1.0.0", integrity: "sha256-old" }),
    ]);
    expect(downloaded).toHaveLength(1);
    expect(existsSync(downloaded[0]!)).toBe(false);
    const rendered = writes.join("");
    expect(rendered).toContain("verifying");
    expect(rendered).toMatch(/✗|FAILED/);
    expect(rendered).toContain("integrity check failed");
    expect(logs.join("\n")).toContain("failed to update 'software-architect'");
    expect(logs.join("\n")).toContain("refusing to update");
    expect(process.exitCode).toBe(1);
  });

  it("cleans only the updated source's old version directory", async () => {
    setupConfig([
      { name: "oh-my-role", url: "https://github.com/EricMoin/oh-my-role", default: true },
      { name: "custom", url: "https://github.com/custom/registry" },
    ]);
    setupLock([
      { role: "software-architect", registry: "oh-my-role", version: "1.0.0" },
      { role: "software-architect", registry: "custom", version: "2.0.0" },
    ]);
    const defaultOld = createInstalled("oh-my-role", "software-architect", "1.0.0");
    const customOld = createInstalled("custom", "software-architect", "2.0.0");

    mockFetchManifest.mockImplementation(async () => sampleManifest);
    mockDownloadRole.mockImplementation(async () => createMockExtractedDir("software-architect"));
    mockComputeIntegrity.mockImplementation(async () => "sha256-abc123");

    const { update } = await importUpdate();
    await update("oh-my-role:software-architect", false);

    expect(existsSync(defaultOld)).toBe(false);
    expect(existsSync(installedPath("oh-my-role", "software-architect", "2.0.0"))).toBe(true);
    expect(existsSync(customOld)).toBe(true);
    expect(lockVersions().map(({ registry, version }) => ({ registry, version }))).toEqual([
      { registry: "oh-my-role", version: "2.0.0" },
      { registry: "custom", version: "2.0.0" },
    ]);
  });
});


describe("update manifest reuse", () => {
  const customManifest: RegistryManifest = {
    name: "custom",
    description: "Custom registry",
    url: "https://github.com/custom/registry",
    roles: {
      "shared-role": {
        version: "2.0.0",
        description: "Shared role",
        tags: [],
      },
    },
  };

  it("--no-cache fetches each registry manifest once per update run", async () => {
    setupConfig([
      { name: "oh-my-role", url: "https://github.com/EricMoin/oh-my-role", default: true },
      { name: "custom", url: "https://github.com/custom/registry" },
    ]);
    setupLock([
      { role: "software-architect", registry: "oh-my-role", version: "1.0.0" },
      { role: "code-reviewer", registry: "oh-my-role", version: "1.0.0" },
      { role: "shared-role", registry: "custom", version: "1.0.0" },
    ]);

    mockFetchManifest.mockReset();
    mockFetchManifest.mockImplementation(async (registry: { name: string }) =>
      registry.name === "custom" ? customManifest : sampleManifest,
    );
    let downloadIndex = 0;
    mockDownloadRole.mockReset();
    mockDownloadRole.mockImplementation(async () =>
      createMockExtractedDir(`update-role-${downloadIndex++}`),
    );
    mockComputeIntegrity.mockReset();
    mockComputeIntegrity.mockImplementation(async () => "sha256-abc123");

    const { update } = await importUpdate();
    const { logs, run } = captureLogs(async () => {
      await update(undefined, true);
    });
    await run();

    expect(mockFetchManifest).toHaveBeenCalledTimes(2);
    expect(mockFetchManifest.mock.calls.map((call) => call[0].name)).toEqual([
      "oh-my-role",
      "custom",
    ]);
    for (const call of mockFetchManifest.mock.calls) {
      expect(call[2]).toEqual({ noCache: true });
    }
    for (const [registry, role] of [
      ["oh-my-role", "software-architect"],
      ["oh-my-role", "code-reviewer"],
      ["custom", "shared-role"],
    ] as const) {
      expect(
        existsSync(join(tmpDataDir, "rolebox", "roles", registry, `${role}@2.0.0`)),
      ).toBe(true);
    }
    expect(logs.some((line) => line.includes("Updated 3 roles"))).toBe(true);
    expect(process.exitCode ?? 0).toBe(0);
  });

  it("--no-cache caches a failed registry fetch for the rest of the run", async () => {
    setupConfig([{ name: "oh-my-role", url: "https://github.com/EricMoin/oh-my-role" }]);
    setupLock([
      { role: "software-architect", registry: "oh-my-role", version: "1.0.0" },
      { role: "code-reviewer", registry: "oh-my-role", version: "1.0.0" },
    ]);
    mockFetchManifest.mockReset();
    mockFetchManifest.mockRejectedValue(new Error("upstream down"));

    const { update } = await importUpdate();
    const { logs, run } = captureLogs(async () => {
      await update(undefined, true);
    });
    await run();

    expect(mockFetchManifest).toHaveBeenCalledTimes(1);
    expect(mockFetchManifest.mock.calls[0][2]).toEqual({ noCache: true });
    expect(process.exitCode).toBe(1);
    const warnings = logs.filter((line) =>
      String(line).includes("could not fetch registry 'oh-my-role'"),
    );
    expect(warnings).toHaveLength(2);
  });
});

// ── H4: update output escaping ────────────────────────────────────

describe("update display safety", () => {
  it("escapes version fragments when rejecting URL-shaped versioned specs", async () => {
    const RAW_CONTROL_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u2028\u2029]/;
    setupConfig([{ name: "oh-my-role", url: "https://github.com/EricMoin/oh-my-role" }]);
    for (const spec of [
      "https://EXAMPLE_USER:EXAMPLE_SECRET@example.com/a\u001b\u2028",
      "https://EXAMPLE_USER:EXAMPLE_SECRET@exa mple.com/a",
      "https:// EXAMPLE_USER NAME:EXAMPLE_SECRET@exa mple.com/a\u0007\u2029",
      "https://[bad/EXAMPLE_USER:EXAMPLE_SECRET@host/a",
    ]) {
      const { update } = await importUpdate();
      let error: unknown;
      try {
        await update(spec, false);
      } catch (caught) {
        error = caught;
      }
      expect(error, spec).toBeInstanceOf(Error);
      const message = (error as Error).message;
      expect(RAW_CONTROL_RE.test(message), spec).toBe(false);
      expect(message, spec).not.toContain("EXAMPLE_USER");
      expect(message, spec).not.toContain("EXAMPLE_SECRET");
      expect(message, spec).toContain("does not accept a version specifier");
      expect(message, spec).toContain("rolebox install <role>@<version>");
    }
  });

  it("keeps ordinary composite specs in not-installed output", async () => {
    setupConfig([{ name: "oh-my-role", url: "https://github.com/EricMoin/oh-my-role" }]);
    const { update } = await importUpdate();
    const { logs, run } = captureLogs(async () => {
      await update("my-registry:my-role", false);
    });
    await run();
    const output = logs.join("\n");
    expect(output).toContain("Role 'my-role' is not installed.");
    expect(output).not.toContain("***@");
  });

  it("rejects an explicit @version specifier instead of ignoring it", async () => {
    setupConfig([{ name: "oh-my-role", url: "https://github.com/EricMoin/oh-my-role" }]);
    const { update } = await importUpdate();
    await expect(update("my-registry:my-role@2.0.0", false)).rejects.toThrow(
      /rolebox update does not accept a version specifier \('2\.0\.0'\)\. Update installs the latest version; use 'rolebox install <role>@<version>' to install a specific version\./,
    );
  });

  it("escapes role/registry fields in warnings", async () => {
    setupConfig([{ name: "oh-my-role", url: "https://github.com/EricMoin/oh-my-role" }]);
    setupLock([
      { role: "evil\u001b[31mrole", registry: "oh-my-role", version: "1.0.0" },
      { role: "missing-registry-role", registry: "missing\u2028reg", version: "1.0.0" },
    ]);
    mockFetchManifest.mockImplementation(async () => sampleManifest);
    const { update } = await importUpdate();
    const { logs, run } = captureLogs(async () => {
      await update(undefined, false);
    });
    await run();
    const output = logs.join("\n");
    expect(output).not.toContain("\u001b");
    expect(output).not.toContain("\u2028");
    expect(output).toContain("evil\\x1B[31mrole");
    expect(output).toContain("missing\\x2028reg");
  });

  it("escapes control characters from a registry fetch error", async () => {
    setupConfig([{ name: "oh-my-role", url: "https://github.com/EricMoin/oh-my-role" }]);
    setupLock([{ role: "software-architect", registry: "oh-my-role", version: "1.0.0" }]);
    mockFetchManifest.mockRejectedValue(new Error("upstream\u001b[31m\nfailure"));
    const { update } = await importUpdate();
    const { logs, run } = captureLogs(async () => {
      await update(undefined, false);
    });
    await run();
    const output = logs.join("\n");
    expect(output).not.toContain("\u001b");
    expect(output).toContain("upstream\\x1B[31m\\x0Afailure");
    expect(output).toContain("Warning: could not fetch registry 'oh-my-role'");
    expect(process.exitCode).toBe(1);
  });

  it("updates a prerelease install to the final release", async () => {
    setupConfig([{ name: "oh-my-role", url: "https://github.com/EricMoin/oh-my-role" }]);
    setupLock([{ role: "software-architect", registry: "oh-my-role", version: "2.0.0-beta.1" }]);
    mockFetchManifest.mockImplementation(async () => sampleManifest);
    mockDownloadRole.mockImplementation(async () => createMockExtractedDir("software-architect"));
    mockComputeIntegrity.mockImplementation(async () => "sha256-abc123");

    const { update } = await importUpdate();
    const { logs, run } = captureLogs(async () => {
      await update(undefined, false);
    });
    await run();

    expect(logs.some((l) => l.includes("Updated software-architect (oh-my-role) from 2.0.0-beta.1 to 2.0.0"))).toBe(true);
  });

  it("carries a configured model from the old installed version into the new one", async () => {
    setupConfig([{ name: "oh-my-role", url: "https://github.com/EricMoin/oh-my-role" }]);
    setupLock([{ role: "software-architect", registry: "oh-my-role", version: "1.0.0" }]);
    const oldDir = join(tmpDataDir, "rolebox", "roles", "oh-my-role", "software-architect@1.0.0");
    mkdirSync(oldDir, { recursive: true });
    writeFileSync(
      join(oldDir, "role.yaml"),
      "name: software-architect\nmodel: provider/configured-model\n",
      "utf-8",
    );
    mockFetchManifest.mockImplementation(async () => sampleManifest);
    mockDownloadRole.mockImplementation(async () => {
      const dir = createMockExtractedDir("software-architect");
      writeFileSync(join(dir, "role.yaml"), "name: software-architect\nmodel: placeholder/default\n", "utf-8");
      return dir;
    });
    mockComputeIntegrity.mockImplementation(async () => "sha256-abc123");

    const { update } = await importUpdate();
    const { logs, run } = captureLogs(async () => {
      await update(undefined, false);
    });
    await run();

    const newYaml = readFileSync(
      join(tmpDataDir, "rolebox", "roles", "oh-my-role", "software-architect@2.0.0", "role.yaml"),
      "utf-8",
    );
    expect(newYaml).toContain("model: provider/configured-model");
    expect(newYaml).not.toContain("placeholder/default");
    expect(existsSync(oldDir)).toBe(false);
    const output = logs.join("\n");
    expect(output).toMatch(/carried over configured model/i);
    expect(output).toContain("provider/configured-model");
  });

  it("leaves the new install's model untouched when it already matches", async () => {
    setupConfig([{ name: "oh-my-role", url: "https://github.com/EricMoin/oh-my-role" }]);
    setupLock([{ role: "software-architect", registry: "oh-my-role", version: "1.0.0" }]);
    const oldDir = join(tmpDataDir, "rolebox", "roles", "oh-my-role", "software-architect@1.0.0");
    mkdirSync(oldDir, { recursive: true });
    writeFileSync(join(oldDir, "role.yaml"), "name: software-architect\nmodel: same/model\n", "utf-8");
    mockFetchManifest.mockImplementation(async () => sampleManifest);
    mockDownloadRole.mockImplementation(async () => {
      const dir = createMockExtractedDir("software-architect");
      writeFileSync(join(dir, "role.yaml"), "name: software-architect\nmodel: same/model\n", "utf-8");
      return dir;
    });
    mockComputeIntegrity.mockImplementation(async () => "sha256-abc123");

    const { update } = await importUpdate();
    const { logs, run } = captureLogs(async () => {
      await update(undefined, false);
    });
    await run();

    expect(logs.some((l) => /carried over configured model/i.test(l))).toBe(false);
  });

  it("escapes the manifest version in the success line", async () => {
    setupConfig([{ name: "oh-my-role", url: "https://github.com/EricMoin/oh-my-role" }]);
    setupLock([{ role: "software-architect", registry: "oh-my-role", version: "1.0.0" }]);
    const hostileManifest: RegistryManifest = {
      ...sampleManifest,
      roles: {
        "software-architect": {
          ...sampleManifest.roles["software-architect"]!,
          version: "2.0\u2028bad",
        },
      },
    };
    mockFetchManifest.mockImplementation(async () => hostileManifest);
    mockDownloadRole.mockImplementation(async () => createMockExtractedDir("software-architect"));
    mockComputeIntegrity.mockImplementation(async () => "sha256-abc123");

    const { update } = await importUpdate();
    const writes: string[] = [];
    const originalWrite = process.stdout.write;
    process.stdout.write = ((chunk: unknown) => {
      writes.push(String(chunk));
      return true;
    }) as typeof process.stdout.write;
    const { logs, run } = captureLogs(async () => {
      await update(undefined, false);
    });
    try {
      await run();
    } finally {
      process.stdout.write = originalWrite;
    }
    const all = [logs.join("\n"), writes.join("")].join("\n");
    expect(all).not.toContain("\u2028");
    expect(logs.join("\n")).toContain("2.0\\x2028bad");
  });
});

describe("update --json output", () => {
  function captureJson(fn: () => Promise<void>): {
    stdout: string[];
    warnings: string[];
    run: () => Promise<void>;
  } {
    const stdout: string[] = [];
    const warnings: string[] = [];
    const origLog = console.log;
    const origWarn = console.warn;
    console.log = (...args: unknown[]) => {
      stdout.push(args.map(String).join(" "));
    };
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map(String).join(" "));
    };
    return {
      stdout,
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

  it("prints updated and up-to-date roles as one JSON document", async () => {
    setupConfig([{ name: "oh-my-role", url: "https://github.com/EricMoin/oh-my-role", default: true }]);
    setupLock([
      { role: "software-architect", registry: "oh-my-role", version: "1.0.0" },
      { role: "code-reviewer", registry: "oh-my-role", version: "2.0.0" },
    ]);
    mockFetchManifest.mockImplementation(async () => sampleManifest);
    mockDownloadRole.mockImplementation(async () => createMockExtractedDir("software-architect"));
    mockComputeIntegrity.mockImplementation(async () => "sha256-abc123");

    const { update } = await importUpdate();
    const capture = captureJson(() => update(undefined, false, { json: true }));
    await capture.run();

    expect(capture.warnings).toEqual([]);
    expect(capture.stdout).toHaveLength(1);
    const parsed = JSON.parse(capture.stdout[0]!);
    expect(parsed).toEqual({
      updated: 1,
      upToDate: 1,
      failed: 0,
      roles: [
        {
          role: "software-architect",
          registry: "oh-my-role",
          from: "1.0.0",
          to: "2.0.0",
          status: "updated",
        },
        {
          role: "code-reviewer",
          registry: "oh-my-role",
          from: "2.0.0",
          status: "up-to-date",
        },
      ],
    });
    expect(process.exitCode ?? 0).toBe(0);
  });

  it("reports a not-installed explicit role as JSON and exits 1", async () => {
    setupConfig([{ name: "oh-my-role", url: "https://github.com/EricMoin/oh-my-role" }]);
    setupLock([]);

    const { update } = await importUpdate();
    const capture = captureJson(() => update("ghost-role", false, { json: true }));
    await capture.run();

    expect(process.exitCode).toBe(1);
    expect(capture.warnings).toEqual([]);
    expect(capture.stdout).toHaveLength(1);
    expect(JSON.parse(capture.stdout[0]!)).toEqual({
      updated: 0,
      upToDate: 0,
      failed: 0,
      roles: [],
      notInstalled: ["ghost-role"],
    });
  });

  it("keeps failed role entries and warnings out of JSON stdout while exiting 1", async () => {
    setupConfig([{ name: "oh-my-role", url: "https://github.com/EricMoin/oh-my-role" }]);
    setupLock([{ role: "software-architect", registry: "oh-my-role", version: "1.0.0" }]);
    mockFetchManifest.mockImplementation(async () => ({
      ...sampleManifest,
      roles: { "code-reviewer": sampleManifest.roles["code-reviewer"]! },
    }));

    const { update } = await importUpdate();
    const capture = captureJson(() => update(undefined, false, { json: true }));
    await capture.run();

    expect(process.exitCode).toBe(1);
    expect(capture.warnings).toEqual([
      "Warning: role 'software-architect' not found in registry 'oh-my-role', skipping",
    ]);
    expect(capture.stdout).toHaveLength(1);
    expect(JSON.parse(capture.stdout[0]!)).toEqual({
      updated: 0,
      upToDate: 0,
      failed: 1,
      roles: [{
        role: "software-architect",
        registry: "oh-my-role",
        from: "1.0.0",
        status: "failed",
        error: "role 'software-architect' not found in registry 'oh-my-role'",
      }],
    });
  });
});

describe("update local roles", () => {
  function makeLocalSource(roleId: string): string {
    const dir = join(tmpDataDir, "local-sources", roleId);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "role.yaml"), `name: ${roleId}\nmodel: old/model\n`, "utf-8");
    writeFileSync(join(dir, "NOTES.md"), "authored notes\n", "utf-8");
    return dir;
  }

  function captureJson(fn: () => Promise<void>): {
    stdout: string[];
    warnings: string[];
    run: () => Promise<void>;
  } {
    const stdout: string[] = [];
    const warnings: string[] = [];
    const origLog = console.log;
    const origWarn = console.warn;
    console.log = (...args: unknown[]) => {
      stdout.push(args.map(String).join(" "));
    };
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map(String).join(" "));
    };
    return {
      stdout,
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

  it("skips a local role with a clear non-failure human report and no registry fetch", async () => {
    setupConfig([{ name: "oh-my-role", url: "https://github.com/EricMoin/oh-my-role" }]);
    const sourcePath = makeLocalSource("local-role");
    const lockFile = join(tmpConfigDir, "rolebox", "rolebox.lock");
    setupLockEntries([{
      role: "local-role",
      source: "local",
      sourcePath,
      installedAt: "2025-01-01T00:00:00Z",
    }]);
    const lockBefore = readFileSync(lockFile, "utf-8");
    mockFetchManifest.mockClear();
    mockDownloadRole.mockClear();

    const { update } = await importUpdate();
    const { logs, run } = captureLogs(async () => {
      await update(undefined, false);
    });
    await run();

    const output = logs.join("\n");
    expect(output).toContain(
      `Skipped local role 'local-role' (edited in place at ${sourcePath}; registries do not update local roles)`,
    );
    expect(output).toContain("1 local role(s) skipped.");
    expect(output).not.toContain("Updated");
    expect(mockFetchManifest).not.toHaveBeenCalled();
    expect(mockDownloadRole).not.toHaveBeenCalled();
    expect(process.exitCode ?? 0).toBe(0);
    expect(readFileSync(lockFile, "utf-8")).toBe(lockBefore);
    expect(readFileSync(join(sourcePath, "NOTES.md"), "utf-8")).toBe("authored notes\n");
  });

  it("supports the explicit local: selector and emits skipped JSON without touching a registry copy", async () => {
    setupConfig([{ name: "oh-my-role", url: "https://github.com/EricMoin/oh-my-role" }]);
    const sourcePath = makeLocalSource("software-architect");
    const lockFile = join(tmpConfigDir, "rolebox", "rolebox.lock");
    setupLockEntries([
      {
        role: "software-architect",
        registry: "oh-my-role",
        version: "1.0.0",
        installedAt: "2025-01-01T00:00:00Z",
        integrity: "sha256-abc",
      },
      {
        role: "software-architect",
        source: "local",
        sourcePath,
        installedAt: "2025-02-01T00:00:00Z",
      },
    ]);
    const lockBefore = readFileSync(lockFile, "utf-8");
    mockFetchManifest.mockClear();
    mockDownloadRole.mockClear();

    const { update } = await importUpdate();
    const capture = captureJson(() => update("local:software-architect", false, { json: true }));
    await capture.run();

    expect(capture.warnings).toEqual([]);
    expect(capture.stdout).toHaveLength(1);
    expect(JSON.parse(capture.stdout[0]!)).toEqual({
      updated: 0,
      upToDate: 0,
      failed: 0,
      skippedLocal: 1,
      roles: [{
        role: "software-architect",
        source: "local",
        sourcePath,
        status: "skipped",
        reason: "local",
      }],
    });
    expect(mockFetchManifest).not.toHaveBeenCalled();
    expect(process.exitCode ?? 0).toBe(0);
    expect(readFileSync(lockFile, "utf-8")).toBe(lockBefore);
    expect(readFileSync(join(sourcePath, "NOTES.md"), "utf-8")).toBe("authored notes\n");
  });

  it("updates registry copies while skipping local copies for a bare role", async () => {
    setupConfig([{ name: "oh-my-role", url: "https://github.com/EricMoin/oh-my-role", default: true }]);
    const sourcePath = makeLocalSource("software-architect");
    const lockFile = join(tmpConfigDir, "rolebox", "rolebox.lock");
    setupLockEntries([
      {
        role: "software-architect",
        registry: "oh-my-role",
        version: "1.0.0",
        installedAt: "2025-01-01T00:00:00Z",
        integrity: "sha256-abc",
      },
      {
        role: "software-architect",
        source: "local",
        sourcePath,
        installedAt: "2025-02-01T00:00:00Z",
      },
    ]);
    mockFetchManifest.mockImplementation(async () => sampleManifest);
    mockDownloadRole.mockImplementation(async () => createMockExtractedDir("software-architect"));
    mockComputeIntegrity.mockImplementation(async () => "sha256-abc123");

    const { update } = await importUpdate();
    const capture = captureJson(() => update("software-architect", false, { json: true }));
    await capture.run();

    expect(capture.warnings).toEqual([]);
    expect(capture.stdout).toHaveLength(1);
    expect(JSON.parse(capture.stdout[0]!)).toEqual({
      updated: 1,
      upToDate: 0,
      failed: 0,
      skippedLocal: 1,
      roles: [
        {
          role: "software-architect",
          registry: "oh-my-role",
          from: "1.0.0",
          to: "2.0.0",
          status: "updated",
        },
        {
          role: "software-architect",
          source: "local",
          sourcePath,
          status: "skipped",
          reason: "local",
        },
      ],
    });
    expect(process.exitCode ?? 0).toBe(0);
    const lock = load(readFileSync(lockFile, "utf-8")) as {
      roles: Array<Record<string, unknown>>;
    };
    expect(lock.roles).toEqual([
      {
        role: "software-architect",
        registry: "oh-my-role",
        version: "2.0.0",
        installedAt: expect.any(String),
        integrity: "sha256-abc123",
      },
      {
        role: "software-architect",
        source: "local",
        sourcePath,
        installedAt: "2025-02-01T00:00:00Z",
      },
    ]);
    expect(readFileSync(join(sourcePath, "NOTES.md"), "utf-8")).toBe("authored notes\n");
  });

  it("falls back to a configured registry named local for the local: selector", async () => {
    setupConfig([{ name: "local", url: "https://github.com/example/local-registry" }]);
    const lockFile = join(tmpConfigDir, "rolebox", "rolebox.lock");
    setupLockEntries([{
      role: "x",
      registry: "local",
      version: "1.0.0",
      installedAt: "2025-01-01T00:00:00Z",
      integrity: "sha256-old",
    }]);
    const manifest: RegistryManifest = {
      name: "local",
      description: "Local-named registry",
      url: "https://github.com/example/local-registry",
      roles: {
        x: {
          version: "2.0.0",
          description: "Registry role x",
          tags: [],
        },
      },
    };
    mockFetchManifest.mockResolvedValue(manifest);
    mockDownloadRole.mockImplementation(async () => createMockExtractedDir("x"));
    mockComputeIntegrity.mockResolvedValue("sha256-new");

    const { update } = await importUpdate();
    const capture = captureJson(() => update("local:x", false, { json: true }));
    await capture.run();

    expect(capture.warnings).toEqual([]);
    expect(capture.stdout).toHaveLength(1);
    expect(JSON.parse(capture.stdout[0]!)).toEqual({
      updated: 1,
      upToDate: 0,
      failed: 0,
      roles: [{
        role: "x",
        registry: "local",
        from: "1.0.0",
        to: "2.0.0",
        status: "updated",
      }],
    });
    expect(process.exitCode ?? 0).toBe(0);
    const lock = load(readFileSync(lockFile, "utf-8")) as {
      roles: Array<Record<string, unknown>>;
    };
    expect(lock.roles).toEqual([{
      role: "x",
      registry: "local",
      version: "2.0.0",
      installedAt: expect.any(String),
      integrity: "sha256-new",
    }]);
    expect(existsSync(join(tmpDataDir, "rolebox", "roles", "local", "x@2.0.0", "role.yaml"))).toBe(true);
  });
});

resetBeforeEach(() => vi.resetModules());
