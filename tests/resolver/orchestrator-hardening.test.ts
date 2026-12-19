import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { resolveAllRoles, type ResolveContext } from "../../src/resolver/orchestrator.js";
import type { RoleConfig, ResolvedFunction, SubAgentConfig } from "../../src/types.js";
import { createDirSymlink } from "../helpers/symlink.ts";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function setup(): { root: string; roleboxDir: string; ctx: ResolveContext } {
  const root = mkdtempSync(join(tmpdir(), "rolebox-orch-hardening-"));
  roots.push(root);
  const roleboxDir = join(root, "rolebox");
  mkdirSync(roleboxDir, { recursive: true });
  const ctx: ResolveContext = {
    roleboxDir,
    globalSkillsDir: join(root, "global-skills"),
    configDir: root,
    builtinDir: join(root, "builtin"),
    roleFunctionsMap: new Map<string, ResolvedFunction[]>(),
  };
  return { root, roleboxDir, ctx };
}

function writeRoleFile(roleboxDir: string, roleId: string, content: Record<string, unknown>): void {
  const roleDir = join(roleboxDir, roleId);
  mkdirSync(roleDir, { recursive: true });
  writeFileSync(join(roleDir, "role.yaml"), JSON.stringify(content), "utf-8");
}

function writeReference(roleDir: string, relativePath: string, body = "# Reference"): void {
  const filePath = join(roleDir, relativePath);
  mkdirSync(join(filePath, ".."), { recursive: true });
  writeFileSync(filePath, body, "utf-8");
}

function role(name: string, extra: Partial<RoleConfig> = {}): RoleConfig {
  return { name, description: `${name} description`, prompt: `${name} prompt`, ...extra };
}

describe("resolveAllRoles isolation and prompt error handling", () => {
  it("does not pollute roleFunctionsMap or reject all roles when one prompt build fails", async () => {
    const { root, roleboxDir, ctx } = setup();
    const good = role("Good");
    const badChild = {
      name: "Helper",
      prompt: "helper prompt",
      get description(): string {
        throw new Error("description boom");
      },
    } as unknown as SubAgentConfig;
    const bad = role("Bad", { subagents: [badChild] });
    writeReference(join(roleboxDir, "bad"), "references/guide.md");
    writeReference(join(roleboxDir, "good"), "references/guide.md");
    const roles = new Map<string, RoleConfig>([
      ["bad", bad],
      ["good", good],
    ]);
    const resolved = await resolveAllRoles(roles, ctx);
    expect(resolved.map(r => r.id)).toEqual(["good"]);
    expect(ctx.roleFunctionsMap.has("bad")).toBe(false);
    expect(ctx.roleFunctionsMap.has("bad--helper")).toBe(false);
    expect(ctx.roleFunctionsMap.has("good")).toBe(true);
    expect(root).toBeTruthy();
  });

  it("waits for sibling subagents and discards child functions when a role fails", async () => {
    const { roleboxDir, ctx } = setup();
    writeRoleFile(roleboxDir, "parent", { name: "Parent", prompt: "parent" });
    const goodChild: SubAgentConfig = { name: "Good Child", description: "Good child", prompt: "good child" };
    const failingChild = {
      name: "Failing Child",
      description: "Failing child",
      prompt: "failing child",
      get tools(): Record<string, boolean> | undefined {
        throw new Error("tools boom");
      },
    } as unknown as SubAgentConfig;
    const parent = role("Parent", { subagents: [goodChild, failingChild] });
    const resolved = await resolveAllRoles(new Map([["parent", parent]]), ctx);
    expect(resolved).toEqual([]);
    expect(ctx.roleFunctionsMap.size).toBe(0);
  });
});

describe("resolveAllRoles inline subagent deduplication", () => {
  it("does not duplicate inherited references for inline or nested subagents", async () => {
    const { roleboxDir, ctx } = setup();
    const roleDir = join(roleboxDir, "parent");
    writeReference(roleDir, "references/guide.md");
    const parent = role("Parent", {
      subagents: [{
        name: "Child",
        description: "Child agent",
        prompt: "child prompt",
        subagents: [{ name: "Grand", description: "Grand agent", prompt: "grand prompt" }],
      }],
    });
    mkdirSync(roleDir, { recursive: true });

    const [resolved] = await resolveAllRoles(new Map([["parent", parent]]), ctx);
    expect(resolved.references).toHaveLength(1);
    const child = resolved.subagents[0]!;
    expect(child.references).toHaveLength(1);
    const grand = child.subagents[0]!;
    expect(grand.references).toHaveLength(1);
    expect(grand.references[0]!.filePath).toBe(resolved.references[0]!.filePath);
  });

  it("still adds a subagent directory's own references without duplicates", async () => {
    const { roleboxDir, ctx } = setup();
    const roleDir = join(roleboxDir, "parent");
    writeReference(roleDir, "references/guide.md");
    const childDir = join(roleDir, "subagents", "child");
    writeReference(childDir, "references/child-guide.md");
    const parent = role("Parent", {
      subagents: [{ name: "Child", description: "Child agent", prompt: "child prompt" }],
    });

    const [resolved] = await resolveAllRoles(new Map([["parent", parent]]), ctx);
    const child = resolved.subagents[0]!;
    expect(child.references.map(r => r.name).sort()).toEqual(["child-guide", "guide"]);
  });
});

describe("resolveAllRoles subagent name, depth and directory containment", () => {
  it("bounds nested subagent resolution at max depth 3", async () => {
    const { roleboxDir, ctx } = setup();
    writeRoleFile(roleboxDir, "parent", { name: "Parent", prompt: "parent" });
    const makeLevel = (level: number): SubAgentConfig => ({
      name: `Level ${level}`,
      description: `Level ${level}`,
      prompt: `level ${level}`,
      ...(level < 4 ? { subagents: [makeLevel(level + 1)] } : {}),
    });
    const parent = role("Parent", { subagents: [makeLevel(1)] });
    const [resolved] = await resolveAllRoles(new Map([["parent", parent]]), ctx);
    const one = resolved.subagents[0]!;
    const two = one.subagents[0]!;
    const three = two.subagents[0]!;
    expect(one.id).toBe("parent--level-1");
    expect(two.id).toBe("parent--level-1--level-2");
    expect(three.id).toBe("parent--level-1--level-2--level-3");
    expect(three.subagents).toEqual([]);
  });

  it("skips unsafe role IDs and unsafe subagent names", async () => {
    const { roleboxDir, ctx } = setup();
    writeRoleFile(roleboxDir, "safe", { name: "Safe", prompt: "safe" });
    const safe = role("Safe", {
      subagents: [
        { name: "../../escape", description: "Bad", prompt: "bad" } as SubAgentConfig,
        { name: "a/b", description: "Bad", prompt: "bad" } as SubAgentConfig,
        { name: "Evidence Reader", description: "Good", prompt: "good" } as SubAgentConfig,
      ],
    });
    const roles = new Map<string, RoleConfig>([
      ["../escape", role("Escape")],
      ["safe", safe],
    ]);
    const resolved = await resolveAllRoles(roles, ctx);
    expect(resolved.map(r => r.id)).toEqual(["safe"]);
    expect(resolved[0].subagents.map(sa => sa.config.name)).toEqual(["Evidence Reader"]);
  });

  it("resolves a role directory linked to a shared role source", async () => {
    const { root, roleboxDir, ctx } = setup();
    const source = join(root, "shared", "linked-role");
    mkdirSync(source, { recursive: true });
    writeFileSync(
      join(source, "role.yaml"),
      JSON.stringify({ name: "Linked", prompt: "linked" }),
      "utf-8",
    );
    createDirSymlink(source, join(roleboxDir, "linked-role"));

    const [resolved] = await resolveAllRoles(
      new Map([["linked-role", role("Linked")]]),
      ctx,
    );
    expect(resolved.id).toBe("linked-role");
  });

  it.skipIf(process.platform === "win32")("refuses a symlinked subagent directory that escapes the role directory", async () => {
    const { root, roleboxDir, ctx } = setup();
    const roleDir = join(roleboxDir, "parent");
    mkdirSync(join(roleDir, "subagents"), { recursive: true });
    const outside = join(root, "outside-child");
    mkdirSync(join(outside, "functions"), { recursive: true });
    writeFileSync(
      join(outside, "functions", "secret.md"),
      "---\nname: secret\n---\nSECRET FUNCTION",
      "utf-8",
    );
    symlinkSync(outside, join(roleDir, "subagents", "child"), "dir");
    const parent = role("Parent", {
      subagents: [{ name: "Child", description: "Child", prompt: "child", functions: ["secret"] }],
    });
    writeRoleFile(roleboxDir, "parent", { name: "Parent", prompt: "parent" });

    const [resolved] = await resolveAllRoles(new Map([["parent", parent]]), ctx);
    const child = resolved.subagents[0]!;
    expect(child.functions.some(fn => fn.name === "secret")).toBe(false);
  });

  it.skipIf(process.platform === "win32")("allows a subagent skill symlink to a sibling skill inside the top-level role directory", async () => {
    const { roleboxDir, ctx } = setup();
    const roleDir = join(roleboxDir, "parent");
    const skillDir = join(roleDir, "skills", "shared");
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(
      join(skillDir, "SKILL.md"),
      "---\ndescription: shared\n---\nbody",
      "utf-8",
    );
    const subagentSkills = join(roleDir, "subagents", "role-creator", "skills");
    mkdirSync(subagentSkills, { recursive: true });
    symlinkSync(join("..", "..", "..", "skills", "shared"), join(subagentSkills, "shared"), "dir");
    writeRoleFile(roleboxDir, "parent", { name: "Parent", prompt: "parent" });
    const parent = role("Parent", {
      subagents: [{
        name: "Role Creator",
        description: "Child",
        prompt: "child",
        skills: ["shared"],
      }],
    });

    const [resolved] = await resolveAllRoles(new Map([["parent", parent]]), ctx);
    const child = resolved.subagents[0]!;
    expect(child.skills.map(skill => skill.name)).toEqual(["shared"]);
  });

  it.skipIf(process.platform === "win32")("rejects a subagent skill symlink escaping the top-level role directory", async () => {
    const { root, roleboxDir, ctx } = setup();
    const roleDir = join(roleboxDir, "parent");
    const outside = join(root, "outside-skill");
    mkdirSync(outside, { recursive: true });
    writeFileSync(
      join(outside, "SKILL.md"),
      "---\ndescription: outside\n---\nbody",
      "utf-8",
    );
    const subagentSkills = join(roleDir, "subagents", "child", "skills");
    mkdirSync(subagentSkills, { recursive: true });
    symlinkSync(outside, join(subagentSkills, "escaped"), "dir");
    writeRoleFile(roleboxDir, "parent", { name: "Parent", prompt: "parent" });
    const parent = role("Parent", {
      subagents: [{
        name: "Child",
        description: "Child",
        prompt: "child",
        skills: ["escaped"],
      }],
    });

    const [resolved] = await resolveAllRoles(new Map([["parent", parent]]), ctx);
    expect(resolved.subagents[0]!.skills).toEqual([]);
  });
});
