import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  chmodSync,
  rmSync,
  mkdirSync,
  existsSync,
  writeFileSync,
  mkdtempSync,
  realpathSync,
  readFileSync,
  statSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { CANCEL_SYMBOL as CANCEL, isCancel } from "@clack/prompts";
import type { PromptApi } from "../../../src/cli/pick.ts";
import type { ResolvedRole } from "../../../src/types.ts";
import { createDirSymlink, isSymlink } from "../../helpers/symlink.ts";
import {
  isolatedCliEnv,
  runRoleboxCli,
  runRoleboxCliWithStdinTty,
} from "../../helpers/cli-process.ts";
import { dump, load } from "js-yaml";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");

async function importUninstall() {
  // Cache-bust so each call re-evaluates the command module against the mocks
  // registered in beforeEach rather than reusing a previously cached instance.
  return await import(
    "../../../src/cli/commands/uninstall.ts?t=" + Date.now() + "-" + Math.random()
  );
}

let tmpConfigDir: string;
let tmpDataDir: string;
let savedPiDir: string | undefined;
let savedDshHome: string | undefined;
let savedCodexHome: string | undefined;
let savedAntigravityConfigDir: string | undefined;

beforeEach(() => {
  tmpConfigDir = mkdtempSync(join(tmpdir(), "rolebox-uninstall-config-"));
  tmpDataDir = mkdtempSync(join(tmpdir(), "rolebox-uninstall-data-"));
  process.env.XDG_CONFIG_HOME = tmpConfigDir;
  process.env.XDG_DATA_HOME = tmpDataDir;
  // Isolate the pi / dsh / codex / antigravity sync targets too — uninstall sweeps symlinks
  // across ALL platform sync targets, and without these overrides it would
  // touch the real ~/.pi/agent/rolebox, ~/.dsh/rolebox, ~/.codex/rolebox, and ~/.gemini/config/rolebox.
  savedPiDir = process.env.PI_CODING_AGENT_DIR;
  savedDshHome = process.env.DSH_HOME;
  savedCodexHome = process.env.CODEX_HOME;
  savedAntigravityConfigDir = process.env.ANTIGRAVITY_CONFIG_DIR;
  process.env.PI_CODING_AGENT_DIR = join(tmpConfigDir, "pi-agent");
  process.env.DSH_HOME = join(tmpConfigDir, "dsh-home");
  process.env.CODEX_HOME = join(tmpConfigDir, "codex-home");
  process.env.ANTIGRAVITY_CONFIG_DIR = join(tmpConfigDir, "antigravity-config");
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
  if (savedAntigravityConfigDir === undefined) delete process.env.ANTIGRAVITY_CONFIG_DIR;
  else process.env.ANTIGRAVITY_CONFIG_DIR = savedAntigravityConfigDir;
  rmSync(tmpConfigDir, { recursive: true, force: true });
  rmSync(tmpDataDir, { recursive: true, force: true });
});

function configDir(): string {
  return join(tmpConfigDir, "rolebox");
}

function dataDir(): string {
  return join(tmpDataDir, "rolebox");
}

function syncTargetDir(): string {
  const xdgConfig = tmpConfigDir;
  return join(xdgConfig, "opencode", "rolebox");
}

async function installRole(
  roleId: string,
  registry: string,
  version: string,
  createDir = true,
): Promise<string> {
  const { addToLock } = await import("../../../src/cli/config.ts");
  addToLock({
    role: roleId,
    registry,
    version,
    installedAt: "2024-01-01T00:00:00Z",
    integrity: "sha256-test",
  });

  const { getRolePath } = await import("../../../src/cli/paths.ts");
  const rolePath = getRolePath(registry, roleId, version);

  if (createDir) {
    mkdirSync(rolePath, { recursive: true });
    writeFileSync(join(rolePath, "role.yaml"), "name: test-role\n");
  }

  return rolePath;
}

function makeLocalSource(
  roleId: string,
  sourceDir: string = join(tmpConfigDir, "authored", roleId),
): string {
  mkdirSync(sourceDir, { recursive: true });
  writeFileSync(join(sourceDir, "role.yaml"), `name: ${roleId}\n`, "utf-8");
  return sourceDir;
}

async function registerLocalRole(roleId: string, sourcePath: string): Promise<void> {
  const { addToLock } = await import("../../../src/cli/config.ts");
  addToLock({
    role: roleId,
    source: "local",
    sourcePath,
    installedAt: "2024-01-01T00:00:00Z",
  });
}

function lockFilePath(): string {
  return join(configDir(), "rolebox.lock");
}

function roleFixture(id: string): ResolvedRole {
  return {
    id,
    config: {
      name: id,
      description: `${id} description`,
      prompt: `Prompt for ${id}`,
    },
    prompt: `Prompt for ${id}`,
    skills: [],
    functions: [],
    references: [],
    subagents: [],
  };
}

function addRoleSkillLink(rolePath: string, skillsDir: string, linkName: string, skillName = linkName): string {
  const skillSource = join(rolePath, "skills", skillName);
  mkdirSync(skillSource, { recursive: true });
  writeFileSync(join(skillSource, "SKILL.md"), `# ${skillName}\n`, "utf-8");
  mkdirSync(skillsDir, { recursive: true });
  const linkPath = join(skillsDir, linkName);
  createDirSymlink(skillSource, linkPath);
  return linkPath;
}

function addSharedSkillFixtures(skillsDir: string): {
  builtinLink: string;
  userSkillDir: string;
} {
  mkdirSync(skillsDir, { recursive: true });
  const builtinLink = join(skillsDir, "rolebox--rolebox-config");
  createDirSymlink(join(REPO_ROOT, "skills", "rolebox-config"), builtinLink);
  const userSkillDir = join(skillsDir, "user-skill");
  mkdirSync(userSkillDir, { recursive: true });
  writeFileSync(join(userSkillDir, "SKILL.md"), "# user skill\n", "utf-8");
  return { builtinLink, userSkillDir };
}

function readCodexManifestNames(codexHome: string): string[] {
  const manifestPath = join(codexHome, "rolebox-agents.json");
  const parsed = JSON.parse(readFileSync(manifestPath, "utf-8")) as {
    files: Array<{ name: string }>;
  };
  return parsed.files.map((file) => file.name);
}

function readAntigravityManifestNames(configDir: string): string[] {
  const manifestPath = join(configDir, "plugins", "rolebox", "rolebox-agents.json");
  const parsed = JSON.parse(readFileSync(manifestPath, "utf-8")) as {
    files: Array<{ name: string }>;
  };
  return parsed.files.map((file) => file.name);
}

async function captureWarnings<T>(fn: () => Promise<T>): Promise<{ result: T; warnings: string[] }> {
  const warnings: string[] = [];
  const spy = vi.spyOn(console, "warn").mockImplementation((...args: unknown[]) => {
    warnings.push(args.map(String).join(" "));
  });
  try {
    return { result: await fn(), warnings };
  } finally {
    spy.mockRestore();
  }
}

describe("uninstall", () => {
  it("isolates the codex sync target inside the temporary config dir", async () => {
    // Regression guard: uninstall sweeps every sync target, so CODEX_HOME must
    // resolve under the temp dir instead of the developer's real ~/.codex.
    const { getSyncTarget } = await import("../../../src/cli/paths.ts");
    expect(getSyncTarget("codex")).toBe(join(tmpConfigDir, "codex-home", "rolebox"));
  });

  it("removes role directory from disk", async () => {
    const rolePath = await installRole("my-role", "my-registry", "1.0.0");

    const { uninstall } = await importUninstall();
    await uninstall("my-role");

    expect(existsSync(rolePath)).toBe(false);
  });

  it("removes lock entry", async () => {
    await installRole("my-role", "my-registry", "1.0.0");

    const { uninstall } = await importUninstall();
    await uninstall("my-role");

    const { findInLock } = await import("../../../src/cli/config.ts");
    expect(findInLock("my-role")).toBeUndefined();
  });

  it("removes symlink from sync target if present", async () => {
    const rolePath = await installRole("my-role", "my-registry", "1.0.0");

    const targetPath = join(syncTargetDir(), "my-role");
    mkdirSync(syncTargetDir(), { recursive: true });
    createDirSymlink(rolePath, targetPath);

    expect(existsSync(targetPath)).toBe(true);

    const { uninstall } = await importUninstall();
    await uninstall("my-role");

    expect(existsSync(targetPath)).toBe(false);
  });

  it("does not remove non-symlinked (manual) directories in sync target", async () => {
    const rolePath = await installRole("my-role", "my-registry", "1.0.0");

    const manualPath = join(syncTargetDir(), "manual-role");
    mkdirSync(syncTargetDir(), { recursive: true });
    mkdirSync(manualPath, { recursive: true });
    writeFileSync(join(manualPath, "role.yaml"), "name: manual-role\n");

    const { uninstall } = await importUninstall();
    await uninstall("my-role");

    expect(existsSync(manualPath)).toBe(true);
    expect(existsSync(rolePath)).toBe(false);
  });

  it("handles lock-role inconsistency (dir already gone)", async () => {
    await installRole("my-role", "my-registry", "1.0.0", false);

    const { uninstall } = await importUninstall();
    await uninstall("my-role");

    const { findInLock } = await import("../../../src/cli/config.ts");
    expect(findInLock("my-role")).toBeUndefined();
  });

  it("prints error and exits with code 1 when role is not installed", async () => {
    const { uninstall } = await importUninstall();

    await expect(uninstall("nonexistent")).rejects.toThrow("Role 'nonexistent' is not installed");
  });

  it("rejects a roleId that would escape the roles dir (path traversal) and does not delete", async () => {
    const { addToLock } = await import("../../../src/cli/config.ts");
    addToLock({
      role: "../evil",
      registry: "oh-my-role",
      version: "1.0.0",
      installedAt: "2024-01-01T00:00:00Z",
      integrity: "sha256-test",
    });

    // getRolePath sanitization throws before any rmSync can run.
    const { uninstall } = await importUninstall();
    await expect(uninstall("../evil")).rejects.toThrow(/\.\./);

    // Nothing should have been deleted outside the roles dir.
    expect(existsSync(join(tmpdir(), "evil"))).toBe(false);
  });
});

describe("uninstall across sources", () => {
  it("removes only the copy selected by a registry:role spec", async () => {
    const rolePathA = await installRole("my-role", "oh-my-role", "1.0.0");
    const rolePathB = await installRole("my-role", "custom", "2.0.0");

    const { uninstall } = await importUninstall();
    await uninstall("custom:my-role");

    expect(existsSync(rolePathB)).toBe(false);
    expect(existsSync(rolePathA)).toBe(true);

    const { findAllInLock } = await import("../../../src/cli/config.ts");
    expect(findAllInLock("my-role").map((entry) => ("registry" in entry ? entry.registry : entry.source))).toEqual(["oh-my-role"]);
  });

  it("refuses to guess when the role is installed from more than one source", async () => {
    const rolePathA = await installRole("my-role", "oh-my-role", "1.0.0");
    const rolePathB = await installRole("my-role", "custom", "2.0.0");

    const { uninstall } = await importUninstall();
    const error = await uninstall("my-role").catch((err: Error) => err);

    expect(error.message).toContain(
      "Role 'my-role' is installed from more than one source: oh-my-role, custom",
    );
    expect(error.message).toContain("rolebox uninstall oh-my-role:my-role");

    // Nothing was removed: the choice is the user's.
    expect(existsSync(rolePathA)).toBe(true);
    expect(existsSync(rolePathB)).toBe(true);
  });

  it("treats a spec naming a source with no installed copy as not installed", async () => {
    await installRole("my-role", "oh-my-role", "1.0.0");

    const { uninstall } = await importUninstall();
    await expect(uninstall("custom:my-role")).rejects.toThrow(/not installed/);
  });

  it("honors an exact @version across sources and removes only that copy", async () => {
    const rolePathA = await installRole("shared-role", "hub-a", "1.0.0");
    const rolePathB = await installRole("shared-role", "hub-b", "2.0.0");

    const { uninstall } = await importUninstall();
    await uninstall("shared-role@1.0.0");

    expect(existsSync(rolePathA)).toBe(false);
    expect(existsSync(rolePathB)).toBe(true);
    const { loadLock } = await import("../../../src/cli/config.ts");
    expect(loadLock().roles.map((entry) => ({
      role: entry.role,
      registry: "registry" in entry ? entry.registry : undefined,
      version: "registry" in entry ? entry.version : undefined,
    }))).toEqual([
      { role: "shared-role", registry: "hub-b", version: "2.0.0" },
    ]);
  });

  it("rejects a mismatched @version with the installed versions and removes nothing", async () => {
    const rolePathA = await installRole("shared-role", "hub-a", "1.0.0");
    const rolePathB = await installRole("shared-role", "hub-b", "2.0.0");
    const { loadLock } = await import("../../../src/cli/config.ts");
    const lockBefore = loadLock();

    const { uninstall } = await importUninstall();
    await expect(uninstall("shared-role@9.9.9")).rejects.toThrow(
      "Role 'shared-role' is installed at version(s) 1.0.0, 2.0.0, not requested version '9.9.9'.",
    );
    await expect(uninstall("hub-a:shared-role@9.9.9")).rejects.toThrow(
      "Role 'shared-role' is installed at version(s) 1.0.0, not requested version '9.9.9'.",
    );

    expect(existsSync(rolePathA)).toBe(true);
    expect(existsSync(rolePathB)).toBe(true);
    expect(loadLock()).toEqual(lockBefore);
  });

  it("handles a registry literally named local when no local registration exists", async () => {
    const rolePath = await installRole("x", "local", "1.0.0");

    const { uninstall } = await importUninstall();
    await uninstall("local:x");

    expect(existsSync(rolePath)).toBe(false);
    const { loadLock } = await import("../../../src/cli/config.ts");
    expect(loadLock().roles).toEqual([]);
  });
});

describe("uninstall local roles", () => {
  it("removes the lock entry, deployed links and host skill links while preserving authored source", async () => {
    const source = makeLocalSource("local-role");
    writeFileSync(join(source, "NOTES.md"), "authored notes\n", "utf-8");
    await registerLocalRole("local-role", source);

    const { getSyncTarget, getTargetSkillsDir } = await import("../../../src/cli/paths.ts");
    mkdirSync(syncTargetDir(), { recursive: true });
    const opencodeLink = join(syncTargetDir(), "local-role");
    createDirSymlink(source, opencodeLink);
    const piTarget = getSyncTarget("pi");
    mkdirSync(piTarget, { recursive: true });
    const piLink = join(piTarget, "local-role");
    createDirSymlink(source, piLink);

    const skillsDir = getTargetSkillsDir("opencode");
    const skillSource = join(source, "skills", "local-skill");
    mkdirSync(skillSource, { recursive: true });
    writeFileSync(join(skillSource, "SKILL.md"), "# local skill\n", "utf-8");
    mkdirSync(skillsDir, { recursive: true });
    const skillLink = join(skillsDir, "rolebox--local-role");
    createDirSymlink(skillSource, skillLink);

    const logs: string[] = [];
    const origLog = console.log;
    console.log = (...args: unknown[]) => { logs.push(args.map(String).join(" ")); };
    try {
      const { uninstall } = await importUninstall();
      await uninstall("local-role");
    } finally {
      console.log = origLog;
    }

    expect(existsSync(join(source, "role.yaml"))).toBe(true);
    expect(readFileSync(join(source, "NOTES.md"), "utf-8")).toBe("authored notes\n");
    expect(existsSync(join(skillSource, "SKILL.md"))).toBe(true);
    expect(isSymlink(opencodeLink)).toBe(false);
    expect(isSymlink(piLink)).toBe(false);
    expect(isSymlink(skillLink)).toBe(false);
    const { findAllInLock } = await import("../../../src/cli/config.ts");
    expect(findAllInLock("local-role")).toEqual([]);
    expect(logs.join("\n")).toContain(
      `Uninstalled local role local-role (source preserved at ${source})`,
    );
  });

  it("disambiguates a shared role ID, rejects local @version and preserves both sources", async () => {
    const localSource = makeLocalSource("shared-role");
    const registryPath = await installRole("shared-role", "oh-my-role", "1.0.0");
    await registerLocalRole("shared-role", localSource);
    const { findAllInLock } = await import("../../../src/cli/config.ts");
    const { uninstall } = await importUninstall();

    const ambiguous = await uninstall("shared-role").catch((error: Error) => error);
    expect(ambiguous).toBeInstanceOf(Error);
    expect((ambiguous as Error).message).toContain(
      "Role 'shared-role' is installed from more than one source: oh-my-role, local",
    );
    expect((ambiguous as Error).message).toContain("specify one");
    await expect(uninstall("local:shared-role@1.0.0")).rejects.toThrow(
      /is a local role and has no versions; remove the @version specifier/,
    );
    expect(existsSync(registryPath)).toBe(true);
    expect(existsSync(join(localSource, "role.yaml"))).toBe(true);
    expect(findAllInLock("shared-role")).toHaveLength(2);

    await uninstall("local:shared-role");
    expect(existsSync(join(localSource, "role.yaml"))).toBe(true);
    expect(existsSync(registryPath)).toBe(true);
    expect(findAllInLock("shared-role").map((entry) => ("registry" in entry ? entry.registry : entry.source))).toEqual([
      "oh-my-role",
    ]);

    await uninstall("oh-my-role:shared-role");
    expect(existsSync(registryPath)).toBe(false);
    expect(existsSync(join(localSource, "role.yaml"))).toBe(true);
    expect(findAllInLock("shared-role")).toEqual([]);
  });

  it("honors @version in a mixed local+registry lock and removes only the registry copy", async () => {
    const localSource = makeLocalSource("shared-role");
    writeFileSync(join(localSource, "NOTES.md"), "authored notes\n", "utf-8");
    const registryPath = await installRole("shared-role", "oh-my-role", "1.0.0");
    await registerLocalRole("shared-role", localSource);

    mkdirSync(syncTargetDir(), { recursive: true });
    const opencodeLink = join(syncTargetDir(), "shared-role");
    createDirSymlink(registryPath, opencodeLink);
    const { getSyncTarget } = await import("../../../src/cli/paths.ts");
    const piTarget = getSyncTarget("pi");
    mkdirSync(piTarget, { recursive: true });
    const piLink = join(piTarget, "shared-role");
    createDirSymlink(localSource, piLink);

    const { uninstall } = await importUninstall();
    await uninstall("shared-role@1.0.0");

    expect(existsSync(registryPath)).toBe(false);
    expect(isSymlink(opencodeLink)).toBe(false);
    expect(isSymlink(piLink)).toBe(true);
    expect(realpathSync(piLink)).toBe(realpathSync(localSource));
    expect(readFileSync(join(localSource, "role.yaml"), "utf-8")).toBe("name: shared-role\n");
    expect(readFileSync(join(localSource, "NOTES.md"), "utf-8")).toBe("authored notes\n");
    const { findAllInLock } = await import("../../../src/cli/config.ts");
    expect(findAllInLock("shared-role")).toEqual([expect.objectContaining({
      role: "shared-role",
      source: "local",
      sourcePath: localSource,
    })]);
  });

  it("refuses to uninstall an unmanaged local directory and deletes nothing", async () => {
    const unmanagedDir = join(syncTargetDir(), "unmanaged-role");
    mkdirSync(unmanagedDir, { recursive: true });
    writeFileSync(join(unmanagedDir, "role.yaml"), "name: unmanaged-role\n", "utf-8");
    writeFileSync(join(unmanagedDir, "NOTES.md"), "keep\n", "utf-8");
    expect(existsSync(lockFilePath())).toBe(false);

    const { uninstall } = await importUninstall();
    const error = await uninstall("unmanaged-role").catch((caught: Error) => caught);

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain(
      "is not installed — found an unmanaged local directory at",
    );
    expect((error as Error).message).toContain(unmanagedDir);
    expect((error as Error).message).toContain("never deletes authored role directories");
    expect(readFileSync(join(unmanagedDir, "NOTES.md"), "utf-8")).toBe("keep\n");
    expect(readFileSync(join(unmanagedDir, "role.yaml"), "utf-8")).toBe("name: unmanaged-role\n");
    expect(existsSync(lockFilePath())).toBe(false);
  });

  it("removes only the lock entry for an active local role in the target rolebox tree", async () => {
    const activeDir = join(syncTargetDir(), "active-local");
    const source = makeLocalSource("active-local", activeDir);
    writeFileSync(join(source, "NOTES.md"), "still authored\n", "utf-8");
    await registerLocalRole("active-local", source);

    const { uninstall } = await importUninstall();
    await uninstall("active-local");

    expect(existsSync(join(source, "role.yaml"))).toBe(true);
    expect(readFileSync(join(source, "NOTES.md"), "utf-8")).toBe("still authored\n");
    const { findLocalInLock } = await import("../../../src/cli/config.ts");
    expect(findLocalInLock("active-local")).toBeUndefined();
  });

  it("cleans workspace-scope generated agents for a local workspace role while keeping its source", async () => {
    const workspace = mkdtempSync(join(tmpdir(), "rolebox-uninstall-local-ws-"));
    try {
      const source = makeLocalSource("local-role", join(workspace, "rolebox", "local-role"));
      await registerLocalRole("local-role", source);
      const codexHome = process.env.CODEX_HOME!;
      const antigravityConfigDir = process.env.ANTIGRAVITY_CONFIG_DIR!;
      const { syncCodexAgents } = await import(
        "../../../src/platform/adapters/codex/installation/agents.ts"
      );
      syncCodexAgents([roleFixture("local-role")], { codexHome, projectDir: workspace });
      const codexAgent = join(workspace, ".codex", "agents", "rolebox--local-role.toml");
      expect(existsSync(codexAgent)).toBe(true);
      const { syncAntigravityAgents } = await import(
        "../../../src/platform/adapters/antigravity/installation/agents.ts"
      );
      syncAntigravityAgents([roleFixture("local-role")], {
        configDir: antigravityConfigDir,
        projectDir: workspace,
      });
      const antigravityAgent = join(workspace, ".agents", "agents", "rolebox--local-role.md");
      expect(existsSync(antigravityAgent)).toBe(true);

      const { uninstall } = await importUninstall();
      const { warnings } = await captureWarnings(() => uninstall("local-role"));

      expect(warnings).toEqual([]);
      expect(existsSync(codexAgent)).toBe(false);
      expect(existsSync(antigravityAgent)).toBe(false);
      expect(existsSync(join(workspace, ".codex", "rolebox-agents.json"))).toBe(false);
      expect(existsSync(join(workspace, ".agents", "rolebox-agents.json"))).toBe(false);
      expect(existsSync(join(source, "role.yaml"))).toBe(true);
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });
});

describe("uninstall symlink scoping", () => {
  it("keeps every other role's links resolving when one role is uninstalled", async () => {
    const rolePath = await installRole("my-role", "my-registry", "1.0.0");
    const otherPaths = [
      await installRole("other-role-a", "my-registry", "1.0.0"),
      await installRole("other-role-b", "my-registry", "1.0.0"),
    ];

    mkdirSync(syncTargetDir(), { recursive: true });
    createDirSymlink(rolePath, join(syncTargetDir(), "my-role"));
    createDirSymlink(otherPaths[0], join(syncTargetDir(), "other-role-a"));
    createDirSymlink(otherPaths[1], join(syncTargetDir(), "other-role-b"));

    const { uninstall } = await importUninstall();
    await uninstall("my-role");

    expect(existsSync(join(syncTargetDir(), "my-role"))).toBe(false);
    for (const [index, name] of ["other-role-a", "other-role-b"].entries()) {
      const linkPath = join(syncTargetDir(), name);
      expect(isSymlink(linkPath)).toBe(true);
      expect(realpathSync(linkPath)).toBe(realpathSync(otherPaths[index]));
    }
  });

  it("keeps another source's copy of the same role id and removes only that copy's link", async () => {
    const rolePathA = await installRole("my-role", "oh-my-role", "1.0.0");
    const rolePathB = await installRole("my-role", "custom", "2.0.0");

    // Both sources sync to the same link name; this link points at the copy that
    // is NOT being removed, so it must survive the uninstall and still resolve.
    mkdirSync(syncTargetDir(), { recursive: true });
    const linkPath = join(syncTargetDir(), "my-role");
    createDirSymlink(rolePathB, linkPath);

    const { uninstall } = await importUninstall();
    await uninstall("oh-my-role:my-role");

    expect(existsSync(rolePathA)).toBe(false);
    expect(isSymlink(linkPath)).toBe(true);
    expect(realpathSync(linkPath)).toBe(realpathSync(rolePathB));

    // Uninstalling the second copy afterwards does remove its own link.
    await uninstall("custom:my-role");
    expect(isSymlink(linkPath)).toBe(false);
  });

  it("removes a dangling link that pointed at the removed role directory", async () => {
    // The role directory is already gone; only the lock entry and the (now
    // dangling) sync link are left behind.
    const rolePath = await installRole("my-role", "my-registry", "1.0.0", false);

    mkdirSync(syncTargetDir(), { recursive: true });
    const linkPath = join(syncTargetDir(), "my-role");
    createDirSymlink(rolePath, linkPath);

    expect(isSymlink(linkPath)).toBe(true);
    expect(existsSync(linkPath)).toBe(false);

    const { uninstall } = await importUninstall();
    await uninstall("my-role");

    expect(isSymlink(linkPath)).toBe(false);
    const { findInLock } = await import("../../../src/cli/config.ts");
    expect(findInLock("my-role")).toBeUndefined();
  });

  it("leaves symlinks that point outside the roles tree alone", async () => {
    await installRole("my-role", "my-registry", "1.0.0");

    const outsideDir = mkdtempSync(join(tmpdir(), "rolebox-outside-"));
    const handMadeTarget = join(outsideDir, "hand-made");
    mkdirSync(handMadeTarget, { recursive: true });

    mkdirSync(syncTargetDir(), { recursive: true });
    const handMadeLink = join(syncTargetDir(), "hand-made");
    createDirSymlink(handMadeTarget, handMadeLink);
    // A link to the registry directory that CONTAINS the removed role points
    // outside the role directory, not inside it.
    const containerLink = join(syncTargetDir(), "registry-dir");
    createDirSymlink(join(dataDir(), "roles", "my-registry"), containerLink);

    const { uninstall } = await importUninstall();
    await uninstall("my-role");

    expect(isSymlink(handMadeLink)).toBe(true);
    expect(realpathSync(handMadeLink)).toBe(realpathSync(handMadeTarget));
    expect(isSymlink(containerLink)).toBe(true);

    rmSync(outsideDir, { recursive: true, force: true });
  });

  it("removes the role's link in every sync target and keeps an unrelated role's link", async () => {
    const rolePath = await installRole("my-role", "my-registry", "1.0.0");
    const otherPath = await installRole("other-role", "my-registry", "1.0.0");

    const { getSyncTarget } = await import("../../../src/cli/paths.ts");
    const targets = ["opencode", "pi", "dsh", "codex", "antigravity"] as const;
    for (const target of targets) {
      const targetDir = getSyncTarget(target);
      mkdirSync(targetDir, { recursive: true });
      createDirSymlink(rolePath, join(targetDir, "my-role"));
      createDirSymlink(otherPath, join(targetDir, "other-role"));
    }

    const { uninstall } = await importUninstall();
    await uninstall("my-role");

    for (const target of targets) {
      const targetDir = getSyncTarget(target);
      expect(isSymlink(join(targetDir, "my-role"))).toBe(false);
      const otherLink = join(targetDir, "other-role");
      expect(isSymlink(otherLink)).toBe(true);
      expect(realpathSync(otherLink)).toBe(realpathSync(otherPath));
    }
  });

  it("removes a link that points inside the removed role directory", async () => {
    const rolePath = await installRole("my-role", "my-registry", "1.0.0");
    mkdirSync(join(rolePath, "skills"), { recursive: true });

    mkdirSync(syncTargetDir(), { recursive: true });
    const linkPath = join(syncTargetDir(), "my-role-skills");
    createDirSymlink(join(rolePath, "skills"), linkPath);

    const { uninstall } = await importUninstall();
    await uninstall("my-role");

    expect(isSymlink(linkPath)).toBe(false);
  });

  it("does not delete a real directory sitting at the removed role's target path", async () => {
    const rolePath = await installRole("my-role", "my-registry", "1.0.0");

    const manualPath = join(syncTargetDir(), "my-role");
    mkdirSync(manualPath, { recursive: true });
    writeFileSync(join(manualPath, "role.yaml"), "name: my-role\n");

    const { uninstall } = await importUninstall();
    await uninstall("my-role");

    expect(existsSync(manualPath)).toBe(true);
    expect(existsSync(join(manualPath, "role.yaml"))).toBe(true);
    expect(existsSync(rolePath)).toBe(false);
  });
});


describe("uninstall display safety (H4)", () => {
  it("redacts URL-shaped role specs and their split fragments in errors", async () => {
    const RAW_CONTROL_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u2028\u2029]/;
    const specs = [
      "https://EXAMPLE_USER:EXAMPLE_SECRET@example.com/a\u001b\u2028",
      "https://EXAMPLE_USER:EXAMPLE_SECRET@exa mple.com/a",
    ];
    for (const spec of specs) {
      const { uninstall } = await importUninstall();
      let error: unknown;
      try {
        await uninstall(spec);
      } catch (caught) {
        error = caught;
      }
      expect(error, spec).toBeInstanceOf(Error);
      const message = (error as Error).message;
      expect(RAW_CONTROL_RE.test(message), spec).toBe(false);
      expect(message, spec).not.toContain("EXAMPLE_USER");
      expect(message, spec).not.toContain("EXAMPLE_SECRET");
      expect(message, spec).toContain("Role 'https://***@");
      expect(message, spec).toContain("is not installed");
    }
    // Nothing was installed or removed by the failed lookups.
    expect(existsSync(dataDir())).toBe(false);
  });

  it("redacts malformed and scheme-less URL-shaped specs in not-installed errors", async () => {
    const RAW_CONTROL_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u2028\u2029]/;
    const specs: Array<{ spec: string; host: string }> = [
      {
        spec: "https:// EXAMPLE_USER NAME:EXAMPLE_SECRET@exa mple.com/a\u001b\u2028",
        host: "exa mple.com/a",
      },
      { spec: "https://[bad/EXAMPLE_USER:EXAMPLE_SECRET@host/a", host: "host/a" },
      { spec: "https:\\\\EXAMPLE_USER:EXAMPLE_SECRET@host/a", host: "host/a" },
      { spec: "EXAMPLE_USER:EXAMPLE_SECRET@host/a", host: "host/a" },
      { spec: "EXAMPLE USER:EXAMPLE_SECRET@host/a", host: "host/a" },
    ];
    for (const { spec, host } of specs) {
      const { uninstall } = await importUninstall();
      let error: unknown;
      try {
        await uninstall(spec);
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
      expect(message, spec).toContain("Role '");
      expect(message, spec).toContain("***@");
      expect(message, spec).toContain(host);
      expect(message, spec).toContain("is not installed");
    }
    expect(existsSync(dataDir())).toBe(false);
  });

  it("keeps ordinary composite specs byte-identical in the success line", async () => {
    await installRole("my-role", "custom", "2.0.0");
    const logs: string[] = [];
    const origLog = console.log;
    console.log = (...args: unknown[]) => { logs.push(args.join(" ")); };
    try {
      const { uninstall } = await importUninstall();
      await uninstall("custom:my-role@2.0.0");
    } finally {
      console.log = origLog;
    }
    const output = logs.join("\n");
    expect(output).toContain("Uninstalled my-role@2.0.0");
    expect(output).not.toContain("***@");
  });

  it("escapes control characters in the success line", async () => {
    const role = "weird\u2028role";
    const rolePath = await installRole(role, "my-registry", "1.0.0");
    const logs: string[] = [];
    const origLog = console.log;
    console.log = (...args: unknown[]) => { logs.push(args.join(" ")); };
    try {
      const { uninstall } = await importUninstall();
      await uninstall(role);
    } finally {
      console.log = origLog;
    }
    expect(existsSync(rolePath)).toBe(false);
    const output = logs.join("\n");
    expect(output).not.toContain("\u2028");
    expect(output).toContain("weird\\x2028role");
  });
});

describe("uninstall interactive confirmation (PromptApi)", () => {
  type SelectOptions = Parameters<PromptApi["select"]>[0];
  let savedStdinIsTTY: PropertyDescriptor | undefined;

  beforeEach(() => {
    savedStdinIsTTY = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
    Object.defineProperty(process.stdin, "isTTY", {
      value: true,
      configurable: true,
      writable: true,
    });
  });

  afterEach(() => {
    if (savedStdinIsTTY) {
      Object.defineProperty(process.stdin, "isTTY", savedStdinIsTTY);
    } else {
      delete (process.stdin as { isTTY?: boolean }).isTTY;
    }
    vi.doUnmock("@clack/prompts");
    vi.resetModules();
  });

  function createFakePrompts(picked: string | symbol, confirmed: boolean | typeof CANCEL) {
    const select = vi.fn(async (_opts: SelectOptions): Promise<string | symbol> => picked);
    const confirm = vi.fn(async () => confirmed);
    const cancel = vi.fn((_message?: string) => {});
    const prompts: PromptApi = {
      intro: () => {},
      outro: () => {},
      cancel,
      confirm,
      select: async (opts) => {
        const answer = await select(opts);
        if (isCancel(answer)) return answer;
        const offered = opts.options.find((option) => String(option.value) === String(answer));
        if (offered === undefined) {
          throw new Error(`fake select: option "${String(answer)}" was not offered`);
        }
        return offered.value;
      },
      spinner: () => ({
        start: () => {},
        stop: () => {},
        message: () => {},
        cancel: () => {},
        error: () => {},
        clear: () => {},
        isCancelled: false,
      }),
      isCancel,
      log: { error: () => {} },
    };
    return { prompts, select, confirm, cancel };
  }

  it("yes=true skips the confirmation prompt and uninstalls the picked role", async () => {
    const rolePath = await installRole("confirm-skip", "my-registry", "1.0.0");
    const { prompts, select, confirm, cancel } = createFakePrompts("my-registry:confirm-skip", false);

    const { uninstallInteractive } = await importUninstall();
    expect(await uninstallInteractive(prompts, true)).toBe(true);

    expect(select).toHaveBeenCalledTimes(1);
    expect(confirm).not.toHaveBeenCalled();
    expect(cancel).not.toHaveBeenCalled();
    expect(existsSync(rolePath)).toBe(false);
    const { findInLock } = await import("../../../src/cli/config.ts");
    expect(findInLock("confirm-skip")).toBeUndefined();
  });

  it("yes=false asks for confirmation and uninstalls when accepted", async () => {
    const rolePath = await installRole("confirm-ask", "my-registry", "1.0.0");
    const { prompts, select, confirm, cancel } = createFakePrompts("my-registry:confirm-ask", true);

    const { uninstallInteractive } = await importUninstall();
    expect(await uninstallInteractive(prompts, false)).toBe(true);

    expect(select).toHaveBeenCalledTimes(1);
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(cancel).not.toHaveBeenCalled();
    expect(existsSync(rolePath)).toBe(false);
    const { findInLock } = await import("../../../src/cli/config.ts");
    expect(findInLock("confirm-ask")).toBeUndefined();
  });

  const declinedOrCancelled: Array<{ label: string; answer: boolean | typeof CANCEL }> = [
    { label: "declined", answer: false },
    { label: "cancelled", answer: CANCEL },
  ];
  it.each(declinedOrCancelled)(
    "returns false without mutating when confirmation is $label",
    async ({ answer }) => {
    const rolePath = await installRole("confirm-stop", "my-registry", "1.0.0");
    const { prompts, confirm, cancel } = createFakePrompts("my-registry:confirm-stop", answer);

    const { uninstallInteractive } = await importUninstall();
    expect(await uninstallInteractive(prompts, false)).toBe(false);

    expect(confirm).toHaveBeenCalledTimes(1);
    expect(cancel).toHaveBeenCalledWith("Operation cancelled.");
    expect(existsSync(rolePath)).toBe(true);
    const { findInLock } = await import("../../../src/cli/config.ts");
    expect(findInLock("confirm-stop")).toBeDefined();
  });

  it("returns false without asking confirmation when role selection is cancelled", async () => {
    const rolePath = await installRole("pick-cancel", "my-registry", "1.0.0");
    const { prompts, select, confirm, cancel } = createFakePrompts(CANCEL, true);

    const { uninstallInteractive } = await importUninstall();
    expect(await uninstallInteractive(prompts, true)).toBe(false);

    expect(select).toHaveBeenCalledTimes(1);
    expect(confirm).not.toHaveBeenCalled();
    expect(cancel).toHaveBeenCalledWith("Operation cancelled.");
    expect(existsSync(rolePath)).toBe(true);
    const { findInLock } = await import("../../../src/cli/config.ts");
    expect(findInLock("pick-cancel")).toBeDefined();
  });

  function mockClackForCommand(picked: string, confirmed: boolean | symbol) {
    const calls = { select: 0, confirm: 0 };
    vi.resetModules();
    vi.doMock("@clack/prompts", () => ({
      intro: () => {},
      outro: () => {},
      cancel: () => {},
      select: async (opts: SelectOptions) => {
        calls.select++;
        const offered = opts.options.find((option) => String(option.value) === picked);
        return offered?.value ?? picked;
      },
      confirm: async () => {
        calls.confirm++;
        return confirmed;
      },
      spinner: () => ({
        start: () => {},
        stop: () => {},
        message: () => {},
        cancel: () => {},
        error: () => {},
        clear: () => {},
        isCancelled: false,
      }),
      isCancel,
      log: { error: () => {} },
    }));
    return calls;
  }

  it("passes --yes from the no-role command so the interactive flow skips confirmation", async () => {
    const rolePath = await installRole("cmd-yes", "my-registry", "1.0.0");
    const calls = mockClackForCommand("my-registry:cmd-yes", false);

    const { default: command } = await importUninstall();
    await (command.run as unknown as (ctx: { args: Record<string, unknown> }) => Promise<void>)({
      args: { role: undefined, yes: true },
    });

    expect(calls.select).toBe(1);
    expect(calls.confirm).toBe(0);
    expect(existsSync(rolePath)).toBe(false);
    const { findInLock } = await import("../../../src/cli/config.ts");
    expect(findInLock("cmd-yes")).toBeUndefined();
  });

  it("does not assume --yes when the no-role command is run without it", async () => {
    const rolePath = await installRole("cmd-no", "my-registry", "1.0.0");
    const calls = mockClackForCommand("my-registry:cmd-no", false);

    const { default: command } = await importUninstall();
    await (command.run as unknown as (ctx: { args: Record<string, unknown> }) => Promise<void>)({
      args: { role: undefined, yes: false },
    });

    expect(calls.select).toBe(1);
    expect(calls.confirm).toBe(1);
    expect(existsSync(rolePath)).toBe(true);
    const { findInLock } = await import("../../../src/cli/config.ts");
    expect(findInLock("cmd-no")).toBeDefined();
  });
});

describe("uninstall confirmation through the real CLI process", () => {
  function setupCli(root: string): {
    env: NodeJS.ProcessEnv;
    roleDir: string;
    lockPath: string;
    configDir: string;
  } {
    const env = isolatedCliEnv(root, {
      PI_CODING_AGENT_DIR: join(root, "pi-agent"),
      DSH_HOME: join(root, "dsh-home"),
      CODEX_HOME: join(root, "codex-home"),
      ANTIGRAVITY_CONFIG_DIR: join(root, "antigravity-config"),
    });
    const configDir = join(root, "config");
    mkdirSync(configDir, { recursive: true });
    const roleDir = join(root, "data", "roles", "hub", "my-role@1.0.0");
    mkdirSync(roleDir, { recursive: true });
    writeFileSync(join(roleDir, "role.yaml"), "name: my-role\n", "utf-8");
    const lockPath = join(configDir, "rolebox.lock");
    writeFileSync(
      lockPath,
      dump({
        version: 1,
        roles: [{
          role: "my-role",
          registry: "hub",
          version: "1.0.0",
          installedAt: "2024-01-01T00:00:00Z",
          integrity: "sha256-a",
        }],
      }),
      "utf-8",
    );
    return { env, roleDir, lockPath, configDir };
  }

  it("requires --yes on non-TTY stdin and removes nothing without it", () => {
    const root = mkdtempSync(join(tmpdir(), "rolebox-uninstall-cli-"));
    try {
      const { env, roleDir, lockPath } = setupCli(root);
      const before = readFileSync(lockPath, "utf-8");

      const run = runRoleboxCli(["uninstall", "my-role"], { cwd: root, env });

      expect(run.exitCode).toBe(1);
      expect(run.stdout).toBe("");
      expect(run.stderr.trim()).toBe(
        "Error: Uninstall requires an interactive terminal for confirmation. Re-run with --yes to remove the role.",
      );
      expect(existsSync(roleDir)).toBe(true);
      expect(readFileSync(lockPath, "utf-8")).toBe(before);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("removes the role with --yes and supports -y", () => {
    for (const flag of ["--yes", "-y"]) {
      const root = mkdtempSync(join(tmpdir(), "rolebox-uninstall-cli-yes-"));
      try {
        const { env, roleDir, lockPath } = setupCli(root);

        const run = runRoleboxCli(["uninstall", "my-role", flag], { cwd: root, env });

        expect(run.exitCode, run.stderr).toBe(0);
        expect(run.stdout).toContain("Uninstalled my-role");
        expect(run.stderr).toBe("");
        expect(existsSync(roleDir)).toBe(false);
        const lock = load(readFileSync(lockPath, "utf-8")) as { roles: unknown[] };
        expect(lock.roles).toEqual([]);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }
  });

  it("reports a missing role cleanly after confirmation", () => {
    const root = mkdtempSync(join(tmpdir(), "rolebox-uninstall-cli-missing-"));
    try {
      const env = isolatedCliEnv(root, {
        PI_CODING_AGENT_DIR: join(root, "pi-agent"),
        DSH_HOME: join(root, "dsh-home"),
        CODEX_HOME: join(root, "codex-home"),
        ANTIGRAVITY_CONFIG_DIR: join(root, "antigravity-config"),
      });
      mkdirSync(join(root, "config"), { recursive: true });
      writeFileSync(join(root, "config", "rolebox.lock"), dump({ version: 1, roles: [] }), "utf-8");

      const run = runRoleboxCli(["uninstall", "nope", "--yes"], { cwd: root, env });

      expect(run.exitCode).toBe(1);
      expect(run.stdout).toBe("");
      expect(run.stderr).toContain("Error: Role 'nope' is not installed");
      expect(run.stderr).not.toContain("[cause]");
      expect(run.stderr).not.toMatch(/\n\s+at /);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("declines the interactive TTY confirmation and removes nothing", async () => {
    const root = mkdtempSync(join(tmpdir(), "rolebox-uninstall-cli-cancel-"));
    try {
      const { env, roleDir, lockPath } = setupCli(root);
      const before = readFileSync(lockPath, "utf-8");

      const run = await runRoleboxCliWithStdinTty(["uninstall", "my-role"], {
        cwd: root,
        env,
        input: "n\n",
      });

      expect(run.exitCode, run.stderr).toBe(0);
      expect(run.stdout).toContain("Uninstall my-role? (y/N)");
      expect(run.stdout).toContain("Cancelled.");
      expect(run.stdout).not.toContain("Uninstalled");
      expect(run.stderr).toBe("");
      expect(existsSync(roleDir)).toBe(true);
      expect(readFileSync(lockPath, "utf-8")).toBe(before);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("accepts the interactive TTY confirmation and removes the role", async () => {
    const root = mkdtempSync(join(tmpdir(), "rolebox-uninstall-cli-confirm-"));
    try {
      const { env, roleDir, lockPath } = setupCli(root);

      const run = await runRoleboxCliWithStdinTty(["uninstall", "my-role"], {
        cwd: root,
        env,
        input: "y\n",
      });

      expect(run.exitCode, run.stderr).toBe(0);
      expect(run.stdout).toContain("Uninstall my-role? (y/N)");
      expect(run.stdout).not.toContain("Cancelled.");
      expect(run.stdout).toContain("Uninstalled my-role");
      expect(run.stderr).toBe("");
      expect(existsSync(roleDir)).toBe(false);
      const lock = load(readFileSync(lockPath, "utf-8")) as { roles: unknown[] };
      expect(lock.roles).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("no-role uninstall fails with one clean TTY Error line on non-TTY stdin", () => {
    const root = mkdtempSync(join(tmpdir(), "rolebox-uninstall-cli-norole-"));
    try {
      const { env, roleDir, lockPath } = setupCli(root);
      const before = readFileSync(lockPath, "utf-8");

      for (const args of [["uninstall"], ["uninstall", "--yes"]]) {
        const run = runRoleboxCli(args, { cwd: root, env });
        expect(run.exitCode).toBe(1);
        expect(run.stdout).toBe("");
        expect(run.stderr.trim()).toBe(
          "Error: Interactive role selection for `rolebox uninstall` requires a TTY. Pass the role explicitly, e.g. `rolebox uninstall software-architect`.",
        );
        expect(run.stderr).not.toContain("[cause]");
        expect(run.stderr).not.toMatch(/\n\s+at /);
      }
      expect(existsSync(roleDir)).toBe(true);
      expect(readFileSync(lockPath, "utf-8")).toBe(before);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("requires an explicit role and --yes for --json", () => {
    const root = mkdtempSync(join(tmpdir(), "rolebox-uninstall-cli-json-guards-"));
    try {
      const { env, roleDir, lockPath } = setupCli(root);
      const before = readFileSync(lockPath, "utf-8");

      const noRole = runRoleboxCli(["uninstall", "--json", "--yes"], { cwd: root, env });
      expect(noRole.exitCode).toBe(1);
      expect(noRole.stdout).toBe("");
      expect(noRole.stderr.trim()).toBe(
        "Error: `rolebox uninstall --json` requires an explicit role specifier so the JSON output stays machine-readable. Use `rolebox uninstall <role> --json --yes`.",
      );

      const noYes = runRoleboxCli(["uninstall", "my-role", "--json"], { cwd: root, env });
      expect(noYes.exitCode).toBe(1);
      expect(noYes.stdout).toBe("");
      expect(noYes.stderr.trim()).toBe(
        "Error: `uninstall --json` is non-interactive; re-run with --yes to remove the role.",
      );
      expect(existsSync(roleDir)).toBe(true);
      expect(readFileSync(lockPath, "utf-8")).toBe(before);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("emits the documented JSON result with removed links and exit 0", () => {
    const root = mkdtempSync(join(tmpdir(), "rolebox-uninstall-cli-json-"));
    try {
      const { env, roleDir, lockPath } = setupCli(root);
      const syncDir = join(root, "xdg-config", "opencode", "rolebox");
      mkdirSync(syncDir, { recursive: true });
      const linkPath = join(syncDir, "my-role");
      createDirSymlink(roleDir, linkPath);

      const run = runRoleboxCli(["uninstall", "my-role", "--yes", "--json"], { cwd: root, env });
      expect(run.exitCode, run.stderr).toBe(0);
      expect(run.stderr).toBe("");
      expect(existsSync(roleDir)).toBe(false);
      expect(existsSync(linkPath)).toBe(false);
      const parsed = JSON.parse(run.stdout);
      expect(parsed).toEqual({
        role: "my-role",
        registry: "hub",
        version: "1.0.0",
        spec: "hub:my-role@1.0.0",
        status: "uninstalled",
        removedLinks: [linkPath],
        messages: [],
      });
      const lock = load(readFileSync(lockPath, "utf-8")) as { roles: unknown[] };
      expect(lock.roles).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("uninstall local roles through the real CLI process", () => {
  function setupLocalCli(root: string): {
    env: NodeJS.ProcessEnv;
    sourceDir: string;
    lockPath: string;
    linkPath: string;
  } {
    const env = isolatedCliEnv(root, {
      PI_CODING_AGENT_DIR: join(root, "pi-agent"),
      DSH_HOME: join(root, "dsh-home"),
      CODEX_HOME: join(root, "codex-home"),
      ANTIGRAVITY_CONFIG_DIR: join(root, "antigravity-config"),
    });
    const sourceDir = join(root, "authored", "local-role");
    mkdirSync(sourceDir, { recursive: true });
    writeFileSync(join(sourceDir, "role.yaml"), "name: local-role\n", "utf-8");
    const lockPath = join(root, "config", "rolebox.lock");
    writeFileSync(
      lockPath,
      dump({
        version: 1,
        roles: [{
          role: "local-role",
          source: "local",
          sourcePath: sourceDir,
          installedAt: "2024-01-01T00:00:00Z",
        }],
      }),
      "utf-8",
    );
    const syncDir = join(root, "xdg-config", "opencode", "rolebox");
    mkdirSync(syncDir, { recursive: true });
    const linkPath = join(syncDir, "local-role");
    createDirSymlink(sourceDir, linkPath);
    return { env, sourceDir, lockPath, linkPath };
  }

  it("requires --yes on non-TTY stdin and removes nothing without it", () => {
    const root = mkdtempSync(join(tmpdir(), "rolebox-uninstall-local-cli-"));
    try {
      const { env, sourceDir, lockPath, linkPath } = setupLocalCli(root);
      const before = readFileSync(lockPath, "utf-8");

      const run = runRoleboxCli(["uninstall", "local-role"], { cwd: root, env });

      expect(run.exitCode).toBe(1);
      expect(run.stdout).toBe("");
      expect(run.stderr.trim()).toBe(
        "Error: Uninstall requires an interactive terminal for confirmation. Re-run with --yes to remove the role.",
      );
      expect(existsSync(join(sourceDir, "role.yaml"))).toBe(true);
      expect(isSymlink(linkPath)).toBe(true);
      expect(readFileSync(lockPath, "utf-8")).toBe(before);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("preserves the authored source and emits the documented local JSON result", () => {
    const root = mkdtempSync(join(tmpdir(), "rolebox-uninstall-local-json-"));
    try {
      const { env, sourceDir, lockPath, linkPath } = setupLocalCli(root);

      const run = runRoleboxCli(
        ["uninstall", "local-role", "--yes", "--json"],
        { cwd: root, env },
      );

      expect(run.exitCode, run.stderr).toBe(0);
      expect(run.stderr).toBe("");
      expect(JSON.parse(run.stdout)).toEqual({
        role: "local-role",
        source: "local",
        sourcePath: sourceDir,
        spec: "local:local-role",
        status: "uninstalled",
        sourcePreserved: true,
        removedLinks: [linkPath],
        messages: [],
      });
      expect(existsSync(join(sourceDir, "role.yaml"))).toBe(true);
      expect(readFileSync(join(sourceDir, "role.yaml"), "utf-8")).toBe("name: local-role\n");
      expect(isSymlink(linkPath)).toBe(false);
      const lock = load(readFileSync(lockPath, "utf-8")) as { roles: unknown[] };
      expect(lock.roles).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("rejects an undeclared source-deletion flag without touching the local role", () => {
    const root = mkdtempSync(join(tmpdir(), "rolebox-uninstall-local-flag-"));
    try {
      const { env, sourceDir, lockPath, linkPath } = setupLocalCli(root);
      const before = readFileSync(lockPath, "utf-8");

      const run = runRoleboxCli(
        ["uninstall", "local-role", "--yes", "--delete-source"],
        { cwd: root, env },
      );

      expect(run.exitCode).toBe(1);
      expect(run.stdout).toBe("");
      expect(run.stderr).toContain("Unknown option --delete-source");
      expect(existsSync(join(sourceDir, "role.yaml"))).toBe(true);
      expect(isSymlink(linkPath)).toBe(true);
      expect(readFileSync(lockPath, "utf-8")).toBe(before);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("uninstall host-derived cleanup", () => {
  it("removes role skill links for every platform while preserving built-ins, other roles and user skills", async () => {
    const rolePath = await installRole("my-role", "my-registry", "1.0.0");
    const otherPath = await installRole("other-role", "my-registry", "1.0.0");
    const { getTargetSkillsDir } = await import("../../../src/cli/paths.ts");
    const targets = ["opencode", "pi", "dsh", "codex", "antigravity"] as const;
    const fixtures = targets.map((target) => {
      const skillsDir = getTargetSkillsDir(target);
      const roleLink = addRoleSkillLink(
        rolePath,
        skillsDir,
        `rolebox--my-role-${target}`,
        `${target}-role-skill`,
      );
      const otherLink = addRoleSkillLink(
        otherPath,
        skillsDir,
        `rolebox--other-role-${target}`,
        `${target}-other-skill`,
      );
      const otherSkillDir = join(otherPath, "skills", `${target}-other-skill`);
      const shared = addSharedSkillFixtures(skillsDir);
      return { target, skillsDir, roleLink, otherLink, otherSkillDir, ...shared };
    });

    const { uninstall } = await importUninstall();
    await uninstall("my-role");

    for (const fixture of fixtures) {
      expect(isSymlink(fixture.roleLink), fixture.target).toBe(false);
      expect(existsSync(fixture.roleLink), fixture.target).toBe(false);
      expect(isSymlink(fixture.otherLink), fixture.target).toBe(true);
      expect(realpathSync(fixture.otherLink), fixture.target).toBe(realpathSync(fixture.otherSkillDir));
      expect(isSymlink(fixture.builtinLink), fixture.target).toBe(true);
      expect(realpathSync(fixture.builtinLink), fixture.target).toBe(
        realpathSync(join(REPO_ROOT, "skills", "rolebox-config")),
      );
      expect(existsSync(join(fixture.userSkillDir, "SKILL.md")), fixture.target).toBe(true);
    }
    expect(existsSync(otherPath)).toBe(true);
  });

  it("removes Codex per-role agents and shared integration only when the last role is removed", async () => {
    const rolePathA = await installRole("role-a", "my-registry", "1.0.0");
    const rolePathB = await installRole("role-b", "my-registry", "1.0.0");
    const { codexPlatformPaths } = await import("../../../src/platform/paths.ts");
    const { syncCodexAgents } = await import("../../../src/platform/adapters/codex/installation/agents.ts");
    const { writeCodexPluginBundle, registerCodexPlugin } = await import(
      "../../../src/platform/adapters/codex/installation/plugin-bundle.ts"
    );
    const codexHome = codexPlatformPaths().configDir;
    syncCodexAgents([roleFixture("role-a"), roleFixture("role-b")], { codexHome });
    const configPath = join(codexHome, "config.toml");
    const originalConfig = '# user codex settings\nmodel = "native-model"\n';
    writeFileSync(configPath, originalConfig, "utf-8");
    const bundle = writeCodexPluginBundle({ codexHome, packageRoot: REPO_ROOT, version: "9.9.9" });
    registerCodexPlugin(configPath, bundle.marketplaceDir);
    const userAgent = join(codexHome, "agents", "user-agent.toml");
    writeFileSync(userAgent, 'name = "user-agent"\n', "utf-8");
    const notesPath = join(codexHome, "notes.txt");
    writeFileSync(notesPath, "keep me\n", "utf-8");
    const agentA = join(codexHome, "agents", "rolebox--role-a.toml");
    const agentB = join(codexHome, "agents", "rolebox--role-b.toml");
    expect(existsSync(agentA)).toBe(true);
    expect(existsSync(agentB)).toBe(true);
    expect(readFileSync(configPath, "utf-8")).toContain(">>> rolebox (managed)");

    const { uninstall } = await importUninstall();
    const first = await captureWarnings(() => uninstall("role-a"));
    expect(first.warnings).toEqual([]);
    expect(existsSync(rolePathA)).toBe(false);
    expect(existsSync(agentA)).toBe(false);
    expect(existsSync(agentB)).toBe(true);
    expect(readCodexManifestNames(codexHome)).toEqual(["rolebox--role-b.toml"]);
    expect(existsSync(bundle.marketplaceDir)).toBe(true);
    expect(readFileSync(configPath, "utf-8")).toContain(">>> rolebox (managed)");
    expect(existsSync(userAgent)).toBe(true);
    expect(existsSync(notesPath)).toBe(true);

    const second = await captureWarnings(() => uninstall("role-b"));
    expect(second.warnings).toEqual([]);
    expect(existsSync(rolePathB)).toBe(false);
    expect(existsSync(agentB)).toBe(false);
    expect(existsSync(join(codexHome, "rolebox-agents.json"))).toBe(false);
    expect(existsSync(bundle.marketplaceDir)).toBe(false);
    expect(readFileSync(configPath, "utf-8")).toBe(originalConfig);
    expect(existsSync(userAgent)).toBe(true);
    expect(existsSync(notesPath)).toBe(true);
  });

  it("preserves a locally edited Codex agent with a warning", async () => {
    const rolePath = await installRole("edited-role", "my-registry", "1.0.0");
    const { codexPlatformPaths } = await import("../../../src/platform/paths.ts");
    const { syncCodexAgents } = await import("../../../src/platform/adapters/codex/installation/agents.ts");
    const { writeCodexPluginBundle, registerCodexPlugin } = await import(
      "../../../src/platform/adapters/codex/installation/plugin-bundle.ts"
    );
    const codexHome = codexPlatformPaths().configDir;
    syncCodexAgents([roleFixture("edited-role")], { codexHome });
    const configPath = join(codexHome, "config.toml");
    writeFileSync(configPath, 'model = "native"\n', "utf-8");
    const bundle = writeCodexPluginBundle({ codexHome, packageRoot: REPO_ROOT, version: "9.9.9" });
    registerCodexPlugin(configPath, bundle.marketplaceDir);
    const agentPath = join(codexHome, "agents", "rolebox--edited-role.toml");
    writeFileSync(agentPath, `${readFileSync(agentPath, "utf-8")}# local edit\n`, "utf-8");

    const { uninstall } = await importUninstall();
    const { warnings } = await captureWarnings(() => uninstall("edited-role"));

    expect(warnings).toContain(
      "Warning: Native Codex agent 'rolebox--edited-role.toml' has local changes; it was preserved.",
    );
    expect(existsSync(rolePath)).toBe(false);
    expect(existsSync(agentPath)).toBe(true);
    expect(readFileSync(agentPath, "utf-8")).toContain("# local edit");
    expect(readCodexManifestNames(codexHome)).toEqual(["rolebox--edited-role.toml"]);
    expect(existsSync(bundle.marketplaceDir)).toBe(false);
  });

  it("keeps a Codex native agent while another source copy of the same role id remains", async () => {
    const rolePathA = await installRole("my-role", "oh-my-role", "1.0.0");
    const rolePathB = await installRole("my-role", "custom", "2.0.0");
    const { codexPlatformPaths } = await import("../../../src/platform/paths.ts");
    const { syncCodexAgents } = await import("../../../src/platform/adapters/codex/installation/agents.ts");
    const { writeCodexPluginBundle, registerCodexPlugin } = await import(
      "../../../src/platform/adapters/codex/installation/plugin-bundle.ts"
    );
    const codexHome = codexPlatformPaths().configDir;
    syncCodexAgents([roleFixture("my-role")], { codexHome });
    const configPath = join(codexHome, "config.toml");
    writeFileSync(configPath, 'model = "native"\n', "utf-8");
    const bundle = writeCodexPluginBundle({ codexHome, packageRoot: REPO_ROOT, version: "9.9.9" });
    registerCodexPlugin(configPath, bundle.marketplaceDir);
    const agentPath = join(codexHome, "agents", "rolebox--my-role.toml");
    const skillsDir = codexPlatformPaths().skillsDir;
    const linkA = addRoleSkillLink(rolePathA, skillsDir, "rolebox--copy-a", "copy-a-skill");
    const linkB = addRoleSkillLink(rolePathB, skillsDir, "rolebox--copy-b", "copy-b-skill");

    const { uninstall } = await importUninstall();
    await uninstall("oh-my-role:my-role");

    expect(existsSync(rolePathA)).toBe(false);
    expect(existsSync(rolePathB)).toBe(true);
    expect(existsSync(agentPath)).toBe(true);
    expect(readCodexManifestNames(codexHome)).toEqual(["rolebox--my-role.toml"]);
    expect(existsSync(bundle.marketplaceDir)).toBe(true);
    expect(readFileSync(configPath, "utf-8")).toContain(">>> rolebox (managed)");
    expect(isSymlink(linkA)).toBe(false);
    expect(isSymlink(linkB)).toBe(true);

    await uninstall("custom:my-role");
    expect(existsSync(agentPath)).toBe(false);
    expect(existsSync(join(codexHome, "rolebox-agents.json"))).toBe(false);
    expect(existsSync(bundle.marketplaceDir)).toBe(false);
    expect(readFileSync(configPath, "utf-8")).toBe('model = "native"\n');
    expect(isSymlink(linkB)).toBe(false);
  });

  it("warns without aborting when the Codex managed config block is malformed", async () => {
    const rolePath = await installRole("broken-config", "my-registry", "1.0.0");
    const { codexPlatformPaths } = await import("../../../src/platform/paths.ts");
    const { syncCodexAgents } = await import("../../../src/platform/adapters/codex/installation/agents.ts");
    const { writeCodexPluginBundle } = await import(
      "../../../src/platform/adapters/codex/installation/plugin-bundle.ts"
    );
    const codexHome = codexPlatformPaths().configDir;
    syncCodexAgents([roleFixture("broken-config")], { codexHome });
    const configPath = join(codexHome, "config.toml");
    const malformed =
      "# >>> rolebox (managed) — do not edit; `rolebox sync codex` rewrites this block >>>\n[marketplaces.rolebox]\n";
    writeFileSync(configPath, malformed, "utf-8");
    const bundle = writeCodexPluginBundle({ codexHome, packageRoot: REPO_ROOT, version: "9.9.9" });

    const { uninstall } = await importUninstall();
    const { warnings } = await captureWarnings(() => uninstall("broken-config"));

    expect(warnings.some((line) => line.includes("Warning: Failed to unregister the Codex plugin"))).toBe(true);
    expect(existsSync(rolePath)).toBe(false);
    expect(existsSync(join(codexHome, "agents", "rolebox--broken-config.toml"))).toBe(false);
    expect(existsSync(bundle.marketplaceDir)).toBe(false);
    expect(readFileSync(configPath, "utf-8")).toBe(malformed);
  });

  it("removes Antigravity per-role agents and the plugin bundle only when the last role is removed", async () => {
    const rolePathA = await installRole("role-a", "my-registry", "1.0.0");
    const rolePathB = await installRole("role-b", "my-registry", "1.0.0");
    const { antigravityPlatformPaths } = await import("../../../src/platform/paths.ts");
    const { writeAntigravityPluginBundle } = await import(
      "../../../src/platform/adapters/antigravity/installation/plugin-bundle.ts"
    );
    const { syncAntigravityAgents } = await import(
      "../../../src/platform/adapters/antigravity/installation/agents.ts"
    );
    const configDir = antigravityPlatformPaths().configDir;
    mkdirSync(join(configDir, "skills"), { recursive: true });
    const bundle = writeAntigravityPluginBundle({ configDir, packageRoot: REPO_ROOT, version: "9.9.9" });
    syncAntigravityAgents([roleFixture("role-a"), roleFixture("role-b")], { configDir });
    const configJson = join(configDir, "config.json");
    const originalConfigJson = JSON.stringify(
      { plugins: { rolebox: { enabled: true } }, theme: "dark" },
      null,
      2,
    ) + "\n";
    writeFileSync(configJson, originalConfigJson, "utf-8");
    const otherPlugin = join(configDir, "plugins", "other", "plugin.json");
    mkdirSync(join(configDir, "plugins", "other"), { recursive: true });
    writeFileSync(otherPlugin, '{"name":"other"}\n', "utf-8");
    const notesPath = join(configDir, "notes.txt");
    writeFileSync(notesPath, "keep\n", "utf-8");
    const agentA = join(bundle.agentsDir, "rolebox--role-a.md");
    const agentB = join(bundle.agentsDir, "rolebox--role-b.md");

    const { uninstall } = await importUninstall();
    const first = await captureWarnings(() => uninstall("role-a"));
    expect(first.warnings).toEqual([]);
    expect(existsSync(rolePathA)).toBe(false);
    expect(existsSync(agentA)).toBe(false);
    expect(existsSync(agentB)).toBe(true);
    expect(readAntigravityManifestNames(configDir)).toEqual(["rolebox--role-b.md"]);
    expect(existsSync(bundle.manifestPath)).toBe(true);
    expect(readFileSync(configJson, "utf-8")).toBe(originalConfigJson);
    expect(existsSync(otherPlugin)).toBe(true);
    expect(existsSync(notesPath)).toBe(true);

    const second = await captureWarnings(() => uninstall("role-b"));
    expect(second.warnings).toEqual([]);
    expect(existsSync(rolePathB)).toBe(false);
    expect(existsSync(agentB)).toBe(false);
    expect(existsSync(bundle.pluginDir)).toBe(false);
    expect(readFileSync(configJson, "utf-8")).toBe(originalConfigJson);
    expect(existsSync(otherPlugin)).toBe(true);
    expect(existsSync(notesPath)).toBe(true);
  });

  it("preserves a locally edited Antigravity agent and its plugin bundle with a warning", async () => {
    const rolePath = await installRole("edited-role", "my-registry", "1.0.0");
    const { antigravityPlatformPaths } = await import("../../../src/platform/paths.ts");
    const { writeAntigravityPluginBundle } = await import(
      "../../../src/platform/adapters/antigravity/installation/plugin-bundle.ts"
    );
    const { syncAntigravityAgents } = await import(
      "../../../src/platform/adapters/antigravity/installation/agents.ts"
    );
    const paths = antigravityPlatformPaths();
    mkdirSync(paths.skillsDir, { recursive: true });
    const bundle = writeAntigravityPluginBundle({
      configDir: paths.configDir,
      packageRoot: REPO_ROOT,
      version: "9.9.9",
    });
    syncAntigravityAgents([roleFixture("edited-role")], { configDir: paths.configDir });
    const configJson = join(paths.configDir, "config.json");
    writeFileSync(configJson, '{"theme":"dark"}\n', "utf-8");
    const agentPath = join(bundle.agentsDir, "rolebox--edited-role.md");
    writeFileSync(agentPath, `${readFileSync(agentPath, "utf-8")}\nLocal edit\n`, "utf-8");
    const skillLink = addRoleSkillLink(rolePath, paths.skillsDir, "rolebox--edited", "edited-skill");

    const { uninstall } = await importUninstall();
    const { warnings } = await captureWarnings(() => uninstall("edited-role"));

    expect(warnings).toContain(
      "Warning: Native Antigravity agent 'rolebox--edited-role.md' has local changes; it was preserved.",
    );
    expect(existsSync(rolePath)).toBe(false);
    expect(existsSync(agentPath)).toBe(true);
    expect(readFileSync(agentPath, "utf-8")).toContain("Local edit");
    expect(readAntigravityManifestNames(paths.configDir)).toEqual(["rolebox--edited-role.md"]);
    expect(existsSync(bundle.manifestPath)).toBe(true);
    expect(readFileSync(configJson, "utf-8")).toBe('{"theme":"dark"}\n');
    expect(isSymlink(skillLink)).toBe(false);
  });

  it("keeps an Antigravity native agent while another source copy of the same role id remains", async () => {
    const rolePathA = await installRole("my-role", "oh-my-role", "1.0.0");
    const rolePathB = await installRole("my-role", "custom", "2.0.0");
    const { antigravityPlatformPaths } = await import("../../../src/platform/paths.ts");
    const { writeAntigravityPluginBundle } = await import(
      "../../../src/platform/adapters/antigravity/installation/plugin-bundle.ts"
    );
    const { syncAntigravityAgents } = await import(
      "../../../src/platform/adapters/antigravity/installation/agents.ts"
    );
    const paths = antigravityPlatformPaths();
    mkdirSync(paths.skillsDir, { recursive: true });
    const bundle = writeAntigravityPluginBundle({
      configDir: paths.configDir,
      packageRoot: REPO_ROOT,
      version: "9.9.9",
    });
    syncAntigravityAgents([roleFixture("my-role")], { configDir: paths.configDir });
    const agentPath = join(bundle.agentsDir, "rolebox--my-role.md");
    const linkA = addRoleSkillLink(rolePathA, paths.skillsDir, "rolebox--copy-a", "copy-a-skill");
    const linkB = addRoleSkillLink(rolePathB, paths.skillsDir, "rolebox--copy-b", "copy-b-skill");

    const { uninstall } = await importUninstall();
    await uninstall("oh-my-role:my-role");

    expect(existsSync(rolePathA)).toBe(false);
    expect(existsSync(rolePathB)).toBe(true);
    expect(existsSync(agentPath)).toBe(true);
    expect(readAntigravityManifestNames(paths.configDir)).toEqual(["rolebox--my-role.md"]);
    expect(existsSync(bundle.manifestPath)).toBe(true);
    expect(isSymlink(linkA)).toBe(false);
    expect(isSymlink(linkB)).toBe(true);

    await uninstall("custom:my-role");
    expect(existsSync(agentPath)).toBe(false);
    expect(existsSync(bundle.pluginDir)).toBe(false);
    expect(isSymlink(linkB)).toBe(false);
  });

  it("removes the Pi extension in settings.json only when the last role is removed", async () => {
    const rolePathA = await installRole("role-a", "my-registry", "1.0.0");
    const rolePathB = await installRole("role-b", "my-registry", "1.0.0");
    const { piPlatformPaths } = await import("../../../src/platform/paths.ts");
    const { piExtensionEntryPath } = await import("../../../src/platform/adapters/pi/installation/sync.ts");
    const { piSettingsPath } = await import(
      "../../../src/platform/adapters/pi/installation/settings.ts"
    );
    const paths = piPlatformPaths();
    mkdirSync(paths.configDir, { recursive: true });
    const entryPath = piExtensionEntryPath(REPO_ROOT);
    const settingsPath = piSettingsPath(paths.configDir);
    const initialSettings = {
      theme: "dark",
      packages: ["npm:rolebox", "npm:other-package"],
      extensions: ["/opt/user-extension.js", entryPath],
      nested: { keep: true },
    };
    writeFileSync(settingsPath, `${JSON.stringify(initialSettings, null, 2)}\n`, "utf-8");
    if (process.platform !== "win32") chmodSync(settingsPath, 0o640);
    const linkA = addRoleSkillLink(rolePathA, paths.skillsDir, "rolebox--role-a-skill", "role-a-skill");
    const linkB = addRoleSkillLink(rolePathB, paths.skillsDir, "rolebox--role-b-skill", "role-b-skill");
    const shared = addSharedSkillFixtures(paths.skillsDir);

    const { uninstall } = await importUninstall();
    const first = await captureWarnings(() => uninstall("role-a"));
    expect(first.warnings).toEqual([]);
    expect(existsSync(rolePathA)).toBe(false);
    expect(isSymlink(linkA)).toBe(false);
    expect(isSymlink(linkB)).toBe(true);
    const afterFirst = JSON.parse(readFileSync(settingsPath, "utf-8")) as Record<string, unknown>;
    expect(afterFirst).toEqual(initialSettings);

    const second = await captureWarnings(() => uninstall("role-b"));
    expect(second.warnings).toEqual([]);
    expect(existsSync(rolePathB)).toBe(false);
    expect(isSymlink(linkB)).toBe(false);
    const afterSecond = JSON.parse(readFileSync(settingsPath, "utf-8")) as Record<string, unknown>;
    expect(afterSecond).toEqual({ ...initialSettings, extensions: ["/opt/user-extension.js"] });
    if (process.platform !== "win32") {
      expect(statSync(settingsPath).mode & 0o777).toBe(0o640);
    }
    expect(isSymlink(shared.builtinLink)).toBe(true);
    expect(existsSync(join(shared.userSkillDir, "SKILL.md"))).toBe(true);
  });

  it("warns without aborting when Pi settings.json is invalid JSON", async () => {
    const rolePath = await installRole("invalid-pi", "my-registry", "1.0.0");
    const { piPlatformPaths } = await import("../../../src/platform/paths.ts");
    const { piSettingsPath } = await import("../../../src/platform/adapters/pi/installation/settings.ts");
    const paths = piPlatformPaths();
    mkdirSync(paths.configDir, { recursive: true });
    const settingsPath = piSettingsPath(paths.configDir);
    writeFileSync(settingsPath, "{ not json", "utf-8");
    const roleLink = addRoleSkillLink(rolePath, paths.skillsDir, "rolebox--invalid-pi", "invalid-pi-skill");
    const shared = addSharedSkillFixtures(paths.skillsDir);

    const { uninstall } = await importUninstall();
    const { warnings } = await captureWarnings(() => uninstall("invalid-pi"));

    expect(warnings.some((line) => line.includes("Warning: Left Pi settings unchanged because"))).toBe(true);
    expect(warnings.some((line) => line.includes("is not valid JSON."))).toBe(true);
    expect(readFileSync(settingsPath, "utf-8")).toBe("{ not json");
    expect(existsSync(rolePath)).toBe(false);
    expect(isSymlink(roleLink)).toBe(false);
    expect(isSymlink(shared.builtinLink)).toBe(true);
    expect(existsSync(join(shared.userSkillDir, "SKILL.md"))).toBe(true);
  });

  it("is idempotent when host artifacts are already absent", async () => {
    const { getTargetSkillsDir } = await import("../../../src/cli/paths.ts");
    const sharedFixtures = (["opencode", "pi", "dsh", "codex", "antigravity"] as const).map((target) => ({
      target,
      ...addSharedSkillFixtures(getTargetSkillsDir(target)),
    }));
    const { uninstall } = await importUninstall();

    for (let run = 0; run < 2; run++) {
      const rolePath = await installRole("clean-role", "my-registry", "1.0.0");
      const { warnings } = await captureWarnings(() => uninstall("clean-role"));
      expect(warnings, `run ${run + 1}`).toEqual([]);
      expect(existsSync(rolePath)).toBe(false);
      const { findInLock } = await import("../../../src/cli/config.ts");
      expect(findInLock("clean-role")).toBeUndefined();
    }

    for (const fixture of sharedFixtures) {
      expect(isSymlink(fixture.builtinLink), fixture.target).toBe(true);
      expect(existsSync(join(fixture.userSkillDir, "SKILL.md")), fixture.target).toBe(true);
    }
  });
});
