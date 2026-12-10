import { describe, it, expect, afterEach } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { syncSkillSymlinks } from "../../src/sync/skill-symlinks.ts";
import { SkillScope } from "../../src/constants.ts";
import type { ResolvedRole, ResolvedSkill } from "../../src/types.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function tmpDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "skill-sync-"));
  dirs.push(dir);
  return dir;
}

function makeSkill(root: string, name: string, id = name): ResolvedSkill {
  const skillDir = join(root, "role", "skills", id);
  mkdirSync(skillDir, { recursive: true });
  const filePath = join(skillDir, "SKILL.md");
  writeFileSync(filePath, "# Skill", "utf-8");
  return { name, description: "", scope: SkillScope.Rolebox, filePath, references: [] };
}

function makeRole(root: string, skills: ResolvedSkill[]): ResolvedRole {
  return {
    id: "role",
    config: { name: "Role", description: "", prompt: "" },
    prompt: "",
    skills,
    functions: [],
    references: [],
    subagents: [],
  };
}

describe("syncSkillSymlinks validation", () => {
  it("syncs a valid role skill", () => {
    const root = tmpDir();
    const global = join(root, "global-skills");
    syncSkillSymlinks([makeRole(root, [makeSkill(root, "good-skill")])], global);
    expect(readdirSync(global)).toContain("rolebox--good-skill");
  });

  it("never writes outside the global skills dir for unsafe names or ids", () => {
    const root = tmpDir();
    const global = join(root, "global-skills");
    const valid = makeSkill(root, "valid");
    const unsafeName = { ...makeSkill(root, "placeholder", "real-file"), name: "x/../../escaped" };
    const unsafeSub = makeSkill(root, "ok-sub");
    const role = makeRole(root, [valid, unsafeName]);
    role.subagents = [{
      id: "../../sub-escape",
      config: { name: "Sub", description: "", prompt: "" },
      prompt: "",
      skills: [unsafeSub],
      functions: [],
      references: [],
      subagents: [],
      parentId: "role",
      inheritedFrom: {},
    }];
    expect(() => syncSkillSymlinks([role], global)).not.toThrow();
    expect(existsSync(join(root, "escaped"))).toBe(false);
    expect(existsSync(join(global, "..", "sub-escape~ok-sub"))).toBe(false);
    expect(readdirSync(global)).toContain("rolebox--valid");
  });
});
