import { beforeEach as resetBeforeEach } from "vitest";
import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir, homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { inspect } from "node:util";
import { dump, load } from "js-yaml";
import { spawnProcessSync } from "../../../scripts/node-process.ts";
import {
  isolatedCliEnv,
  runRoleboxCli,
  runRoleboxCliWithStdinTty,
} from "../../helpers/cli-process.ts";
import type { RegistryManifest } from "../../../src/cli/types.ts";

const regConfigDir = mkdtempSync(join(tmpdir(), "rolebox-reg-mod-config-"));
const regDataDir = mkdtempSync(join(tmpdir(), "rolebox-reg-mod-data-"));
process.env.XDG_CONFIG_HOME = regConfigDir;
process.env.XDG_DATA_HOME = regDataDir;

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

afterAll(() => {
  rmSync(regConfigDir, { recursive: true, force: true });
  rmSync(regDataDir, { recursive: true, force: true });
});

const mockFetchManifest = vi.fn();

let tmpConfigDir: string;

beforeEach(() => {
  tmpConfigDir = mkdtempSync(join(tmpdir(), "rolebox-registry-config-"));
  process.env.XDG_CONFIG_HOME = tmpConfigDir;

  vi.doMock("../../../src/cli/registry-client", () => ({
    fetchRegistryManifest: mockFetchManifest,
  }));
});

afterEach(() => {
  delete process.env.XDG_CONFIG_HOME;
  rmSync(tmpConfigDir, { recursive: true, force: true });
});

const sampleManifest: RegistryManifest = {
  name: "my-registry",
  description: "A test registry",
  url: "https://github.com/owner/repo",
  roles: {
    "test-role": { version: "1.0.0", description: "Test", tags: ["test"] },
  },
};

function capture(
  fn: () => Promise<void>,
): { out: string[]; err: string[]; run: () => Promise<void> } {
  const out: string[] = [];
  const err: string[] = [];
  const origLog = console.log;
  const origWarn = console.warn;
  const origError = console.error;
  console.log = (...args) => {
    out.push(args.map(String).join(" "));
  };
  console.warn = (...args) => {
    out.push(args.map(String).join(" "));
  };
  console.error = (...args) => {
    err.push(args.map(String).join(" "));
  };
  return {
    out,
    err,
    run: async () => {
      try {
        await fn();
      } finally {
        console.log = origLog;
        console.error = origError;
        console.warn = origWarn;
      }
    },
  };
}

const RAW_CONTROL_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u2028\u2029]/;

function visibleErrorText(error: unknown): string {
  const inspected = inspect(error, { depth: 20, breakLength: Infinity, maxStringLength: Infinity });
  const stack = error instanceof Error ? String(error.stack ?? "") : "";
  return `${inspected}\n${stack}`;
}

async function rejectionErrorOf(fn: () => Promise<void>): Promise<Error> {
  try {
    await fn();
  } catch (error) {
    expect(error).toBeInstanceOf(Error);
    return error as Error;
  }
  throw new Error("expected the call to reject");
}

/** The rejection message of `fn`; fails the test when the call resolves instead. */
async function rejectionOf(fn: () => Promise<void>): Promise<string> {
  try {
    await fn();
  } catch (err) {
    return (err as Error).message;
  }
  throw new Error("expected the call to reject");
}

function configDir(): string {
  return join(tmpConfigDir, "rolebox");
}

function configPath(): string {
  return join(configDir(), "config.yaml");
}

describe("registry list", () => {
  it("shows the default oh-my-role registry when no config exists", async () => {
    const { registryListFn } = await import("../../../src/cli/commands/registry.ts");
    const c = capture(async () => registryListFn());
    await c.run();

    expect(c.out.some((l) => l.includes("oh-my-role"))).toBe(true);
    expect(c.out.some((l) => l.includes("(default)"))).toBe(true);
  });

  it("lists registries without a subcommand (defaults to list)", async () => {
    const { registryListFn } = await import("../../../src/cli/commands/registry.ts");
    const c = capture(async () => registryListFn());
    await c.run();

    expect(c.out.some((l) => l.includes("oh-my-role"))).toBe(true);
  });
});

describe("registry add", () => {
  beforeEach(() => {
    mockFetchManifest.mockReset();
    mockFetchManifest.mockImplementation(async () => sampleManifest);
  });

  it("adds a new registry and persists to config", async () => {
    const { registryAddFn } = await import("../../../src/cli/commands/registry.ts");
    const c = capture(async () =>
      registryAddFn("https://github.com/my-org/my-repo"),
    );
    await c.run();

    expect(c.out.some((l) => l.includes("Added"))).toBe(true);
    expect(c.out.some((l) => l.includes("my-repo"))).toBe(true);

    const raw = readFileSync(configPath(), "utf-8");
    const parsed = load(raw) as any;
    expect(parsed.registries.some((r: any) => r.name === "my-repo")).toBe(true);
  });

  it("preserves the global copilot block when adding a registry", async () => {
    mkdirSync(configDir(), { recursive: true });
    writeFileSync(
      configPath(),
      dump({
        registries: [
          {
            name: "oh-my-role",
            url: "https://github.com/EricMoin/oh-my-role",
            default: true,
          },
        ],
        copilot: {
          draft: {
            enabled: true,
            provider: "example-provider",
            model: "example-model",
          },
        },
      }),
      "utf-8",
    );

    const { registryAddFn } = await import("../../../src/cli/commands/registry.ts");
    const c = capture(async () =>
      registryAddFn("https://github.com/my-org/my-repo"),
    );
    await c.run();

    const parsed = load(readFileSync(configPath(), "utf-8")) as any;
    expect(parsed.registries.some((r: any) => r.name === "my-repo")).toBe(true);
    expect(parsed.copilot).toEqual({
      draft: {
        enabled: true,
        provider: "example-provider",
        model: "example-model",
      },
    });
  });

  it("rejects an invalid GitHub URL", async () => {
    const { registryAddFn } = await import("../../../src/cli/commands/registry.ts");
    await expect(registryAddFn("not-a-url")).rejects.toThrow(/Invalid GitHub URL/);
    expect(mockFetchManifest).not.toHaveBeenCalled();
  });

  it("rejects a duplicate registry name", async () => {
    const { registryAddFn } = await import("../../../src/cli/commands/registry.ts");
    await registryAddFn("https://github.com/owner/dup-registry");
    await expect(
      registryAddFn("https://github.com/other/dup-registry"),
    ).rejects.toThrow(/already configured/);
  });

  it("rejects when no URL provided", async () => {
    const { registryAddFn } = await import("../../../src/cli/commands/registry.ts");
    await expect(registryAddFn("")).rejects.toThrow(/Invalid GitHub URL/);
    expect(mockFetchManifest).not.toHaveBeenCalled();
  });

  it("validates the URL by fetching registry.yaml", async () => {
    const { registryAddFn } = await import("../../../src/cli/commands/registry.ts");
    const c = capture(async () =>
      registryAddFn("https://github.com/validated/reg"),
    );
    await c.run();

    expect(c.out.some((l) => l.includes("Added"))).toBe(true);
    expect(mockFetchManifest).toHaveBeenCalledTimes(1);
  });

  it("fails when fetchRegistryManifest throws", async () => {
    mockFetchManifest.mockReset();
    mockFetchManifest.mockRejectedValue(new Error("not found"));

    const { registryAddFn } = await import("../../../src/cli/commands/registry.ts");
    await expect(
      registryAddFn("https://github.com/bad/registry"),
    ).rejects.toThrow(/Could not validate registry/);
  });
});

describe("registry remove", () => {
  it("removes a custom registry", async () => {
    mkdirSync(configDir(), { recursive: true });
    writeFileSync(
      configPath(),
      dump({
        registries: [
          {
            name: "oh-my-role",
            url: "https://github.com/EricMoin/oh-my-role",
            default: true,
          },
          {
            name: "custom-registry",
            url: "https://github.com/custom/reg",
          },
        ],
      }),
      "utf-8",
    );

    const { registryRemoveFn } = await import("../../../src/cli/commands/registry.ts");
    const c = capture(async () => registryRemoveFn("custom-registry"));
    await c.run();

    expect(c.out.some((l) => l.includes("Removed"))).toBe(true);

    const raw = readFileSync(configPath(), "utf-8");
    const parsed = load(raw) as any;
    expect(parsed.registries).toHaveLength(1);
    expect(parsed.registries[0].name).toBe("oh-my-role");
  });

  it("refuses to remove the default registry", async () => {
    const { registryRemoveFn } = await import("../../../src/cli/commands/registry.ts");
    expect(() => registryRemoveFn("oh-my-role")).toThrow(/Cannot remove default registry/);
  });

  it("rejects removal of non-existent registry", async () => {
    const { registryRemoveFn } = await import("../../../src/cli/commands/registry.ts");
    expect(() => registryRemoveFn("nonexistent-registry")).toThrow(/not found/);
  });

  it("rejects removal when no name provided", async () => {
    const { registryRemoveFn } = await import("../../../src/cli/commands/registry.ts");
    expect(() => registryRemoveFn("")).toThrow(/not found/);
  });
});

describe("registry add options", () => {
  beforeEach(() => {
    mockFetchManifest.mockReset();
    mockFetchManifest.mockImplementation(async () => sampleManifest);
  });

  it("persists --name and --ref and passes them to the single validation fetch", async () => {
    const { registryAddFn } = await import("../../../src/cli/commands/registry.ts");
    const c = capture(async () =>
      registryAddFn("https://github.com/my-org/my-repo", { name: "pinned", ref: "v2" }),
    );
    await c.run();

    expect(c.out.some((l) => l.includes("Added") && l.includes("pinned"))).toBe(true);
    expect(mockFetchManifest).toHaveBeenCalledTimes(1);

    const [entry, ref, options] = mockFetchManifest.mock.calls[0];
    expect(entry).toMatchObject({
      name: "pinned",
      url: "https://github.com/my-org/my-repo",
      ref: "v2",
    });
    expect(ref).toBe("v2");
    expect(options).toEqual({ noCache: true });

    const parsed = load(readFileSync(configPath(), "utf-8")) as any;
    expect(parsed.registries.find((r: any) => r.name === "pinned")).toMatchObject({
      url: "https://github.com/my-org/my-repo",
      ref: "v2",
    });
  });

  it("rejects a blank --name instead of falling back to the repository name", async () => {
    const { registryAddFn } = await import("../../../src/cli/commands/registry.ts");
    await expect(
      registryAddFn("https://github.com/my-org/my-repo", { name: "   " }),
    ).rejects.toThrow(/registry name is empty/);
    expect(mockFetchManifest).not.toHaveBeenCalled();
  });

  it("--default clears the flag on every other source", async () => {
    mkdirSync(configDir(), { recursive: true });
    writeFileSync(
      configPath(),
      dump({
        registries: [
          { name: "oh-my-role", url: "https://github.com/EricMoin/oh-my-role" },
          { name: "other", url: "https://github.com/other/roles", default: true },
        ],
      }),
      "utf-8",
    );

    const { registryAddFn } = await import("../../../src/cli/commands/registry.ts");
    const c = capture(async () =>
      registryAddFn("https://github.com/new/reg", { makeDefault: true }),
    );
    await c.run();

    expect(c.out.some((l) => l.includes("as the default source"))).toBe(true);

    const parsed = load(readFileSync(configPath(), "utf-8")) as any;
    expect(
      parsed.registries.filter((r: any) => r.default === true).map((r: any) => r.name),
    ).toEqual(["reg"]);
  });

  it("rejects a duplicate name before fetching anything", async () => {
    const { registryAddFn } = await import("../../../src/cli/commands/registry.ts");
    await registryAddFn("https://github.com/owner/dup-registry");
    mockFetchManifest.mockClear();

    await expect(
      registryAddFn("https://github.com/other/dup-registry"),
    ).rejects.toThrow(/already configured/);
    expect(mockFetchManifest).not.toHaveBeenCalled();
  });

  it("refuses a source that would take the built-in name", async () => {
    const { registryAddFn } = await import("../../../src/cli/commands/registry.ts");
    await expect(
      registryAddFn("https://github.com/other/oh-my-role"),
    ).rejects.toThrow(/already configured/);
  });
});

describe("registry add source kinds", () => {
  beforeEach(() => {
    mockFetchManifest.mockReset();
    mockFetchManifest.mockImplementation(async () => sampleManifest);
  });

  it("accepts a GitLab project URL (nested group) and names it after the repo", async () => {
    const { registryAddFn } = await import("../../../src/cli/commands/registry.ts");
    const c = capture(async () => registryAddFn("https://gitlab.com/group/sub/my-roles"));
    await c.run();

    expect(c.out.some((l) => l.includes("Added") && l.includes("my-roles"))).toBe(true);

    const parsed = load(readFileSync(configPath(), "utf-8")) as any;
    const entry = parsed.registries.find((r: any) => r.name === "my-roles");
    expect(entry).toMatchObject({ url: "https://gitlab.com/group/sub/my-roles" });
    // Detected from the URL: nothing about the kind is written.
    expect("kind" in entry).toBe(false);
  });

  it("accepts a direct registry.yaml URL and names it after the base path", async () => {
    const { registryAddFn } = await import("../../../src/cli/commands/registry.ts");
    const c = capture(async () => registryAddFn("https://roles.example.com/acme/registry.yaml"));
    await c.run();

    expect(c.out.some((l) => l.includes("Added") && l.includes("acme"))).toBe(true);

    const parsed = load(readFileSync(configPath(), "utf-8")) as any;
    const entry = parsed.registries.find((r: any) => r.name === "acme");
    expect(entry).toMatchObject({ url: "https://roles.example.com/acme/registry.yaml" });
    expect("kind" in entry).toBe(false);
  });

  it("routes an ssh URL to the detector's message, not the historical one", async () => {
    const { registryAddFn } = await import("../../../src/cli/commands/registry.ts");
    const message = await rejectionOf(() =>
      registryAddFn("ssh://git@gitlab.com/group/repo.git"),
    );

    expect(message).toContain('unsupported scheme "ssh"');
    expect(message).not.toContain("Invalid GitHub URL");
    expect(mockFetchManifest).not.toHaveBeenCalled();
    expect(existsSync(configPath())).toBe(false);
  });

  it("routes an ftp URL to the detector's message, not the historical one", async () => {
    const { registryAddFn } = await import("../../../src/cli/commands/registry.ts");
    await expect(registryAddFn("ftp://host/repo")).rejects.toThrow(/unsupported scheme "ftp"/);
    expect(mockFetchManifest).not.toHaveBeenCalled();
    expect(existsSync(configPath())).toBe(false);
  });

  it("routes a host-less URL to the detector's message, not the historical one", async () => {
    const { registryAddFn } = await import("../../../src/cli/commands/registry.ts");
    const message = await rejectionOf(() => registryAddFn("https://"));

    expect(message).toMatch(/expected an absolute http\(s\) URL/);
    expect(message).not.toContain("Invalid GitHub URL");
    expect(mockFetchManifest).not.toHaveBeenCalled();
    expect(existsSync(configPath())).toBe(false);
  });

  it("routes file and mailto schemes to the detector's message too", async () => {
    const { registryAddFn } = await import("../../../src/cli/commands/registry.ts");
    await expect(registryAddFn("file:///etc/passwd")).rejects.toThrow(/unsupported scheme "file"/);
    await expect(registryAddFn("mailto:x@y")).rejects.toThrow(/unsupported scheme "mailto"/);
    expect(mockFetchManifest).not.toHaveBeenCalled();
    expect(existsSync(configPath())).toBe(false);
  });

  it("refuses a bare URL the detector cannot classify, and fetches nothing", async () => {
    const { registryAddFn } = await import("../../../src/cli/commands/registry.ts");
    await expect(registryAddFn("https://roles.example.com/acme")).rejects.toThrow(
      'unrecognized source URL "https://roles.example.com/acme": expected a GitHub or GitLab project URL, or a registry.yaml URL (for example https://host/path/registry.yaml)',
    );
    expect(mockFetchManifest).not.toHaveBeenCalled();
    expect(existsSync(configPath())).toBe(false);
  });

  it("refuses a pasted GitHub web-UI URL with the detector's message, and fetches nothing", async () => {
    const { registryAddFn } = await import("../../../src/cli/commands/registry.ts");
    await expect(
      registryAddFn("https://github.com/o/r/blob/main/registry.yaml"),
    ).rejects.toThrow(/unrecognized source URL "https:\/\/github\.com\/o\/r\/blob\/main\/registry\.yaml"/);
    expect(mockFetchManifest).not.toHaveBeenCalled();
  });
});

describe("registry list output", () => {
  it("marks ref, default and built-in separately", async () => {
    mkdirSync(configDir(), { recursive: true });
    writeFileSync(
      configPath(),
      dump({
        registries: [
          { name: "oh-my-role", url: "https://github.com/EricMoin/oh-my-role", ref: "v2" },
          { name: "custom", url: "https://github.com/acme/custom" },
        ],
      }),
      "utf-8",
    );

    const { registryListFn } = await import("../../../src/cli/commands/registry.ts");
    const c = capture(async () => registryListFn());
    await c.run();

    const builtinLine = c.out.find((l) => l.includes("oh-my-role")) ?? "";
    expect(builtinLine).toContain("(ref: v2)");
    expect(builtinLine).toContain("(default)");
    expect(builtinLine).toContain("(built-in)");

    const customLine = c.out.find((l) => l.includes("custom")) ?? "";
    expect(customLine).not.toContain("(default)");
    expect(customLine).not.toContain("(built-in)");
  });

  it("lists the built-in source even when the file never names it", async () => {
    mkdirSync(configDir(), { recursive: true });
    writeFileSync(
      configPath(),
      dump({ registries: [{ name: "custom", url: "https://github.com/acme/custom" }] }),
      "utf-8",
    );

    const { registryListFn } = await import("../../../src/cli/commands/registry.ts");
    const c = capture(async () => registryListFn());
    await c.run();

    expect(c.out.some((l) => l.includes("oh-my-role") && l.includes("(built-in)"))).toBe(true);
    expect(c.out.some((l) => l.includes("custom"))).toBe(true);
  });

  it("emits the effective sources as JSON", async () => {
    mkdirSync(configDir(), { recursive: true });
    writeFileSync(
      configPath(),
      dump({ registries: [{ name: "custom", url: "https://github.com/acme/custom", ref: "dev" }] }),
      "utf-8",
    );

    const { registryListFn } = await import("../../../src/cli/commands/registry.ts");
    const c = capture(async () => registryListFn(true));
    await c.run();

    expect(c.out).toHaveLength(1);
    const parsed = JSON.parse(c.out[0]) as any[];
    expect(parsed.map((r) => r.name)).toEqual(["oh-my-role", "custom"]);
    expect(parsed[0].builtin).toBe(true);
    expect(parsed[0].default).toBe(true);
    expect(parsed[1]).toMatchObject({ builtin: false, ref: "dev" });
  });

  it("marks the source kind for non-github sources only", async () => {
    mkdirSync(configDir(), { recursive: true });
    writeFileSync(
      configPath(),
      dump({
        registries: [
          { name: "oh-my-role", url: "https://github.com/EricMoin/oh-my-role" },
          { name: "gl-roles", url: "https://gitlab.com/group/sub/repo" },
          { name: "plain-roles", url: "https://roles.example.com/acme/registry.yaml" },
          { name: "legacy-roles", url: "https://github.com/acme/legacy" },
        ],
      }),
      "utf-8",
    );

    const { registryListFn } = await import("../../../src/cli/commands/registry.ts");
    const c = capture(async () => registryListFn());
    await c.run();

    const glLine = c.out.find((l) => l.includes("gl-roles")) ?? "";
    const plainLine = c.out.find((l) => l.includes("plain-roles")) ?? "";
    const legacyLine = c.out.find((l) => l.includes("legacy-roles")) ?? "";
    const builtinLine = c.out.find((l) => l.includes("oh-my-role")) ?? "";

    expect(glLine).toContain(" (gitlab)");
    expect(plainLine).toContain(" (http)");
    expect(legacyLine).not.toContain("(gitlab)");
    expect(legacyLine).not.toContain("(http)");
    expect(builtinLine).not.toContain("(gitlab)");
    expect(builtinLine).not.toContain("(http)");
  });

  it("carries the configured url through --json with no kind field", async () => {
    mkdirSync(configDir(), { recursive: true });
    writeFileSync(
      configPath(),
      dump({
        registries: [
          { name: "plain-roles", url: "https://roles.example.com/acme/registry.yaml" },
        ],
      }),
      "utf-8",
    );

    const { registryListFn } = await import("../../../src/cli/commands/registry.ts");
    const c = capture(async () => registryListFn(true));
    await c.run();

    const parsed = JSON.parse(c.out[0]) as any[];
    const entry = parsed.find((r) => r.name === "plain-roles");
    expect(entry.url).toBe("https://roles.example.com/acme/registry.yaml");
    expect(entry.kind).toBeUndefined();
  });

  it("prints the opt-out hint when no source is configured", async () => {
    mkdirSync(configDir(), { recursive: true });
    writeFileSync(configPath(), "registries: []\n", "utf-8");

    const { registryListFn } = await import("../../../src/cli/commands/registry.ts");
    const c = capture(async () => registryListFn());
    await c.run();

    expect(c.out).toEqual([
      "No role sources configured. Add one with 'rolebox registry add <url>'.",
    ]);
  });
});

describe("registry default", () => {
  it("makes a custom source the effective default", async () => {
    mkdirSync(configDir(), { recursive: true });
    writeFileSync(
      configPath(),
      dump({
        registries: [
          { name: "oh-my-role", url: "https://github.com/EricMoin/oh-my-role", default: true },
          { name: "custom", url: "https://github.com/acme/custom" },
        ],
      }),
      "utf-8",
    );

    const { registryDefaultFn } = await import("../../../src/cli/commands/registry.ts");
    const c = capture(async () => registryDefaultFn("custom"));
    await c.run();

    expect(c.out.some((l) => l.includes("'custom' is now the default source"))).toBe(true);

    const parsed = load(readFileSync(configPath(), "utf-8")) as any;
    expect(
      parsed.registries.filter((r: any) => r.default === true).map((r: any) => r.name),
    ).toEqual(["custom"]);

    const { defaultRegistry, effectiveRegistries } = await import("../../../src/cli/sources.ts");
    expect(defaultRegistry({ registries: parsed.registries })?.name).toBe("custom");
    // The built-in is demoted rather than silently staying the default.
    expect(effectiveRegistries({ registries: parsed.registries })[0].default).toBe(false);
  });

  it("flags the listed built-in entry and clears the custom default", async () => {
    mkdirSync(configDir(), { recursive: true });
    writeFileSync(
      configPath(),
      dump({
        registries: [
          { name: "oh-my-role", url: "https://github.com/EricMoin/oh-my-role" },
          { name: "custom", url: "https://github.com/acme/custom", default: true },
        ],
      }),
      "utf-8",
    );

    const { registryDefaultFn } = await import("../../../src/cli/commands/registry.ts");
    await registryDefaultFn("oh-my-role");

    const parsed = load(readFileSync(configPath(), "utf-8")) as any;
    expect(
      parsed.registries.filter((r: any) => r.default === true).map((r: any) => r.name),
    ).toEqual(["oh-my-role"]);

    const { defaultRegistry } = await import("../../../src/cli/sources.ts");
    expect(defaultRegistry({ registries: parsed.registries })?.name).toBe("oh-my-role");
  });

  it("clears every file default when the built-in is not listed", async () => {
    mkdirSync(configDir(), { recursive: true });
    writeFileSync(
      configPath(),
      dump({
        registries: [{ name: "custom", url: "https://github.com/acme/custom", default: true }],
      }),
      "utf-8",
    );

    const { registryDefaultFn } = await import("../../../src/cli/commands/registry.ts");
    await registryDefaultFn("oh-my-role");

    const parsed = load(readFileSync(configPath(), "utf-8")) as any;
    expect(parsed.registries.some((r: any) => r.default === true)).toBe(false);

    const { defaultRegistry } = await import("../../../src/cli/sources.ts");
    expect(defaultRegistry({ registries: parsed.registries })?.name).toBe("oh-my-role");
  });

  it("rejects an unknown source", async () => {
    const { registryDefaultFn } = await import("../../../src/cli/commands/registry.ts");
    expect(() => registryDefaultFn("nonexistent")).toThrow(/Registry 'nonexistent' not found/);
  });
});

describe("registry remove (built-in and leftover roles)", () => {
  it("refuses the built-in even when the file never lists it", async () => {
    mkdirSync(configDir(), { recursive: true });
    writeFileSync(
      configPath(),
      dump({ registries: [{ name: "custom", url: "https://github.com/acme/custom" }] }),
      "utf-8",
    );

    const { registryRemoveFn } = await import("../../../src/cli/commands/registry.ts");
    expect(() => registryRemoveFn("oh-my-role")).toThrow(/Cannot remove default registry/);

    const parsed = load(readFileSync(configPath(), "utf-8")) as any;
    expect(parsed.registries).toHaveLength(1);
  });

  it("hints how to uninstall roles left behind by the removed source", async () => {
    mkdirSync(configDir(), { recursive: true });
    writeFileSync(
      configPath(),
      dump({
        registries: [
          { name: "oh-my-role", url: "https://github.com/EricMoin/oh-my-role", default: true },
          { name: "gone", url: "https://github.com/acme/gone" },
        ],
      }),
      "utf-8",
    );
    writeFileSync(
      join(configDir(), "rolebox.lock"),
      dump({
        version: 1,
        roles: [
          {
            role: "left-behind",
            registry: "gone",
            version: "1.0.0",
            installedAt: "2025-01-01T00:00:00Z",
            integrity: "sha256-x",
          },
        ],
      }),
      "utf-8",
    );

    const { registryRemoveFn } = await import("../../../src/cli/commands/registry.ts");
    const c = capture(async () => registryRemoveFn("gone"));
    await c.run();

    expect(
      c.out.some((l) => l.includes("still installed") && l.includes("rolebox uninstall gone:<role>")),
    ).toBe(true);
  });

  it("removes a custom source that claims the default and restores the built-in", async () => {
    mkdirSync(configDir(), { recursive: true });
    writeFileSync(
      configPath(),
      dump({ registries: [{ name: "custom", url: "https://github.com/acme/custom", default: true }] }),
      "utf-8",
    );

    const { registryRemoveFn } = await import("../../../src/cli/commands/registry.ts");
    const c = capture(async () => registryRemoveFn("custom"));
    await c.run();

    expect(c.out.some((l) => l.includes("Removed"))).toBe(true);

    const parsed = load(readFileSync(configPath(), "utf-8")) as any;
    expect(parsed.registries).toEqual([]);

    const { defaultRegistry } = await import("../../../src/cli/sources.ts");
    expect(defaultRegistry({ registries: parsed.registries })).toBeUndefined();
  });
});

resetBeforeEach(() => vi.resetModules());


// ── H4: URLs and registry fields are display-safe ─────────────────

describe("registry display safety", () => {
  const SECRET_URL = "https://user:s3cret@github.com/owner/repo";

  function writeHostileConfig(registries: unknown[]): void {
    mkdirSync(configDir(), { recursive: true });
    writeFileSync(configPath(), dump({ registries }), "utf-8");
  }

  it("redacts URLs and escapes names in human list output", async () => {
    writeHostileConfig([{
      name: "bad\u001b[31mname",
      url: SECRET_URL,
      ref: "main\u0007",
    }]);
    const { registryListFn } = await import("../../../src/cli/commands/registry.ts");
    const c = capture(async () => registryListFn(false));
    await c.run();
    const output = c.out.join("\n");
    expect(output).not.toContain("s3cret");
    expect(output).not.toContain("\u001b");
    expect(output).not.toContain("\u0007");
    expect(output).toContain("bad\\x1B[31mname");
    expect(output).toContain("main\\x07");
    expect(output).toContain("***@github.com/owner/repo");
  });

  it("redacts URLs in JSON list output and stays parseable", async () => {
    writeHostileConfig([{
      name: "bad\u001b[31mname",
      url: SECRET_URL,
      ref: "main",
      default: true,
    }]);
    const { registryListFn } = await import("../../../src/cli/commands/registry.ts");
    const c = capture(async () => registryListFn(true));
    await c.run();
    const raw = c.out.join("\n");
    expect(raw).not.toContain("s3cret");
    const parsed = JSON.parse(raw);
    const entry = parsed.find((r: any) => r.name === "bad\u001b[31mname");
    expect(entry).toBeDefined();
    expect(entry.url).toBe("https://***@github.com/owner/repo");
    expect(entry.ref).toBe("main");
    expect(entry.default).toBe(true);
  });

  it("redacts unparseable configured URLs in human and JSON list output", async () => {
    const normalUrl = "https://github.com/acme/normal";
    writeHostileConfig([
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
      {
        name: "bracket-slash",
        url: "https://[bad/EXAMPLE_USER:EXAMPLE_SECRET@host/path",
      },
      { name: "normal", url: normalUrl, ref: "main" },
    ]);
    const { registryListFn } = await import("../../../src/cli/commands/registry.ts");

    const human = capture(() => Promise.resolve(registryListFn(false)));
    await human.run();
    const text = human.out.join("\n");
    expect(RAW_CONTROL_RE.test(text)).toBe(false);
    expect(text).not.toContain("EXAMPLE_USER");
    expect(text).not.toContain("EXAMPLE_SECRET");
    expect(text).toContain("https://***@exa mple.com/path");
    expect(text).toContain("https://***@[bad]/path");
    expect(text).toContain("\\x1B");
    expect(text).toContain("\\x2028");
    expect(text).toContain(normalUrl);
    expect(text).toContain("(ref: main)");

    const json = capture(() => Promise.resolve(registryListFn(true)));
    await json.run();
    const raw = json.out.join("\n");
    expect(RAW_CONTROL_RE.test(raw)).toBe(false);
    expect(raw).not.toContain("EXAMPLE_USER");
    expect(raw).not.toContain("EXAMPLE_SECRET");
    const parsed = JSON.parse(raw) as any[];
    const byName = (name: string) => {
      const found = parsed.find((entry) => entry.name === name);
      if (!found) throw new Error(`missing JSON registry entry ${name}`);
      return found;
    };
    for (const name of [
      "space-host",
      "broken-ipv6",
      "control",
      "space-username",
      "leading-authority-space",
      "bracket-slash",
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
    expect(byName("space-username").url).toContain("https://***@exa mple.com/path");
    expect(byName("leading-authority-space").url).toContain("exa mple.com/path");
    expect(byName("bracket-slash").url).toContain("host/path");
    expect(text).toContain("https://***@host/path");
    expect(byName("normal").url).toBe(normalUrl);
    expect(byName("normal").ref).toBe("main");
  });

  it("redacts URLs in add warnings and escapes manifest names", async () => {
    writeHostileConfig([{ name: "existing", url: SECRET_URL }]);
    mockFetchManifest.mockReset();
    mockFetchManifest.mockResolvedValue({ ...sampleManifest, name: "declared\u001b[31mname" });
    const { registryAddFn } = await import("../../../src/cli/commands/registry.ts");
    const c = capture(() => registryAddFn(SECRET_URL, { name: "fresh" }));
    await c.run();
    const output = c.out.join("\n");
    expect(output).not.toContain("s3cret");
    expect(output).not.toContain("\u001b");
    expect(output).toContain("declared\\x1B[31mname");
    expect(output).toContain("***@github.com");
    // The stored config keeps the original URL for requests.
    const saved = load(readFileSync(configPath(), "utf-8")) as any;
    expect(saved.registries.some((r: any) => r.url === SECRET_URL)).toBe(true);
  });

  it("emits redacted JSON for add while storing the original URL", async () => {
    writeHostileConfig([{ name: "existing", url: SECRET_URL }]);
    mockFetchManifest.mockReset();
    mockFetchManifest.mockResolvedValue({ ...sampleManifest, name: "fresh" });
    const { registryAddFn } = await import("../../../src/cli/commands/registry.ts");
    const c = capture(() => registryAddFn(SECRET_URL, { name: "fresh", json: true }));
    await c.run();
    const raw = c.out.join("\n");
    expect(raw).not.toContain("s3cret");
    const parsed = JSON.parse(raw);
    expect(parsed).toEqual({
      status: "added",
      registry: { name: "fresh", url: "https://***@github.com/owner/repo" },
      warnings: [
        "Warning: another source already uses https://***@github.com/owner/repo; adding 'fresh' anyway (pin a branch with --ref to tell them apart).",
      ],
    });
    const saved = load(readFileSync(configPath(), "utf-8")) as any;
    expect(saved.registries.find((entry: any) => entry.name === "fresh").url).toBe(SECRET_URL);
  });

  it("redacts the URL in validation failures and escapes the upstream error", async () => {
    mockFetchManifest.mockReset();
    mockFetchManifest.mockRejectedValue(new Error("boom\u001b[31m\n"));
    const { registryAddFn } = await import("../../../src/cli/commands/registry.ts");
    const message = await rejectionOf(() => registryAddFn(SECRET_URL, { name: "fresh" }));
    expect(message).not.toContain("s3cret");
    expect(message).not.toContain("\u001b");
    expect(message).toContain("***@github.com");
    expect(message).toContain("boom\\x1B[31m");
  });

  it("keeps the full cause chain and stack display-safe for an invalid URL", async () => {
    const hostileUrl = "https://user:EXAMPLE_SECRET@example.com/a/../b\u001b[31m\u2028";
    const error = await rejectionErrorOf(() =>
      (async () => {
        const { registryAddFn } = await import("../../../src/cli/commands/registry.ts");
        await registryAddFn(hostileUrl, { name: "fresh" });
      })(),
    );
    const text = visibleErrorText(error);

    expect(RAW_CONTROL_RE.test(text)).toBe(false);
    expect(text).not.toContain("EXAMPLE_SECRET");
    expect(text).toContain("invalid registry URL");
    expect(text).toContain("***@example.com");
    expect(text).toContain("contains a '.' or '..' segment");
    expect(error.cause).toBeInstanceOf(Error);
    const causeText = visibleErrorText(error.cause);
    expect(RAW_CONTROL_RE.test(causeText)).toBe(false);
    expect(causeText).not.toContain("EXAMPLE_SECRET");
    expect(existsSync(configPath())).toBe(false);
  });

  it("renders the error through the real CLI entrypoint without credentials or raw controls", () => {
    const tmp = mkdtempSync(join(tmpdir(), "rolebox-h4-cli-"));
    try {
      const entry = fileURLToPath(new URL("../../../src/cli/main.ts", import.meta.url));
      const root = fileURLToPath(new URL("../../../", import.meta.url));
      const hostileUrl = "https://user:EXAMPLE_SECRET@example.com/a/../b\u001b[31m\u2028";
      const result = spawnProcessSync(["node", entry, "registry", "add", hostileUrl], {
        cwd: root,
        env: {
          ...process.env,
          ROLEBOX_CONFIG_DIR: join(tmp, "config"),
          ROLEBOX_DATA_DIR: join(tmp, "data"),
          XDG_CONFIG_HOME: join(tmp, "xdg-config"),
          XDG_DATA_HOME: join(tmp, "xdg-data"),
          HOME: join(tmp, "home"),
          TSX_DISABLE_CACHE: "1",
        },
        timeout: 30_000,
      });
      const stderr = result.stderr.toString("utf-8");
      expect(result.exitCode).toBe(1);
      expect(stderr).not.toContain("EXAMPLE_SECRET");
      expect(RAW_CONTROL_RE.test(stderr)).toBe(false);
      expect(stderr).toContain("invalid registry URL");
      expect(stderr).toContain("***@example.com");
      // Expected failures render as one clean line: no inspected cause chain or stack.
      expect(stderr).not.toContain("[cause]");
      expect(stderr).not.toMatch(/\n\s+at /);
      expect(stderr.trim().split("\n")).toHaveLength(1);
      expect(stderr).toContain("Error: invalid registry URL");
      expect(result.stdout.toString("utf-8")).not.toContain("EXAMPLE_SECRET");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("keeps the full error graph display-safe for unparseable URLs", async () => {
    mockFetchManifest.mockReset();
    const { registryAddFn } = await import("../../../src/cli/commands/registry.ts");
    for (const hostileUrl of [
      "https://EXAMPLE_USER:EXAMPLE_SECRET@exa mple.com/a",
      "https://EXAMPLE_USER:EXAMPLE_SECRET@[not-ipv6]/a",
      "https://EXAMPLE_USER:EXAMPLE_SECRET@[::1/a\u001b\u2028\u0085",
      "https://EXAMPLE_USER NAME:EXAMPLE_SECRET@exa mple.com/a",
      "https://EXAMPLE_USER NAME@exa mple.com/a",
      "https:// EXAMPLE_USER:EXAMPLE_SECRET@exa mple.com/a",
      "https:// EXAMPLE_USER NAME:EXAMPLE_SECRET@exa mple.com/a",
      "https:// EXAMPLE_USER NAME@exa mple.com/a",
      "https://[bad/EXAMPLE_USER:EXAMPLE_SECRET@host/a",
    ]) {
      const error = await rejectionErrorOf(() => registryAddFn(hostileUrl, { name: "fresh" }));
      const text = visibleErrorText(error);
      expect(RAW_CONTROL_RE.test(text), hostileUrl).toBe(false);
      expect(text, hostileUrl).not.toContain("EXAMPLE_USER");
      expect(text, hostileUrl).not.toContain("EXAMPLE_SECRET");
      expect(text, hostileUrl).toContain("invalid registry URL");
      expect(text, hostileUrl).toContain("***@");
      expect(text, hostileUrl).toContain(
        "expected an absolute http(s) URL or git@host:owner/repo",
      );
      if (hostileUrl.includes("exa mple.com")) {
        expect(text, hostileUrl).toContain("exa mple.com");
      }
      if (hostileUrl.includes("[not-ipv6]")) {
        expect(text, hostileUrl).toContain("[not-ipv6]");
      }
      expect(error.cause, hostileUrl).toBeInstanceOf(Error);
      const causeText = visibleErrorText(error.cause);
      expect(RAW_CONTROL_RE.test(causeText), hostileUrl).toBe(false);
      expect(causeText, hostileUrl).not.toContain("EXAMPLE_SECRET");
      expect(causeText, hostileUrl).not.toContain("EXAMPLE_USER");
      expect(existsSync(configPath()), hostileUrl).toBe(false);
    }
    expect(mockFetchManifest).not.toHaveBeenCalled();
  });

  it("renders unparseable URL failures through the real CLI without secrets or raw controls", () => {
    const tmp = mkdtempSync(join(tmpdir(), "rolebox-h4-cli-unparseable-"));
    try {
      const entry = fileURLToPath(new URL("../../../src/cli/main.ts", import.meta.url));
      const root = fileURLToPath(new URL("../../../", import.meta.url));
      const cases = [
        {
          url: "https://EXAMPLE_USER:EXAMPLE_SECRET@exa mple.com/a\u001b[31m\u2028\u2029\u0085",
          keep: ["\\x1B", "\\x2028", "\\x2029", "\\x85", "exa mple.com"],
        },
        {
          url: "https://EXAMPLE_USER:EXAMPLE_SECRET@[bad]/a",
          keep: ["[bad]"],
        },
        {
          url: "https://EXAMPLE_USER NAME:EXAMPLE_SECRET@exa mple.com/a",
          keep: ["exa mple.com"],
        },
        {
          url: "https:// EXAMPLE_USER NAME@exa mple.com/a\u0007\u2029",
          keep: ["\\x07", "\\x2029", "exa mple.com"],
        },
        {
          url: "https://[bad/EXAMPLE_USER:EXAMPLE_SECRET@host/a\u001b\u2028",
          keep: ["host/a", "\\x1B", "\\x2028"],
        },
      ];
      for (const { url, keep } of cases) {
        const result = spawnProcessSync(["node", entry, "registry", "add", url], {
          cwd: root,
          env: {
            ...process.env,
            ROLEBOX_CONFIG_DIR: join(tmp, "config"),
            ROLEBOX_DATA_DIR: join(tmp, "data"),
            XDG_CONFIG_HOME: join(tmp, "xdg-config"),
            XDG_DATA_HOME: join(tmp, "xdg-data"),
            HOME: join(tmp, "home"),
            TSX_DISABLE_CACHE: "1",
          },
          timeout: 30_000,
        });
        const stderr = result.stderr.toString("utf-8");
        const stdout = result.stdout.toString("utf-8");
        expect(result.exitCode, url).toBe(1);
        expect(RAW_CONTROL_RE.test(stderr), url).toBe(false);
        expect(stderr, url).not.toContain("EXAMPLE_SECRET");
        expect(stderr, url).not.toContain("EXAMPLE_USER");
        expect(stderr, url).toContain("invalid registry URL");
        expect(stderr, url).toContain("***@");
        expect(stderr, url).toContain(
          "expected an absolute http(s) URL or git@host:owner/repo",
        );
        expect(stderr, url).not.toContain("[cause]");
        expect(stderr, url).not.toMatch(/\n\s+at /);
        expect(stderr.trim().split("\n"), url).toHaveLength(1);
        expect(stderr, url).toContain("Error: invalid registry URL");
        for (const fragment of keep) expect(stderr, url).toContain(fragment);
        expect(stdout, url).not.toContain("EXAMPLE_SECRET");
        expect(stdout, url).not.toContain("EXAMPLE_USER");
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("escapes unknown registry names in remove/default errors", async () => {
    writeHostileConfig([{ name: "existing", url: "https://example.com/r" }]);
    const { registryRemoveFn, registryDefaultFn } = await import("../../../src/cli/commands/registry.ts");
    expect(() => registryRemoveFn("bad\u001b[31m")).toThrow(/bad\\x1B\[31m/);
    expect(() => registryDefaultFn("bad\u001b[31m")).toThrow(/bad\\x1B\[31m/);
  });

  it("redacts URL-shaped unknown registry names in remove/default errors", async () => {
    writeHostileConfig([{ name: "existing", url: "https://example.com/r" }]);
    const { registryRemoveFn, registryDefaultFn } = await import("../../../src/cli/commands/registry.ts");
    for (const name of [
      "https://EXAMPLE_USER:EXAMPLE_SECRET@example.com/a\u001b",
      "https://EXAMPLE_USER:EXAMPLE_SECRET@exa mple.com/a",
    ]) {
      for (const fn of [registryRemoveFn, registryDefaultFn]) {
        let error: unknown;
        try {
          fn(name);
        } catch (caught) {
          error = caught;
        }
        expect(error, name).toBeInstanceOf(Error);
        const text = visibleErrorText(error);
        expect(RAW_CONTROL_RE.test(text), name).toBe(false);
        expect(text, name).not.toContain("EXAMPLE_USER");
        expect(text, name).not.toContain("EXAMPLE_SECRET");
        expect(text, name).toContain("Registry 'https://***@");
        expect(text, name).toContain("not found");
      }
    }
  });
});

describe("registry remove through the real CLI process", () => {
  function writeIsolatedConfig(root: string, registries: unknown[]): string {
    const dir = join(root, "config");
    mkdirSync(dir, { recursive: true });
    const configPath = join(dir, "config.yaml");
    writeFileSync(configPath, dump({ registries }), "utf-8");
    return configPath;
  }

  it("requires --yes on non-TTY stdin and leaves the config unchanged", () => {
    const root = mkdtempSync(join(tmpdir(), "rolebox-registry-remove-cli-"));
    try {
      const configPath = writeIsolatedConfig(root, [
        { name: "oh-my-role", url: "https://github.com/EricMoin/oh-my-role", default: true },
        { name: "custom", url: "https://github.com/acme/custom" },
      ]);
      const before = readFileSync(configPath, "utf-8");

      const run = runRoleboxCli(["registry", "remove", "custom"], {
        cwd: root,
        env: isolatedCliEnv(root),
      });

      expect(run.exitCode).toBe(1);
      expect(run.stdout).toBe("");
      expect(run.stderr.trim()).toBe(
        "Error: registry remove requires an interactive terminal for confirmation. Re-run with --yes to remove the source.",
      );
      expect(readFileSync(configPath, "utf-8")).toBe(before);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("refuses registry remove --json without --yes on non-TTY stdin and leaves the config unchanged", () => {
    const root = mkdtempSync(join(tmpdir(), "rolebox-registry-remove-json-cli-"));
    try {
      const configPath = writeIsolatedConfig(root, [
        { name: "oh-my-role", url: "https://github.com/EricMoin/oh-my-role", default: true },
        { name: "custom", url: "https://github.com/acme/custom" },
      ]);
      const before = readFileSync(configPath, "utf-8");

      const run = runRoleboxCli(["registry", "remove", "custom", "--json"], {
        cwd: root,
        env: isolatedCliEnv(root),
      });

      expect(run.exitCode).toBe(1);
      expect(run.stdout).toBe("");
      expect(run.stderr.trim()).toBe(
        "Error: `registry remove --json` is non-interactive; re-run with --yes to remove the source.",
      );
      expect(readFileSync(configPath, "utf-8")).toBe(before);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each(["--yes", "-y"])("removes the source when %s is passed", (flag) => {
    const root = mkdtempSync(join(tmpdir(), "rolebox-registry-remove-yes-"));
    try {
      const configPath = writeIsolatedConfig(root, [
        { name: "oh-my-role", url: "https://github.com/EricMoin/oh-my-role", default: true },
        { name: "custom", url: "https://github.com/acme/custom" },
      ]);

      const run = runRoleboxCli(["registry", "remove", "custom", flag], {
        cwd: root,
        env: isolatedCliEnv(root),
      });

      expect(run.exitCode, run.stderr).toBe(0);
      expect(run.stdout).toContain("Removed registry 'custom'");
      expect(run.stderr).toBe("");
      const parsed = load(readFileSync(configPath, "utf-8")) as { registries: Array<{ name: string }> };
      expect(parsed.registries.map((entry) => entry.name)).toEqual(["oh-my-role"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("prints a clean error for an unknown source after confirmation", () => {
    const root = mkdtempSync(join(tmpdir(), "rolebox-registry-remove-missing-"));
    try {
      writeIsolatedConfig(root, [{ name: "custom", url: "https://github.com/acme/custom" }]);

      const run = runRoleboxCli(["registry", "remove", "nope", "--yes"], {
        cwd: root,
        env: isolatedCliEnv(root),
      });

      expect(run.exitCode).toBe(1);
      expect(run.stdout).toBe("");
      expect(run.stderr).toContain("Error: Registry 'nope' not found");
      expect(run.stderr).not.toContain("[cause]");
      expect(run.stderr).not.toMatch(/\n\s+at /);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("declines the interactive TTY confirmation and leaves the config unchanged", async () => {
    const root = mkdtempSync(join(tmpdir(), "rolebox-registry-remove-cancel-"));
    try {
      const configPath = writeIsolatedConfig(root, [
        { name: "oh-my-role", url: "https://github.com/EricMoin/oh-my-role", default: true },
        { name: "custom", url: "https://github.com/acme/custom" },
      ]);
      const before = readFileSync(configPath, "utf-8");

      const run = await runRoleboxCliWithStdinTty(["registry", "remove", "custom"], {
        cwd: root,
        env: isolatedCliEnv(root),
        input: "n\n",
      });

      expect(run.exitCode, run.stderr).toBe(0);
      expect(run.stdout).toContain("Remove role source custom? (y/N)");
      expect(run.stdout).toContain("Cancelled.");
      expect(run.stdout).not.toContain("Removed registry");
      expect(run.stderr).toBe("");
      expect(readFileSync(configPath, "utf-8")).toBe(before);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("accepts the interactive TTY confirmation and removes the source", async () => {
    const root = mkdtempSync(join(tmpdir(), "rolebox-registry-remove-confirm-"));
    try {
      const configPath = writeIsolatedConfig(root, [
        { name: "oh-my-role", url: "https://github.com/EricMoin/oh-my-role", default: true },
        { name: "custom", url: "https://github.com/acme/custom" },
      ]);

      const run = await runRoleboxCliWithStdinTty(["registry", "remove", "custom"], {
        cwd: root,
        env: isolatedCliEnv(root),
        input: "y\n",
      });

      expect(run.exitCode, run.stderr).toBe(0);
      expect(run.stdout).toContain("Remove role source custom? (y/N)");
      expect(run.stdout).not.toContain("Cancelled.");
      expect(run.stdout).toContain("Removed registry 'custom'");
      expect(run.stderr).toBe("");
      const parsed = load(readFileSync(configPath, "utf-8")) as { registries: Array<{ name: string }> };
      expect(parsed.registries.map((entry) => entry.name)).toEqual(["oh-my-role"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
