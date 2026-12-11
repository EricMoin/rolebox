import { beforeEach as resetBeforeEach } from "vitest";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  rmSync,
  existsSync,
  readFileSync,
  readdirSync,
  statSync,
  chmodSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { load } from "js-yaml";
import { runCommand } from "citty";
import { validateInitRoleId, deriveRoleId, checkTargetDir, validateInitSubagentName } from "../../../src/cli/commands/init/init-utils.ts";
import {
  generateRoleYaml,
  generatePromptFile,
  scaffoldRole,
} from "../../../src/cli/commands/init/init-scaffold.ts";
import type { InitConfig, TemplateType, TemplateFile } from "../../../src/cli/templates/index.ts";
import { templates } from "../../../src/cli/templates/index.ts";
import { DEFAULT_FUNCTIONS } from "../../../src/constants.ts";

// ===========================================================================
// Helpers
// ===========================================================================

/** Capture console.log output for CLI test assertions. */
function captureLogs(fn: () => Promise<void>): {
  logs: string[];
  run: () => Promise<void>;
} {
  const logs: string[] = [];
  const origLog = console.log;
  console.log = (...args: any[]) => {
    logs.push(args[0]);
    origLog.apply(console, args as any);
  };
  return {
    logs,
    run: async () => {
      try {
        await fn();
      } finally {
        console.log = origLog;
      }
    },
  };
}

/** Create a minimal InitConfig for testing. */
function makeConfig(overrides?: Partial<InitConfig>): InitConfig {
  return {
    name: "Test Role",
    roleId: "test-role",
    description: "A test role for unit testing",
    ...overrides,
  };
}

// ===========================================================================
// Group 1: validateInitRoleId
// ===========================================================================
describe("validateInitRoleId", () => {
  it("accepts a valid kebab-case role ID", () => {
    const result = validateInitRoleId("my-role");
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("expected the success arm");
    expect(result.value.normalized).toBe("my-role");
    expect(result).not.toHaveProperty("error");
  });

  it("normalises spaces to hyphens and lowercases", () => {
    const result = validateInitRoleId("My Cool Role");
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("expected the success arm");
    expect(result.value.normalized).toBe("my-cool-role");
  });

  it("accepts underscores in role IDs", () => {
    const result = validateInitRoleId("code_reviewer");
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("expected the success arm");
    expect(result.value.normalized).toBe("code_reviewer");
  });

  it("accepts mixed hyphens and underscores", () => {
    const result = validateInitRoleId("my-role_v2");
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("expected the success arm");
    expect(result.value.normalized).toBe("my-role_v2");
  });

  it("rejects empty input", () => {
    const result = validateInitRoleId("");
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected the failure arm");
    expect(result.error).toContain("empty");
  });

  it("rejects double-dash (reserved separator)", () => {
    const result = validateInitRoleId("parent--child");
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected the failure arm");
    expect(result.error).toContain("--");
  });

  it("rejects path separators", () => {
    const slashResult = validateInitRoleId("my/role");
    expect(slashResult.ok).toBe(false);
    if (slashResult.ok) throw new Error("expected the failure arm");
    expect(slashResult.error).toContain("path separator");

    const backslashResult = validateInitRoleId("my\\role");
    expect(backslashResult.ok).toBe(false);
    if (backslashResult.ok) throw new Error("expected the failure arm");
    expect(backslashResult.error).toContain("path separator");
  });

  it("rejects non-ASCII characters", () => {
    const result = validateInitRoleId("café-role");
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected the failure arm");
    expect(result.error).toContain("ASCII");
  });

  it("rejects too-long role IDs (>100 chars)", () => {
    const longName = "a".repeat(101);
    const result = validateInitRoleId(longName);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected the failure arm");
    expect(result.error).toContain("1–100");
  });

  it("accepts exactly 100 chars", () => {
    const name100 = "a".repeat(100);
    const result = validateInitRoleId(name100);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("expected the success arm");
    expect(result.value.normalized).toBe(name100);
  });
});

// ===========================================================================
// Group 2: deriveRoleId
// ===========================================================================
describe("deriveRoleId", () => {
  it("derives a kebab-case ID from a display name", () => {
    expect(deriveRoleId("My Cool Role")).toBe("my-cool-role");
  });

  it("strips special characters while preserving hyphens", () => {
    expect(deriveRoleId("Hello World!")).toBe("hello-world");
  });

  it("preserves hyphens and underscores", () => {
    expect(deriveRoleId("code-review_v2")).toBe("code-review_v2");
  });

  it("handles leading/trailing whitespace", () => {
    expect(deriveRoleId("  Super   CODING  ")).toBe(
      "-super-coding-",
    );
  });
});

// ===========================================================================
// Group 3: checkTargetDir
// ===========================================================================
describe("checkTargetDir", () => {
  let tmpRoot: string;

  beforeEach(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), "rolebox-init-test-"));
  });

  afterEach(() => {
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  it("reports non-existent directory", () => {
    const result = checkTargetDir(join(tmpRoot, "nonexistent"));
    expect(result.exists).toBe(false);
    expect(result.hasRoleYaml).toBe(false);
    expect(result.isEmpty).toBe(true);
  });

  it("detects role.yaml in existing directory", () => {
    const dir = join(tmpRoot, "existing-role");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "role.yaml"), "name: test", "utf-8");

    const result = checkTargetDir(dir);
    expect(result.exists).toBe(true);
    expect(result.hasRoleYaml).toBe(true);
    expect(result.isEmpty).toBe(false);
  });

  it("detects empty existing directory", () => {
    const dir = join(tmpRoot, "empty-dir");
    mkdirSync(dir, { recursive: true });

    const result = checkTargetDir(dir);
    expect(result.exists).toBe(true);
    expect(result.hasRoleYaml).toBe(false);
    expect(result.isEmpty).toBe(true);
  });

  it("detects non-empty directory without role.yaml", () => {
    const dir = join(tmpRoot, "non-role-dir");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "README.md"), "# Hello", "utf-8");

    const result = checkTargetDir(dir);
    expect(result.exists).toBe(true);
    expect(result.hasRoleYaml).toBe(false);
    expect(result.isEmpty).toBe(false);
  });
});

// ===========================================================================
// Group 4: generateRoleYaml
// ===========================================================================
describe("generateRoleYaml", () => {
  const config = makeConfig({
    name: "Code Reviewer",
    roleId: "code-reviewer",
    description: "Reviews code for quality",
    model: "gpt-4",
  });

  it("minimal template produces parseable YAML with required fields", () => {
    const yaml = generateRoleYaml(config, "minimal");
    const parsed = load(yaml) as Record<string, unknown>;

    expect(parsed.name).toBe("Code Reviewer");
    expect(parsed.description).toBe("Reviews code for quality");
    expect(parsed.prompt_file).toBe("PROMPT.md");
    expect(parsed.model).toBe("gpt-4");
    expect(parsed.skills).toBeUndefined();
    expect(parsed.functions).toBeUndefined();
    expect(parsed.subagents).toBeUndefined();
  });

  it("standard template includes skills and functions", () => {
    const yaml = generateRoleYaml(config, "standard");
    const parsed = load(yaml) as Record<string, unknown>;

    expect(parsed.name).toBe("Code Reviewer");
    expect(parsed.skills).toEqual([]);
    expect(parsed.functions).toEqual(["plan", "execute", "loop"]);
    expect(parsed.subagents).toBeUndefined();
  });

  it("subagents template includes subagents array", () => {
    const subConfig = makeConfig({
      name: "Team Lead",
      roleId: "team-lead",
      description: "Leads a team",
      subagentNames: ["Researcher", "Implementer"],
    });
    const yaml = generateRoleYaml(subConfig, "subagents");
    const parsed = load(yaml) as Record<string, unknown>;

    expect(parsed.name).toBe("Team Lead");
    expect(parsed.subagents).toHaveLength(2);

    const subs = parsed.subagents as Array<Record<string, unknown>>;
    expect(subs[0].name).toBe("Researcher");
    expect(subs[0].prompt_file).toBe("PROMPT.md");
    expect(subs[1].name).toBe("Implementer");
  });

  it("handles subagents template with no subagent names gracefully", () => {
    const yaml = generateRoleYaml(config, "subagents");
    const parsed = load(yaml) as Record<string, unknown>;
    const subs = parsed.subagents as Array<Record<string, unknown>>;
    expect(subs).toHaveLength(0);
  });

  it("is valid YAML for all template types", () => {
    const templates: TemplateType[] = [
      "minimal",
      "standard",
      "subagents",
    ];

    for (const t of templates) {
      const cfg = makeConfig({
        subagentNames: t === "subagents" ? ["AgentA", "AgentB"] : undefined,
      });
      const yaml = generateRoleYaml(cfg, t);
      const parsed = load(yaml);
      expect(parsed).toBeDefined();
      expect(typeof parsed).toBe("object");
      expect((parsed as Record<string, unknown>).name).toBe("Test Role");
    }
  });
});

// ===========================================================================
// Group 5: generatePromptFile
// ===========================================================================
describe("generatePromptFile", () => {
  const config = makeConfig({
    name: "Code Reviewer",
    description: "Expert code reviewer",
  });

  it("minimal template produces non-empty prompt with role name", () => {
    const prompt = generatePromptFile(config, "minimal");
    expect(prompt.length).toBeGreaterThan(0);
    expect(prompt).toContain("Code Reviewer");
    expect(prompt).toContain("TODO");
  });

  it("standard template produces structured prompt", () => {
    const prompt = generatePromptFile(config, "standard");
    expect(prompt.length).toBeGreaterThan(0);
    expect(prompt).toContain("Code Reviewer");
    expect(prompt).toContain("## Instructions");
    expect(prompt).toContain("## Code of Conduct");
    expect(prompt).toContain("Expert code reviewer");
  });

  it("subagents template includes coordination instructions", () => {
    const subConfig = makeConfig({
      name: "Team Lead",
      description: "Coordinates sub-agents",
      subagentNames: ["Researcher", "Implementer"],
    });
    const prompt = generatePromptFile(subConfig, "subagents");
    expect(prompt).toContain("Team Lead");
    expect(prompt).toContain("Researcher");
    expect(prompt).toContain("Implementer");
    expect(prompt).toContain("task()");
  });

  it("all template types produce non-empty content", () => {
    const templates: TemplateType[] = [
      "minimal",
      "standard",
      "subagents",
    ];

    for (const t of templates) {
      const cfg = makeConfig({
        subagentNames: t === "subagents" ? ["AgentA"] : undefined,
      });
      const prompt = generatePromptFile(cfg, t);
      expect(prompt.length).toBeGreaterThan(0);
    }
  });
});

// ===========================================================================
// Group 6: scaffoldRole
// ===========================================================================
describe("scaffoldRole", () => {
  let tmpRoot: string;

  beforeEach(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), "rolebox-scaffold-"));
  });

  afterEach(() => {
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  it("scaffolds minimal template files", async () => {
    const targetDir = join(tmpRoot, "my-minimal");
    const config = makeConfig({ name: "Minimal", roleId: "minimal" });

    await scaffoldRole(targetDir, config, "minimal");

    expect(existsSync(join(targetDir, "role.yaml"))).toBe(true);
    expect(existsSync(join(targetDir, "PROMPT.md"))).toBe(true);
    // minimal should NOT have skills/functions dirs
    expect(existsSync(join(targetDir, "skills"))).toBe(false);
    expect(existsSync(join(targetDir, "functions"))).toBe(false);

    const yamlContent = readFileSync(join(targetDir, "role.yaml"), "utf-8");
    const parsed = load(yamlContent) as Record<string, unknown>;
    expect(parsed.name).toBe("Minimal");
  });

  it("scaffolds standard template with skills and functions dirs", async () => {
    const targetDir = join(tmpRoot, "my-standard");
    const config = makeConfig({ name: "Standard", roleId: "standard" });

    await scaffoldRole(targetDir, config, "standard");

    expect(existsSync(join(targetDir, "role.yaml"))).toBe(true);
    expect(existsSync(join(targetDir, "PROMPT.md"))).toBe(true);
    expect(existsSync(join(targetDir, "skills/README.md"))).toBe(true);
    expect(existsSync(join(targetDir, "functions/README.md"))).toBe(true);
    expect(existsSync(join(targetDir, "subagents"))).toBe(false);
  });

  it("scaffolds subagents template with subagent directories", async () => {
    const targetDir = join(tmpRoot, "my-subagents");
    const config = makeConfig({
      name: "Team Lead",
      roleId: "team-lead",
      subagentNames: ["Researcher", "Implementer"],
    });

    await scaffoldRole(targetDir, config, "subagents");

    expect(existsSync(join(targetDir, "role.yaml"))).toBe(true);
    expect(existsSync(join(targetDir, "subagents/researcher/role.yaml"))).toBe(
      true,
    );
    expect(
      existsSync(join(targetDir, "subagents/researcher/PROMPT.md")),
    ).toBe(true);
    expect(
      existsSync(join(targetDir, "subagents/implementer/role.yaml")),
    ).toBe(true);

    const subYaml = load(
      readFileSync(
        join(targetDir, "subagents/researcher/role.yaml"),
        "utf-8",
      ),
    ) as Record<string, unknown>;
    expect(subYaml.name).toBe("Researcher");
    expect(subYaml.prompt_file).toBe("PROMPT.md");
  });

  it("creates directories recursively for nested paths", async () => {
    const targetDir = join(tmpRoot, "nested-test");
    const config = makeConfig({
      name: "Deep Role",
      roleId: "deep-role",
      subagentNames: ["Sub"],
    });

    await scaffoldRole(targetDir, config, "subagents");

    expect(existsSync(join(targetDir, "subagents/sub/PROMPT.md"))).toBe(true);
  });
});

// ===========================================================================
// Group 7: CLI integration (init function via --yes mode)
// ===========================================================================
describe("init CLI (--yes mode)", () => {
  let originalCwd: string;
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "rolebox-init-cli-"));
    originalCwd = process.cwd();
    process.chdir(tmpDir);
  });

  afterEach(() => {
    process.chdir(originalCwd);
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("creates a role with --yes and name argument", async () => {
    const { init } = await import("../../../src/cli/commands/init.ts");
    await init("my-test-role", true, undefined);

    const roleDir = join(tmpDir, "my-test-role");
    expect(existsSync(join(roleDir, "role.yaml"))).toBe(true);
    expect(existsSync(join(roleDir, "PROMPT.md"))).toBe(true);

    const yaml = load(readFileSync(join(roleDir, "role.yaml"), "utf-8")) as Record<string, unknown>;
    expect(yaml.name).toBe("my-test-role");
    expect(yaml.functions).toEqual(["plan", "execute", "loop"]);
  });

  it("prints success and sync hint messages", async () => {
    const { init } = await import("../../../src/cli/commands/init.ts");
    const { logs, run } = captureLogs(async () => {
      await init("role-output", true, undefined);
    });
    await run();

    expect(logs.some((l) => l.includes("Created"))).toBe(true);
    expect(logs.some((l) => l.includes("rolebox sync"))).toBe(true);
  });

  it("respects --template flag for minimal template", async () => {
    const { init } = await import("../../../src/cli/commands/init.ts");
    await init("bare-role", true, "minimal");

    const roleDir = join(tmpDir, "bare-role");
    const yaml = load(readFileSync(join(roleDir, "role.yaml"), "utf-8")) as Record<string, unknown>;
    expect(yaml.name).toBe("bare-role");
    expect(yaml.functions).toBeUndefined();
    expect(yaml.skills).toBeUndefined();
  });

  it("throws error for invalid role name with --yes", async () => {
    const { init } = await import("../../../src/cli/commands/init.ts");
    await expect(init("bad--name", true, undefined)).rejects.toThrow(/--/);
  });

  it("throws error when target directory already has role.yaml", async () => {
    const existingDir = join(tmpDir, "existing-dir");
    mkdirSync(existingDir, { recursive: true });
    writeFileSync(join(existingDir, "role.yaml"), "name: existing", "utf-8");

    const { init } = await import("../../../src/cli/commands/init.ts");
    await expect(init("existing-dir", true, undefined)).rejects.toThrow(
      /already contains a role\.yaml/,
    );
  });

  it("--yes without name uses cwd basename as role ID", async () => {
    const { init } = await import("../../../src/cli/commands/init.ts");
    await init(undefined, true, undefined);

    const roleDir = tmpDir;
    expect(existsSync(join(roleDir, "role.yaml"))).toBe(true);
    expect(existsSync(join(roleDir, "PROMPT.md"))).toBe(true);
  });

  it("throws error for invalid template type", async () => {
    const { init } = await import("../../../src/cli/commands/init.ts");
    await expect(
      init("my-role", true, "nonexistent"),
    ).rejects.toThrow(/Unknown template/);
  });

  it("rejects traversal operands without scaffolding outside cwd (--yes and interactive)", async () => {
    const parent = dirname(tmpDir);
    const escapeTarget = join(parent, "rolebox-init-escape-target");
    rmSync(escapeTarget, { recursive: true, force: true });
    try {
      const { init } = await import("../../../src/cli/commands/init.ts");
      for (const name of ["../rolebox-init-escape-target", "../../etc/evil", "nested/../../evil"]) {
        await expect(init(name, true, undefined)).rejects.toThrow(/path separator|path traversal|\.\./);
        await expect(init(name, false, undefined)).rejects.toThrow(/path separator|path traversal|\.\./);
      }
      expect(existsSync(escapeTarget)).toBe(false);
    } finally {
      rmSync(escapeTarget, { recursive: true, force: true });
    }
  });
});

// ===========================================================================
// Group 8: CLI integration (interactive mode with mocked prompts)
// ===========================================================================
describe("init CLI (mocked interactive mode)", () => {
  let originalCwd: string;
  let tmpDir: string;
  let origIsTTY: boolean | undefined;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "rolebox-init-mock-"));
    originalCwd = process.cwd();
    process.chdir(tmpDir);

    origIsTTY = (process.stdin as any).isTTY;
    Object.defineProperty(process.stdin, "isTTY", {
      value: true,
      configurable: true,
    });

    let selectCount = 0;
    let textCount = 0;

    vi.doMock("@clack/prompts", () => ({
      intro: () => {},
      outro: () => {},
      note: () => {},
      select: async (_opts: any) => {
        selectCount++;
        if (selectCount === 1) return "standard";
        if (selectCount === 2) return "gpt-4o";
        return "standard";
      },
      text: async (opts: any) => {
        textCount++;
        if (textCount === 1) return "Mocked Role";
        if (textCount === 2) return "A mock role for testing";
        return opts.defaultValue ?? "mock";
      },
      confirm: async () => true,
      isCancel: () => false,
      cancel: (_msg?: string) => {},
    }));
  });

  afterEach(() => {
    process.chdir(originalCwd);
    rmSync(tmpDir, { recursive: true, force: true });
    if (origIsTTY !== undefined) {
      Object.defineProperty(process.stdin, "isTTY", {
        value: origIsTTY,
        configurable: true,
      });
    }
  });

  it("scaffolds a role through mocked interactive flow", async () => {
    const { init } = await import("../../../src/cli/commands/init.ts");
    await init("mock-role", false, undefined);

    const roleDir = join(tmpDir, "mock-role");
    expect(existsSync(join(roleDir, "role.yaml"))).toBe(true);
    expect(existsSync(join(roleDir, "PROMPT.md"))).toBe(true);

    const yaml = load(
      readFileSync(join(roleDir, "role.yaml"), "utf-8"),
    ) as Record<string, unknown>;
    expect(yaml.name).toBe("Mocked Role");
    expect(yaml.functions).toEqual(["plan", "execute", "loop"]);
    expect(yaml.model).toBe("gpt-4o");
  });
});


// ===========================================================================
// M11: template single source, YAML safety, safe subagent names, --yes args
// ===========================================================================

function templateRender(type: TemplateType, config: InitConfig): Map<string, string> {
  const out = new Map<string, string>();
  const render = (file: TemplateFile, context?: { subagentName?: string; subagentId?: string }) =>
    typeof file.content === "string" ? file.content : file.content(config, context);
  for (const file of templates[type].files) {
    if (file.relativePath.includes("{name}")) {
      for (const raw of config.subagentNames ?? []) {
        const validated = validateInitSubagentName(raw);
        if (!validated.ok) throw new Error(validated.error);
        out.set(
          file.relativePath.replace(/\{name\}/g, validated.value.normalized),
          render(file, {
            subagentName: validated.value.display,
            subagentId: validated.value.normalized,
          }),
        );
      }
      continue;
    }
    out.set(file.relativePath, render(file));
  }
  return out;
}

function listTree(root: string, rel = ""): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(join(root, rel), { withFileTypes: true })) {
    const child = rel === "" ? entry.name : `${rel}/${entry.name}`;
    if (entry.isDirectory()) results.push(...listTree(root, child));
    else results.push(child);
  }
  return results.sort();
}

describe("init templates single source (M11)", () => {
  it("generates role.yaml/PROMPT/README exactly from the template definitions", async () => {
    const root = mkdtempSync(join(tmpdir(), "rolebox-template-source-"));
    try {
      for (const type of ["minimal", "standard", "subagents"] as TemplateType[]) {
        const config = makeConfig({
          name: "Template Role",
          description: "Template description",
          model: "provider/model",
          subagentNames: type === "subagents" ? ["Researcher", "Reviewer"] : undefined,
        });
        expect(generateRoleYaml(config, type)).toBe(templateRender(type, config).get("role.yaml"));
        expect(generatePromptFile(config, type)).toBe(templateRender(type, config).get("PROMPT.md"));

        const expected = templateRender(type, config);
        const target = join(root, type);
        await scaffoldRole(target, config, type);
        const expectedPaths = [...expected.keys()].sort();
        expect(listTree(target)).toEqual(expectedPaths);
        for (const [path, content] of expected) {
          expect(readFileSync(join(target, path), "utf-8"), `${type}/${path}`).toBe(content);
        }
      }
      expect(listTree(join(root, "standard"))).toEqual([
        "PROMPT.md",
        "functions/README.md",
        "references/README.md",
        "role.yaml",
        "skills/README.md",
      ]);
      expect(listTree(join(root, "subagents"))).toEqual([
        "PROMPT.md",
        "functions/README.md",
        "references/README.md",
        "role.yaml",
        "skills/README.md",
        "subagents/README.md",
        "subagents/researcher/PROMPT.md",
        "subagents/researcher/role.yaml",
        "subagents/reviewer/PROMPT.md",
        "subagents/reviewer/role.yaml",
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("uses DEFAULT_FUNCTIONS for standard and subagents templates", () => {
    const config = makeConfig({ subagentNames: ["Researcher"] });
    for (const type of ["standard", "subagents"] as TemplateType[]) {
      const doc = load(generateRoleYaml(config, type)) as Record<string, any>;
      expect(doc.functions).toEqual(DEFAULT_FUNCTIONS);
      expect(doc.functions).toEqual(["plan", "execute", "loop"]);
    }
    const minimal = load(generateRoleYaml(config, "minimal")) as Record<string, any>;
    expect(minimal.functions).toBeUndefined();
  });

  it("dumps special characters as valid YAML that parses back exactly", async () => {
    const root = mkdtempSync(join(tmpdir(), "rolebox-template-yaml-"));
    try {
      const config = makeConfig({
        name: 'Team: "Lead" # not a comment',
        description: 'Line1: # "quoted"\nLine2 \\ end',
        model: "provider/model:tag#x",
        temperature: 0.25,
        subagentNames: ["Researcher"],
      });
      for (const type of ["minimal", "standard", "subagents"] as TemplateType[]) {
        const doc = load(generateRoleYaml(config, type)) as Record<string, any>;
        expect(doc.name).toBe(config.name);
        expect(doc.description).toBe(config.description);
        expect(doc.model).toBe(config.model);
        expect(doc.temperature).toBe(0.25);
        expect(doc.prompt_file).toBe("PROMPT.md");
        if (type === "subagents") {
          expect(doc.subagents).toEqual([
            { name: "Researcher", description: "Sub-agent: Researcher", prompt_file: "PROMPT.md" },
          ]);
        }

        const target = join(root, type);
        await scaffoldRole(target, config, type);
        const onDisk = load(readFileSync(join(target, "role.yaml"), "utf-8")) as Record<string, any>;
        expect(onDisk).toEqual(doc);
        if (type === "subagents") {
          const child = load(
            readFileSync(join(target, "subagents", "researcher", "role.yaml"), "utf-8"),
          ) as Record<string, any>;
          expect(child.name).toBe("Researcher");
          expect(child.model).toBe(config.model);
          expect(child.temperature).toBe(0.25);
          expect(child.description).toContain(config.name);
        }
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("init subagent name safety (M11)", () => {
  it("normalizes display names to directory-safe role ids", () => {
    expect(validateInitSubagentName("  Researcher  ")).toEqual({
      ok: true,
      value: { normalized: "researcher", display: "Researcher" },
    });
    expect(validateInitSubagentName("Code Reviewer")).toMatchObject({
      ok: true,
      value: { normalized: "code-reviewer", display: "Code Reviewer" },
    });
  });

  it.each([
    ["", /empty/],
    ["   ", /empty/],
    ["../evil", /path separator|ASCII/],
    ["a/b", /path separator/],
    ["a\\b", /path separator/],
    ["bad--name", /--/],
    ["bad\u0001name", /ASCII/],
    ["café", /ASCII/],
    ["a".repeat(101), /1–100/],
    ["CON", /reserved/i],
  ])("rejects %j", (input, pattern) => {
    const result = validateInitSubagentName(input);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatch(pattern);
  });

  it("rejects duplicate normalized names and escapes the error", async () => {
    const root = mkdtempSync(join(tmpdir(), "rolebox-sub-dupe-"));
    try {
      const target = join(root, "role");
      await expect(scaffoldRole(
        target,
        makeConfig({ subagentNames: ["Researcher", "researcher"] }),
        "subagents",
      )).rejects.toThrow(/Duplicate subagent name/);
      expect(existsSync(target)).toBe(false);
      expect(readdirSync(root)).toEqual([]);

      await expect(scaffoldRole(
        join(root, "hostile"),
        makeConfig({ subagentNames: ["../evil\u001b[31m"] }),
        "subagents",
      )).rejects.toThrow(/Invalid subagent name/);
      expect(existsSync(join(root, "hostile"))).toBe(false);
      expect(existsSync(join(root, "evil\u001b[31m"))).toBe(false);
      expect(existsSync(join(root, "..", "evil\u001b[31m"))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("rejects more than ten subagents during scaffolding", async () => {
    const root = mkdtempSync(join(tmpdir(), "rolebox-sub-count-"));
    try {
      const target = join(root, "role");
      await expect(scaffoldRole(
        target,
        makeConfig({ subagentNames: Array.from({ length: 11 }, (_, i) => `agent-${i}`) }),
        "subagents",
      )).rejects.toThrow(/at most 10/);
      expect(existsSync(target)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("init --yes --subagents (M11)", () => {
  let originalCwd: string;
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "rolebox-init-subs-"));
    originalCwd = process.cwd();
    process.chdir(tmpDir);
  });

  afterEach(() => {
    process.chdir(originalCwd);
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("creates normalized subagent directories and role entries from names", async () => {
    const { init } = await import("../../../src/cli/commands/init.ts");
    await init("team-lead", true, "subagents", "Researcher, reviewer");
    const roleDir = join(tmpDir, "team-lead");
    const rootDoc = load(readFileSync(join(roleDir, "role.yaml"), "utf-8")) as Record<string, any>;
    expect(rootDoc.subagents.map((s: any) => s.name)).toEqual(["Researcher", "reviewer"]);
    expect(rootDoc.functions).toEqual(DEFAULT_FUNCTIONS);
    expect(existsSync(join(roleDir, "subagents/researcher/role.yaml"))).toBe(true);
    expect(existsSync(join(roleDir, "subagents/reviewer/role.yaml"))).toBe(true);
    const subEntries = readdirSync(join(roleDir, "subagents"));
    expect(subEntries).toContain("researcher");
    expect(subEntries).not.toContain("Researcher");
    const child = load(
      readFileSync(join(roleDir, "subagents/researcher/role.yaml"), "utf-8"),
    ) as Record<string, any>;
    expect(child.name).toBe("Researcher");
    expect(child.prompt_file).toBe("PROMPT.md");
    expect(readFileSync(join(roleDir, "PROMPT.md"), "utf-8")).toContain("Researcher");
  });

  it("accepts array/repeated-flag shape and trims tokens", async () => {
    const { init } = await import("../../../src/cli/commands/init.ts");
    await init("team-array", true, "subagents", [" Researcher , Reviewer ", "Implementer"]);
    const roleDir = join(tmpDir, "team-array");
    for (const name of ["researcher", "reviewer", "implementer"]) {
      expect(existsSync(join(roleDir, "subagents", name, "role.yaml"))).toBe(true);
    }
    const doc = load(readFileSync(join(roleDir, "role.yaml"), "utf-8")) as Record<string, any>;
    expect(doc.subagents.map((s: any) => s.name)).toEqual(["Researcher", "Reviewer", "Implementer"]);
  });

  it("collects repeated --subagents, --subagent and inline comma values through citty parsing", async () => {
    const { default: initCommand } = await import("../../../src/cli/commands/init.ts");
    const c = captureLogs(async () => {
      await runCommand(initCommand, {
        rawArgs: [
          "team-mixed",
          "-y",
          "-t",
          "subagents",
          "--subagents",
          "Alpha",
          "--subagent",
          "Beta",
          "--subagents=Gamma,Delta",
        ],
      });
    });
    await c.run();

    const roleDir = join(tmpDir, "team-mixed");
    const doc = load(readFileSync(join(roleDir, "role.yaml"), "utf-8")) as Record<string, any>;
    expect(doc.subagents.map((s: any) => s.name)).toEqual(["Alpha", "Beta", "Gamma", "Delta"]);
    for (const normalized of ["alpha", "beta", "gamma", "delta"]) {
      expect(existsSync(join(roleDir, "subagents", normalized, "role.yaml"))).toBe(true);
    }
    expect(c.logs.some((line) => String(line).includes("Created"))).toBe(true);
  });

  it.each([
    [
      "duplicate across repeated flags",
      ["team-dupe", "-y", "-t", "subagents", "--subagents", "Alpha", "--subagent", "alpha"],
      /Duplicate subagent name/,
    ],
    [
      "path traversal",
      ["team-traversal", "-y", "-t", "subagents", "--subagents", "../evil"],
      /Invalid subagent name/,
    ],
    [
      "empty repeated value",
      ["team-empty", "-y", "-t", "subagents", "--subagents=Alpha", "--subagent="],
      /empty subagent name/,
    ],
    [
      "missing flag value",
      ["team-missing", "-y", "-t", "subagents", "--subagents"],
      /empty subagent name/,
    ],
  ])("rejects %s through citty parsing before writing", async (_label, rawArgs, pattern) => {
    const { default: initCommand } = await import("../../../src/cli/commands/init.ts");
    await expect(runCommand(initCommand, { rawArgs })).rejects.toThrow(pattern);
    expect(readdirSync(tmpDir)).toEqual([]);
  });

  it("rejects more than ten names across repeated flags before writing", async () => {
    const { default: initCommand } = await import("../../../src/cli/commands/init.ts");
    const rawArgs = ["team-many", "-y", "-t", "subagents"];
    for (let i = 0; i < 11; i++) rawArgs.push("--subagents", `a${i}`);
    await expect(runCommand(initCommand, { rawArgs })).rejects.toThrow(/at most 10/);
    expect(readdirSync(tmpDir)).toEqual([]);
  });

  it.each([
    ["missing names", "no-subs", "subagents", undefined, /requires at least one/],
    ["empty token", "empty-token", "subagents", "a,,b", /empty subagent name/],
    ["path traversal", "path-subs", "subagents", "../evil", /Invalid subagent name/],
    ["duplicate normalized", "dupe-subs", "subagents", "Researcher,researcher", /Duplicate subagent name/],
    ["wrong template", "wrong-template", "standard", "researcher", /only supported with `--template subagents`/],
    ["too many", "too-many", "subagents", Array.from({ length: 11 }, (_, i) => `a${i}`).join(","), /at most 10/],
  ])("rejects %s before writing anything", async (_label, name, template, subagents, pattern) => {
    const { init } = await import("../../../src/cli/commands/init.ts");
    await expect(init(name, true, template, subagents)).rejects.toThrow(pattern);
    expect(existsSync(join(tmpDir, name))).toBe(false);
    expect(readdirSync(tmpDir)).toEqual([]);
  });
});

resetBeforeEach(() => vi.resetModules());
