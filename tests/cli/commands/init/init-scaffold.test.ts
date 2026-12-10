import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as realFs from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const faults = {
  writeFile: null as null | ((path: string) => Error | undefined),
  rename: null as null | ((oldPath: string, newPath: string) => Error | undefined),
};

const realWriteFileSync = realFs.writeFileSync;
const realRenameSync = realFs.renameSync;

vi.doMock("node:fs", () => ({
  ...realFs,
  writeFileSync: (path: string, ...rest: unknown[]) => {
    const fault = faults.writeFile?.(String(path));
    if (fault) throw fault;
    return (realWriteFileSync as (...args: unknown[]) => unknown)(path, ...rest);
  },
  renameSync: (oldPath: string, newPath: string) => {
    const fault = faults.rename?.(oldPath, newPath);
    if (fault) throw fault;
    realRenameSync(oldPath, newPath);
  },
}));

const { scaffoldRole } = await import("../../../../src/cli/commands/init/init-scaffold.ts");
const { load } = await import("js-yaml");

let root: string;

beforeEach(() => {
  root = realFs.mkdtempSync(join(tmpdir(), "rolebox-scaffold-tx-"));
  faults.writeFile = null;
  faults.rename = null;
});

afterEach(() => {
  faults.writeFile = null;
  faults.rename = null;
  try {
    realFs.chmodSync(root, 0o700);
  } catch {
    // best effort
  }
  realFs.rmSync(root, { recursive: true, force: true });
});

const config = {
  name: "Transactional Role",
  roleId: "transactional-role",
  description: "Rollback checks",
  subagentNames: ["Researcher", "Reviewer"],
};

function entries(dir: string): string[] {
  return realFs.existsSync(dir) ? realFs.readdirSync(dir).sort() : [];
}

describe("scaffoldRole transactional writes", () => {
  it("leaves no target or temp tree when a staging write fails", async () => {
    const target = join(root, "deep", "role");
    faults.writeFile = (path) => {
      if (path.includes(".rolebox-init-") && path.endsWith("PROMPT.md")) {
        return new Error("injected staging write failure");
      }
      return undefined;
    };

    await expect(scaffoldRole(target, config, "subagents")).rejects.toThrow(
      /Cannot scaffold role.*injected staging write failure/,
    );
    expect(realFs.existsSync(target)).toBe(false);
    // The parent directory created for this attempt is cleaned up as well.
    expect(realFs.existsSync(join(root, "deep"))).toBe(false);
    expect(entries(root)).toEqual([]);
  });

  it("rolls back overwritten files and preserves unrelated files on commit failure", async () => {
    const target = join(root, "existing");
    realFs.mkdirSync(target);
    realFs.writeFileSync(join(target, "role.yaml"), "name: old-role\nold: true\n");
    realFs.writeFileSync(join(target, "PROMPT.md"), "old prompt\n");
    realFs.writeFileSync(join(target, "LOCAL.md"), "keep me\n");

    faults.rename = (oldPath, newPath) => {
      if (
        newPath === join(target, "PROMPT.md") &&
        oldPath.includes(".rolebox-init-") &&
        !oldPath.includes(".rolebox-init-backup-")
      ) {
        return new Error("injected commit failure");
      }
      return undefined;
    };

    await expect(scaffoldRole(target, config, "subagents")).rejects.toThrow(
      /Cannot write 'PROMPT\.md'.*injected commit failure/,
    );

    expect(realFs.readFileSync(join(target, "role.yaml"), "utf-8")).toBe(
      "name: old-role\nold: true\n",
    );
    expect(realFs.readFileSync(join(target, "PROMPT.md"), "utf-8")).toBe("old prompt\n");
    expect(realFs.readFileSync(join(target, "LOCAL.md"), "utf-8")).toBe("keep me\n");
    // No half-set: no template-only directories or subagent files appear.
    expect(entries(target)).toEqual(["LOCAL.md", "PROMPT.md", "role.yaml"]);
    expect(entries(root).filter((name) => name.startsWith(".rolebox-init-"))).toEqual([]);
  });

  it("performs a preflight collision check before modifying any file", async () => {
    const target = join(root, "collision");
    realFs.mkdirSync(target);
    realFs.writeFileSync(join(target, "role.yaml"), "name: old-role\n");
    realFs.mkdirSync(join(target, "PROMPT.md"));

    await expect(scaffoldRole(target, config, "standard")).rejects.toThrow(
      /a directory exists at the destination/,
    );
    expect(realFs.readFileSync(join(target, "role.yaml"), "utf-8")).toBe("name: old-role\n");
    expect(realFs.statSync(join(target, "PROMPT.md")).isDirectory()).toBe(true);
    expect(entries(target)).toEqual(["PROMPT.md", "role.yaml"]);
    expect(entries(root).filter((name) => name.startsWith(".rolebox-init-"))).toEqual([]);
  });

  it("rejects an existing target whose nested path component is a file", async () => {
    const target = join(root, "nested-collision");
    realFs.mkdirSync(target);
    realFs.writeFileSync(join(target, "skills"), "not a directory\n");

    await expect(scaffoldRole(target, config, "standard")).rejects.toThrow(
      /is not a directory/,
    );
    expect(realFs.readFileSync(join(target, "skills"), "utf-8")).toBe("not a directory\n");
    expect(entries(target)).toEqual(["skills"]);
  });

  it("writes a complete role into a fresh target with a single publish", async () => {
    const target = join(root, "fresh");
    await scaffoldRole(target, config, "subagents");
    const doc = load(realFs.readFileSync(join(target, "role.yaml"), "utf-8")) as Record<string, unknown>;
    expect(doc.name).toBe("Transactional Role");
    expect(realFs.existsSync(join(target, "subagents/researcher/role.yaml"))).toBe(true);
    expect(entries(root).filter((name) => name.startsWith(".rolebox-init-"))).toEqual([]);
  });

  it("overwrites existing template files while keeping unrelated ones and modes", async () => {
    const target = join(root, "overwrite");
    realFs.mkdirSync(target);
    const rolePath = join(target, "role.yaml");
    realFs.writeFileSync(rolePath, "name: old-role\n");
    if (process.platform !== "win32") realFs.chmodSync(rolePath, 0o600);
    realFs.writeFileSync(join(target, "NOTES.md"), "mine\n");

    await scaffoldRole(target, config, "standard");
    const updated = load(realFs.readFileSync(rolePath, "utf-8")) as Record<string, unknown>;
    expect(updated.name).toBe("Transactional Role");
    expect(realFs.readFileSync(join(target, "NOTES.md"), "utf-8")).toBe("mine\n");
    if (process.platform !== "win32") {
      expect(realFs.statSync(rolePath).mode & 0o777).toBe(0o600);
    }
    expect(entries(root).filter((name) => name.startsWith(".rolebox-init-"))).toEqual([]);
  });

  it("refuses an invalid subagent name before touching an existing target", async () => {
    const target = join(root, "invalid-name");
    realFs.mkdirSync(target);
    realFs.writeFileSync(join(target, "role.yaml"), "name: old\n");
    await expect(
      scaffoldRole(target, { ...config, subagentNames: ["../escape"] }, "subagents"),
    ).rejects.toThrow(/Invalid subagent name/);
    expect(realFs.readFileSync(join(target, "role.yaml"), "utf-8")).toBe("name: old\n");
    expect(entries(target)).toEqual(["role.yaml"]);
    expect(entries(root).filter((name) => name.startsWith(".rolebox-init-"))).toEqual([]);
  });

  it("removes its staging tree when the target-appeared race is detected", async () => {
    const target = join(root, "race");
    faults.rename = (oldPath, newPath) => {
      if (newPath === target && oldPath.includes(".rolebox-init-")) {
        realFs.mkdirSync(target);
        return Object.assign(new Error("EEXIST: target appeared"), { code: "EEXIST" });
      }
      return undefined;
    };
    await expect(scaffoldRole(target, config, "minimal")).rejects.toThrow(/appeared|EEXIST/);
    expect(entries(root).filter((name) => name.startsWith(".rolebox-init-"))).toEqual([]);
    expect(entries(target)).toEqual([]);
  });
});
