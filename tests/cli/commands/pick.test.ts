import { beforeEach as resetBeforeEach } from "vitest";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { load, dump } from "js-yaml";
import { CANCEL_SYMBOL as CANCEL, isCancel } from "@clack/prompts";
import type { RegistryManifest, LockEntry } from "../../../src/cli/types.ts";
import type { PromptApi } from "../../../src/cli/pick.ts";

// ── Fake prompts (dependency-injected; no module mocking) ────────
// The pickers take the prompts API as an injectable parameter (defaulting to
// real clack). Tests pass a scripted fake, so no mock.module is needed — and
// no global clack shadowing can leak into sibling test files.
/** `SelectOptions` at clack's widest instantiation — what the pickers hand to `select`. */
type SelectOptionsAny = Parameters<PromptApi["select"]>[0];

function createFakePrompts() {
  // The scripted double resolves to an offered role/registry id, or to CANCEL to
  // model clack's cancel symbol. The parameter is declared (prompt options are
  // what the pickers pass, per pick.ts `PromptApi`) so `mockImplementation` and
  // `mock.calls` are typed against the real call shape.
  const select = vi.fn(async (_opts: SelectOptionsAny): Promise<string | symbol> => "software-architect");
  const confirm = vi.fn(async () => true);
  const prompts: PromptApi = {
    intro: () => {},
    outro: () => {},
    cancel: () => {},
    // clack's `select` is generic over the option value; this scripted double is
    // not, so the scripted pick is resolved back through the options that were
    // actually offered — the double can only return an offered value or CANCEL.
    select: async (opts) => {
      const picked = await select(opts);
      if (isCancel(picked)) return picked;
      const offered =
        opts.options.find((o) => String(o.value) === picked) ??
        opts.options.find((o) => String(o.value).endsWith(`:${String(picked)}`));
      if (offered === undefined) throw new Error(`fake select: option "${String(picked)}" was not offered`);
      return offered.value;
    },
    confirm,
    spinner: () => ({ start: () => {}, stop: () => {}, message: () => {},
      cancel: () => {}, error: () => {}, clear: () => {}, isCancelled: false }),
    isCancel,
    log: { error: () => {} },
  };
  return { prompts, CANCEL, select, confirm };
}

// ── registry-client mock (install path — same pattern as install.test.ts) ──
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
let savedPiDir: string | undefined;
let savedDshHome: string | undefined;
let savedCodexHome: string | undefined;

beforeEach(() => {
  tmpConfigDir = mkdtempSync(join(tmpdir(), "rolebox-pick-config-"));
  tmpDataDir = mkdtempSync(join(tmpdir(), "rolebox-pick-data-"));

  process.env.XDG_CONFIG_HOME = tmpConfigDir;
  process.env.XDG_DATA_HOME = tmpDataDir;
  // Isolate the pi / dsh / codex sync targets too — the uninstall flows below
  // sweep symlinks across ALL platform sync targets, and without these
  // overrides they would touch the real ~/.pi/agent/rolebox, ~/.dsh/rolebox and
  // ~/.codex/rolebox on the developer's machine.
  savedPiDir = process.env.PI_CODING_AGENT_DIR;
  savedDshHome = process.env.DSH_HOME;
  savedCodexHome = process.env.CODEX_HOME;
  process.env.PI_CODING_AGENT_DIR = join(tmpConfigDir, "pi-agent");
  process.env.DSH_HOME = join(tmpConfigDir, "dsh-home");
  process.env.CODEX_HOME = join(tmpConfigDir, "codex-home");
  process.env.ANTIGRAVITY_CONFIG_DIR = join(tmpConfigDir, "antigravity-config");

  // Simulate a TTY so the interactive flows pass the stdin guard.
  Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });

  vi.doMock("../../../src/cli/registry-client", () => ({
    ...realRegistryClient,
    fetchRegistryManifest: mockFetchManifest,
    downloadRole: mockDownloadRole,
    resolveVersion: mockResolveVersion,
    computeIntegrity: mockComputeIntegrity,
  }));
  mockFetchManifest.mockImplementation(async () => sampleManifest);
  mockDownloadRole.mockImplementation(async () => createMockExtractedDir("software-architect"));
  mockResolveVersion.mockImplementation(() => "1.0.0");
  mockComputeIntegrity.mockImplementation(async () => "sha256-abc123");
});

afterEach(() => {
  delete process.env.XDG_CONFIG_HOME;
  delete process.env.XDG_DATA_HOME;
  if (savedPiDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = savedPiDir;
  if (savedDshHome === undefined) delete process.env.DSH_HOME;
  else process.env.DSH_HOME = savedDshHome;
  if (savedCodexHome === undefined) delete process.env.CODEX_HOME;
  else process.env.CODEX_HOME = savedCodexHome;
  Object.defineProperty(process.stdin, "isTTY", { value: false, configurable: true });
  rmSync(tmpConfigDir, { recursive: true, force: true });
  rmSync(tmpDataDir, { recursive: true, force: true });
});

function createMockExtractedDir(roleId: string): string {
  const dir = mkdtempSync(join(tmpdir(), "rolebox-pick-extracted-"));
  writeFileSync(join(dir, "role.yaml"), `name: ${roleId}\ndescription: Test role\n`, "utf-8");
  return dir;
}

function cacheBust(spec: string) {
  return spec + "?t=" + Date.now() + "-" + Math.random();
}

function configDir(): string {
  return join(tmpConfigDir, "rolebox");
}

function dataDir(): string {
  return join(tmpDataDir, "rolebox");
}

function readLock(): { roles: LockEntry[] } {
  const lockPath = join(configDir(), "rolebox.lock");
  if (!existsSync(lockPath)) return { roles: [] };
  return load(readFileSync(lockPath, "utf-8")) as { roles: LockEntry[] };
}

function writeLock(roles: LockEntry[]) {
  mkdirSync(configDir(), { recursive: true });
  writeFileSync(join(configDir(), "rolebox.lock"), dump({ version: 1, roles }), "utf-8");
}

function installedRoleEntry(roleId: string, registry = "oh-my-role", version = "1.0.0"): LockEntry {
  return {
    role: roleId,
    registry,
    version,
    installedAt: new Date().toISOString(),
    integrity: "sha256-abc123",
  };
}

function addRegistry(name: string, url: string, isDefault = false) {
  mkdirSync(configDir(), { recursive: true });
  const existing = (() => {
    try {
      return load(readFileSync(join(configDir(), "config.yaml"), "utf-8")) as { registries: unknown[] };
    } catch {
      return { registries: [] };
    }
  })();
  writeFileSync(
    join(configDir(), "config.yaml"),
    dump({
      registries: [...existing.registries, { name, url, ...(isDefault ? { default: true } : {}) }],
    }),
    "utf-8",
  );
}

// ── pickRegistryAndRole ──────────────────────────────────────────

describe("pickRegistryAndRole", () => {
  it("returns roleId without a registry prefix for a single effective source", async () => {
    const { prompts, select } = createFakePrompts();
    const { pickRegistryAndRole } = await import(cacheBust("../../../src/cli/pick.ts"));
    const result = await pickRegistryAndRole(undefined, prompts);

    expect(result).toEqual({ roleId: "software-architect" });
    // Single registry → no registry picker prompt; only the role picker ran.
    expect(select).toHaveBeenCalledTimes(1);
  });

  it("prefixes the registry when a non-default registry is picked", async () => {
    addRegistry("oh-my-role", "https://github.com/EricMoin/oh-my-role", true);
    addRegistry("custom-registry", "https://github.com/custom/registry");

    const { prompts, select } = createFakePrompts();
    select.mockImplementation(async (opts) => {
      const values = opts.options.map((o) => o.value);
      if (values.includes("custom-registry")) return "custom-registry";
      return "code-reviewer";
    });

    const { pickRegistryAndRole } = await import(cacheBust("../../../src/cli/pick.ts"));
    const result = await pickRegistryAndRole(undefined, prompts);

    expect(result).toEqual({ registry: "custom-registry", roleId: "code-reviewer" });
  });

  it("prefixes the registry when the default is picked among several", async () => {
    addRegistry("oh-my-role", "https://github.com/EricMoin/oh-my-role", true);
    addRegistry("custom-registry", "https://github.com/custom/registry");

    const { prompts, select } = createFakePrompts();
    select.mockImplementation(async (opts) => {
      const values = opts.options.map((o) => o.value);
      if (values.includes("custom-registry")) return "oh-my-role";
      return "code-reviewer";
    });

    const { pickRegistryAndRole } = await import(cacheBust("../../../src/cli/pick.ts"));
    const result = await pickRegistryAndRole(undefined, prompts);

    expect(result).toEqual({ registry: "oh-my-role", roleId: "code-reviewer" });
  });

  it("returns null when the user cancels the role picker", async () => {
    const { prompts, select, CANCEL } = createFakePrompts();
    select.mockImplementation(async () => CANCEL);

    const { pickRegistryAndRole } = await import(cacheBust("../../../src/cli/pick.ts"));
    expect(await pickRegistryAndRole(undefined, prompts)).toBeNull();
  });

  it("throws when no registries are configured", async () => {
    mkdirSync(configDir(), { recursive: true });
    writeFileSync(join(configDir(), "config.yaml"), "registries: []\n", "utf-8");

    const { prompts } = createFakePrompts();
    const { pickRegistryAndRole } = await import(cacheBust("../../../src/cli/pick.ts"));
    await expect(pickRegistryAndRole(undefined, prompts)).rejects.toThrow(/No registries configured/);
  });
});

// ── pickInstalledRole / pickSyncedRole ───────────────────────────

describe("pickInstalledRole", () => {
  it("offers installed roles with composite specs and returns the picked spec", async () => {
    writeLock([installedRoleEntry("software-architect"), installedRoleEntry("code-reviewer", "oh-my-role", "2.0.0")]);
    const { prompts, select } = createFakePrompts();
    select.mockImplementation(async () => "code-reviewer");

    const { pickInstalledRole } = await import(cacheBust("../../../src/cli/pick.ts"));
    expect(await pickInstalledRole("Select a role:", prompts)).toBe("oh-my-role:code-reviewer");

    const selectOpts = select.mock.calls[0][0];
    expect(selectOpts.options.map((o) => o.value)).toEqual([
      "oh-my-role:software-architect",
      "oh-my-role:code-reviewer",
    ]);
    expect(selectOpts.options[1].hint).toContain("2.0.0");
  });

  it("returns null when nothing is installed", async () => {
    const { prompts } = createFakePrompts();
    const { pickInstalledRole } = await import(cacheBust("../../../src/cli/pick.ts"));
    expect(await pickInstalledRole("Select a role:", prompts)).toBeNull();
  });
});

describe("pickSyncedRole", () => {
  it("offers roles synced into the target directory, following symlinks and skipping broken ones", async () => {
    // Simulate `rolebox sync opencode`: a symlink inside the target dir.
    const syncDir = join(tmpConfigDir, "opencode", "rolebox");
    mkdirSync(syncDir, { recursive: true });
    const roleDir = join(dataDir(), "roles", "oh-my-role", "software-architect@1.0.0");
    mkdirSync(roleDir, { recursive: true });
    writeFileSync(join(roleDir, "role.yaml"), "name: software-architect\n", "utf-8");

    const { createDirSymlink } = await import("../../../src/utils/symlink.ts");
    createDirSymlink(roleDir, join(syncDir, "software-architect"));
    // A broken symlink must be skipped, not offered.
    const { symlinkSync } = await import("node:fs");
    symlinkSync(join(syncDir, "does-not-exist"), join(syncDir, "broken-link"));

    const { prompts, select } = createFakePrompts();
    const { pickSyncedRole } = await import(cacheBust("../../../src/cli/pick.ts"));
    const result = await pickSyncedRole("opencode", "Select a role:", prompts);

    expect(result).toBe("software-architect");
    const selectOpts = select.mock.calls[0][0];
    const offered = selectOpts.options.map((o) => o.value);
    expect(offered).toContain("software-architect");
    expect(offered).not.toContain("broken-link");
  });

  it("returns null when nothing is synced", async () => {
    const { prompts } = createFakePrompts();
    const { pickSyncedRole } = await import(cacheBust("../../../src/cli/pick.ts"));
    expect(await pickSyncedRole("opencode", "Select a role:", prompts)).toBeNull();
  });
});

// ── Command wiring: roleless invocation enters the picker ────────

describe("pickTarget", () => {
  it("offers every platform target in canonical order when no role is known", async () => {
    const expected = ["opencode", "pi", "dsh", "codex", "antigravity"];
    const { prompts, select } = createFakePrompts();
    select.mockImplementation(async () => "codex");
    const { pickTarget } = await import(cacheBust("../../../src/cli/pick.ts"));

    expect(await pickTarget(undefined, "Select a sync target:", prompts)).toBe("codex");

    const options = select.mock.calls[0]![0];
    expect(options.options.map((option) => option.value)).toEqual(expected);
    expect(options.maxItems).toBe(expected.length);
  });
});

// ── Command wiring: roleless invocation enters the picker ────────

describe("rolebox install (interactive)", () => {
  it("installs the picked role after confirmation", async () => {
    const { prompts } = createFakePrompts();
    const { installInteractive } = await import(cacheBust("../../../src/cli/commands/install.ts"));
    expect(await installInteractive(prompts)).toBe(true);

    const lock = readLock();
    expect(lock.roles).toHaveLength(1);
    expect(lock.roles[0]).toMatchObject({
      role: "software-architect",
      registry: "oh-my-role",
      version: "1.0.0",
    });
  });

  it.each(["oh-my-role", "custom-registry"])(
    "installs from the explicitly picked %s when several sources publish the role",
    async (pickedRegistry) => {
      addRegistry("oh-my-role", "https://github.com/EricMoin/oh-my-role", true);
      addRegistry("custom-registry", "https://github.com/custom/registry");

      const { prompts, select } = createFakePrompts();
      select.mockImplementation(async (opts) => {
        const values = opts.options.map((o) => o.value);
        if (values.includes("custom-registry")) return pickedRegistry;
        return "software-architect";
      });

      const { installInteractive } = await import(cacheBust("../../../src/cli/commands/install.ts"));
      await expect(installInteractive(prompts)).resolves.toBe(true);

      const lock = readLock();
      expect(lock.roles).toHaveLength(1);
      expect(lock.roles[0]).toMatchObject({
        role: "software-architect",
        registry: pickedRegistry,
        version: "1.0.0",
      });
      expect(existsSync(
        join(dataDir(), "roles", pickedRegistry, "software-architect@1.0.0", "role.yaml"),
      )).toBe(true);
    },
  );

  it("does nothing when the user cancels the role picker", async () => {
    const { prompts, select, CANCEL } = createFakePrompts();
    select.mockImplementation(async () => CANCEL);

    const { installInteractive } = await import(cacheBust("../../../src/cli/commands/install.ts"));
    expect(await installInteractive(prompts)).toBe(false);
    expect(readLock().roles).toHaveLength(0);
  });

  it("does nothing when the user declines the confirmation", async () => {
    const { prompts, confirm } = createFakePrompts();
    confirm.mockImplementation(async () => false);

    const { installInteractive } = await import(cacheBust("../../../src/cli/commands/install.ts"));
    expect(await installInteractive(prompts)).toBe(false);
    expect(readLock().roles).toHaveLength(0);
  });

  it("throws a friendly error when stdin is not a TTY", async () => {
    Object.defineProperty(process.stdin, "isTTY", { value: false, configurable: true });
    const { installInteractive } = await import(cacheBust("../../../src/cli/commands/install.ts"));
    await expect(installInteractive()).rejects.toThrow(
      "Interactive role selection for `rolebox install` requires a TTY. Pass a role specifier explicitly, e.g. `rolebox install software-architect`.",
    );
    expect(readLock().roles).toHaveLength(0);
  });

  it("still installs a role passed explicitly through run(), bypassing the picker", async () => {
    const { default: cmd } = await import(cacheBust("../../../src/cli/commands/install.ts"));
    await cmd.run({ args: { role: "software-architect" } });
    expect(readLock().roles).toHaveLength(1);
  });

  it("run() without a role enters the interactive flow (non-TTY guard fires)", async () => {
    Object.defineProperty(process.stdin, "isTTY", { value: false, configurable: true });
    const { default: cmd } = await import(cacheBust("../../../src/cli/commands/install.ts"));
    await expect(cmd.run({ args: { role: undefined } })).rejects.toThrow(/requires a TTY/);
  });
});

describe("rolebox uninstall (interactive)", () => {
  it("uninstalls the picked role after confirmation", async () => {
    const rolePath = join(dataDir(), "roles", "oh-my-role", "software-architect@1.0.0");
    mkdirSync(rolePath, { recursive: true });
    writeFileSync(join(rolePath, "role.yaml"), "name: software-architect\n", "utf-8");
    writeLock([installedRoleEntry("software-architect")]);

    const { prompts } = createFakePrompts();
    const { uninstallInteractive } = await import(cacheBust("../../../src/cli/commands/uninstall.ts"));
    expect(await uninstallInteractive(prompts)).toBe(true);

    expect(readLock().roles).toHaveLength(0);
    expect(existsSync(rolePath)).toBe(false);
  });

  it("keeps the role when the user declines confirmation", async () => {
    writeLock([installedRoleEntry("software-architect")]);
    const { prompts, confirm } = createFakePrompts();
    confirm.mockImplementation(async () => false);

    const { uninstallInteractive } = await import(cacheBust("../../../src/cli/commands/uninstall.ts"));
    expect(await uninstallInteractive(prompts)).toBe(false);
    expect(readLock().roles).toHaveLength(1);
  });

  it("throws a friendly TTY error before selecting a role on non-TTY stdin", async () => {
    Object.defineProperty(process.stdin, "isTTY", { value: false, configurable: true });
    const { uninstallInteractive } = await import(cacheBust("../../../src/cli/commands/uninstall.ts"));
    await expect(uninstallInteractive()).rejects.toThrow(
      "Interactive role selection for `rolebox uninstall` requires a TTY. Pass the role explicitly, e.g. `rolebox uninstall software-architect`.",
    );
  });
});

describe("rolebox info (interactive)", () => {
  it("shows info for the picked role", async () => {
    const rolePath = join(dataDir(), "roles", "oh-my-role", "software-architect@1.0.0");
    mkdirSync(rolePath, { recursive: true });
    writeFileSync(
      join(rolePath, "role.yaml"),
      "name: Software Architect\ndescription: Architecture role\nmodel: gpt-4o\n",
      "utf-8",
    );
    writeLock([installedRoleEntry("software-architect")]);

    const logs: string[] = [];
    const origLog = console.log;
    console.log = (...args: unknown[]) => { logs.push(String(args[0])); };

    try {
      const { prompts } = createFakePrompts();
      const { infoInteractive, info } = await import(cacheBust("../../../src/cli/commands/info.ts"));
      const roleId = await infoInteractive(prompts);
      expect(roleId).toBe("oh-my-role:software-architect");
      await info(roleId, false, false);
    } finally {
      console.log = origLog;
    }

    expect(logs.some((l) => l.includes("software-architect"))).toBe(true);
    expect(logs.some((l) => l.includes("Software Architect"))).toBe(true);
  });

  it("returns undefined when the user cancels", async () => {
    const { prompts, select, CANCEL } = createFakePrompts();
    select.mockImplementation(async () => CANCEL);

    const { infoInteractive } = await import(cacheBust("../../../src/cli/commands/info.ts"));
    expect(await infoInteractive(prompts)).toBeUndefined();
  });

  it("throws a friendly TTY error before selecting a role on non-TTY stdin", async () => {
    Object.defineProperty(process.stdin, "isTTY", { value: false, configurable: true });
    const { infoInteractive } = await import(cacheBust("../../../src/cli/commands/info.ts"));
    await expect(infoInteractive()).rejects.toThrow(
      "Interactive role selection for `rolebox info` requires a TTY. Pass the role explicitly, e.g. `rolebox info software-architect`.",
    );
  });

  it("run() with --json and no role requires an explicit role", async () => {
    const { default: cmd } = await import(cacheBust("../../../src/cli/commands/info.ts"));
    await expect(cmd.run({ args: { role: undefined, json: true } })).rejects.toThrow(/requires an explicit role/);
  });
});

describe("rolebox config (interactive)", () => {
  it("applies --model to the picked synced role", async () => {
    const syncDir = join(tmpConfigDir, "opencode", "rolebox");
    const roleDir = join(syncDir, "software-architect");
    mkdirSync(roleDir, { recursive: true });
    writeFileSync(join(roleDir, "role.yaml"), "name: Software Architect\nmodel: gpt-4o\n", "utf-8");

    const { prompts } = createFakePrompts();
    const { configInteractive } = await import(cacheBust("../../../src/cli/commands/config.ts"));
    const role = await configInteractive(prompts, "hint");
    expect(role).toBe("software-architect");

    const { runNonInteractive } = await import(cacheBust("../../../src/cli/commands/config.ts"));
    await runNonInteractive(roleDir, "claude-3-5-sonnet", false);

    const yaml = readFileSync(join(roleDir, "role.yaml"), "utf-8");
    expect(yaml).toContain("model: claude-3-5-sonnet");
  });

  it("returns undefined when the user cancels", async () => {
    const { prompts, select, CANCEL } = createFakePrompts();
    select.mockImplementation(async () => CANCEL);

    const { configInteractive } = await import(cacheBust("../../../src/cli/commands/config.ts"));
    expect(await configInteractive(prompts, "hint")).toBeUndefined();
  });

  it("throws a friendly TTY error for interactive selection and target resolution on non-TTY stdin", async () => {
    Object.defineProperty(process.stdin, "isTTY", { value: false, configurable: true });
    const { configInteractive, resolveConfigTarget } = await import(
      cacheBust("../../../src/cli/commands/config.ts")
    );
    await expect(configInteractive()).rejects.toThrow(
      "Interactive role selection for `rolebox config` requires a TTY. Pass the role explicitly, e.g. `rolebox config <role>`.",
    );
    await expect(
      resolveConfigTarget({ role: "software-architect", interactive: true }),
    ).rejects.toThrow(
      "Interactive role selection for `rolebox config` requires a TTY. Pass --target explicitly, or use --model for non-interactive mode.",
    );
  });
});


// ── M14: multi-source picker / interactive flows + H4 escaping ────

describe("pickInstalledRole across sources (M14)", () => {
  it("offers unique composite values with registry labels and version hints", async () => {
    writeLock([
      installedRoleEntry("shared-role", "a", "1.0.0"),
      installedRoleEntry("shared-role", "b", "2.0.0"),
    ]);
    const { prompts, select } = createFakePrompts();
    select.mockImplementation(async (opts) => opts.options[1]!.value as string);
    const { pickInstalledRole } = await import(cacheBust("../../../src/cli/pick.ts"));
    expect(await pickInstalledRole("Select:", prompts)).toBe("b:shared-role");
    const offered = select.mock.calls[0]![0].options;
    expect(offered.map((o) => o.value)).toEqual(["a:shared-role", "b:shared-role"]);
    expect(new Set(offered.map((o) => o.value)).size).toBe(2);
    expect(offered[0]!.label).toContain("shared-role");
    expect(offered[0]!.label).toContain("a");
    expect(offered[1]!.label).toContain("b");
    expect(offered[0]!.hint).toContain("1.0.0");
    expect(offered[1]!.hint).toContain("2.0.0");
  });

  it("escapes hostile lock fields in options and the prompt message", async () => {
    writeLock([
      installedRoleEntry("role\u001b[31m", "reg\u0007", "1\n2"),
    ]);
    const { prompts, select } = createFakePrompts();
    select.mockImplementation(async (opts) => opts.options[0]!.value as string);
    const { pickInstalledRole } = await import(cacheBust("../../../src/cli/pick.ts"));
    await pickInstalledRole("Pick\u001b[31m", prompts);
    const call = select.mock.calls[0]![0];
    expect(call.message).not.toContain("\u001b");
    expect(call.message).toContain("Pick\\x1B[31m");
    expect(call.options[0]!.label).not.toContain("\u001b");
    expect(call.options[0]!.label).toContain("role\\x1B[31m");
    expect(call.options[0]!.label).toContain("reg\\x07");
    expect(call.options[0]!.hint).not.toContain("\n2");
    expect(call.options[0]!.hint).toContain("1\\x0A2");
  });

  it("uninstalls only the selected second copy and its link", async () => {
    const roleA = join(dataDir(), "roles", "a", "shared-role@1.0.0");
    const roleB = join(dataDir(), "roles", "b", "shared-role@2.0.0");
    for (const [dir, name] of [[roleA, "A"], [roleB, "B"]] as const) {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "role.yaml"), `name: ${name}\n`);
    }
    writeLock([
      installedRoleEntry("shared-role", "a", "1.0.0"),
      installedRoleEntry("shared-role", "b", "2.0.0"),
    ]);
    const syncDir = join(tmpConfigDir, "opencode", "rolebox");
    mkdirSync(syncDir, { recursive: true });
    const { createDirSymlink } = await import("../../../src/utils/symlink.ts");
    createDirSymlink(roleB, join(syncDir, "shared-role"));

    const { prompts, select } = createFakePrompts();
    select.mockImplementation(async () => "b:shared-role");
    const { uninstallInteractive } = await import(cacheBust("../../../src/cli/commands/uninstall.ts"));
    expect(await uninstallInteractive(prompts)).toBe(true);
    expect(existsSync(roleB)).toBe(false);
    expect(existsSync(roleA)).toBe(true);
    expect(existsSync(join(syncDir, "shared-role"))).toBe(false);
    expect(readLock().roles.map((r) => ("registry" in r ? r.registry : r.source))).toEqual(["a"]);
  });

  it("inspects the selected second copy interactively", async () => {
    const roleA = join(dataDir(), "roles", "a", "shared-role@1.0.0");
    const roleB = join(dataDir(), "roles", "b", "shared-role@2.0.0");
    mkdirSync(roleA, { recursive: true });
    mkdirSync(roleB, { recursive: true });
    writeFileSync(join(roleA, "role.yaml"), "name: A Copy\nmodel: a/model\n");
    writeFileSync(join(roleB, "role.yaml"), "name: B Copy\nmodel: b/model\n");
    writeLock([
      installedRoleEntry("shared-role", "a", "1.0.0"),
      installedRoleEntry("shared-role", "b", "2.0.0"),
    ]);
    const { prompts, select } = createFakePrompts();
    select.mockImplementation(async () => "b:shared-role");
    const { infoInteractive, info } = await import(cacheBust("../../../src/cli/commands/info.ts"));
    const spec = await infoInteractive(prompts);
    expect(spec).toBe("b:shared-role");
    const logs: string[] = [];
    const origLog = console.log;
    console.log = (...args: unknown[]) => { logs.push(args.join(" ")); };
    try {
      await info(spec!, false, false);
    } finally {
      console.log = origLog;
    }
    const output = logs.join("\n");
    expect(output).toContain("B Copy");
    expect(output).toContain("2.0.0");
    expect(output).not.toContain("A Copy");
  });
});

describe("pickRegistryAndRole display safety (H4)", () => {
  it("escapes registry/role fields and redacts the registry URL hint", async () => {
    addRegistry("bad\u001b[31mreg", "https://user:s3cret@github.com/owner/repo");
    mockFetchManifest.mockImplementation(async () => ({
      ...sampleManifest,
      roles: {
        "role\u0007": { version: "1\u001b[31m", description: "desc\nline", tags: [] },
      },
    }));
    const { prompts, select } = createFakePrompts();
    select.mockImplementation(async (opts) => {
      const values = opts.options.map((o) => String(o.value));
      if (values.includes("bad\u001b[31mreg")) return "bad\u001b[31mreg";
      return opts.options[0]!.value as string;
    });
    const { pickRegistryAndRole } = await import(cacheBust("../../../src/cli/pick.ts"));
    const result = await pickRegistryAndRole("Select\u001b:", prompts);
    expect(result).toEqual({ registry: "bad\u001b[31mreg", roleId: "role\u0007" });
    expect(select).toHaveBeenCalledTimes(2);
    const registryOpts = select.mock.calls[0]![0];
    expect(registryOpts.message).not.toContain("\u001b");
    const hostile = registryOpts.options.find((o: any) => o.value === "bad\u001b[31mreg");
    if (!hostile) throw new Error("expected the hostile registry option to be present");
    expect(hostile.label).not.toContain("\u001b");
    expect(hostile.label).toContain("bad\\x1B[31mreg");
    expect(hostile.hint).not.toContain("s3cret");
    expect(hostile.hint).toContain("***@github.com");
    expect(hostile.hint).not.toContain("\u001b");
    const roleOpts = select.mock.calls[1]![0];
    const roleOpt = roleOpts.options[0];
    expect(roleOpt.value).toBe("role\u0007");
    expect(roleOpt.label).not.toContain("\u0007");
    expect(roleOpt.label).toContain("role\\x07");
    expect(roleOpt.hint).not.toContain("\u001b");
    expect(roleOpt.hint).not.toContain("\n");
    expect(roleOpt.hint).toContain("1\\x1B[31m");
  });
});

describe("pickRegistryAndRole malformed registry hints (H4 fix2)", () => {
  it("redacts unparseable URL hints and keeps normal hints byte-identical", async () => {
    const RAW_CONTROL_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u2028\u2029]/;
    const normalUrl = "https://github.com/acme/normal";
    addRegistry("normal", normalUrl);
    addRegistry("space-host", "https://EXAMPLE_USER:EXAMPLE_SECRET@exa mple.com/path");
    addRegistry("broken-ipv6", "https://EXAMPLE_USER:EXAMPLE_SECRET@[bad]/path");
    addRegistry("control", "https://EXAMPLE_USER:EXAMPLE_SECRET@exa\u001bmple.com/path\u2028");
    addRegistry("space-username", "https://EXAMPLE_USER NAME@exa mple.com/path");
    addRegistry(
      "leading-authority-space",
      "https:// EXAMPLE_USER NAME:EXAMPLE_SECRET@exa mple.com/path",
    );
    const { prompts, select } = createFakePrompts();
    select.mockImplementation(async (opts) => {
      const values = opts.options.map((o) => String(o.value));
      if (values.includes("normal")) return "normal";
      return opts.options[0]!.value as string;
    });
    const { pickRegistryAndRole } = await import(cacheBust("../../../src/cli/pick.ts"));
    const result = await pickRegistryAndRole(undefined, prompts);
    expect(result?.roleId).toBe("software-architect");
    const registryOpts = select.mock.calls[0]![0];
    const hintFor = (value: string) => {
      const option = registryOpts.options.find((o: any) => o.value === value);
      if (!option) throw new Error(`missing registry option ${value}`);
      return String(option.hint ?? "");
    };
    expect(hintFor("normal")).toBe(normalUrl);
    for (const name of [
      "space-host",
      "broken-ipv6",
      "control",
      "space-username",
      "leading-authority-space",
    ]) {
      const hint = hintFor(name);
      expect(RAW_CONTROL_RE.test(hint), name).toBe(false);
      expect(hint, name).not.toContain("EXAMPLE_USER");
      expect(hint, name).not.toContain("EXAMPLE_SECRET");
      expect(hint, name).toContain("***@");
    }
    expect(hintFor("space-host")).toContain("exa mple.com/path");
    expect(hintFor("broken-ipv6")).toContain("[bad]/path");
    expect(hintFor("control")).toContain("\\x1B");
    expect(hintFor("control")).toContain("\\x2028");
    expect(hintFor("space-username")).toContain("https://***@exa mple.com/path");
    expect(hintFor("leading-authority-space")).toContain("exa mple.com/path");
  });
});

resetBeforeEach(() => vi.resetModules());

describe("pick local roles", () => {
  it("offers local lock entries with local: specs and source hints", async () => {
    const source = join(tmpConfigDir, "authored", "local-role");
    mkdirSync(source, { recursive: true });
    writeLock([{
      role: "local-role",
      source: "local",
      sourcePath: source,
      installedAt: "2024-01-01T00:00:00Z",
    }]);
    const { prompts, select } = createFakePrompts();
    select.mockImplementation(async (opts) => opts.options[0]!.value as string);

    const { pickInstalledRole } = await import(cacheBust("../../../src/cli/pick.ts"));
    expect(await pickInstalledRole("Select:", prompts)).toBe("local:local-role");

    const offered = select.mock.calls[0]![0].options;
    expect(offered.map((option) => option.value)).toEqual(["local:local-role"]);
    expect(offered[0]!.label).toContain("(local)");
    expect(offered[0]!.hint).toContain(source);
  });

  it("offers registered local and workspace-active unmanaged roles without a sync link", async () => {
    const registeredSource = join(tmpConfigDir, "authored", "registered-local");
    mkdirSync(registeredSource, { recursive: true });
    writeFileSync(join(registeredSource, "role.yaml"), "name: registered-local\n", "utf-8");
    writeLock([{
      role: "registered-local",
      source: "local",
      sourcePath: registeredSource,
      installedAt: "2024-01-01T00:00:00Z",
    }]);

    const savedCwd = process.cwd();
    const workspace = join(tmpConfigDir, "workspace");
    const workspaceRole = join(workspace, "rolebox", "workspace-local");
    mkdirSync(workspaceRole, { recursive: true });
    writeFileSync(join(workspaceRole, "role.yaml"), "name: workspace-local\n", "utf-8");
    process.chdir(workspace);
    try {
      const { prompts, select } = createFakePrompts();
      select.mockImplementation(async (opts) => opts.options[0]!.value as string);

      const { pickSyncedRole } = await import(cacheBust("../../../src/cli/pick.ts"));
      const picked = await pickSyncedRole("opencode", "Select:", prompts);

      expect(picked).toBe("registered-local");
      expect(select.mock.calls[0]![0].options.map((option) => option.value)).toEqual([
        "registered-local",
        "workspace-local",
      ]);
    } finally {
      process.chdir(savedCwd);
    }
  });
});
