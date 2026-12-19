import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, writeFileSync, mkdirSync, rmSync, symlinkSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { resolveSkills, loadSkillContent } from "../../src/resolver/skill-resolver.js";
import { parseFrontmatter } from "../../src/resolver/frontmatter.js";
import { buildSkillBlock } from "../../src/prompt/builder.js";
import { toPosixPath } from "../../src/utils/paths.js";
import { createDirSymlink } from "../helpers/symlink.ts";

let tmpRoots: string[] = [];

afterEach(() => {
  for (const dir of tmpRoots) {
    rmSync(dir, { recursive: true, force: true });
  }
  tmpRoots = [];
});

function tmpDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "rolebox-test-"));
  tmpRoots.push(dir);
  return dir;
}

function mkSkillFile(
  baseDir: string,
  skillName: string,
  content: string,
  dirBased = true,
): string {
  const skillsDir = join(baseDir, "skills");
  mkdirSync(skillsDir, { recursive: true });

  if (dirBased) {
    const skillDir = join(skillsDir, skillName);
    mkdirSync(skillDir, { recursive: true });
    const filePath = join(skillDir, "SKILL.md");
    writeFileSync(filePath, content);
    return filePath;
  }

  const filePath = join(skillsDir, `${skillName}.md`);
  writeFileSync(filePath, content);
  return filePath;
}

function mkGlobalSkillFile(
  globalDir: string,
  skillName: string,
  content: string,
  dirBased = true,
): string {
  if (dirBased) {
    const skillDir = join(globalDir, skillName);
    mkdirSync(skillDir, { recursive: true });
    const filePath = join(skillDir, "SKILL.md");
    writeFileSync(filePath, content);
    return filePath;
  }

  const filePath = join(globalDir, `${skillName}.md`);
  writeFileSync(filePath, content);
  return filePath;
}

describe("resolveSkills", () => {
  it("finds role-local directory-based skill (priority 1)", async () => {
    const roleDir = tmpDir();
    const globalDir = tmpDir();

    mkSkillFile(roleDir, "my-skill", "content1", true);

    const result = await resolveSkills(["my-skill"], roleDir, globalDir);

    expect(result).toHaveLength(1);
    expect(result[0].name).toBe("my-skill");
    expect(result[0].scope).toBe("rolebox");
    expect(toPosixPath(result[0].filePath)).toContain("/skills/my-skill/SKILL.md");
  });

  it("finds role-local single-file skill (priority 2)", async () => {
    const roleDir = tmpDir();
    const globalDir = tmpDir();

    mkSkillFile(roleDir, "my-skill", "content2", false);

    const result = await resolveSkills(["my-skill"], roleDir, globalDir);

    expect(result).toHaveLength(1);
    expect(result[0].name).toBe("my-skill");
    expect(result[0].scope).toBe("rolebox");
    expect(toPosixPath(result[0].filePath)).toContain("/skills/my-skill.md");
  });

  it("finds global directory-based skill (priority 3)", async () => {
    const roleDir = tmpDir();
    const globalDir = tmpDir();

    mkGlobalSkillFile(globalDir, "my-skill", "content3", true);

    const result = await resolveSkills(["my-skill"], roleDir, globalDir);

    expect(result).toHaveLength(1);
    expect(result[0].name).toBe("my-skill");
    expect(result[0].scope).toBe("global");
    expect(toPosixPath(result[0].filePath)).toContain("/my-skill/SKILL.md");
  });

  it("finds global single-file skill (priority 4)", async () => {
    const roleDir = tmpDir();
    const globalDir = tmpDir();

    mkGlobalSkillFile(globalDir, "my-skill", "content4", false);

    const result = await resolveSkills(["my-skill"], roleDir, globalDir);

    expect(result).toHaveLength(1);
    expect(result[0].name).toBe("my-skill");
    expect(result[0].scope).toBe("global");
    expect(toPosixPath(result[0].filePath)).toContain("/my-skill.md");
  });

  it("skips missing skills without error (returns empty array)", async () => {
    const roleDir = tmpDir();
    const globalDir = tmpDir();

    const result = await resolveSkills(
      ["nonexistent-skill"],
      roleDir,
      globalDir,
    );

    expect(result).toEqual([]);
  });

  it("deduplicates repeated skill names while preserving first occurrence order", async () => {
    const roleDir = tmpDir();
    const globalDir = tmpDir();
    mkSkillFile(roleDir, "dup", "---\ndescription: Dup\n---\nbody", true);
    mkSkillFile(roleDir, "other", "---\ndescription: Other\n---\nbody", true);

    const result = await resolveSkills(["dup", "other", "dup"], roleDir, globalDir);

    expect(result.map((skill) => skill.name)).toEqual(["dup", "other"]);
  });

  it("resolves multiple skills at once", async () => {
    const roleDir = tmpDir();
    const globalDir = tmpDir();

    mkSkillFile(roleDir, "skill-a", "a", true);
    mkGlobalSkillFile(globalDir, "skill-b", "b", false);

    const result = await resolveSkills(
      ["skill-a", "skill-b"],
      roleDir,
      globalDir,
    );

    expect(result).toHaveLength(2);
    expect(result.map((s) => s.name).sort()).toEqual(["skill-a", "skill-b"]);
  });

  it("mixed: some found, some missing", async () => {
    const roleDir = tmpDir();
    const globalDir = tmpDir();

    mkSkillFile(roleDir, "found-skill", "x", true);

    const result = await resolveSkills(
      ["found-skill", "missing-skill"],
      roleDir,
      globalDir,
    );

    expect(result).toHaveLength(1);
    expect(result[0].name).toBe("found-skill");
  });

  it("respects priority: role-local dir-based beats single-file", async () => {
    const roleDir = tmpDir();
    const globalDir = tmpDir();

    mkSkillFile(roleDir, "dup", "dir-based", true);
    mkSkillFile(roleDir, "dup", "single-file", false);

    const result = await resolveSkills(["dup"], roleDir, globalDir);

    expect(result).toHaveLength(1);
    expect(toPosixPath(result[0].filePath)).toContain("/skills/dup/SKILL.md");
    expect(result[0].scope).toBe("rolebox");
  });

  it("respects priority: role-local beats global", async () => {
    const roleDir = tmpDir();
    const globalDir = tmpDir();

    mkSkillFile(roleDir, "dup", "role", true);
    mkGlobalSkillFile(globalDir, "dup", "global", true);

    const result = await resolveSkills(["dup"], roleDir, globalDir);

    expect(result).toHaveLength(1);
    expect(result[0].scope).toBe("rolebox");
  });

  it("batch dedup priority: rolebox wins over global when both exist across multiple skills", async () => {
    const roleDir = tmpDir();
    const globalDir = tmpDir();

    // Add role-local skill-a (dir-based, priority 1)
    mkSkillFile(roleDir, "skill-a", "role-a", true);
    // Add BOTH role-local and global versions of skill-b
    mkSkillFile(roleDir, "skill-b", "role-b", true);
    mkGlobalSkillFile(globalDir, "skill-b", "global-b", true);
    // Add global-only skill-c (dir-based, priority 3)
    mkGlobalSkillFile(globalDir, "skill-c", "global-c", true);

    const result = await resolveSkills(
      ["skill-a", "skill-b", "skill-c"],
      roleDir,
      globalDir,
    );

    expect(result).toHaveLength(3);

    // skill-a: only in rolebox -> rolebox scope
    const a = result.find(s => s.name === "skill-a")!;
    expect(a.scope).toBe("rolebox");
    expect(toPosixPath(a.filePath)).toContain("/skills/skill-a/SKILL.md");

    // skill-b: in BOTH -> rolebox wins (priority over global)
    const b = result.find(s => s.name === "skill-b")!;
    expect(b.scope).toBe("rolebox");
    expect(toPosixPath(b.filePath)).toContain("/skills/skill-b/SKILL.md");

    // skill-c: only in global -> global scope
    const c = result.find(s => s.name === "skill-c")!;
    expect(c.scope).toBe("global");
    expect(toPosixPath(c.filePath)).toContain("/skill-c/SKILL.md");
  });

  it("reads description from SKILL.md frontmatter", async () => {
    const roleDir = tmpDir();
    const globalDir = tmpDir();

    mkSkillFile(
      roleDir,
      "test",
      "---\ndescription: A test skill\n---\n# Body",
      true,
    );

    const result = await resolveSkills(["test"], roleDir, globalDir);

    expect(result[0].description).toBe("A test skill");
  });

  it("falls back to empty description when SKILL.md has no frontmatter", async () => {
    const roleDir = tmpDir();
    const globalDir = tmpDir();

    mkSkillFile(roleDir, "test", "# Just body content", true);

    const result = await resolveSkills(["test"], roleDir, globalDir);

    expect(result[0].description).toBe("");
  });

  it("falls back to empty description when SKILL.md has frontmatter but no description field", async () => {
    const roleDir = tmpDir();
    const globalDir = tmpDir();

    mkSkillFile(
      roleDir,
      "test",
      "---\nname: test-skill\n---\n# Body",
      true,
    );

    const result = await resolveSkills(["test"], roleDir, globalDir);

    expect(result[0].description).toBe("");
  });
});

describe("loadSkillContent", () => {
  it("returns full file content", async () => {
    const roleDir = tmpDir();
    const globalDir = tmpDir();

    const content = "---\nname: test-skill\n---\n\n# Heading\n\nSkill body.";
    mkSkillFile(roleDir, "test-skill", content, true);

    const [resolved] = await resolveSkills(
      ["test-skill"],
      roleDir,
      globalDir,
    );

    const loaded = await loadSkillContent(resolved);
    expect(loaded).toBe(content);
  });

  it("throws when the file no longer exists", async () => {
    const roleDir = tmpDir();
    const globalDir = tmpDir();

    const filePath = mkSkillFile(roleDir, "ephemeral", "gone soon", true);

    const [resolved] = await resolveSkills(
      ["ephemeral"],
      roleDir,
      globalDir,
    );

    rmSync(filePath);

    await expect(loadSkillContent(resolved)).rejects.toThrow(
      /Skill file not found/,
    );
  });
});

describe("parseFrontmatter", () => {
  it("parses valid YAML frontmatter with --- delimiters", () => {
    const content = `---
name: humanizer
description: Remove signs of AI writing
license: MIT
compatibility: claude-code opencode
allowed-tools:
  - Read
  - Write
---
# Humanizer Skill

This is the body content.`;

    const { metadata, body } = parseFrontmatter(content);

    expect(metadata.name).toBe("humanizer");
    expect(metadata.description).toBe("Remove signs of AI writing");
    expect(metadata.license).toBe("MIT");
    expect(metadata.compatibility).toBe("claude-code opencode");
    expect(metadata["allowed-tools"]).toEqual(["Read", "Write"]);

    expect(body).toContain("# Humanizer Skill");
    expect(body).toContain("This is the body content.");
  });

  it("returns empty metadata and full content when no --- markers", () => {
    const content = "# No frontmatter\n\nJust body text.";

    const { metadata, body } = parseFrontmatter(content);

    expect(metadata).toEqual({});
    expect(body).toBe(content);
  });

  it("returns empty metadata when only opening --- exists", () => {
    const content = `---
unclosed frontmatter`;

    const { metadata, body } = parseFrontmatter(content);

    expect(metadata).toEqual({});
    expect(body).toBe(content);
  });

  it("returns a distinguishable syntax error and the body after the closing delimiter on invalid YAML", () => {
    const content = `---
\x00invalid: true
---
body after bad frontmatter`;

    const { metadata, body, error } = parseFrontmatter(content);

    expect(metadata).toEqual({});
    expect(body).toBe("body after bad frontmatter");
    expect(error).toMatch(/invalid YAML frontmatter/);
  });

  it("reports a syntax error for unparseable frontmatter YAML", () => {
    const content = `---
name: [unterminated
---
body`;

    const { metadata, error } = parseFrontmatter(content);

    expect(metadata).toEqual({});
    expect(error).toMatch(/invalid YAML frontmatter/);
  });

  it("reports an error when frontmatter parses to a non-mapping value", () => {
    const content = `---
just-a-scalar
---
body`;

    const { metadata, error } = parseFrontmatter(content);

    expect(metadata).toEqual({});
    expect(error).toMatch(/must be a mapping/);
  });

  it("handles empty frontmatter block", () => {
    const content = `---
---
body with empty frontmatter`;

    const { metadata, body } = parseFrontmatter(content);

    expect(metadata).toEqual({});
    expect(body).toContain("body with empty frontmatter");
  });

  it("does not mistake horizontal rules in body as frontmatter", () => {
    const content = `# Title

---

Some body with a horizontal rule.

---

More content.`;

    const { metadata, body } = parseFrontmatter(content);

    expect(metadata).toEqual({});
    expect(body).toBe(content);
  });

  it("handles frontmatter with nested YAML structures", () => {
    const content = `---
nested:
  key1: value1
  key2:
    - item1
    - item2
---
# Body`;

    const { metadata, body } = parseFrontmatter(content);

    // `nested` is not a SkillMetadata field: parseFrontmatter returns the skill
    // schema and passes unknown YAML keys through untouched. View the result as
    // the plain record it is instead of asking production for a generic type
    // parameter it does not declare.
    const parsed: Record<string, unknown> = { ...metadata };

    expect(parsed).toEqual({
      nested: {
        key1: "value1",
        key2: ["item1", "item2"],
      },
    });
    expect(body).toBe("# Body");
  });

  it("trims leading whitespace before checking for ---", () => {
    const content = `\n\n---
name: whitespace-test
---
body`;

    const { metadata, body } = parseFrontmatter(content);

    expect(metadata.name).toBe("whitespace-test");
    expect(body).toBe("body");
  });
});

describe("resolveSkills validation hardening", () => {
  it("rejects names that could escape the skill directories", async () => {
    const root = tmpDir();
    const roleDir = join(root, "role");
    const globalDir = join(root, "global");
    mkdirSync(roleDir, { recursive: true });
    mkdirSync(globalDir, { recursive: true });
    writeFileSync(join(root, "escape.md"), "---\ndescription: outside\n---\nbody");
    const result = await resolveSkills(["../../escape", "bad/name", ".."], roleDir, globalDir);
    expect(result).toEqual([]);
  });

  it("skips skills whose known frontmatter fields have the wrong shape", async () => {
    const roleDir = tmpDir();
    const globalDir = tmpDir();
    mkSkillFile(roleDir, "broken", "---\ndescription: 42\nreferences: nope\n---\n# Body", true);
    mkSkillFile(roleDir, "valid", "---\ndescription: fine\n---\n# Body", true);
    const result = await resolveSkills(["broken", "valid"], roleDir, globalDir);
    expect(result.map((s) => s.name)).toEqual(["valid"]);
  });

  it("skips skills with a YAML syntax error in frontmatter and omits them from the prompt block", async () => {
    const roleDir = tmpDir();
    const globalDir = tmpDir();
    mkSkillFile(
      roleDir,
      "syntax-broken",
      "---\nname: [unterminated\ndescription: \"also broken\n---\n# Raw\nname: hidden",
      true,
    );
    mkSkillFile(roleDir, "valid", "---\ndescription: fine\n---\n# Body", true);
    const result = await resolveSkills(["syntax-broken", "valid"], roleDir, globalDir);
    expect(result.map((s) => s.name)).toEqual(["valid"]);
    const block = buildSkillBlock(result);
    expect(block).toContain("valid");
    expect(block).not.toContain("syntax-broken");
    expect(block).not.toContain("unterminated");
  });

  it("skips skills whose frontmatter parses to a non-mapping value", async () => {
    const roleDir = tmpDir();
    const globalDir = tmpDir();
    mkSkillFile(roleDir, "scalar", "---\nnot-a-mapping\n---\n# Body", true);
    mkSkillFile(roleDir, "valid", "---\ndescription: fine\n---\n# Body", true);
    const result = await resolveSkills(["scalar", "valid"], roleDir, globalDir);
    expect(result.map((s) => s.name)).toEqual(["valid"]);
  });

  it("resolves references declared with valid frontmatter", async () => {
    const roleDir = tmpDir();
    const globalDir = tmpDir();
    mkSkillFile(roleDir, "with-ref", "---\nreferences:\n  guide: refs/guide.md\n---\nbody", true);
    const refDir = join(roleDir, "skills", "with-ref", "refs");
    mkdirSync(refDir, { recursive: true });
    writeFileSync(join(refDir, "guide.md"), "# Guide", "utf-8");
    const result = await resolveSkills(["with-ref"], roleDir, globalDir);
    expect(result[0].references.map((r) => r.name)).toEqual(["guide"]);
  });
});

describe("skill resolver path containment", () => {
  it.skipIf(process.platform === "win32")("skips a skill whose file escapes the role directory through a symlinked skills dir", async () => {
    const root = tmpDir();
    const roleDir = join(root, "role");
    const globalDir = join(root, "global");
    const outside = join(root, "outside-skills");
    mkdirSync(roleDir, { recursive: true });
    mkdirSync(globalDir, { recursive: true });
    mkdirSync(join(outside, "escaped"), { recursive: true });
    writeFileSync(join(outside, "escaped", "SKILL.md"), "---\ndescription: outside\n---\nbody", "utf-8");
    symlinkSync(outside, join(roleDir, "skills"), "dir");

    const result = await resolveSkills(["escaped"], roleDir, globalDir);
    expect(result).toEqual([]);
  });

  it("allows the rolebox-managed built-in skill directory symlink", async () => {
    const root = tmpDir();
    const roleDir = join(root, "role");
    const globalDir = join(root, "global");
    mkdirSync(roleDir, { recursive: true });
    mkdirSync(globalDir, { recursive: true });
    const source = resolve(import.meta.dirname, "../../skills/rolebox-config");
    createDirSymlink(source, join(globalDir, "rolebox-config"));

    const result = await resolveSkills(["rolebox-config"], roleDir, globalDir);
    expect(result).toHaveLength(1);
    expect(result[0].name).toBe("rolebox-config");
    expect(result[0].scope).toBe("global");
    expect(result[0].references.length).toBeGreaterThan(0);
  });

  it("rejects an arbitrary external symlink even for a managed built-in skill name", async () => {
    const root = tmpDir();
    const roleDir = join(root, "role");
    const globalDir = join(root, "global");
    const external = join(root, "external");
    mkdirSync(roleDir, { recursive: true });
    mkdirSync(globalDir, { recursive: true });
    mkdirSync(external, { recursive: true });
    writeFileSync(join(external, "SKILL.md"), "---\ndescription: outside\n---\nbody", "utf-8");
    createDirSymlink(external, join(globalDir, "rolebox-config"));

    const result = await resolveSkills(["rolebox-config"], roleDir, globalDir);
    expect(result).toEqual([]);
  });

  it("rejects a chained symlink that reaches the packaged built-in skill through another link", async () => {
    const root = tmpDir();
    const roleDir = join(root, "role");
    const globalDir = join(root, "global");
    const alias = join(root, "alias");
    mkdirSync(roleDir, { recursive: true });
    mkdirSync(globalDir, { recursive: true });
    const source = resolve(import.meta.dirname, "../../skills/rolebox-config");
    createDirSymlink(source, alias);
    createDirSymlink(alias, join(globalDir, "rolebox-config"));

    const result = await resolveSkills(["rolebox-config"], roleDir, globalDir);
    expect(result).toEqual([]);
  });

  it("still skips an unmanaged global skill symlink pointing outside the skills directory", async () => {
    const root = tmpDir();
    const roleDir = join(root, "role");
    const globalDir = join(root, "global");
    const outside = join(root, "outside-skill");
    mkdirSync(roleDir, { recursive: true });
    mkdirSync(globalDir, { recursive: true });
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, "SKILL.md"), "---\ndescription: outside\n---\nbody", "utf-8");
    createDirSymlink(outside, join(globalDir, "external-skill"));

    const result = await resolveSkills(["external-skill"], roleDir, globalDir);
    expect(result).toEqual([]);
  });

  it.skipIf(process.platform === "win32")("allows a subagent skill symlink to a sibling skill inside the top-level role directory", async () => {
    const root = tmpDir();
    const roleDir = join(root, "role");
    const subagentDir = join(roleDir, "subagents", "child");
    const globalDir = join(root, "global");
    mkdirSync(join(roleDir, "skills", "shared"), { recursive: true });
    writeFileSync(
      join(roleDir, "skills", "shared", "SKILL.md"),
      "---\ndescription: shared\n---\nbody",
      "utf-8",
    );
    mkdirSync(join(subagentDir, "skills"), { recursive: true });
    mkdirSync(globalDir, { recursive: true });
    symlinkSync(
      join("..", "..", "..", "skills", "shared"),
      join(subagentDir, "skills", "shared"),
      "dir",
    );

    const result = await resolveSkills(["shared"], subagentDir, globalDir, roleDir);
    expect(result).toHaveLength(1);
    expect(result[0]!.name).toBe("shared");
    expect(result[0]!.filePath).toBe(
      join(subagentDir, "skills", "shared", "SKILL.md"),
    );
  });

  it.skipIf(process.platform === "win32")("still rejects a subagent skill symlink escaping the top-level role directory", async () => {
    const root = tmpDir();
    const roleDir = join(root, "role");
    const subagentDir = join(roleDir, "subagents", "child");
    const globalDir = join(root, "global");
    const outside = join(root, "outside-skills");
    mkdirSync(join(subagentDir, "skills"), { recursive: true });
    mkdirSync(globalDir, { recursive: true });
    mkdirSync(join(outside, "escaped"), { recursive: true });
    writeFileSync(
      join(outside, "escaped", "SKILL.md"),
      "---\ndescription: outside\n---\nbody",
      "utf-8",
    );
    symlinkSync(join(outside, "escaped"), join(subagentDir, "skills", "escaped"), "dir");

    const result = await resolveSkills(["escaped"], subagentDir, globalDir, roleDir);
    expect(result).toEqual([]);
  });
});
