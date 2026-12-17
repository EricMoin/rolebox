import { afterEach, afterAll, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { discoverRoles, __setLoggerForTest } from "../../src/loader/role-loader.js";
import { createSubLogger } from "../../src/logger.ts";
import { createDirSymlink } from "../helpers/symlink.ts";

const capturedLogs: unknown[][] = [];

__setLoggerForTest({
  warn: (...args: unknown[]) => { capturedLogs.push(args); },
  debug: () => {},
  error: (...args: unknown[]) => { capturedLogs.push(args); },
  info: (...args: unknown[]) => { capturedLogs.push(args); },
  silly: () => {},
  trace: () => {},
  fatal: () => {},
  getSubLogger: () => ({}),
  attachTransport: () => {},
} as never);

afterAll(() => {
  __setLoggerForTest(createSubLogger("role-loader"));
});

let tmpDir: string;

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), "rolebox-loader-hardening-"));
  capturedLogs.length = 0;
});

afterEach(() => {
  rmSync(tmpDir, { recursive: true, force: true });
});

function writeRole(roleName: string, content: string): string {
  const roleDir = join(tmpDir, roleName);
  mkdirSync(roleDir, { recursive: true });
  const yamlPath = join(roleDir, "role.yaml");
  writeFileSync(yamlPath, content, "utf-8");
  return yamlPath;
}

function logText(): string {
  return capturedLogs
    .flat()
    .map((entry) => (typeof entry === "string" ? entry : JSON.stringify(entry)))
    .join("\n");
}

describe("role.yaml field validation", () => {
  it("rejects malformed scalar/record fields and filters invalid array entries", async () => {
    writeRole("hostile", JSON.stringify({
      name: "Hostile Role",
      description: { nested: true },
      prompt: "Still loads with validated fields",
      permission: ["Read"],
      references: {
        ok: "references/guide.md",
        escape: "../outside.md",
        malformed: 42,
      },
      hooks: [],
      copilot: [],
      functions: ["plan", 42, "../escape"],
      disable_functions: [false, "execute"],
      auto_activate: [null, "plan", "bad/name"],
      exports: [123, "../role", "helper"],
      open_roles: ["..", "other-role"],
    }));

    const config = (await discoverRoles(tmpDir)).get("hostile");
    expect(config).toBeDefined();
    expect(config!.description).toBe("");
    expect(config).not.toHaveProperty("permission");
    expect(config).not.toHaveProperty("hooks");
    expect(config).not.toHaveProperty("copilot");
    expect(config!.references).toEqual({ ok: "references/guide.md" });
    expect(config!.functions).toEqual(["plan"]);
    expect(config!.disable_functions).toEqual(["execute"]);
    expect(config!.auto_activate).toEqual(["plan"]);
    expect(config!.exports).toEqual(["helper"]);
    expect(config!.open_roles).toEqual(["other-role"]);
    const logs = logText();
    expect(logs).toContain("description");
    expect(logs).toContain("../escape");
    expect(logs).toContain("references.escape");
    expect(logs).toContain("permission");
    expect(logs).toContain("hooks");
    expect(logs).toContain("copilot");
  });

  it("keeps well-formed rich fields intact", async () => {
    writeRole("rich", JSON.stringify({
      name: "Rich Role",
      description: "Plain description",
      prompt: "Rich prompt",
      permission: { allow: ["Read"], deny: ["Bash"] },
      references: {
        guide: { path: "references/guide.md", description: "Guide" },
      },
      hooks: {
        builtin: { session_error: true },
        custom: [{
          name: "audit",
          events: ["tool.execute.after"],
          module: "hooks/audit.js",
          priority: 10,
          phase: "after",
        }],
      },
      copilot: { draft: { enabled: true } },
      functions: ["plan"],
      disable_functions: ["execute"],
      auto_activate: ["plan"],
      exports: ["helper"],
      open_roles: ["other"],
    }));

    const config = (await discoverRoles(tmpDir)).get("rich");
    expect(config).toBeDefined();
    expect(config!.description).toBe("Plain description");
    expect(config!.permission).toEqual({ allow: ["Read"], deny: ["Bash"] });
    expect(config!.references).toEqual({
      guide: { path: "references/guide.md", description: "Guide" },
    });
    expect(config!.hooks?.builtin).toEqual({ session_error: true });
    expect(config!.hooks?.custom?.[0]?.name).toBe("audit");
    expect(config!.copilot?.draft?.enabled).toBe(true);
    expect(config!.functions).toEqual(["plan"]);
    expect(config!.disable_functions).toEqual(["execute"]);
    expect(config!.auto_activate).toEqual(["plan"]);
    expect(config!.exports).toEqual(["helper"]);
    expect(config!.open_roles).toEqual(["other"]);
    expect(capturedLogs).toEqual([]);
  });

  it("skips a role whose prompt_file escapes the role directory", async () => {
    writeFileSync(join(tmpDir, "outside.md"), "outside secret", "utf-8");
    writeRole("escape-prompt", "name: Escape\nprompt_file: ../outside.md\n");
    const roles = await discoverRoles(tmpDir);
    expect(roles.has("escape-prompt")).toBe(false);
    expect(logText()).toContain("prompt_file");
    expect(logText()).toContain("role directory");
  });

  it.skipIf(process.platform === "win32")("skips a prompt_file symlink that escapes the role directory", async () => {
    const outside = join(tmpDir, "outside-secret.md");
    writeFileSync(outside, "secret", "utf-8");
    const roleDir = join(tmpDir, "linked-prompt");
    mkdirSync(roleDir, { recursive: true });
    symlinkSync(outside, join(roleDir, "prompt.md"));
    writeFileSync(join(roleDir, "role.yaml"), "name: Linked\nprompt_file: ./prompt.md\n", "utf-8");

    const roles = await discoverRoles(tmpDir);
    expect(roles.has("linked-prompt")).toBe(false);
    expect(logText()).toContain("prompt_file");
  });

  it("loads a role directory linked to a shared role source", async () => {
    const outsideRoot = mkdtempSync(join(tmpdir(), "rolebox-loader-linked-"));
    try {
      const source = join(outsideRoot, "shared-role");
      mkdirSync(source, { recursive: true });
      writeFileSync(join(source, "role.yaml"), "name: Linked\nprompt: linked\n", "utf-8");
      createDirSymlink(source, join(tmpDir, "linked-role"));

      const roles = await discoverRoles(tmpDir);
      expect(roles.has("linked-role")).toBe(true);
      expect(roles.get("linked-role")?.name).toBe("Linked");
    } finally {
      rmSync(outsideRoot, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32")("skips a role.yaml symlink that escapes the role directory", async () => {
    const outsideRoot = mkdtempSync(join(tmpdir(), "rolebox-loader-outside-"));
    try {
      const normal = join(tmpDir, "normal");
      mkdirSync(normal, { recursive: true });
      writeFileSync(join(normal, "role.yaml"), "name: Normal\nprompt: ok\n", "utf-8");
      const outsideYaml = join(outsideRoot, "outside-role.yaml");
      writeFileSync(outsideYaml, "name: Linked YAML\nprompt: secret\n", "utf-8");
      const linkedYamlRole = join(tmpDir, "linked-yaml");
      mkdirSync(linkedYamlRole, { recursive: true });
      symlinkSync(outsideYaml, join(linkedYamlRole, "role.yaml"));

      const roles = await discoverRoles(tmpDir);
      expect(roles.has("linked-yaml")).toBe(false);
      expect(roles.has("normal")).toBe(true);
    } finally {
      rmSync(outsideRoot, { recursive: true, force: true });
    }
  });

  it("skips roles with circular YAML aliases without overflowing the stack", async () => {
    writeRole(
      "cyclic",
      "name: Cyclic\nprompt: cycle\nextra: &cycle\n  self: *cycle\n",
    );
    writeRole("good", "name: Good\nprompt: good\n");

    const roles = await discoverRoles(tmpDir);
    expect(roles.has("cyclic")).toBe(false);
    expect(roles.has("good")).toBe(true);
    expect(logText()).toMatch(/circular|structure/i);
  });
});

describe("subagent validation hardening", () => {
  it("rejects unsafe names, prompt_file escapes and filters invalid fields", async () => {
    writeFileSync(join(tmpDir, "outside.md"), "outside secret", "utf-8");
    writeRole("parent", JSON.stringify({
      name: "Parent",
      prompt: "Parent prompt",
      subagents: [
        { name: "../../escape", prompt: "bad" },
        { name: "a/b", prompt: "bad" },
        { name: "a- b", prompt: "bad" },
        { name: " padded ", prompt: "bad" },
        { name: "File Escape", prompt_file: "../outside.md" },
        {
          name: "Evidence Reader",
          description: { wrong: true },
          prompt: "Read evidence",
          permission: ["Read"],
          functions: ["plan", 5, "../bad"],
          disable_functions: ["execute", null],
          auto_activate: [{}, "plan"],
        },
      ],
    }));

    const config = (await discoverRoles(tmpDir)).get("parent");
    expect(config).toBeDefined();
    expect(config!.subagents).toHaveLength(1);
    const child = config!.subagents![0]!;
    expect(child.name).toBe("Evidence Reader");
    expect(child.description).toBe("");
    expect(child).not.toHaveProperty("permission");
    expect(child.functions).toEqual(["plan"]);
    expect(child.disable_functions).toEqual(["execute"]);
    expect(child.auto_activate).toEqual(["plan"]);
    const logs = logText();
    expect(logs).toContain("../../escape");
    expect(logs).toContain("a- b");
    expect(logs).toContain("prompt_file");
  });

  it("rejects a file-based subagent with a traversal name", async () => {
    writeRole("parent", "name: Parent\nprompt: Parent\n");
    const subDir = join(tmpDir, "parent", "subagents", "evil");
    mkdirSync(subDir, { recursive: true });
    writeFileSync(
      join(subDir, "role.yaml"),
      JSON.stringify({ name: "../../escape", prompt: "bad" }),
      "utf-8",
    );
    const config = (await discoverRoles(tmpDir)).get("parent");
    expect(config!.subagents).toBeUndefined();
    expect(logText()).toContain("--");
  });

  it("bounds inline nested subagent parsing at max depth 3", async () => {
    const level4 = { name: "Level Four", prompt: "four" };
    const level3 = { name: "Level Three", prompt: "three", subagents: [level4] };
    const level2 = { name: "Level Two", prompt: "two", subagents: [level3] };
    const level1 = { name: "Level One", prompt: "one", subagents: [level2] };
    writeRole("deep", JSON.stringify({
      name: "Deep",
      prompt: "Deep prompt",
      subagents: [level1],
    }));

    const config = (await discoverRoles(tmpDir)).get("deep");
    expect(config).toBeDefined();
    const one = config!.subagents![0]!;
    expect(one.name).toBe("Level One");
    const two = one.subagents![0]!;
    expect(two.name).toBe("Level Two");
    const three = two.subagents![0]!;
    expect(three.name).toBe("Level Three");
    expect(three.subagents ?? []).toHaveLength(0);
    expect(logText()).toContain("max depth");
  });

  it.skipIf(process.platform === "win32")("rejects a symlinked file-based subagent directory outside the role", async () => {
    writeRole("parent", "name: Parent\nprompt: Parent\n");
    const outside = join(tmpDir, "outside-subagent");
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, "role.yaml"), "name: Escaped\nprompt: secret\n", "utf-8");
    mkdirSync(join(tmpDir, "parent", "subagents"), { recursive: true });
    symlinkSync(outside, join(tmpDir, "parent", "subagents", "escaped"), "dir");

    const config = (await discoverRoles(tmpDir)).get("parent");
    expect(config).toBeDefined();
    expect(config!.subagents).toBeUndefined();
  });

  it.skipIf(process.platform === "win32")("rejects a subagent prompt_file symlink escape", async () => {
    const outside = join(tmpDir, "secret.md");
    writeFileSync(outside, "secret", "utf-8");
    const roleDir = join(tmpDir, "linked-child");
    mkdirSync(roleDir, { recursive: true });
    symlinkSync(outside, join(roleDir, "child-prompt.md"));
    writeFileSync(join(roleDir, "role.yaml"), JSON.stringify({
      name: "Linked Child",
      prompt: "Parent",
      subagents: [{ name: "Child", prompt_file: "./child-prompt.md" }],
    }), "utf-8");

    const config = (await discoverRoles(tmpDir)).get("linked-child");
    expect(config).toBeDefined();
    expect(config!.subagents).toBeUndefined();
    expect(logText()).toContain("prompt_file");
  });
});

describe("resolveRolePrompt compatibility", () => {
  it("still accepts inline prompts and valid prompt_file", async () => {
    const roleDir = join(tmpDir, "valid-file");
    mkdirSync(roleDir, { recursive: true });
    writeFileSync(join(roleDir, "prompt.md"), "from file", "utf-8");
    writeFileSync(join(roleDir, "role.yaml"), "name: Valid\nprompt_file: ./prompt.md\n", "utf-8");
    const config = (await discoverRoles(tmpDir)).get("valid-file");
    expect(config?.prompt).toBe("from file");
  });
});
