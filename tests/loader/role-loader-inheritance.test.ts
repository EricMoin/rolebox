import { describe, it, expect } from "vitest";
import { applyInheritance, discoverRoles } from "../../src/loader/role-loader.js";
import type { RoleConfig, SubAgentConfig } from "../../src/types.ts";
import {
  registerRoleLoaderFixture,
  tmpDir,
  writeRoleYaml,
  writeSubagentYaml,
} from "./helpers/role-loader-fixture.ts";

registerRoleLoaderFixture();

describe("applyInheritance", () => {
  function makeParent(overrides: Partial<RoleConfig> = {}): RoleConfig {
    return {
      name: "Parent",
      description: "Parent role",
      prompt: "You are the parent.",
      ...overrides,
    };
  }

  function makeChild(overrides: Partial<SubAgentConfig> = {}): SubAgentConfig {
    return {
      name: "Child",
      description: "Child agent",
      prompt: "You are the child.",
      ...overrides,
    };
  }

  it("inherits model from parent when child omits it", () => {
    const parent = makeParent({ model: "gpt-4" });
    const child = makeChild();
    const result = applyInheritance(parent, child);
    expect(result.model).toBe("gpt-4");
  });

  it("child model overrides parent model", () => {
    const parent = makeParent({ model: "gpt-4" });
    const child = makeChild({ model: "claude-3" });
    const result = applyInheritance(parent, child);
    expect(result.model).toBe("claude-3");
  });

  it("inherits temperature from parent when child omits it", () => {
    const parent = makeParent({ temperature: 0.5 });
    const child = makeChild();
    const result = applyInheritance(parent, child);
    expect(result.temperature).toBe(0.5);
  });

  it("child temperature overrides parent temperature", () => {
    const parent = makeParent({ temperature: 0.5 });
    const child = makeChild({ temperature: 0.8 });
    const result = applyInheritance(parent, child);
    expect(result.temperature).toBe(0.8);
  });

  it("inherits top_p from parent when child omits it", () => {
    const parent = makeParent({ top_p: 0.9 });
    const child = makeChild();
    const result = applyInheritance(parent, child);
    expect(result.top_p).toBe(0.9);
  });

  it("child top_p overrides parent top_p", () => {
    const parent = makeParent({ top_p: 0.9 });
    const child = makeChild({ top_p: 0.5 });
    const result = applyInheritance(parent, child);
    expect(result.top_p).toBe(0.5);
  });

  it("inherits permission from parent when child omits it", () => {
    const parent = makeParent({ permission: { allow: ["Read"] } });
    const child = makeChild();
    const result = applyInheritance(parent, child);
    expect(result.permission).toEqual({ allow: ["Read"] });
  });

  it("inherits tools from parent when child omits it", () => {
    const parent = makeParent({ tools: { Bash: false } });
    const child = makeChild();
    const result = applyInheritance(parent, child);
    expect(result.tools).toEqual({ Bash: false });
  });

  it("inherits color from parent when child omits it", () => {
    const parent = makeParent({ color: "#ff0000" });
    const child = makeChild();
    const result = applyInheritance(parent, child);
    expect(result.color).toBe("#ff0000");
  });

  it("inherits variant from parent when child omits it", () => {
    const parent = makeParent({ variant: "turbo" });
    const child = makeChild();
    const result = applyInheritance(parent, child);
    expect(result.variant).toBe("turbo");
  });

  it("child variant overrides parent variant", () => {
    const parent = makeParent({ variant: "turbo" });
    const child = makeChild({ variant: "normal" });
    const result = applyInheritance(parent, child);
    expect(result.variant).toBe("normal");
  });

  it("returns undefined for model when neither parent nor child has it", () => {
    const parent = makeParent();
    const child = makeChild();
    const result = applyInheritance(parent, child);
    expect(result.model).toBeUndefined();
    expect("model" in result).toBe(false);
  });

  it("does NOT inherit name from parent", () => {
    const parent = makeParent({ name: "ParentName" });
    const child = makeChild({ name: "ChildName" });
    const result = applyInheritance(parent, child);
    expect(result.name).toBe("ChildName");
  });

  it("does NOT inherit description from parent", () => {
    const parent = makeParent({ description: "Parent description" });
    const child = makeChild({ description: "Child description" });
    const result = applyInheritance(parent, child);
    expect(result.description).toBe("Child description");
  });

  it("does NOT inherit prompt from parent", () => {
    const parent = makeParent({ prompt: "Parent prompt" });
    const child = makeChild({ prompt: "Child prompt" });
    const result = applyInheritance(parent, child);
    expect(result.prompt).toBe("Child prompt");
  });

  it("does NOT inherit skills from parent", () => {
    const parent = makeParent({ skills: ["parent-skill"] });
    const child = makeChild();
    const result = applyInheritance(parent, child);
    expect(result.skills).toBeUndefined();
    expect("skills" in result).toBe(false);
  });

  it("does NOT inherit opencode_skills from parent", () => {
    const parent = makeParent({ opencode_skills: ["global-skill"] });
    const child = makeChild();
    const result = applyInheritance(parent, child);
    expect(result.opencode_skills).toBeUndefined();
    expect("opencode_skills" in result).toBe(false);
  });

  it("does NOT inherit functions from parent", () => {
    const parent = makeParent({ functions: ["plan"] });
    const child = makeChild();
    const result = applyInheritance(parent, child);
    expect(result.functions).toBeUndefined();
    expect("functions" in result).toBe(false);
  });

  it("does NOT inherit disable_functions from parent", () => {
    const parent = makeParent({ disable_functions: ["execute"] });
    const child = makeChild();
    const result = applyInheritance(parent, child);
    expect(result.disable_functions).toBeUndefined();
    expect("disable_functions" in result).toBe(false);
  });

  it("preserves child prompt_file without inheriting from parent", () => {
    const parent = makeParent({ prompt_file: "./parent-prompt.md" });
    const child = makeChild({ prompt_file: "./child-prompt.md" });
    const result = applyInheritance(parent, child);
    expect(result.prompt_file).toBe("./child-prompt.md");
  });

  it("child prompt_file is undefined when child has none (not inherited)", () => {
    const parent = makeParent({ prompt_file: "./parent-prompt.md" });
    const child = makeChild();
    const result = applyInheritance(parent, child);
    expect(result.prompt_file).toBeUndefined();
    expect("prompt_file" in result).toBe(false);
  });

  it("child keeps its own skills when set", () => {
    const parent = makeParent({ skills: ["parent-skill"] });
    const child = makeChild({ skills: ["child-skill"] });
    const result = applyInheritance(parent, child);
    expect(result.skills).toEqual(["child-skill"]);
  });

  it("child keeps its own functions when set", () => {
    const parent = makeParent({ functions: ["plan"] });
    const child = makeChild({ functions: ["review"] });
    const result = applyInheritance(parent, child);
    expect(result.functions).toEqual(["review"]);
  });

  it("inherits multiple fields simultaneously", () => {
    const parent = makeParent({
      model: "gpt-4",
      temperature: 0.3,
      color: "#00ff00",
      permission: { allow: ["Read"] },
    });
    const child = makeChild({ temperature: 0.7 });
    const result = applyInheritance(parent, child);
    expect(result.model).toBe("gpt-4");
    expect(result.temperature).toBe(0.7);
    expect(result.color).toBe("#00ff00");
    expect(result.permission).toEqual({ allow: ["Read"] });
  });
});

describe("discoverRoles with inheritance", () => {
  it("inline subagent inherits parent model", async () => {
    await writeRoleYaml(
      "parent",
      [
        "name: Parent",
        "description: Has subagents",
        "prompt: I am the parent.",
        "model: gpt-4",
        "subagents:",
        "  - name: Child",
        '    description: "Child agent"',
        '    prompt: "I am the child."',
      ].join("\n"),
    );

    const roles = await discoverRoles(tmpDir);
    expect(roles.size).toBe(1);
    const config = roles.get("parent")!;
    expect(config.subagents).toBeDefined();
    expect(config.subagents![0].model).toBe("gpt-4");
  });

  it("inline subagent explicit model overrides parent model", async () => {
    await writeRoleYaml(
      "parent",
      [
        "name: Parent",
        "description: Has subagents",
        "prompt: I am the parent.",
        "model: gpt-4",
        "subagents:",
        "  - name: Child",
        '    description: "Child agent"',
        '    prompt: "I am the child."',
        "    model: claude-3",
      ].join("\n"),
    );

    const roles = await discoverRoles(tmpDir);
    expect(roles.size).toBe(1);
    const config = roles.get("parent")!;
    expect(config.subagents).toBeDefined();
    expect(config.subagents![0].model).toBe("claude-3");
  });

  it("file-based subagent inherits parent temperature", async () => {
    await writeRoleYaml(
      "parent",
      "name: Parent\ndescription: Has subagents\nprompt: I am the parent.\ntemperature: 0.3\n",
    );
    await writeSubagentYaml(
      "parent",
      "helper",
      "name: Helper\ndescription: Helps out\nprompt: I am the helper.\n",
    );

    const roles = await discoverRoles(tmpDir);
    expect(roles.size).toBe(1);
    const config = roles.get("parent")!;
    expect(config.subagents).toBeDefined();
    expect(config.subagents![0].temperature).toBe(0.3);
  });

  it("file-based subagent explicit permission overrides parent", async () => {
    await writeRoleYaml(
      "parent",
      [
        "name: Parent",
        "description: Has subagents",
        "prompt: I am the parent.",
        "permission:",
        "  allow:",
        "    - Read",
      ].join("\n"),
    );
    await writeSubagentYaml(
      "parent",
      "helper",
      [
        "name: Helper",
        "description: Helps out",
        "prompt: I am the helper.",
        "permission:",
        "  allow:",
        "    - Bash",
      ].join("\n"),
    );

    const roles = await discoverRoles(tmpDir);
    expect(roles.size).toBe(1);
    const config = roles.get("parent")!;
    expect(config.subagents).toBeDefined();
    expect(config.subagents![0].permission).toEqual({ allow: ["Bash"] });
  });
});
