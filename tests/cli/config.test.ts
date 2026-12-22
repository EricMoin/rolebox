import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { dump, load } from "js-yaml";
import { CANCEL_SYMBOL as CANCEL, isCancel } from "@clack/prompts";
import type { RoleboxConfig, LockEntry } from "../../src/cli/types.ts";
import type { PromptApi } from "../../src/cli/pick.ts";

let tmpDir: string;
let savedCodexHome: string | undefined;
let savedAntigravityConfigDir: string | undefined;

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), "rolebox-config-test-"));
  process.env.XDG_CONFIG_HOME = tmpDir;
  // The platform registry includes codex and antigravity, so registry-driven
  // target sweeps must not resolve (or stat) a developer's real home dirs.
  savedCodexHome = process.env.CODEX_HOME;
  process.env.CODEX_HOME = join(tmpDir, "codex");
  savedAntigravityConfigDir = process.env.ANTIGRAVITY_CONFIG_DIR;
  process.env.ANTIGRAVITY_CONFIG_DIR = join(tmpDir, "antigravity");
});

afterEach(() => {
  delete process.env.XDG_CONFIG_HOME;
  if (savedCodexHome === undefined) delete process.env.CODEX_HOME;
  else process.env.CODEX_HOME = savedCodexHome;
  if (savedAntigravityConfigDir === undefined) delete process.env.ANTIGRAVITY_CONFIG_DIR;
  else process.env.ANTIGRAVITY_CONFIG_DIR = savedAntigravityConfigDir;
  rmSync(tmpDir, { recursive: true, force: true });
});

function configDir(): string {
  return join(tmpDir, "rolebox");
}

function configPath(): string {
  return join(configDir(), "config.yaml");
}

function lockPath(): string {
  return join(configDir(), "rolebox.lock");
}

// Re-import after env setup so getConfigDir sees our XDG_CONFIG_HOME
async function importConfig() {
  return await import("../../src/cli/config.ts");
}

describe("loadConfig", () => {
  it("returns default config when config.yaml does not exist", async () => {
    const { loadConfig } = await importConfig();
    const config = loadConfig();

    expect(config.registries).toHaveLength(1);
    expect(config.registries[0].name).toBe("oh-my-role");
    expect(config.registries[0].url).toBe("https://github.com/EricMoin/oh-my-role");
    expect(config.registries[0].default).toBe(true);
  });

  it("does not write config or create the config directory when config.yaml is absent", async () => {
    const { loadConfig } = await importConfig();

    loadConfig();

    expect(existsSync(configDir())).toBe(false);
    expect(existsSync(configPath())).toBe(false);
  });

  it("reads existing config file", async () => {
    const customConfig: RoleboxConfig = {
      registries: [
        { name: "my-registry", url: "https://example.com" },
      ],
    };
    const { mkdirSync } = await import("node:fs");
    mkdirSync(configDir(), { recursive: true });
    await writeFile(configPath(), dump(customConfig), "utf-8");

    const { loadConfig } = await importConfig();
    const config = loadConfig();

    expect(config.registries).toHaveLength(1);
    expect(config.registries[0].name).toBe("my-registry");
    expect(config.registries[0].url).toBe("https://example.com");
    expect(config.registries[0].default).toBeUndefined();
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "reads the default config from a read-only config directory without writing",
    async () => {
      mkdirSync(configDir(), { recursive: true });
      chmodSync(configDir(), 0o500);
      try {
        const { loadConfig } = await importConfig();
        const config = loadConfig();

        expect(config.registries.map((entry) => entry.name)).toEqual(["oh-my-role"]);
        expect(existsSync(configPath())).toBe(false);
      } finally {
        chmodSync(configDir(), 0o700);
      }
    },
  );

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "reads an existing config from a read-only config directory",
    async () => {
      mkdirSync(configDir(), { recursive: true });
      await writeFile(
        configPath(),
        dump({ registries: [{ name: "my-registry", url: "https://example.com" }] }),
        "utf-8",
      );
      chmodSync(configPath(), 0o400);
      chmodSync(configDir(), 0o500);
      try {
        const { loadConfig } = await importConfig();
        const config = loadConfig();

        expect(config.registries).toEqual([
          { name: "my-registry", url: "https://example.com" },
        ]);
      } finally {
        chmodSync(configDir(), 0o700);
        chmodSync(configPath(), 0o600);
      }
    },
  );
});

describe("saveConfig", () => {
  it("round-trips config through save and load", async () => {
    const { saveConfig, loadConfig } = await importConfig();

    const config: RoleboxConfig = {
      registries: [
        { name: "a", url: "https://a.dev" },
        { name: "b", url: "https://b.dev", default: false },
        { name: "c", url: "https://c.dev", default: true },
      ],
    };

    saveConfig(config);
    const loaded = loadConfig();

    expect(loaded.registries).toHaveLength(3);
    expect(loaded.registries[0]).toEqual(config.registries[0]);
    expect(loaded.registries[1]).toEqual(config.registries[1]);
    expect(loaded.registries[2]).toEqual(config.registries[2]);
  });

  it("writes valid YAML to disk", async () => {
    const { saveConfig } = await importConfig();

    const config: RoleboxConfig = {
      registries: [
        { name: "test", url: "https://test.dev", default: true },
      ],
    };

    saveConfig(config);
    const raw = readFileSync(configPath(), "utf-8");

    expect(raw).toContain("name: test");
    expect(raw).toContain("url: https://test.dev");
    expect(raw).toContain("default: true");
  });

  it("preserves unknown top-level keys when rewriting registries", async () => {
    const { loadConfig, saveConfig } = await importConfig();

    mkdirSync(configDir(), { recursive: true });
    writeFileSync(
      configPath(),
      dump({
        registries: [
          { name: "my-registry", url: "https://example.com", default: true },
        ],
        copilot: { draft: { enabled: true, model: "m" } },
        computerUse: false,
      }),
      "utf-8",
    );

    const cfg = loadConfig();
    saveConfig(cfg);

    const raw = load(readFileSync(configPath(), "utf-8")) as {
      registries: Array<Record<string, unknown>>;
      copilot?: unknown;
      computerUse?: unknown;
    };

    expect(raw.copilot).toEqual({ draft: { enabled: true, model: "m" } });
    expect(raw.computerUse).toBe(false);
    expect(raw.registries).toHaveLength(1);
    expect(raw.registries[0]).toEqual({
      name: "my-registry",
      url: "https://example.com",
      default: true,
    });
  });

  it("replaces a malformed existing file with valid YAML without throwing", async () => {
    const { saveConfig } = await importConfig();

    mkdirSync(configDir(), { recursive: true });
    writeFileSync(configPath(), "registries: [unterminated\n", "utf-8");

    const config: RoleboxConfig = {
      registries: [{ name: "a", url: "https://a.dev" }],
    };

    expect(() => saveConfig(config)).not.toThrow();

    const raw = load(readFileSync(configPath(), "utf-8")) as {
      registries: Array<Record<string, unknown>>;
    };
    expect(raw).toEqual({ registries: [{ name: "a", url: "https://a.dev" }] });
  });
});

describe("loadLock", () => {
  it("returns empty LockFile when rolebox.lock does not exist", async () => {
    const { loadLock } = await importConfig();
    const lock = loadLock();

    expect(lock.version).toBe(1);
    expect(lock.roles).toEqual([]);
  });

  it("does NOT create lock file when it does not exist", async () => {
    const { loadLock } = await importConfig();
    loadLock();

    const { existsSync } = await import("node:fs");
    expect(existsSync(lockPath())).toBe(false);
  });
});

describe("addToLock", () => {
  it("adds entry to empty lock file", async () => {
    const { addToLock, loadLock } = await importConfig();

    const entry: LockEntry = {
      role: "my-role",
      registry: "oh-my-role",
      version: "1.0.0",
      installedAt: "2024-01-01T00:00:00Z",
      integrity: "sha256-abc123",
    };

    const lock = addToLock(entry);
    expect(lock.roles).toHaveLength(1);
    expect(lock.roles[0]).toEqual(entry);

    const reloaded = loadLock();
    expect(reloaded.roles[0]).toEqual(entry);
  });

  it("persists entry to disk", async () => {
    const { addToLock } = await importConfig();

    const entry: LockEntry = {
      role: "my-role",
      registry: "oh-my-role",
      version: "1.0.0",
      installedAt: "2024-01-01T00:00:00Z",
      integrity: "sha256-abc123",
    };

    addToLock(entry);

    const raw = readFileSync(lockPath(), "utf-8");
    expect(raw).toContain("my-role");
    expect(raw).toContain("oh-my-role");
    expect(raw).toContain("1.0.0");
  });

  it("updates existing entry when role+registry match", async () => {
    const { addToLock, loadLock } = await importConfig();

    const original: LockEntry = {
      role: "my-role",
      registry: "oh-my-role",
      version: "1.0.0",
      installedAt: "2024-01-01T00:00:00Z",
      integrity: "sha256-old",
    };

    addToLock(original);

    const updated: LockEntry = {
      role: "my-role",
      registry: "oh-my-role",
      version: "2.0.0",
      installedAt: "2024-06-01T00:00:00Z",
      integrity: "sha256-new",
    };

    const lock = addToLock(updated);
    expect(lock.roles).toHaveLength(1);
    expect(lock.roles[0]).toMatchObject({
      version: "2.0.0",
      integrity: "sha256-new",
    });

    const reloaded = loadLock();
    expect(reloaded.roles).toHaveLength(1);
  });

  it("adds separate entry when same roleId but different registry", async () => {
    const { addToLock, loadLock } = await importConfig();

    const entry1: LockEntry = {
      role: "my-role",
      registry: "oh-my-role",
      version: "1.0.0",
      installedAt: "2024-01-01T00:00:00Z",
      integrity: "sha256-a",
    };

    const entry2: LockEntry = {
      role: "my-role",
      registry: "custom-registry",
      version: "2.0.0",
      installedAt: "2024-02-01T00:00:00Z",
      integrity: "sha256-b",
    };

    addToLock(entry1);
    addToLock(entry2);

    const lock = loadLock();
    expect(lock.roles).toHaveLength(2);
  });
});

describe("removeFromLock", () => {
  it("removes matching entry", async () => {
    const { addToLock, removeFromLock, loadLock } = await importConfig();

    const entry: LockEntry = {
      role: "my-role",
      registry: "oh-my-role",
      version: "1.0.0",
      installedAt: "2024-01-01T00:00:00Z",
      integrity: "sha256-abc",
    };

    addToLock(entry);
    const lock = removeFromLock("my-role", "oh-my-role");

    expect(lock.roles).toEqual([]);

    const reloaded = loadLock();
    expect(reloaded.roles).toEqual([]);
  });

  it("does not remove entry with different roleId", async () => {
    const { addToLock, removeFromLock, loadLock } = await importConfig();

    const entry: LockEntry = {
      role: "keep-me",
      registry: "oh-my-role",
      version: "1.0.0",
      installedAt: "2024-01-01T00:00:00Z",
      integrity: "sha256-abc",
    };

    addToLock(entry);
    removeFromLock("other-role", "oh-my-role");

    const lock = loadLock();
    expect(lock.roles).toHaveLength(1);
    expect(lock.roles[0].role).toBe("keep-me");
  });

  it("does not remove entry with same roleId but different registry", async () => {
    const { addToLock, removeFromLock, loadLock } = await importConfig();

    const entry: LockEntry = {
      role: "my-role",
      registry: "oh-my-role",
      version: "1.0.0",
      installedAt: "2024-01-01T00:00:00Z",
      integrity: "sha256-abc",
    };

    addToLock(entry);
    removeFromLock("my-role", "other-registry");

    const lock = loadLock();
    expect(lock.roles).toHaveLength(1);
  });

  it("handles removal from empty lock gracefully", async () => {
    const { removeFromLock } = await importConfig();

    const lock = removeFromLock("nonexistent", "any-registry");

    expect(lock.roles).toEqual([]);
  });
});

describe("local lock entries", () => {
  it("round-trips legacy registry entries without adding a source field", async () => {
    const { loadLock, saveLock } = await importConfig();
    const registryEntry = {
      role: "code-reviewer",
      registry: "community",
      version: "1.0.0",
      installedAt: "2025-01-15T10:00:00Z",
      integrity: "sha256-abc123",
    };
    mkdirSync(configDir(), { recursive: true });
    writeFileSync(
      lockPath(),
      dump({ version: 1, roles: [registryEntry] }),
      "utf-8",
    );

    const loaded = loadLock();
    expect(loaded.roles).toEqual([registryEntry]);
    saveLock(loaded);

    const raw = load(readFileSync(lockPath(), "utf-8")) as {
      version: number;
      roles: Array<Record<string, unknown>>;
    };
    expect(raw).toEqual({ version: 1, roles: [registryEntry] });
    expect(raw.roles[0]).not.toHaveProperty("source");
  });

  it("serializes and reloads mixed registry and local entries", async () => {
    const { addToLock, loadLock } = await importConfig();
    const registryEntry: LockEntry = {
      role: "shared-role",
      registry: "oh-my-role",
      version: "1.0.0",
      installedAt: "2025-01-01T00:00:00Z",
      integrity: "sha256-abc",
    };
    const localEntry: LockEntry = {
      role: "local-role",
      source: "local",
      sourcePath: join(tmpDir, "authored", "local-role"),
      installedAt: "2025-02-02T00:00:00Z",
    };
    const localWithoutDate: LockEntry = {
      role: "local-no-date",
      source: "local",
      sourcePath: join(tmpDir, "authored", "local-no-date"),
    };

    addToLock(registryEntry);
    addToLock(localEntry);
    addToLock(localWithoutDate);

    const raw = load(readFileSync(lockPath(), "utf-8")) as {
      version: number;
      roles: Array<Record<string, unknown>>;
    };
    expect(raw).toEqual({
      version: 1,
      roles: [registryEntry, localEntry, localWithoutDate],
    });
    expect(raw.roles[0]).not.toHaveProperty("source");
    expect(raw.roles[1]).not.toHaveProperty("registry");
    expect(raw.roles[1]).not.toHaveProperty("version");
    expect(raw.roles[1]).not.toHaveProperty("integrity");
    expect(raw.roles[2]).toEqual({
      role: "local-no-date",
      source: "local",
      sourcePath: join(tmpDir, "authored", "local-no-date"),
    });
    expect(loadLock().roles).toEqual([registryEntry, localEntry, localWithoutDate]);
  });

  it("adds, updates and removes local entries independently from a registry copy of the same role ID", async () => {
    const {
      addToLock,
      loadLock,
      removeFromLock,
      removeEntryFromLock,
      findLocalInLock,
      findRegistryInLock,
      findAllInLock,
    } = await importConfig();
    const registryEntry: LockEntry = {
      role: "shared-role",
      registry: "hub",
      version: "1.0.0",
      installedAt: "2025-01-01T00:00:00Z",
      integrity: "sha256-abc",
    };
    const localOne: LockEntry = {
      role: "shared-role",
      source: "local",
      sourcePath: join(tmpDir, "v1"),
      installedAt: "2025-02-01T00:00:00Z",
    };
    const localTwo: LockEntry = {
      role: "shared-role",
      source: "local",
      sourcePath: join(tmpDir, "v2"),
      installedAt: "2025-03-01T00:00:00Z",
    };

    addToLock(registryEntry);
    addToLock(localOne);
    addToLock(localTwo);

    expect(loadLock().roles).toEqual([registryEntry, localTwo]);
    expect(findLocalInLock("shared-role")).toEqual(localTwo);
    expect(findRegistryInLock("shared-role", "hub")).toEqual(registryEntry);
    expect(findAllInLock("shared-role")).toHaveLength(2);

    expect(removeFromLock("shared-role", "hub").roles).toEqual([localTwo]);
    addToLock(registryEntry);
    expect(removeEntryFromLock(localTwo).roles).toEqual([registryEntry]);
    expect(findLocalInLock("shared-role")).toBeUndefined();
    expect(findRegistryInLock("shared-role", "hub")).toEqual(registryEntry);
  });
});

describe("findInLock", () => {
  it("finds entry by roleId", async () => {
    const { addToLock, findInLock } = await importConfig();

    const entry: LockEntry = {
      role: "my-role",
      registry: "oh-my-role",
      version: "1.0.0",
      installedAt: "2024-01-01T00:00:00Z",
      integrity: "sha256-abc",
    };

    addToLock(entry);

    const found = findInLock("my-role");
    expect(found).toBeDefined();
    expect(found!.role).toBe("my-role");
    expect(found).toMatchObject({ registry: "oh-my-role" });
  });

  it("returns undefined for non-existent role", async () => {
    const { findInLock } = await importConfig();

    const found = findInLock("nonexistent");
    expect(found).toBeUndefined();
  });

  it("finds by roleId across any registry", async () => {
    const { addToLock, findInLock } = await importConfig();

    const entry: LockEntry = {
      role: "my-role",
      registry: "custom-registry",
      version: "1.0.0",
      installedAt: "2024-01-01T00:00:00Z",
      integrity: "sha256-xyz",
    };

    addToLock(entry);

    const found = findInLock("my-role");
    expect(found).toBeDefined();
    expect(found).toMatchObject({ registry: "custom-registry" });
  });

  it("returns first match when multiple registries have same roleId", async () => {
    const { addToLock, findInLock } = await importConfig();

    addToLock({
      role: "dup-role",
      registry: "registry-a",
      version: "1.0.0",
      installedAt: "2024-01-01T00:00:00Z",
      integrity: "sha256-a",
    });

    addToLock({
      role: "dup-role",
      registry: "registry-b",
      version: "2.0.0",
      installedAt: "2024-02-01T00:00:00Z",
      integrity: "sha256-b",
    });

    const found = findInLock("dup-role");
    expect(found).toBeDefined();
    expect(found).toMatchObject({ registry: "registry-a" });
  });
});

describe("ensureConfigDir", () => {
  it("creates config directory if it does not exist", async () => {
    const { ensureConfigDir } = await importConfig();
    const { existsSync } = await import("node:fs");

    expect(existsSync(configDir())).toBe(false);

    ensureConfigDir();

    expect(existsSync(configDir())).toBe(true);
  });

  it("does not throw when directory already exists", async () => {
    const { ensureConfigDir } = await importConfig();
    const { mkdirSync } = await import("node:fs");

    mkdirSync(configDir(), { recursive: true });
    expect(() => ensureConfigDir()).not.toThrow();
  });
});

describe("getConfigPath", () => {
  it("returns path ending in config.yaml inside config dir", async () => {
    const { getConfigPath } = await importConfig();
    const path = getConfigPath();
    expect(path).toBe(join(configDir(), "config.yaml"));
  });
});

describe("getLockPath", () => {
  it("returns path ending in rolebox.lock inside config dir", async () => {
    const { getLockPath } = await importConfig();
    const path = getLockPath();
    expect(path).toBe(join(configDir(), "rolebox.lock"));
  });
});

// ── Sync-target resolution (platform parity) ─────────────────────
//
// These cases exercise the registry-backed `--target` contract: `dsh` resolves
// under `$DSH_HOME`, an unknown id fails with the supported-target list, and
// the config command's omitted `--target` still defaults to opencode. All
// filesystem access is redirected through the XDG_CONFIG_HOME / DSH_HOME env
// seams into a tmpdir — the real home is never touched.

/** `SelectOptions` at clack's widest instantiation — what the pickers hand to `select`. */
type SelectOptionsAny = Parameters<PromptApi["select"]>[0];

function createFakePrompts(picked: string) {
  // The parameter is declared (prompt options are what the pickers pass, per
  // pick.ts `PromptApi`) so `mock.calls` is typed against the real call shape.
  const select = vi.fn(async (_opts: SelectOptionsAny): Promise<string | symbol> => picked);
  const prompts: PromptApi = {
    intro: () => {},
    outro: () => {},
    cancel: () => {},
    // clack's `select` is generic over the option value; this scripted double is
    // not, so the scripted pick is resolved back through the options that were
    // actually offered — the double can only return an offered value or CANCEL.
    select: async (opts) => {
      const chosen = await select(opts);
      if (isCancel(chosen)) return chosen;
      const offered = opts.options.find((o) => String(o.value) === chosen);
      if (offered === undefined) throw new Error(`fake select: option "${String(chosen)}" was not offered`);
      return offered.value;
    },
    confirm: async () => true,
    spinner: () => ({ start: () => {}, stop: () => {}, message: () => {},
      cancel: () => {}, error: () => {}, clear: () => {}, isCancelled: false }),
    isCancel,
    log: { error: () => {} },
  };
  return { prompts, select, CANCEL };
}

async function importPaths() {
  return await import("../../src/cli/paths.ts");
}

async function importConfigCommand() {
  return await import("../../src/cli/commands/config.ts");
}

/** Write a synced role directory (a real dir, as pickSyncedRole follows stat). */
function writeSyncedRole(syncRoot: string, role: string): string {
  const roleDir = join(syncRoot, role);
  mkdirSync(roleDir, { recursive: true });
  writeFileSync(join(roleDir, "role.yaml"), `name: ${role}\n`, "utf-8");
  return roleDir;
}

describe("sync-target resolution (platform parity)", () => {
  let dshHome: string;
  let savedDshHome: string | undefined;
  let savedPiDir: string | undefined;

  beforeEach(() => {
    savedDshHome = process.env.DSH_HOME;
    savedPiDir = process.env.PI_CODING_AGENT_DIR;
    dshHome = join(tmpDir, "dsh-home");
    process.env.DSH_HOME = dshHome;
    // Simulate a TTY so configInteractive passes the interactive guard.
    Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
  });

  afterEach(() => {
    if (savedDshHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = savedDshHome;
    if (savedPiDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = savedPiDir;
    Object.defineProperty(process.stdin, "isTTY", { value: false, configurable: true });
  });

  it("(i) --target dsh resolves the role dir under the DSH_HOME sync root", async () => {
    const { getSyncTarget, getTargetConfigDir, getTargetSkillsDir } = await importPaths();

    expect(getSyncTarget("dsh")).toBe(join(dshHome, "rolebox"));
    expect(getTargetConfigDir("dsh")).toBe(dshHome);
    expect(getTargetSkillsDir("dsh")).toBe(join(dshHome, "skills"));
  });

  it("(ii) an unknown --target throws the registry error listing opencode, pi, dsh, codex", async () => {
    const { getSyncTarget } = await importPaths();

    let message = "";
    try {
      getSyncTarget("bogus");
    } catch (err) {
      message = (err as Error).message;
    }

    expect(message).toContain('Unknown sync target: "bogus"');
    expect(message).toContain("opencode");
    expect(message).toContain("pi");
    expect(message).toContain("dsh");
    expect(message).toContain("codex");
    expect(message).toContain("antigravity");
    expect(message).toContain(
      "Supported targets: opencode, pi, dsh, codex, antigravity",
    );
  });

  it("(iii) omitting --target preserves the opencode default (backward compatibility)", async () => {
    // opencode sync root derives from XDG_CONFIG_HOME (set by the outer beforeEach).
    const opencodeSyncRoot = join(tmpDir, "opencode", "rolebox");
    writeSyncedRole(opencodeSyncRoot, "opencode-role");
    // A different role under dsh must NOT be offered when the target is omitted.
    writeSyncedRole(join(dshHome, "rolebox"), "dsh-role");

    const { configInteractive } = await importConfigCommand();
    const { prompts, select } = createFakePrompts("opencode-role");
    const role = await configInteractive(prompts, "hint");

    expect(role).toBe("opencode-role");
    const offered = select.mock.calls[0][0].options.map((o) => o.value);
    expect(offered).toEqual(["opencode-role"]);
    expect(offered).not.toContain("dsh-role");
  });

  it("(iv) configInteractive forwards the target to pickSyncedRole", async () => {
    // Both targets have a synced role; only the dsh one may be offered when
    // `target` is "dsh", proving the argument reaches pickSyncedRole.
    writeSyncedRole(join(tmpDir, "opencode", "rolebox"), "opencode-role");
    writeSyncedRole(join(dshHome, "rolebox"), "dsh-role");

    const { configInteractive } = await importConfigCommand();
    const { prompts, select } = createFakePrompts("dsh-role");
    const role = await configInteractive(prompts, "hint", "dsh");

    expect(role).toBe("dsh-role");
    const offered = select.mock.calls[0][0].options.map((o) => o.value);
    expect(offered).toEqual(["dsh-role"]);
    expect(offered).not.toContain("opencode-role");
  });
});

// ── Interactive target menu ──────────────────────────────────────
//
// `rolebox config` without `--target` must prompt for a platform in
// interactive mode, while an explicit `--target` and the non-interactive
// `--model` path never prompt. Choices are registry-driven, and when the role
// is known only targets where it is synced are surfaced (all targets when it
// is synced nowhere). All filesystem access is redirected through the
// XDG_CONFIG_HOME / PI_CODING_AGENT_DIR / DSH_HOME env seams into a tmpdir.

describe("config target menu (interactive)", () => {
  let piAgentDir: string;
  let dshHome: string;
  let savedDshHome: string | undefined;
  let savedPiDir: string | undefined;

  beforeEach(() => {
    savedDshHome = process.env.DSH_HOME;
    savedPiDir = process.env.PI_CODING_AGENT_DIR;
    piAgentDir = join(tmpDir, "pi-agent");
    dshHome = join(tmpDir, "dsh-home");
    process.env.PI_CODING_AGENT_DIR = piAgentDir;
    process.env.DSH_HOME = dshHome;
    Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
  });

  afterEach(() => {
    if (savedDshHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = savedDshHome;
    if (savedPiDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = savedPiDir;
    Object.defineProperty(process.stdin, "isTTY", { value: false, configurable: true });
  });

  function offeredTargets(select: { mock: { calls: unknown[][] } }): string[] {
    const opts = select.mock.calls[0][0] as { options: { value: string }[] };
    return opts.options.map((o) => o.value);
  }

  it("(a) lists every registry target when no role is known", async () => {
    const { resolveConfigTarget } = await importConfigCommand();
    const { prompts, select } = createFakePrompts("opencode");

    const target = await resolveConfigTarget({ interactive: true, prompts });

    expect(target).toBe("opencode");
    expect(offeredTargets(select)).toEqual(["opencode", "pi", "dsh", "codex", "antigravity"]);
  });

  it("(b) selecting pi resolves the role dir under the pi root", async () => {
    writeSyncedRole(join(piAgentDir, "rolebox"), "pi-role");
    writeSyncedRole(join(dshHome, "rolebox"), "dsh-role");

    const { resolveConfigTarget } = await importConfigCommand();
    const { getSyncTarget } = await importPaths();
    const { prompts, select } = createFakePrompts("pi");

    const target = await resolveConfigTarget({ interactive: true, role: "pi-role", prompts });

    expect(target).toBe("pi");
    // Role synced only to pi → menu is filtered to pi.
    expect(offeredTargets(select)).toEqual(["pi"]);
    expect(join(getSyncTarget("pi"), "pi-role")).toBe(join(piAgentDir, "rolebox", "pi-role"));
  });

  it("(b) selecting dsh resolves the role dir under the dsh root", async () => {
    writeSyncedRole(join(piAgentDir, "rolebox"), "pi-role");
    writeSyncedRole(join(dshHome, "rolebox"), "dsh-role");

    const { resolveConfigTarget } = await importConfigCommand();
    const { getSyncTarget } = await importPaths();
    const { prompts, select } = createFakePrompts("dsh");

    const target = await resolveConfigTarget({ interactive: true, role: "dsh-role", prompts });

    expect(target).toBe("dsh");
    expect(offeredTargets(select)).toEqual(["dsh"]);
    expect(join(getSyncTarget("dsh"), "dsh-role")).toBe(join(dshHome, "rolebox", "dsh-role"));
  });

  it("(b2) falls back to every target when the role is synced nowhere", async () => {
    const { resolveConfigTarget } = await importConfigCommand();
    const { prompts, select } = createFakePrompts("dsh");

    const target = await resolveConfigTarget({ interactive: true, role: "ghost-role", prompts });

    expect(target).toBe("dsh");
    expect(offeredTargets(select)).toEqual(["opencode", "pi", "dsh", "codex", "antigravity"]);
  });

  it("(b3) run() with an explicit --target writes through that target's sync root", async () => {
    const piRoleDir = writeSyncedRole(join(piAgentDir, "rolebox"), "pi-role");
    writeFileSync(join(piRoleDir, "role.yaml"), "name: pi-role\nmodel: old\n", "utf-8");
    const dshRoleDir = writeSyncedRole(join(dshHome, "rolebox"), "dsh-role");
    writeFileSync(join(dshRoleDir, "role.yaml"), "name: dsh-role\nmodel: old\n", "utf-8");

    const mod = (await importConfigCommand()) as unknown as {
      default: { run: (ctx: { args: Record<string, unknown> }) => Promise<void> };
    };
    await mod.default.run({ args: { role: "pi-role", model: "pi-model", target: "pi" } });
    await mod.default.run({ args: { role: "dsh-role", model: "dsh-model", target: "dsh" } });

    expect(readFileSync(join(piRoleDir, "role.yaml"), "utf-8")).toContain("model: pi-model");
    expect(readFileSync(join(dshRoleDir, "role.yaml"), "utf-8")).toContain("model: dsh-model");
  });

  it("(c) non-interactive with an omitted target defaults to opencode without prompting", async () => {
    const { resolveConfigTarget } = await importConfigCommand();
    const { prompts, select } = createFakePrompts("dsh");

    const target = await resolveConfigTarget({ interactive: false, prompts });

    expect(target).toBe("opencode");
    expect(select).not.toHaveBeenCalled();
  });

  it("(d) an explicit --target skips the menu", async () => {
    const { resolveConfigTarget } = await importConfigCommand();
    const { prompts, select } = createFakePrompts("pi");

    const target = await resolveConfigTarget({
      explicitTarget: "dsh",
      interactive: true,
      role: "any-role",
      prompts,
    });

    expect(target).toBe("dsh");
    expect(select).not.toHaveBeenCalled();
  });
});


// ── Atomic config/lock persistence ────────────────────────────────

const CONFIG_LOCK_WORKER = fileURLToPath(
  new URL("./fixtures/config-lock-worker.ts", import.meta.url),
);

function runLockWorker(prefix: string, count: number): Promise<{ code: number | null; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      ["--import", import.meta.resolve("tsx"), CONFIG_LOCK_WORKER, prefix, String(count)],
      { env: process.env, stdio: ["ignore", "ignore", "pipe"] },
    );
    let stderr = "";
    child.stderr.on("data", (chunk) => { stderr += String(chunk); });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stderr }));
  });
}

function leftoverTemps(): string[] {
  return readdirSync(configDir()).filter((name) => name.includes(".tmp-"));
}

describe("atomic config and lock persistence", () => {
  it.skipIf(process.platform === "win32")("saveConfig preserves mode, keeps .bak, and leaves no temp files", async () => {
    const { saveConfig } = await importConfig();

    saveConfig({ registries: [{ name: "first", url: "https://first.dev" }] });
    chmodSync(configPath(), 0o600);
    const firstRaw = readFileSync(configPath(), "utf-8");

    saveConfig({ registries: [{ name: "second", url: "https://second.dev" }] });

    expect(statSync(configPath()).mode & 0o777).toBe(0o600);
    expect(readFileSync(configPath(), "utf-8")).toContain("second");
    expect(readFileSync(`${configPath()}.bak`, "utf-8")).toBe(firstRaw);
    expect(statSync(`${configPath()}.bak`).mode & 0o777).toBe(0o600);
    expect(leftoverTemps()).toEqual([]);
    expect(existsSync(`${configPath()}.lock`)).toBe(false);
  });

  it.skipIf(process.platform === "win32")("saveLock preserves mode, keeps .bak, and cleans up locks/temps", async () => {
    const { addToLock } = await importConfig();

    addToLock({
      role: "first-role",
      registry: "oh-my-role",
      version: "1.0.0",
      installedAt: "2026-01-01T00:00:00.000Z",
      integrity: "sha256-first",
    });
    chmodSync(lockPath(), 0o600);
    const firstRaw = readFileSync(lockPath(), "utf-8");

    addToLock({
      role: "second-role",
      registry: "oh-my-role",
      version: "1.0.0",
      installedAt: "2026-01-01T00:00:00.000Z",
      integrity: "sha256-second",
    });

    expect(statSync(lockPath()).mode & 0o777).toBe(0o600);
    expect(readFileSync(lockPath(), "utf-8")).toContain("second-role");
    expect(readFileSync(`${lockPath()}.bak`, "utf-8")).toBe(firstRaw);
    expect(leftoverTemps()).toEqual([]);
    expect(existsSync(`${lockPath()}.lock`)).toBe(false);
  });

  it("serializes concurrent addToLock read-modify-write across processes without losing entries", async () => {
    const workers = ["w0", "w1", "w2", "w3", "w4"];
    const perWorker = 20;
    const results = await Promise.all(workers.map((w) => runLockWorker(w, perWorker)));
    for (const result of results) {
      expect(result.code, result.stderr).toBe(0);
    }

    const { loadLock } = await importConfig();
    const lock = loadLock();
    const roles = new Set(lock.roles.map((entry) => entry.role));
    for (const worker of workers) {
      for (let i = 0; i < perWorker; i++) {
        expect(roles.has(`${worker}-${i}`)).toBe(true);
      }
    }
    expect(lock.roles).toHaveLength(workers.length * perWorker);
    expect(existsSync(`${lockPath()}.lock`)).toBe(false);
    expect(leftoverTemps()).toEqual([]);
  }, 30_000);

  it("updateConfig writes nothing and releases the lock when the mutator throws", async () => {
    const { saveConfig, updateConfig } = await importConfig();
    saveConfig({ registries: [{ name: "keep", url: "https://keep.dev" }] });
    const before = readFileSync(configPath(), "utf-8");

    expect(() =>
      updateConfig(() => {
        throw new Error("injected mutator failure");
      }),
    ).toThrow("injected mutator failure");

    expect(readFileSync(configPath(), "utf-8")).toBe(before);
    expect(existsSync(`${configPath()}.lock`)).toBe(false);
    expect(leftoverTemps()).toEqual([]);
  });
});


describe("config command role path safety", () => {
  it("rejects traversal role operands before computing the target path", async () => {
    const { resolveConfigTarget } = await importConfigCommand();
    await expect(
      resolveConfigTarget({ interactive: false, role: "../../other-repo" }),
    ).rejects.toThrow(/path separator|path traversal|\.\./);
  });

  it("run() rejects a traversal role and does not rewrite the escaped role.yaml", async () => {
    const savedPi = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = join(tmpDir, "pi-agent");
    try {
      const piRoot = join(tmpDir, "pi-agent");
      const syncRoot = join(piRoot, "rolebox");
      mkdirSync(syncRoot, { recursive: true });
      const escapedRole = join(piRoot, "escaped-role");
      mkdirSync(escapedRole, { recursive: true });
      writeFileSync(
        join(escapedRole, "role.yaml"),
        "name: escaped-role\nmodel: original/model\n",
        "utf-8",
      );

      const mod = (await importConfigCommand()) as unknown as {
        default: { run: (ctx: { args: Record<string, unknown> }) => Promise<void> };
      };
      await expect(
        mod.default.run({ args: { role: "../escaped-role", model: "new/model", target: "pi" } }),
      ).rejects.toThrow(/path separator|path traversal|\.\./);
      expect(readFileSync(join(escapedRole, "role.yaml"), "utf-8")).toContain("model: original/model");
    } finally {
      if (savedPi === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = savedPi;
    }
  });
});
