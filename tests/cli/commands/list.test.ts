import { beforeEach as resetBeforeEach } from "vitest";
import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from "vitest";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir, homedir } from "node:os";
import { dump } from "js-yaml";
import type { LockEntry } from "../../../src/cli/types.ts";

const listConfigDir = mkdtempSync(join(tmpdir(), "rolebox-list-config-"));
const listDataDir = mkdtempSync(join(tmpdir(), "rolebox-list-data-"));
process.env.XDG_CONFIG_HOME = listConfigDir;
process.env.XDG_DATA_HOME = listDataDir;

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
  rmSync(listConfigDir, { recursive: true, force: true });
  rmSync(listDataDir, { recursive: true, force: true });
});

let tmpDir: string;

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), "rolebox-list-test-"));
  process.env.XDG_CONFIG_HOME = tmpDir;
});

afterEach(() => {
  delete process.env.XDG_CONFIG_HOME;
  rmSync(tmpDir, { recursive: true, force: true });
});

function configDir(): string {
  return join(tmpDir, "rolebox");
}

function lockPath(): string {
  return join(configDir(), "rolebox.lock");
}

async function createLockFile(entries: LockEntry[]): Promise<void> {
  mkdirSync(configDir(), { recursive: true });
  await writeFile(
    lockPath(),
    dump({ version: 1, roles: entries }),
    "utf-8",
  );
}

async function importList() {
  return await import("../../../src/cli/commands/list.ts");
}

function captureLogs(fn: () => void): { logs: string[]; run: () => void } {
  const logs: string[] = [];
  const origLog = console.log;
  console.log = (...args: any[]) => {
    logs.push(args.join(" "));
    origLog.apply(console, args as any);
  };
  return {
    logs,
    run: () => {
      try {
        fn();
      } finally {
        console.log = origLog;
      }
    },
  };
}

describe("list", () => {
  it("shows 'No roles installed' when lock file does not exist", async () => {
    const { list } = await importList();
    const { logs, run } = captureLogs(() => list(false));
    run();
    expect(logs.some((c) => c.includes("No roles installed"))).toBe(true);
  });

  it("shows 'No roles installed' when lock file has empty roles array", async () => {
    await createLockFile([]);

    const { list } = await importList();
    const { logs, run } = captureLogs(() => list(false));
    run();
    expect(logs.some((c) => c.includes("No roles installed"))).toBe(true);
  });

  it("lists installed roles from lock file", async () => {
    await createLockFile([
      {
        role: "software-architect",
        registry: "oh-my-role",
        version: "1.0.0",
        installedAt: "2024-01-01T00:00:00Z",
        integrity: "sha256-abc",
      },
    ]);

    const { list } = await importList();
    const { logs, run } = captureLogs(() => list(false));
    run();

    expect(logs[0]).toBe("Installed roles:");
    expect(logs[1]).toContain("software-architect");
    expect(logs[1]).toContain("1.0.0");
    expect(logs[1]).toContain("oh-my-role");
  });

  it("outputs valid JSON with --json flag", async () => {
    await createLockFile([
      {
        role: "code-reviewer",
        registry: "oh-my-role",
        version: "2.0.0",
        installedAt: "2024-06-01T00:00:00Z",
        integrity: "sha256-xyz",
      },
    ]);

    const { list } = await importList();
    const { logs, run } = captureLogs(() => list(true));
    run();

    const parsed = JSON.parse(logs[0]);
    expect(parsed).toBeInstanceOf(Array);
    expect(parsed).toHaveLength(1);
    expect(parsed[0].role).toBe("code-reviewer");
    expect(parsed[0].version).toBe("2.0.0");
    expect(parsed[0].registry).toBe("oh-my-role");
    expect(parsed[0].installedAt).toBe("2024-06-01T00:00:00Z");
    expect(parsed[0].integrity).toBe("sha256-xyz");
  });

  it("outputs empty JSON array with --json when no roles", async () => {
    await createLockFile([]);

    const { list } = await importList();
    const { logs, run } = captureLogs(() => list(true));
    run();

    const parsed = JSON.parse(logs[0]);
    expect(parsed).toEqual([]);
  });

  it("handles multiple roles with different registries", async () => {
    await createLockFile([
      {
        role: "architect",
        registry: "oh-my-role",
        version: "1.0.0",
        installedAt: "2024-01-01T00:00:00Z",
        integrity: "sha256-a",
      },
      {
        role: "code-reviewer",
        registry: "custom-registry",
        version: "2.0.0",
        installedAt: "2024-06-01T00:00:00Z",
        integrity: "sha256-b",
      },
    ]);

    const { list } = await importList();
    const { logs, run } = captureLogs(() => list(false));
    run();

    expect(logs[0]).toBe("Installed roles:");
    expect(logs[1]).toContain("architect");
    expect(logs[1]).toContain("oh-my-role");
    expect(logs[1]).toContain("1.0.0");
    expect(logs[2]).toContain("code-reviewer");
    expect(logs[2]).toContain("custom-registry");
    expect(logs[2]).toContain("2.0.0");
  });

  it("does not print table header when --json is used", async () => {
    await createLockFile([
      {
        role: "test-role",
        registry: "oh-my-role",
        version: "1.0.0",
        installedAt: "2024-01-01T00:00:00Z",
        integrity: "sha256-a",
      },
    ]);

    const { list } = await importList();
    const { logs, run } = captureLogs(() => list(true));
    run();

    expect(logs.some((c) => c.includes("Installed roles:"))).toBe(false);
  });
});

describe("list local roles", () => {
  it("lists registered local roles with source info in human and JSON output", async () => {
    const localPath = join(tmpDir, "authored", "local-role");
    mkdirSync(localPath, { recursive: true });
    writeFileSync(join(localPath, "role.yaml"), "name: Local Role\n", "utf-8");
    const localNoDate = join(tmpDir, "authored", "local-no-date");
    await createLockFile([
      {
        role: "software-architect",
        registry: "oh-my-role",
        version: "1.0.0",
        installedAt: "2024-01-01T00:00:00Z",
        integrity: "sha256-abc",
      },
      {
        role: "local-role",
        source: "local",
        sourcePath: localPath,
        installedAt: "2025-02-02T00:00:00Z",
      },
      {
        role: "local-no-date",
        source: "local",
        sourcePath: localNoDate,
      },
    ]);

    const { list } = await importList();
    const jsonCapture = captureLogs(() => list(true));
    jsonCapture.run();
    expect(JSON.parse(jsonCapture.logs[0]!)).toEqual([
      {
        role: "software-architect",
        source: "registry",
        managed: true,
        registry: "oh-my-role",
        version: "1.0.0",
        installedAt: "2024-01-01T00:00:00Z",
        integrity: "sha256-abc",
      },
      {
        role: "local-role",
        source: "local",
        managed: true,
        sourcePath: localPath,
        installedAt: "2025-02-02T00:00:00Z",
      },
      {
        role: "local-no-date",
        source: "local",
        managed: true,
        sourcePath: localNoDate,
      },
    ]);

    const humanCapture = captureLogs(() => list(false));
    humanCapture.run();
    expect(humanCapture.logs[0]).toBe("Installed roles:");
    const localLine = humanCapture.logs.find((line) => line.includes("local-role"))!;
    expect(localLine).toContain("(local)");
    expect(localLine).toContain(localPath);
    const registryLine = humanCapture.logs.find((line) => line.includes("software-architect"))!;
    expect(registryLine).toContain("1.0.0");
    expect(registryLine).toContain("(oh-my-role)");
  });

  it("shows unmanaged harness roles read-only in human and JSON output", async () => {
    const roleDir = join(tmpDir, "opencode", "rolebox", "unmanaged-role");
    mkdirSync(roleDir, { recursive: true });
    writeFileSync(join(roleDir, "role.yaml"), "name: Unmanaged\n", "utf-8");
    writeFileSync(join(roleDir, "NOTES.md"), "keep\n", "utf-8");
    expect(existsSync(lockPath())).toBe(false);

    const { list } = await importList();
    const humanCapture = captureLogs(() => list(false));
    humanCapture.run();
    const line = humanCapture.logs.find((entry) => entry.includes("unmanaged-role"))!;
    expect(line).toContain("(opencode, unmanaged)");
    expect(line).toContain(roleDir);
    expect(existsSync(lockPath())).toBe(false);

    const jsonCapture = captureLogs(() => list(true));
    jsonCapture.run();
    expect(JSON.parse(jsonCapture.logs[0]!)).toEqual([{
      role: "unmanaged-role",
      source: "local",
      managed: false,
      sourcePath: roleDir,
      location: "opencode",
    }]);
    expect(readFileSync(join(roleDir, "NOTES.md"), "utf-8")).toBe("keep\n");
    expect(readFileSync(join(roleDir, "role.yaml"), "utf-8")).toBe("name: Unmanaged\n");
    expect(existsSync(lockPath())).toBe(false);
  });

  it("excludes sync --relink backup directories from unmanaged discovery while keeping other roles", async () => {
    const stamp = "2026-12-21T12-34-56-789Z";
    const harnessRolebox = join(tmpDir, "opencode", "rolebox");
    mkdirSync(harnessRolebox, { recursive: true });
    for (const name of [`alpha.backup-${stamp}`, `alpha.backup-${stamp}-1`, "alpha", "beta.backup-notes"]) {
      const dir = join(harnessRolebox, name);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "role.yaml"), `name: ${name}\n`, "utf-8");
    }
    const savedCwd = process.cwd();
    const workspace = join(tmpDir, "workspace");
    const workspaceRolebox = join(workspace, "rolebox");
    mkdirSync(join(workspaceRolebox, `gamma.backup-${stamp}`), { recursive: true });
    writeFileSync(
      join(workspaceRolebox, `gamma.backup-${stamp}`, "role.yaml"),
      "name: backup\n",
      "utf-8",
    );
    const gammaDir = join(workspaceRolebox, "gamma");
    mkdirSync(gammaDir, { recursive: true });
    writeFileSync(join(gammaDir, "role.yaml"), "name: gamma\n", "utf-8");
    process.chdir(workspace);
    try {
      const { list } = await importList();
      const capture = captureLogs(() => list(true));
      capture.run();
      expect(JSON.parse(capture.logs[0]!)).toEqual([
        {
          role: "alpha",
          source: "local",
          managed: false,
          sourcePath: join(harnessRolebox, "alpha"),
          location: "opencode",
        },
        {
          role: "beta.backup-notes",
          source: "local",
          managed: false,
          sourcePath: join(harnessRolebox, "beta.backup-notes"),
          location: "opencode",
        },
        {
          role: "gamma",
          source: "local",
          managed: false,
          sourcePath: gammaDir,
          location: "workspace",
        },
      ]);
      expect(existsSync(lockPath())).toBe(false);
    } finally {
      process.chdir(savedCwd);
    }
  });

  it("shows unmanaged workspace roles with location workspace without registering them", async () => {
    const savedCwd = process.cwd();
    const workspace = join(tmpDir, "workspace");
    const roleDir = join(workspace, "rolebox", "workspace-role");
    mkdirSync(roleDir, { recursive: true });
    writeFileSync(join(roleDir, "role.yaml"), "name: Workspace Role\n", "utf-8");
    process.chdir(workspace);
    try {
      const { list } = await importList();
      const capture = captureLogs(() => list(true));
      capture.run();
      expect(JSON.parse(capture.logs[0]!)).toEqual([{
        role: "workspace-role",
        source: "local",
        managed: false,
        sourcePath: roleDir,
        location: "workspace",
      }]);
      expect(existsSync(lockPath())).toBe(false);
    } finally {
      process.chdir(savedCwd);
    }
  });

  it("does not list a registered local role twice when its directory sits in a harness target", async () => {
    const roleDir = join(tmpDir, "opencode", "rolebox", "managed-role");
    mkdirSync(roleDir, { recursive: true });
    writeFileSync(join(roleDir, "role.yaml"), "name: Managed\n", "utf-8");
    await createLockFile([{
      role: "managed-role",
      source: "local",
      sourcePath: roleDir,
      installedAt: "2025-01-01T00:00:00Z",
    }]);

    const { list } = await importList();
    const capture = captureLogs(() => list(true));
    capture.run();
    expect(JSON.parse(capture.logs[0]!)).toEqual([{
      role: "managed-role",
      source: "local",
      managed: true,
      sourcePath: roleDir,
      installedAt: "2025-01-01T00:00:00Z",
    }]);
  });
});

resetBeforeEach(() => vi.resetModules());


describe("list display safety (H4)", () => {
  it("escapes control characters from lock fields in human output", async () => {
    await createLockFile([{
      role: "evil\u001b[31mrole",
      registry: "reg\u0007istry",
      version: "1.0\nrm -rf",
      installedAt: "2024-01-01T00:00:00Z",
      integrity: "sha256-a",
    }]);
    const { list } = await importList();
    const { logs, run } = captureLogs(() => list(false));
    run();
    const output = logs.join("\n");
    expect(output).not.toContain("\u001b");
    expect(output).not.toContain("\u0007");
    expect(output).not.toContain("\nrm -rf");
    expect(output).toContain("evil\\x1B[31mrole");
    expect(output).toContain("reg\\x07istry");
    expect(output).toContain("1.0\\x0Arm -rf");
  });

  it("keeps JSON field values machine-parseable and unmodified", async () => {
    await createLockFile([{
      role: "evil\u001b[31mrole",
      registry: "reg\u0007istry",
      version: "1.0\nrm -rf",
      installedAt: "2024-01-01T00:00:00Z",
      integrity: "sha256-a",
    }]);
    const { list } = await importList();
    const { logs, run } = captureLogs(() => list(true));
    run();
    const parsed = JSON.parse(logs[0]!);
    expect(parsed[0].role).toBe("evil\u001b[31mrole");
    expect(parsed[0].version).toBe("1.0\nrm -rf");
    expect(parsed[0].registry).toBe("reg\u0007istry");
  });
});
