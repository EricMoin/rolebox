import { beforeEach as resetBeforeEach } from "vitest";
import { describe, it, expect, beforeEach, afterEach, beforeAll, vi } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { dump, load } from "js-yaml";
import type { RegistryManifest } from "../../../src/cli/types.ts";
import { isolatedCliEnv, runRoleboxCli, runRoleboxCliAsync } from "../../helpers/cli-process.ts";
import { serve } from "../../helpers/http-server.ts";
import { hasTar } from "../../helpers/tar.ts";
import { spawnProcess } from "../../../scripts/node-process.ts";

const mockFetchManifest = vi.fn();
const mockDownloadRole = vi.fn();
const mockResolveVersion = vi.fn();
const mockComputeIntegrity = vi.fn();

import * as realRegistryClient from "../../../src/cli/registry-client.ts";

const sampleManifest: RegistryManifest = {
  name: "oh-my-role",
  description: "Official role registry",
  url: "https://github.com/EricMoin/oh-my-role",
  roles: {
    "software-architect": {
      version: "1.0.0",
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

beforeEach(() => {
  tmpConfigDir = mkdtempSync(join(tmpdir(), "rolebox-install-config-"));
  tmpDataDir = mkdtempSync(join(tmpdir(), "rolebox-install-data-"));
  tmpExtractedDir = mkdtempSync(join(tmpdir(), "rolebox-install-extracted-"));

  process.env.XDG_CONFIG_HOME = tmpConfigDir;
  process.env.XDG_DATA_HOME = tmpDataDir;

  vi.doMock("../../../src/cli/registry-client", () => ({
    ...realRegistryClient,
    fetchRegistryManifest: mockFetchManifest,
    downloadRole: mockDownloadRole,
    resolveVersion: mockResolveVersion,
    computeIntegrity: mockComputeIntegrity,
  }));

  const unimplemented = (name: string) => () => { throw new Error(`${name} called without mock implementation`); };
  mockFetchManifest.mockImplementation(unimplemented("fetchRegistryManifest"));
  mockDownloadRole.mockImplementation(unimplemented("downloadRole"));
  mockResolveVersion.mockImplementation(unimplemented("resolveVersion"));
  mockComputeIntegrity.mockImplementation(unimplemented("computeIntegrity"));
});

afterEach(() => {
  delete process.env.XDG_CONFIG_HOME;
  delete process.env.XDG_DATA_HOME;
  rmSync(tmpConfigDir, { recursive: true, force: true });
  rmSync(tmpDataDir, { recursive: true, force: true });
  try { rmSync(tmpExtractedDir, { recursive: true, force: true }); } catch { /* already gone */ }
});

function createMockExtractedDir(roleId: string): string {
  const dir = join(tmpExtractedDir, `mock-${roleId}-${Date.now()}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "role.yaml"), `name: ${roleId}\ndescription: Test role\n`, "utf-8");
  return dir;
}

async function importInstall() {
  // Cache-bust so each call re-evaluates the command module against the mocks
  // registered in beforeEach rather than reusing a previously cached instance.
  return await import(
    "../../../src/cli/commands/install.ts?t=" + Date.now() + "-" + Math.random()
  );
}

function setupBasicMocks(version = "1.0.0", integrity = "sha256-abc123") {
  mockFetchManifest.mockImplementation(async () => sampleManifest);
  mockResolveVersion.mockImplementation(() => version);
  mockDownloadRole.mockImplementation(async () => createMockExtractedDir("software-architect"));
  mockComputeIntegrity.mockImplementation(async () => integrity);
}

function captureLogs(fn: () => Promise<void>): { logs: string[]; run: () => Promise<void> } {
  const logs: string[] = [];
  const origLog = console.log;
  console.log = (...args: any[]) => { logs.push(args[0]); origLog.apply(console, args as any); };
  return {
    logs,
    run: async () => {
      try { await fn(); } finally { console.log = origLog; }
    },
  };
}

function captureWarnings(fn: () => Promise<void>): { warnings: string[]; run: () => Promise<void> } {
  const warnings: string[] = [];
  const origWarn = console.warn;
  console.warn = (...args: any[]) => { warnings.push(args.join(" ")); origWarn.apply(console, args as any); };
  return {
    warnings,
    run: async () => {
      try { await fn(); } finally { console.warn = origWarn; }
    },
  };
}

describe("parseRoleSpec", () => {
  let parseRoleSpec: (spec: string) => any;
  beforeAll(async () => {
    const mod = await importInstall();
    parseRoleSpec = mod.parseRoleSpec;
  });

  it("parses plain role name", () => {
    expect(parseRoleSpec("software-architect")).toEqual({
      roleId: "software-architect",
    });
  });

  it("parses role with version", () => {
    expect(parseRoleSpec("software-architect@1.0.0")).toEqual({
      roleId: "software-architect",
      version: "1.0.0",
    });
  });

  it("parses registry:role", () => {
    expect(parseRoleSpec("my-registry:custom-role")).toEqual({
      registry: "my-registry",
      roleId: "custom-role",
    });
  });

  it("parses registry:role@version", () => {
    expect(parseRoleSpec("my-registry:role@2.0.0")).toEqual({
      registry: "my-registry",
      roleId: "role",
      version: "2.0.0",
    });
  });

  it("handles role with @ in name (uses only last @ as version separator)", () => {
    expect(parseRoleSpec("some@role@1.0.0")).toEqual({
      roleId: "some@role",
      version: "1.0.0",
    });
  });
});

describe("install", () => {
  it("installs a role at the correct path", async () => {
    setupBasicMocks();

    const { install } = await importInstall();
    await install("software-architect");

    const expectedPath = join(tmpDataDir, "rolebox", "roles", "oh-my-role", "software-architect@1.0.0");
    expect(existsSync(expectedPath)).toBe(true);
  });

  it("updates the lock file after install", async () => {
    setupBasicMocks();

    const { install } = await importInstall();
    await install("software-architect");

    const lockPath = join(tmpConfigDir, "rolebox", "rolebox.lock");
    expect(existsSync(lockPath)).toBe(true);

    const parsed = load(readFileSync(lockPath, "utf-8")) as any;
    expect(parsed.version).toBe(1);
    expect(parsed.roles).toHaveLength(1);
    expect(parsed.roles[0].role).toBe("software-architect");
    expect(parsed.roles[0].registry).toBe("oh-my-role");
    expect(parsed.roles[0].version).toBe("1.0.0");
    expect(parsed.roles[0].integrity).toBe("sha256-abc123");
    expect(parsed.roles[0].installedAt).toBeDefined();
  });

  it("prints success and hint messages", async () => {
    setupBasicMocks();

    const { install } = await importInstall();
    const { logs, run } = captureLogs(async () => { await install("software-architect"); });
    await run();

    expect(logs.some((c) => c.includes("Installed"))).toBe(true);
    expect(logs.some((c) => c.includes("rolebox sync"))).toBe(true);
  });

  it("is idempotent for same version (already installed)", async () => {
    setupBasicMocks();

    const { install } = await importInstall();

    await install("software-architect");

    const { logs, run } = captureLogs(async () => { await install("software-architect"); });
    await run();

    expect(logs.some((c) => c.includes("already installed"))).toBe(true);
  });

  it("replaces old directory when installing different version", async () => {
    setupBasicMocks("1.0.0", "sha256-abc123");

    const { install } = await importInstall();

    await install("software-architect@1.0.0");

    const oldPath = join(tmpDataDir, "rolebox", "roles", "oh-my-role", "software-architect@1.0.0");
    expect(existsSync(oldPath)).toBe(true);

    mockResolveVersion.mockImplementation(() => "2.0.0");
    mockDownloadRole.mockImplementation(async () => createMockExtractedDir("software-architect-v2"));
    mockComputeIntegrity.mockImplementation(async () => "sha256-def456");

    await install("software-architect@2.0.0");

    expect(existsSync(oldPath)).toBe(false);

    const newPath = join(tmpDataDir, "rolebox", "roles", "oh-my-role", "software-architect@2.0.0");
    expect(existsSync(newPath)).toBe(true);

    const lockPath = join(tmpConfigDir, "rolebox", "rolebox.lock");
    const parsed = load(readFileSync(lockPath, "utf-8")) as any;
    expect(parsed.roles).toHaveLength(1);
    expect(parsed.roles[0].version).toBe("2.0.0");
    expect(parsed.roles[0].integrity).toBe("sha256-def456");
  });

  it("rolls back: a failed new-version install leaves the previous version intact", async () => {
    setupBasicMocks("1.0.0", "sha256-abc123");

    const { install } = await importInstall();
    await install("software-architect@1.0.0");

    const oldPath = join(tmpDataDir, "rolebox", "roles", "oh-my-role", "software-architect@1.0.0");
    expect(existsSync(oldPath)).toBe(true);

    // Now the new-version download fails.
    mockResolveVersion.mockImplementation(() => "2.0.0");
    mockDownloadRole.mockImplementation(async () => {
      throw new Error("download failed (simulated network error)");
    });

    await expect(install("software-architect@2.0.0")).rejects.toThrow(/download failed/);

    // Previous version intact; no partial new version; lock unchanged.
    expect(existsSync(oldPath)).toBe(true);
    const newPath = join(tmpDataDir, "rolebox", "roles", "oh-my-role", "software-architect@2.0.0");
    expect(existsSync(newPath)).toBe(false);

    const lockPath = join(tmpConfigDir, "rolebox", "rolebox.lock");
    const parsed = load(readFileSync(lockPath, "utf-8")) as any;
    expect(parsed.roles).toHaveLength(1);
    expect(parsed.roles[0].version).toBe("1.0.0");
  });

  it("installs with explicit version from spec", async () => {
    mockFetchManifest.mockImplementation(async () => sampleManifest);
    mockDownloadRole.mockImplementation(async () => createMockExtractedDir("code-reviewer"));
    mockComputeIntegrity.mockImplementation(async () => "sha256-xyz");

    const { install } = await importInstall();
    await install("code-reviewer@2.0.0");

    const expectedPath = join(tmpDataDir, "rolebox", "roles", "oh-my-role", "code-reviewer@2.0.0");
    expect(existsSync(expectedPath)).toBe(true);

    const lockPath = join(tmpConfigDir, "rolebox", "rolebox.lock");
    const parsed = load(readFileSync(lockPath, "utf-8")) as any;
    expect(parsed.roles[0].version).toBe("2.0.0");
  });

  it("installs from a specific registry", async () => {
    const configDir = join(tmpConfigDir, "rolebox");
    mkdirSync(configDir, { recursive: true });
    const { dump } = await import("js-yaml");
    writeFileSync(
      join(configDir, "config.yaml"),
      dump({
        registries: [
          { name: "oh-my-role", url: "https://github.com/EricMoin/oh-my-role" },
          { name: "custom-registry", url: "https://github.com/custom/registry" },
        ],
      }),
      "utf-8",
    );

    mockFetchManifest.mockImplementation(async () => sampleManifest);
    mockDownloadRole.mockImplementation(async () => createMockExtractedDir("custom-role"));
    mockComputeIntegrity.mockImplementation(async () => "sha256-custom");

    const { install } = await importInstall();
    await install("custom-registry:code-reviewer@2.0.0");

    const expectedPath = join(tmpDataDir, "rolebox", "roles", "custom-registry", "code-reviewer@2.0.0");
    expect(existsSync(expectedPath)).toBe(true);

    const lockPath = join(tmpConfigDir, "rolebox", "rolebox.lock");
    const parsed = load(readFileSync(lockPath, "utf-8")) as any;
    expect(parsed.roles[0].registry).toBe("custom-registry");
  });

  it("throws error for non-existent role", async () => {
    mockFetchManifest.mockImplementation(async () => sampleManifest);
    mockResolveVersion.mockImplementation(() => {
      throw new Error('role "nonexistent-role" not found in registry "oh-my-role"');
    });

    const { install } = await importInstall();
    await expect(install("nonexistent-role")).rejects.toThrow(/not found/);
  });

  it("throws error for non-existent registry", async () => {
    const { install } = await importInstall();
    await expect(install("nonexistent-registry:some-role")).rejects.toThrow(/not found/);
  });

  it("throws error when no role spec is provided", async () => {
    const { install } = await importInstall();
    await expect(install("")).rejects.toThrow();
  });

  it("rejects an empty @version specifier before fetching", async () => {
    mockFetchManifest.mockClear();
    const { install } = await importInstall();
    await expect(install("software-architect@")).rejects.toThrow(
      "Version specifier after '@' cannot be empty.",
    );
    expect(mockFetchManifest).not.toHaveBeenCalled();
  });

  it("throws error for explicitly versioned role not in manifest", async () => {
    mockFetchManifest.mockImplementation(async () => sampleManifest);

    const { install } = await importInstall();
    await expect(install("missing-role@1.0.0")).rejects.toThrow(/not found/);
  });
});

describe("install integrity transaction", () => {
  it("rejects a mismatched integrity, reports verifying, cleans the temp tree and leaves no lock", async () => {
    const extracted = createMockExtractedDir("software-architect");
    const manifestWithIntegrity = {
      ...sampleManifest,
      roles: {
        ...sampleManifest.roles,
        "software-architect": {
          ...sampleManifest.roles["software-architect"]!,
          integrity: "sha256-expected",
        },
      },
    };
    mockFetchManifest.mockImplementation(async () => manifestWithIntegrity);
    mockResolveVersion.mockImplementation(() => "1.0.0");
    mockDownloadRole.mockImplementation(async () => extracted);
    mockComputeIntegrity.mockImplementation(async () => "sha256-actual");

    const writes: string[] = [];
    const originalWrite = process.stdout.write;
    process.stdout.write = ((chunk: unknown) => {
      writes.push(String(chunk));
      return true;
    }) as typeof process.stdout.write;
    const { install } = await importInstall();
    try {
      await expect(install("software-architect")).rejects.toThrow(/refusing to install/);
    } finally {
      process.stdout.write = originalWrite;
    }

    expect(existsSync(extracted)).toBe(false);
    expect(existsSync(join(tmpDataDir, "rolebox", "roles", "oh-my-role", "software-architect@1.0.0"))).toBe(false);
    expect(existsSync(join(tmpConfigDir, "rolebox", "rolebox.lock"))).toBe(false);
    const rendered = writes.join("");
    expect(rendered).toContain("verifying");
    expect(rendered).toMatch(/✗|FAILED/);
    expect(rendered).toContain("integrity check failed");
  });
});

describe("install display safety (H4)", () => {
  it("keeps ordinary composite registry:role@version labels byte-identical", async () => {
    setupBasicMocks();
    const configDir = join(tmpConfigDir, "rolebox");
    mkdirSync(configDir, { recursive: true });
    writeFileSync(
      join(configDir, "config.yaml"),
      dump({
        registries: [
          { name: "oh-my-role", url: "https://github.com/EricMoin/oh-my-role" },
          { name: "custom-registry", url: "https://github.com/custom/registry" },
        ],
      }),
      "utf-8",
    );
    const writes: string[] = [];
    const logs: string[] = [];
    const originalWrite = process.stdout.write;
    const originalLog = console.log;
    process.stdout.write = ((chunk: unknown) => {
      writes.push(String(chunk));
      return true;
    }) as typeof process.stdout.write;
    console.log = (...args: unknown[]) => { logs.push(args.map(String).join(" ")); };
    try {
      const { install } = await importInstall();
      await install("custom-registry:code-reviewer@2.0.0");
    } finally {
      process.stdout.write = originalWrite;
      console.log = originalLog;
    }
    const rendered = writes.join("");
    expect(rendered).not.toContain("***@");
    expect(rendered).toContain("code-reviewer");
    expect(logs.join("\n")).not.toContain("***@");
    expect(logs.join("\n")).toContain(
      "Installed code-reviewer@2.0.0 from custom-registry",
    );
  });

  it("redacts URL-shaped specs in progress and error paths", async () => {
    const RAW_CONTROL_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u2028\u2029]/;
    for (const spec of [
      "https://EXAMPLE_USER:EXAMPLE_SECRET@example.com/a\u001b\u2028",
      "https://EXAMPLE_USER:EXAMPLE_SECRET@exa mple.com/a",
      "https:// EXAMPLE_USER NAME:EXAMPLE_SECRET@exa mple.com/a\u0007\u2029",
      "https://[bad/EXAMPLE_USER:EXAMPLE_SECRET@host/a",
    ]) {
      mockFetchManifest.mockClear();
      const writes: string[] = [];
      const originalWrite = process.stdout.write;
      process.stdout.write = ((chunk: unknown) => {
        writes.push(String(chunk));
        return true;
      }) as typeof process.stdout.write;
      const { install } = await importInstall();
      let error: unknown;
      try {
        await install(spec, { noProgress: true });
      } catch (caught) {
        error = caught;
      } finally {
        process.stdout.write = originalWrite;
      }

      expect(error, spec).toBeInstanceOf(Error);
      const message = (error as Error).message;
      expect(RAW_CONTROL_RE.test(message), spec).toBe(false);
      expect(message, spec).not.toContain("EXAMPLE_USER");
      expect(message, spec).not.toContain("EXAMPLE_SECRET");
      expect(message, spec).toContain("Registry 'https' not found");

      const rendered = writes.join("");
      expect(RAW_CONTROL_RE.test(rendered), spec).toBe(false);
      expect(rendered, spec).not.toContain("EXAMPLE_USER");
      expect(rendered, spec).not.toContain("EXAMPLE_SECRET");
      expect(rendered, spec).toContain("resolving");
      expect(rendered, spec).toContain("https://***@");
      expect(mockFetchManifest, spec).not.toHaveBeenCalled();
      expect(existsSync(join(tmpDataDir, "rolebox", "roles")), spec).toBe(false);
    }
  });

  it("redacts scheme-less credential specs after parseRoleSpec splits them", async () => {
    const RAW_CONTROL_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u2028\u2029]/;
    for (const spec of [
      "EXAMPLE_USER:EXAMPLE_SECRET@host/a",
      "EXAMPLE USER:EXAMPLE_SECRET@host/a\u001b",
    ]) {
      mockFetchManifest.mockClear();
      const writes: string[] = [];
      const originalWrite = process.stdout.write;
      process.stdout.write = ((chunk: unknown) => {
        writes.push(String(chunk));
        return true;
      }) as typeof process.stdout.write;
      const { install } = await importInstall();
      let error: unknown;
      try {
        await install(spec);
      } catch (caught) {
        error = caught;
      } finally {
        process.stdout.write = originalWrite;
      }

      expect(error, spec).toBeInstanceOf(Error);
      const message = (error as Error).message;
      expect(RAW_CONTROL_RE.test(message), spec).toBe(false);
      expect(message, spec).not.toContain("EXAMPLE_USER");
      expect(message, spec).not.toContain("EXAMPLE_SECRET");
      expect(message, spec).toContain("***@host/a");
      expect(message, spec).toContain("not found");
      expect(String((error as Error).stack), spec).not.toContain("EXAMPLE_SECRET");
      expect(String((error as Error).stack), spec).not.toContain("EXAMPLE_USER");

      const rendered = writes.join("");
      expect(RAW_CONTROL_RE.test(rendered), spec).toBe(false);
      expect(rendered, spec).not.toContain("EXAMPLE_USER");
      expect(rendered, spec).not.toContain("EXAMPLE_SECRET");
      expect(rendered, spec).toContain("resolving");
      expect(rendered, spec).toContain("***@host/a");
      expect(mockFetchManifest, spec).not.toHaveBeenCalled();
      expect(existsSync(join(tmpDataDir, "rolebox", "roles")), spec).toBe(false);
    }
  });

  it("keeps composite spec labels with pre-release and build metadata byte-identical", async () => {
    setupBasicMocks();
    const configDir = join(tmpConfigDir, "rolebox");
    mkdirSync(configDir, { recursive: true });
    writeFileSync(
      join(configDir, "config.yaml"),
      dump({
        registries: [
          { name: "custom-registry", url: "https://github.com/custom/registry" },
        ],
      }),
      "utf-8",
    );
    const writes: string[] = [];
    const logs: string[] = [];
    const originalWrite = process.stdout.write;
    const originalLog = console.log;
    process.stdout.write = ((chunk: unknown) => {
      writes.push(String(chunk));
      return true;
    }) as typeof process.stdout.write;
    console.log = (...args: unknown[]) => { logs.push(args.map(String).join(" ")); };
    try {
      const { install } = await importInstall();
      await install("custom-registry:code-reviewer@1.2.3-alpha+build.5");
    } finally {
      process.stdout.write = originalWrite;
      console.log = originalLog;
    }
    const rendered = writes.join("");
    const logged = logs.join("\n");
    expect(rendered).not.toContain("***@");
    expect(logged).not.toContain("***@");
    expect(rendered).toContain("code-reviewer");
    expect(logged).toContain(
      "Installed code-reviewer@1.2.3-alpha+build.5 from custom-registry",
    );
  });
});

describe("install across sources", () => {
  function writeRegistries(
    registries: Array<{ name: string; url: string; default?: boolean; ref?: string }>,
  ): void {
    const configDir = join(tmpConfigDir, "rolebox");
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, "config.yaml"), dump({ registries }), "utf-8");
  }

  function twoSources(): void {
    writeRegistries([
      { name: "oh-my-role", url: "https://github.com/EricMoin/oh-my-role", default: true },
      { name: "custom", url: "https://github.com/custom/registry" },
    ]);
  }

  function customManifest(roleIds: string[]): RegistryManifest {
    return {
      name: "custom",
      description: "Custom registry",
      url: "https://github.com/custom/registry",
      roles: Object.fromEntries(
        roleIds.map((roleId) => [
          roleId,
          { version: "3.0.0", description: `${roleId} role`, tags: [] },
        ]),
      ),
    };
  }

  function lockPath(): string {
    return join(tmpConfigDir, "rolebox", "rolebox.lock");
  }

  it("installs a role published only by a non-default source", async () => {
    twoSources();
    mockFetchManifest.mockImplementation(async (registry: { name: string }) =>
      registry.name === "custom" ? customManifest(["custom-role"]) : sampleManifest,
    );
    mockResolveVersion.mockImplementation(() => "3.0.0");
    mockDownloadRole.mockImplementation(async () => createMockExtractedDir("custom-role"));
    mockComputeIntegrity.mockImplementation(async () => "sha256-custom");
    // The doubles accumulate calls across tests in this file.
    mockFetchManifest.mockClear();

    const { install } = await importInstall();
    await install("custom-role");

    expect(existsSync(join(tmpDataDir, "rolebox", "roles", "custom", "custom-role@3.0.0"))).toBe(true);

    const parsed = load(readFileSync(lockPath(), "utf-8")) as any;
    expect(parsed.roles).toHaveLength(1);
    expect(parsed.roles[0].registry).toBe("custom");

    // The default source was consulted first, then the one that publishes it.
    expect(mockFetchManifest.mock.calls.map((call: any[]) => call[0].name)).toEqual([
      "oh-my-role",
      "custom",
    ]);
  });

  it("fails with candidate specs when multiple sources publish a bare role", async () => {
    twoSources();
    mockFetchManifest.mockImplementation(async (registry: { name: string }) =>
      registry.name === "custom"
        ? customManifest(["software-architect"])
        : sampleManifest,
    );
    mockResolveVersion.mockImplementation(() => "1.0.0");
    mockDownloadRole.mockImplementation(async () => createMockExtractedDir("software-architect"));
    mockComputeIntegrity.mockImplementation(async () => "sha256-abc123");
    // The doubles accumulate calls across tests in this file.
    mockFetchManifest.mockClear();
    mockDownloadRole.mockClear();

    const { install } = await importInstall();
    await expect(install("software-architect")).rejects.toThrow(
      /Role 'software-architect' is published by multiple sources: oh-my-role:software-architect@1\.0\.0, custom:software-architect@3\.0\.0\. Choose one explicitly, for example 'rolebox install oh-my-role:software-architect' or pass --registry <source>/,
    );

    // Ambiguity is detected from every source's manifest before any download or
    // lock/data mutation happens.
    expect(mockFetchManifest.mock.calls.map((call: any[]) => call[0].name)).toEqual([
      "oh-my-role",
      "custom",
    ]);
    expect(mockDownloadRole).not.toHaveBeenCalled();
    expect(existsSync(lockPath())).toBe(false);
    expect(existsSync(join(tmpDataDir, "rolebox", "roles"))).toBe(false);
  });

  it("installs an explicitly selected source when multiple sources publish the role", async () => {
    twoSources();
    mockFetchManifest.mockImplementation(async (registry: { name: string }) =>
      registry.name === "custom"
        ? customManifest(["software-architect"])
        : sampleManifest,
    );
    mockResolveVersion.mockImplementation(() => "1.0.0");
    mockDownloadRole.mockImplementation(async (name?: string) => createMockExtractedDir("software-architect"));
    mockComputeIntegrity.mockImplementation(async () => "sha256-abc123");

    const { install } = await importInstall();
    await install("custom:software-architect");
    expect(existsSync(join(tmpDataDir, "rolebox", "roles", "custom", "software-architect@1.0.0"))).toBe(true);

    await install("software-architect", { registry: "oh-my-role" });
    expect(existsSync(join(tmpDataDir, "rolebox", "roles", "oh-my-role", "software-architect@1.0.0"))).toBe(true);

    const parsed = load(readFileSync(lockPath(), "utf-8")) as any;
    expect(parsed.roles.map((entry: any) => entry.registry).sort()).toEqual(["custom", "oh-my-role"]);
  });

  it("rejects conflicting role-spec and --registry selections before fetching", async () => {
    twoSources();
    mockFetchManifest.mockClear();
    const { install } = await importInstall();
    await expect(
      install("custom:software-architect", { registry: "oh-my-role" }),
    ).rejects.toThrow(
      /Conflicting registry selection: the role spec names 'custom' but --registry\/--source selects 'oh-my-role'/,
    );
    expect(mockFetchManifest).not.toHaveBeenCalled();
  });

  it("names sources that could not be checked alongside the ambiguous candidates", async () => {
    writeRegistries([
      { name: "oh-my-role", url: "https://github.com/EricMoin/oh-my-role", default: true },
      { name: "custom", url: "https://github.com/custom/registry" },
      { name: "offline", url: "https://github.com/offline/registry" },
    ]);
    mockFetchManifest.mockImplementation(async (registry: { name: string }) => {
      if (registry.name === "offline") throw new Error("offline");
      return registry.name === "custom"
        ? customManifest(["software-architect"])
        : sampleManifest;
    });
    mockFetchManifest.mockClear();

    const { install } = await importInstall();
    await expect(install("software-architect")).rejects.toThrow(
      /published by multiple sources: oh-my-role:software-architect@1\.0\.0, custom:software-architect@3\.0\.0\..*sources that could not be checked: offline \(offline\)/,
    );
    expect(mockFetchManifest.mock.calls.map((call: any[]) => call[0].name)).toEqual([
      "oh-my-role",
      "custom",
      "offline",
    ]);
  });

  it("warns about a source it could not reach when another one answers", async () => {
    twoSources();
    mockFetchManifest.mockImplementation(async (registry: { name: string }) => {
      if (registry.name === "oh-my-role") throw new Error("offline");
      return customManifest(["custom-role"]);
    });
    mockResolveVersion.mockImplementation(() => "3.0.0");
    mockDownloadRole.mockImplementation(async () => createMockExtractedDir("custom-role"));
    mockComputeIntegrity.mockImplementation(async () => "sha256-custom");

    const { install } = await importInstall();
    const { warnings, run } = captureWarnings(async () => {
      await install("custom-role");
    });
    await run();

    // The skipped source is reported, not swallowed: the lookup was partial.
    expect(warnings.some((w) => w.includes('could not fetch registry "oh-my-role"'))).toBe(true);
    expect(warnings.some((w) => w.includes("offline"))).toBe(true);

    // ... and the role still installed from the source that answered.
    const parsed = load(readFileSync(lockPath(), "utf-8")) as any;
    expect(parsed.roles).toHaveLength(1);
    expect(parsed.roles[0].registry).toBe("custom");
  });

  it("names the searched sources when no source publishes the role", async () => {
    twoSources();
    mockFetchManifest.mockImplementation(async () => customManifest([]));

    const { install } = await importInstall();
    await expect(install("ghost-role")).rejects.toThrow(
      /not found in any configured registry \(searched: oh-my-role, custom\)/,
    );
  });

  it("names the source it could not reach when another answered", async () => {
    twoSources();
    mockFetchManifest.mockImplementation(async (registry: { name: string }) => {
      if (registry.name === "custom") throw new Error("offline");
      return customManifest([]);
    });

    const { install } = await importInstall();
    await expect(install("ghost-role")).rejects.toThrow(
      /not found in any configured registry \(searched: oh-my-role\); could not reach: custom \(offline\)/,
    );
  });

  it("reports every unreachable source when none can be reached", async () => {
    twoSources();
    mockFetchManifest.mockImplementation(async () => {
      throw new Error("offline");
    });

    const { install } = await importInstall();
    await expect(install("ghost-role")).rejects.toThrow(
      /no configured registry could be reached \(oh-my-role: offline, custom: offline\)/,
    );
  });

  it("still installs from B when the role is already installed from A", async () => {
    twoSources();
    mockFetchManifest.mockImplementation(async (registry: { name: string }) =>
      registry.name === "custom"
        ? customManifest(["software-architect"])
        : sampleManifest,
    );
    mockResolveVersion.mockImplementation(() => "1.0.0");
    mockDownloadRole.mockImplementation(async () => createMockExtractedDir("software-architect"));
    mockComputeIntegrity.mockImplementation(async () => "sha256-abc123");

    const { install } = await importInstall();
    await install("oh-my-role:software-architect");

    const { logs, run } = captureLogs(async () => {
      await install("custom:software-architect");
    });
    await run();

    expect(logs.some((l) => l.includes("already installed"))).toBe(false);
    expect(existsSync(join(tmpDataDir, "rolebox", "roles", "custom", "software-architect@1.0.0"))).toBe(true);

    const parsed = load(readFileSync(lockPath(), "utf-8")) as any;
    expect(parsed.roles.map((r: any) => r.registry).sort()).toEqual(["custom", "oh-my-role"]);
  });
});

describe("install --json and --no-cache", () => {
  function writeRegistries(
    registries: Array<{ name: string; url: string; default?: boolean; ref?: string }>,
  ): void {
    const configDir = join(tmpConfigDir, "rolebox");
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, "config.yaml"), dump({ registries }), "utf-8");
  }

  function twoSources(): void {
    writeRegistries([
      { name: "oh-my-role", url: "https://github.com/EricMoin/oh-my-role", default: true },
      { name: "custom", url: "https://github.com/custom/registry" },
    ]);
  }

  it("prints one machine-readable document for installed and already-installed results", async () => {
    twoSources();
    const manifestWithIntegrity: RegistryManifest = {
      ...sampleManifest,
      roles: {
        ...sampleManifest.roles,
        "software-architect": {
          ...sampleManifest.roles["software-architect"]!,
          integrity: "sha256-expected",
        },
      },
    };
    mockFetchManifest.mockImplementation(async () => manifestWithIntegrity);
    mockResolveVersion.mockImplementation(() => "1.0.0");
    mockDownloadRole.mockImplementation(async () => createMockExtractedDir("software-architect"));
    mockComputeIntegrity.mockImplementation(async () => "sha256-expected");
    mockFetchManifest.mockClear();
    mockDownloadRole.mockClear();

    const { install } = await importInstall();
    const first = captureLogs(() => install("oh-my-role:software-architect", { json: true }));
    await first.run();
    expect(first.logs).toHaveLength(1);
    const installed = JSON.parse(first.logs[0]!);
    expect(installed).toEqual({
      role: "software-architect",
      registry: "oh-my-role",
      version: "1.0.0",
      path: join(tmpDataDir, "rolebox", "roles", "oh-my-role", "software-architect@1.0.0"),
      status: "installed",
      integrity: "sha256-expected",
      expectedIntegrity: "sha256-expected",
    });
    expect(mockDownloadRole).toHaveBeenCalledTimes(1);

    const second = captureLogs(() => install("oh-my-role:software-architect", { json: true }));
    await second.run();
    expect(second.logs).toHaveLength(1);
    const already = JSON.parse(second.logs[0]!);
    expect(already).toEqual({
      role: "software-architect",
      registry: "oh-my-role",
      version: "1.0.0",
      path: join(tmpDataDir, "rolebox", "roles", "oh-my-role", "software-architect@1.0.0"),
      status: "already-installed",
      integrity: "sha256-expected",
    });
    expect(mockDownloadRole).toHaveBeenCalledTimes(1);
  });

  it("passes noCache to an explicit source manifest fetch", async () => {
    writeRegistries([
      { name: "oh-my-role", url: "https://github.com/EricMoin/oh-my-role", default: true },
      { name: "custom", url: "https://github.com/custom/registry", ref: "v2" },
    ]);
    mockFetchManifest.mockImplementation(async () => sampleManifest);
    mockResolveVersion.mockImplementation(() => "1.0.0");
    mockDownloadRole.mockImplementation(async () => createMockExtractedDir("software-architect"));
    mockComputeIntegrity.mockImplementation(async () => "sha256-abc123");
    mockFetchManifest.mockClear();

    const { install } = await importInstall();
    await install("custom:software-architect", { noCache: true });

    expect(mockFetchManifest).toHaveBeenCalledTimes(1);
    const [entry, ref, options] = mockFetchManifest.mock.calls[0]!;
    expect(entry).toMatchObject({ name: "custom" });
    expect(ref).toBe("v2");
    expect(options).toEqual({ noCache: true });
  });

  it("passes noCache to every source reached by a bare role lookup", async () => {
    writeRegistries([
      { name: "oh-my-role", url: "https://github.com/EricMoin/oh-my-role", default: true },
      { name: "custom", url: "https://github.com/custom/registry" },
    ]);
    mockFetchManifest.mockImplementation(async (registry: { name: string }) => {
      if (registry.name === "custom") {
        return {
          name: "custom",
          description: "Custom registry",
          url: "https://github.com/custom/registry",
          roles: {
            "custom-role": { version: "3.0.0", description: "custom role", tags: [] },
          },
        };
      }
      return sampleManifest;
    });
    mockResolveVersion.mockImplementation(() => "3.0.0");
    mockDownloadRole.mockImplementation(async () => createMockExtractedDir("custom-role"));
    mockComputeIntegrity.mockImplementation(async () => "sha256-custom");
    mockFetchManifest.mockClear();

    const { install } = await importInstall();
    await install("custom-role", { noCache: true });

    expect(mockFetchManifest).toHaveBeenCalledTimes(2);
    expect(mockFetchManifest.mock.calls.map((call: any[]) => call[0].name)).toEqual([
      "oh-my-role",
      "custom",
    ]);
    for (const call of mockFetchManifest.mock.calls) {
      expect(call[2]).toEqual({ noCache: true });
    }
  });
});

describe("install ambiguity through the real CLI process", () => {
  it("fails a bare role published by multiple sources with candidates and exit 1", async () => {
    const root = mkdtempSync(join(tmpdir(), "rolebox-install-ambiguous-cli-"));
    const manifests: Record<string, { name: string; roles: Record<string, unknown> }> = {
      "/builtin/registry.yaml": { name: "oh-my-role", roles: {} },
      "/one/registry.yaml": {
        name: "one",
        roles: { "shared-role": { version: "1.0.0", description: "One", tags: [] } },
      },
      "/two/registry.yaml": {
        name: "two",
        roles: { "shared-role": { version: "2.0.0", description: "Two", tags: [] } },
      },
    };
    const server = await serve((request) => {
      const path = new URL(request.url).pathname;
      const manifest = manifests[path];
      if (!manifest) return new Response("Not Found", { status: 404 });
      return new Response(
        dump({
          ...manifest,
          description: `${manifest.name} registry`,
          url: `http://127.0.0.1${path}`,
        }),
        { status: 200, headers: { "content-type": "text/yaml" } },
      );
    });
    try {
      const configDir = join(root, "config");
      mkdirSync(configDir, { recursive: true });
      writeFileSync(
        join(configDir, "config.yaml"),
        dump({
          registries: [
            {
              name: "oh-my-role",
              url: `http://127.0.0.1:${server.port}/builtin/registry.yaml`,
            },
            { name: "one", url: `http://127.0.0.1:${server.port}/one/registry.yaml` },
            { name: "two", url: `http://127.0.0.1:${server.port}/two/registry.yaml` },
          ],
        }),
        "utf-8",
      );

      const result = await runRoleboxCliAsync(["install", "shared-role", "--json"], {
        cwd: root,
        env: isolatedCliEnv(root),
      });
      expect(result.exitCode).toBe(1);
      expect(result.stdout).toBe("");
      expect(result.stderr.trim()).toBe(
        "Error: Role 'shared-role' is published by multiple sources: one:shared-role@1.0.0, two:shared-role@2.0.0. Choose one explicitly, for example 'rolebox install one:shared-role' or pass --registry <source>.",
      );
      expect(existsSync(join(root, "config", "rolebox.lock"))).toBe(false);
      expect(existsSync(join(root, "data", "roles"))).toBe(false);
    } finally {
      await server.stop(true);
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("install explicit source through the real CLI process", () => {
  it.skipIf(!hasTar()).each(["--source", "--registry"])(
    "installs from the chosen source with %s when multiple sources publish the role",
    async (flag) => {
      const root = mkdtempSync(join(tmpdir(), "rolebox-install-source-cli-"));
      const archiveFixture = join(root, "archive-fixture");
      const roleSource = join(archiveFixture, "shared-role-src");
      mkdirSync(roleSource, { recursive: true });
      writeFileSync(
        join(roleSource, "role.yaml"),
        dump({
          name: "Shared Role",
          description: "Shared role",
          prompt: "You are the shared role.",
        }),
        "utf-8",
      );
      const archivePath = join(root, "shared-role.tar.gz");
      const tarProc = spawnProcess([
        "tar",
        "czf",
        archivePath,
        "-C",
        archiveFixture,
        "shared-role-src",
      ]);
      expect(await tarProc.exited).toBe(0);
      const archiveBytes = new Uint8Array(readFileSync(archivePath));

      const manifests: Record<string, { name: string; roles: Record<string, unknown> }> = {
        "/builtin/registry.yaml": { name: "oh-my-role", roles: {} },
        "/one/registry.yaml": {
          name: "one",
          roles: { "shared-role": { version: "1.0.0", description: "One", tags: [] } },
        },
        "/two/registry.yaml": {
          name: "two",
          roles: { "shared-role": { version: "2.0.0", description: "Two", tags: [] } },
        },
      };
      const requests: string[] = [];
      const server = await serve((request) => {
        const path = new URL(request.url).pathname;
        requests.push(path);
        if (path.endsWith(".tar.gz")) {
          return new Response(new Blob([Uint8Array.from(archiveBytes).buffer]), {
            status: 200,
            headers: { "content-type": "application/gzip" },
          });
        }
        const manifest = manifests[path];
        if (!manifest) return new Response("Not Found", { status: 404 });
        return new Response(
          dump({
            ...manifest,
            description: `${manifest.name} registry`,
            url: `http://127.0.0.1${path}`,
          }),
          { status: 200, headers: { "content-type": "text/yaml" } },
        );
      });
      try {
        const configDir = join(root, "config");
        mkdirSync(configDir, { recursive: true });
        writeFileSync(
          join(configDir, "config.yaml"),
          dump({
            registries: [
              {
                name: "oh-my-role",
                url: `http://127.0.0.1:${server.port}/builtin/registry.yaml`,
              },
              { name: "one", url: `http://127.0.0.1:${server.port}/one/registry.yaml` },
              { name: "two", url: `http://127.0.0.1:${server.port}/two/registry.yaml` },
            ],
          }),
          "utf-8",
        );

        const result = await runRoleboxCliAsync(
          ["install", "shared-role", flag, "two", "--json"],
          { cwd: root, env: isolatedCliEnv(root) },
        );
        expect(result.exitCode, result.stderr).toBe(0);
        expect(result.stderr).toBe("");
        const parsed = JSON.parse(result.stdout);
        expect(parsed).toMatchObject({
          role: "shared-role",
          registry: "two",
          version: "2.0.0",
          status: "installed",
          path: join(root, "data", "roles", "two", "shared-role@2.0.0"),
        });
        expect(parsed.integrity).toMatch(/^sha256-/);
        expect(existsSync(join(parsed.path, "role.yaml"))).toBe(true);

        const lock = load(readFileSync(join(configDir, "rolebox.lock"), "utf-8")) as {
          roles: Array<{ role: string; registry: string; version: string }>;
        };
        expect(lock.roles).toHaveLength(1);
        expect(lock.roles[0]).toMatchObject({
          role: "shared-role",
          registry: "two",
          version: "2.0.0",
        });
        expect(requests).toContain("/two/registry.yaml");
        expect(requests).not.toContain("/one/registry.yaml");
      } finally {
        await server.stop(true);
        rmSync(root, { recursive: true, force: true });
      }
    },
  );
});

describe("install TTY gate through the real CLI process", () => {
  it("no-role install fails with one clean Error line on non-TTY stdin", () => {
    const root = mkdtempSync(join(tmpdir(), "rolebox-install-tty-"));
    try {
      const result = runRoleboxCli(["install"], {
        cwd: root,
        env: isolatedCliEnv(root),
      });

      expect(result.exitCode).toBe(1);
      expect(result.stdout).toBe("");
      expect(result.stderr.trim()).toBe(
        "Error: Interactive role selection for `rolebox install` requires a TTY. Pass a role specifier explicitly, e.g. `rolebox install software-architect`.",
      );
      expect(result.stderr).not.toContain("[cause]");
      expect(result.stderr).not.toMatch(/\n\s+at /);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("no-role install --json fails cleanly without starting the picker", () => {
    const root = mkdtempSync(join(tmpdir(), "rolebox-install-json-tty-"));
    try {
      const env = isolatedCliEnv(root);
      const result = runRoleboxCli(["install", "--json"], { cwd: root, env });
      expect(result.exitCode).toBe(1);
      expect(result.stdout).toBe("");
      expect(result.stderr.trim()).toBe(
        "Error: `rolebox install --json` requires an explicit role specifier so the JSON output stays machine-readable. Use `rolebox install <role> --json`.",
      );

      const registryOnly = runRoleboxCli(["install", "--registry", "custom"], { cwd: root, env });
      expect(registryOnly.exitCode).toBe(1);
      expect(registryOnly.stdout).toBe("");
      expect(registryOnly.stderr.trim()).toBe(
        "Error: `--registry`/`--source` requires a role specifier.",
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

resetBeforeEach(() => vi.resetModules());
