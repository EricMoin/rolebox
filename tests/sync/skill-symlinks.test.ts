import { describe, it, expect, afterEach } from "vitest";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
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

  it("syncs a valid subagent skill under its subagent-prefixed entry name", () => {
    const root = tmpDir();
    const global = join(root, "global-skills");
    const role = makeRole(root, []);
    role.subagents = [{
      id: "sub-agent",
      config: { name: "Sub", description: "", prompt: "" },
      prompt: "",
      skills: [makeSkill(root, "sub-skill")],
      functions: [],
      references: [],
      subagents: [],
      parentId: "role",
      inheritedFrom: {},
    }];

    syncSkillSymlinks([role], global);

    expect(readdirSync(global)).toContain("rolebox--sub-agent~sub-skill");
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

describe("syncSkillSymlinks cleanup safety", () => {
  it("preserves unmanaged files in a conflicting rolebox-prefixed directory", () => {
    const root = tmpDir();
    const global = join(root, "global-skills");
    const skill = makeSkill(root, "guarded");
    const existing = join(global, "rolebox--guarded");
    mkdirSync(existing, { recursive: true });
    writeFileSync(join(existing, "SKILL.md"), "user-managed", "utf-8");
    writeFileSync(join(existing, "notes.txt"), "keep me", "utf-8");

    syncSkillSymlinks([makeRole(root, [skill])], global);

    expect(readFileSync(join(existing, "notes.txt"), "utf-8")).toBe("keep me");
    expect(readFileSync(join(existing, "SKILL.md"), "utf-8")).toBe("user-managed");
    expect(lstatSync(existing).isDirectory()).toBe(true);
  });

  it("refuses to inject a SKILL.md link into a wrapper directory with unmanaged files", () => {
    const root = tmpDir();
    const global = join(root, "global-skills");
    const singleFile = join(root, "single.md");
    writeFileSync(singleFile, "# Single", "utf-8");
    const skill: ResolvedSkill = {
      name: "single",
      description: "",
      scope: SkillScope.Rolebox,
      filePath: singleFile,
      references: [],
    };
    const existing = join(global, "rolebox--single");
    mkdirSync(existing, { recursive: true });
    writeFileSync(join(existing, "notes.txt"), "keep me", "utf-8");

    syncSkillSymlinks([makeRole(root, [skill])], global);

    expect(readFileSync(join(existing, "notes.txt"), "utf-8")).toBe("keep me");
    expect(existsSync(join(existing, "SKILL.md"))).toBe(false);
  });

  it.skipIf(process.platform === "win32")("replaces a managed wrapper with a directory symlink", () => {
    const root = tmpDir();
    const global = join(root, "global-skills");
    const skill = makeSkill(root, "replaceable");
    const existing = join(global, "rolebox--replaceable");
    const singleFile = join(root, "replaceable.md");
    writeFileSync(singleFile, "# Single", "utf-8");
    syncSkillSymlinks([makeRole(root, [{ ...skill, filePath: singleFile }])], global);
    expect(lstatSync(join(existing, "SKILL.md")).isSymbolicLink()).toBe(true);

    syncSkillSymlinks([makeRole(root, [skill])], global);

    expect(lstatSync(existing).isSymbolicLink()).toBe(true);
  });

  it("preserves prefixed regular files and hand-written skills during cleanup and sync", () => {
    const root = tmpDir();
    const global = join(root, "global-skills");
    const notes = join(global, "rolebox--notes.md");
    const conflictingFile = join(global, "rolebox--single");
    const handWritten = join(global, "rolebox--guarded", "SKILL.md");
    const empty = join(global, "rolebox--empty");
    mkdirSync(global, { recursive: true });
    mkdirSync(join(global, "rolebox--guarded"));
    mkdirSync(empty);
    writeFileSync(notes, "personal notes", "utf-8");
    writeFileSync(conflictingFile, "keep this file", "utf-8");
    writeFileSync(handWritten, "hand-written skill", "utf-8");

    syncSkillSymlinks([], global);
    expect(readFileSync(notes, "utf-8")).toBe("personal notes");

    const singleFile = join(root, "single.md");
    writeFileSync(singleFile, "# Single", "utf-8");
    const single = { ...makeSkill(root, "single"), filePath: singleFile };
    syncSkillSymlinks([makeRole(root, [makeSkill(root, "guarded"), single])], global);

    expect(readFileSync(conflictingFile, "utf-8")).toBe("keep this file");
    expect(readFileSync(handWritten, "utf-8")).toBe("hand-written skill");
    expect(readdirSync(empty)).toEqual([]);
  });

  it("removes a stale generated directory link while preserving its source", () => {
    const root = tmpDir();
    const global = join(root, "global-skills");
    const skill = makeSkill(root, "stale");
    const link = join(global, "rolebox--stale");
    syncSkillSymlinks([makeRole(root, [skill])], global);
    expect(lstatSync(link).isSymbolicLink()).toBe(true);

    syncSkillSymlinks([], global);

    expect(readdirSync(global)).toEqual([]);
    expect(readFileSync(skill.filePath, "utf-8")).toBe("# Skill");
  });
});
