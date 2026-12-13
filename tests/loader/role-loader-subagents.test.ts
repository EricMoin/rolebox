import { describe, it, expect } from "vitest";
import { mkdirSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { discoverRoles } from "../../src/loader/role-loader.js";
import {
  capturedLogs,
  FIXED_HOME,
  registerRoleLoaderFixture,
  tmpDir,
  writeRoleYaml,
  writeSubagentYaml,
} from "./helpers/role-loader-fixture.ts";

registerRoleLoaderFixture();

describe("discoverRoles", () => {
  it("loads each role's own tool preloads through inline, nested and directory declarations", async () => {
    await writeRoleYaml("director", [
      "name: Director", "prompt: Coordinate", "tool_preload: [read, graph_declare, read]",
      "tools: { write: false }", "subagents:",
      "  - name: Review", "    prompt: Review", "    subagents:",
      "      - name: Check", "        prompt: Check", "        tool_preload: []",
    ].join("\n"));
    await writeSubagentYaml("director", "design", [
      "name: Design", "prompt: Design", "tool_preload: [read, write]", "tools: { write: true }",
    ].join("\n"));
    const role = (await discoverRoles(tmpDir)).get("director")!;
    expect(role.tool_preload).toEqual(["read", "graph_declare"]);
    expect(role.tools).toEqual({ write: false });
    const review = role.subagents!.find(child => child.name === "Review")!;
    expect(review).not.toHaveProperty("tool_preload");
    expect(review.subagents![0].tool_preload).toEqual([]);
    expect(role.subagents!.find(child => child.name === "Design")).toMatchObject({
      tool_preload: ["read", "write"], tools: { write: true },
    });
  });

  it.each([null, "read", ["read", 3], [""], ["browse_*"], ["read write"], Array(33).fill("read")].map(raw => ({ raw })))(
    "warns and ignores malformed tool_preload (case $#) without dropping the role or its tools",
    async ({ raw }) => {
      await writeRoleYaml("review", JSON.stringify({
        name: "Review", prompt: "Review", tools: { write: false }, tool_preload: raw,
      }));
      const role = (await discoverRoles(tmpDir)).get("review");
      expect(role?.tools).toEqual({ write: false });
      expect(role).not.toHaveProperty("tool_preload");
      expect(capturedLogs.flat().some(message => String(message).includes("tool_preload"))).toBe(true);
    },
  );

  it("matches inline and file subagents by canonical ID while retaining inline precedence", async () => {
    await writeRoleYaml("reviewer", [
      "name: Reviewer", "description: Reviews changes", "prompt: Review", "subagents:",
      "  - name: Evidence Reader", "    description: Inline reader", "    prompt: Inline instructions", "",
    ].join("\n"));
    await writeSubagentYaml("reviewer", "evidence-reader", "name: evidence-reader\ndescription: Directory reader\nprompt: Directory instructions\n");
    const config = (await discoverRoles(tmpDir)).get("reviewer")!;
    expect(config.subagents).toHaveLength(1);
    expect(config.subagents![0].prompt).toBe("Inline instructions");
  });

  it("logs when an inline subagent shadows a file-based definition", async () => {
    await writeRoleYaml("reviewer", [
      "name: Reviewer", "prompt: Review", "subagents:",
      "  - name: Evidence Reader", "    prompt: Inline instructions", "",
    ].join("\n"));
    await writeSubagentYaml(
      "reviewer",
      "evidence-reader",
      "name: evidence-reader\ndescription: Directory reader\nprompt: Directory instructions\n",
    );

    const config = (await discoverRoles(tmpDir)).get("reviewer")!;

    expect(config.subagents).toHaveLength(1);
    expect(config.subagents![0].prompt).toBe("Inline instructions");
    expect(capturedLogs.flat().map(String).join("\n")).toContain("shadowed");
  });

  it("parses valid inline subagents into config.subagents", async () => {
    await writeRoleYaml(
      "parent",
      [
        "name: Parent Role",
        "description: Has subagents",
        "prompt: You are the parent.",
        "subagents:",
        "  - name: Child",
        '    description: "A child agent"',
        '    prompt: "You are the child."',
      ].join("\n"),
    );

    const roles = await discoverRoles(tmpDir);

    expect(roles.size).toBe(1);
    const config = roles.get("parent")!;
    expect(config.subagents).toBeDefined();
    expect(config.subagents!.length).toBe(1);
    expect(config.subagents![0].name).toBe("Child");
    expect(config.subagents![0].description).toBe("A child agent");
    expect(config.subagents![0].prompt).toBe("You are the child.");
  });

  it("loads subagent prompt from prompt_file relative to parent YAML dir", async () => {
    const roleDir = join(tmpDir, "parent");
    mkdirSync(roleDir, { recursive: true });
    await writeFile(
      join(roleDir, "child-prompt.md"),
      "You are the child from file.",
      "utf-8",
    );
    await writeFile(
      join(roleDir, "role.yaml"),
      [
        "name: Parent Role",
        "description: Has file-based subagent",
        "prompt: You are the parent.",
        "subagents:",
        "  - name: FileChild",
        '    description: "A file-based child"',
        "    prompt_file: ./child-prompt.md",
      ].join("\n"),
      "utf-8",
    );

    const roles = await discoverRoles(tmpDir);

    expect(roles.size).toBe(1);
    const config = roles.get("parent")!;
    expect(config.subagents).toBeDefined();
    expect(config.subagents!.length).toBe(1);
    expect(config.subagents![0].name).toBe("FileChild");
    expect(config.subagents![0].prompt).toBe("You are the child from file.");
    expect(config.subagents![0].prompt_file).toBe("./child-prompt.md");
  });

  it("skips subagent missing name, parent still loads", async () => {
    await writeRoleYaml(
      "parent",
      [
        "name: Parent Role",
        "description: Has broken subagent",
        "prompt: You are the parent.",
        "subagents:",
        "  - description: No name here",
        '    prompt: "I have no name."',
      ].join("\n"),
    );

    const roles = await discoverRoles(tmpDir);

    expect(roles.size).toBe(1);
    const config = roles.get("parent")!;
    expect(config.subagents).toBeUndefined();
    const warnings = capturedLogs as string[][]
    expect(
      warnings.some(
        (c) =>
          c[0].includes("parent") && c[0].includes('"name"'),
      ),
    ).toBe(true);
  });

  it("skips subagent missing prompt and prompt_file", async () => {
    await writeRoleYaml(
      "parent",
      [
        "name: Parent Role",
        "description: Has promptless subagent",
        "prompt: You are the parent.",
        "subagents:",
        "  - name: Silent",
        '    description: "No prompt at all"',
      ].join("\n"),
    );

    const roles = await discoverRoles(tmpDir);

    expect(roles.size).toBe(1);
    const config = roles.get("parent")!;
    expect(config.subagents).toBeUndefined();
    const warnings = capturedLogs as string[][]
    expect(
      warnings.some(
        (c) =>
          c[0].includes("Silent") && c[0].includes("prompt"),
      ),
    ).toBe(true);
  });

  it("preserves nested subagents from subagent with warning", async () => {
    await writeRoleYaml(
      "parent",
      [
        "name: Parent Role",
        "description: Has nested subagents",
        "prompt: You are the parent.",
        "subagents:",
        "  - name: Nested",
        '    description: "Has own subagents"',
        '    prompt: "I have nested subagents."',
        "    subagents:",
        "      - name: Grandchild",
        '        prompt: "I am too deep."',
      ].join("\n"),
    );

    const roles = await discoverRoles(tmpDir);

    expect(roles.size).toBe(1);
    const config = roles.get("parent")!;
    expect(config.subagents).toBeDefined();
    expect(config.subagents!.length).toBe(1);
    expect(config.subagents![0].name).toBe("Nested");
    // Nested subagents are now preserved
    expect("subagents" in (config.subagents![0] as object)).toBe(true);
    expect(config.subagents![0].subagents!.length).toBe(1);
    expect(config.subagents![0].subagents![0].name).toBe("Grandchild");
    const warnings = capturedLogs as string[][]
    expect(
      warnings.some(
        (c) =>
          c[0].includes("Nested") && c[0].includes("Preserving"),
      ),
    ).toBe(true);
  });

  it("skips subagent with -- in name", async () => {
    await writeRoleYaml(
      "parent",
      [
        "name: Parent Role",
        "description: Has bad-name subagent",
        "prompt: You are the parent.",
        "subagents:",
        "  - name: bad--name",
        '    description: "Has double dash"',
        '    prompt: "I have a bad name."',
      ].join("\n"),
    );

    const roles = await discoverRoles(tmpDir);

    expect(roles.size).toBe(1);
    const config = roles.get("parent")!;
    expect(config.subagents).toBeUndefined();
    const warnings = capturedLogs as string[][]
    expect(
      warnings.some(
        (c) =>
          c[0].includes("bad--name") && c[0].includes("--"),
      ),
    ).toBe(true);
  });

  it("does not add subagents field when subagents list is empty", async () => {
    await writeRoleYaml(
      "parent",
      [
        "name: Parent Role",
        "description: Has empty subagents",
        "prompt: You are the parent.",
        "subagents: []",
      ].join("\n"),
    );

    const roles = await discoverRoles(tmpDir);

    expect(roles.size).toBe(1);
    const config = roles.get("parent")!;
    expect(config.subagents).toBeUndefined();
  });

  it("resolves env vars in subagent fields via resolveEnvVarsDeep", async () => {
    const home = FIXED_HOME;
    await writeRoleYaml(
      "parent",
      [
        "name: Parent Role",
        "description: Has env-aware subagent",
        "prompt: You are the parent.",
        "subagents:",
        "  - name: EnvChild",
        '    description: "Knows env"',
        '    prompt: "Home is {env:HOME}"',
      ].join("\n"),
    );

    const roles = await discoverRoles(tmpDir);

    expect(roles.size).toBe(1);
    const config = roles.get("parent")!;
    expect(config.subagents).toBeDefined();
    expect(config.subagents![0].prompt).toBe(`Home is ${home}`);
  });

  describe("file-based subagent discovery", () => {
    it("discovers and parses a file-based subagent from subagents/{name}/role.yaml", async () => {
      await writeRoleYaml(
        "parent",
        "name: Parent\ndescription: Has file subagent\nprompt: I am the parent.\n",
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
      expect(config.subagents!.length).toBe(1);
      expect(config.subagents![0].name).toBe("Helper");
      expect(config.subagents![0].description).toBe("Helps out");
      expect(config.subagents![0].prompt).toBe("I am the helper.");
    });

    it("resolves prompt_file in file-based subagent relative to subagent directory", async () => {
      await writeRoleYaml(
        "parent",
        "name: Parent\ndescription: Has file subagent\nprompt: I am the parent.\n",
      );
      const subDir = join(tmpDir, "parent", "subagents", "filer");
      mkdirSync(subDir, { recursive: true });
      await writeFile(join(subDir, "instructions.md"), "Helper prompt from file.", "utf-8");
      await writeFile(
        join(subDir, "role.yaml"),
        "name: Filer\ndescription: File-based\nprompt_file: ./instructions.md\n",
        "utf-8",
      );

      const roles = await discoverRoles(tmpDir);

      expect(roles.size).toBe(1);
      const config = roles.get("parent")!;
      expect(config.subagents).toBeDefined();
      expect(config.subagents!.length).toBe(1);
      expect(config.subagents![0].name).toBe("Filer");
      expect(config.subagents![0].prompt).toBe("Helper prompt from file.");
      expect(config.subagents![0].prompt_file).toBe("./instructions.md");
    });

    it("inline subagent wins over file-based with same name", async () => {
      await writeRoleYaml(
        "parent",
        [
          "name: Parent",
          "description: Has both inline and file subagents",
          "prompt: I am the parent.",
          "subagents:",
          "  - name: Helper",
          '    description: "Inline helper"',
          '    prompt: "I am inline."',
        ].join("\n"),
      );
      await writeSubagentYaml(
        "parent",
        "helper",
        "name: Helper\ndescription: File-based helper\nprompt: I am file-based.\n",
      );

      const roles = await discoverRoles(tmpDir);

      expect(roles.size).toBe(1);
      const config = roles.get("parent")!;
      expect(config.subagents).toBeDefined();
      expect(config.subagents!.length).toBe(1);
      expect(config.subagents![0].name).toBe("Helper");
      expect(config.subagents![0].description).toBe("Inline helper");
      expect(config.subagents![0].prompt).toBe("I am inline.");
    });

    it("merges inline and file-based subagents with different names", async () => {
      await writeRoleYaml(
        "parent",
        [
          "name: Parent",
          "description: Has mixed subagents",
          "prompt: I am the parent.",
          "subagents:",
          "  - name: Alpha",
          '    description: "Inline alpha"',
          '    prompt: "I am alpha."',
        ].join("\n"),
      );
      await writeSubagentYaml(
        "parent",
        "beta",
        "name: Beta\ndescription: File beta\nprompt: I am beta.\n",
      );

      const roles = await discoverRoles(tmpDir);

      expect(roles.size).toBe(1);
      const config = roles.get("parent")!;
      expect(config.subagents).toBeDefined();
      expect(config.subagents!.length).toBe(2);
      const names = config.subagents!.map((s) => s.name);
      expect(names).toContain("Alpha");
      expect(names).toContain("Beta");
    });

    it("empty subagents/ directory causes no error and no subagents", async () => {
      await writeRoleYaml(
        "parent",
        "name: Parent\ndescription: Has empty subagents dir\nprompt: I am the parent.\n",
      );
      const subagentsDir = join(tmpDir, "parent", "subagents");
      mkdirSync(subagentsDir, { recursive: true });

      const roles = await discoverRoles(tmpDir);

      expect(roles.size).toBe(1);
      const config = roles.get("parent")!;
      expect(config.subagents).toBeUndefined();
      expect(capturedLogs.length).toBe(0);
    });

    it("non-existent subagents/ directory causes no error and no subagents", async () => {
      await writeRoleYaml(
        "parent",
        "name: Parent\ndescription: Has no subagents dir\nprompt: I am the parent.\n",
      );

      const roles = await discoverRoles(tmpDir);

      expect(roles.size).toBe(1);
      const config = roles.get("parent")!;
      expect(config.subagents).toBeUndefined();
      expect(capturedLogs.length).toBe(0);
    });

    it("skips file-based subagent with invalid YAML and logs warning", async () => {
      await writeRoleYaml(
        "parent",
        "name: Parent\ndescription: Has broken file subagent\nprompt: I am the parent.\n",
      );
      await writeSubagentYaml(
        "parent",
        "bad",
        "this is not: valid: yaml: [[[broken\n",
      );

      const roles = await discoverRoles(tmpDir);

      expect(roles.size).toBe(1);
      const config = roles.get("parent")!;
      expect(config.subagents).toBeUndefined();
      const warnings = capturedLogs as string[][]
      expect(
        warnings.some((c) => c[0].includes("bad") && c[0].includes("invalid YAML")),
      ).toBe(true);
    });

    it("skips file-based subagent missing name", async () => {
      await writeRoleYaml(
        "parent",
        "name: Parent\ndescription: Has nameless file subagent\nprompt: I am the parent.\n",
      );
      await writeSubagentYaml(
        "parent",
        "anon",
        "description: No name\nprompt: I have no name.\n",
      );

      const roles = await discoverRoles(tmpDir);

      expect(roles.size).toBe(1);
      const config = roles.get("parent")!;
      expect(config.subagents).toBeUndefined();
      const warnings = capturedLogs as string[][]
      expect(
        warnings.some((c) => c[0].includes("anon") && c[0].includes("name")),
      ).toBe(true);
    });

    it("skips file-based subagent with -- in name", async () => {
      await writeRoleYaml(
        "parent",
        "name: Parent\ndescription: Has bad-name file subagent\nprompt: I am the parent.\n",
      );
      await writeSubagentYaml(
        "parent",
        "bad--name",
        "name: bad--name\ndescription: Double dash\nprompt: I have a bad name.\n",
      );

      const roles = await discoverRoles(tmpDir);

      expect(roles.size).toBe(1);
      const config = roles.get("parent")!;
      expect(config.subagents).toBeUndefined();
      const warnings = capturedLogs as string[][]
      expect(
        warnings.some((c) => c[0].includes("bad--name") && c[0].includes("--")),
      ).toBe(true);
    });

    it("discovers multiple file-based subagents", async () => {
      await writeRoleYaml(
        "parent",
        "name: Parent\ndescription: Has multiple file subagents\nprompt: I am the parent.\n",
      );
      await writeSubagentYaml(
        "parent",
        "one",
        "name: One\ndescription: First\nprompt: I am one.\n",
      );
      await writeSubagentYaml(
        "parent",
        "two",
        "name: Two\ndescription: Second\nprompt: I am two.\n",
      );
      await writeSubagentYaml(
        "parent",
        "three",
        "name: Three\ndescription: Third\nprompt: I am three.\n",
      );

      const roles = await discoverRoles(tmpDir);

      expect(roles.size).toBe(1);
      const config = roles.get("parent")!;
      expect(config.subagents).toBeDefined();
      expect(config.subagents!.length).toBe(3);
      const names = config.subagents!.map((s) => s.name);
      expect(names).toContain("One");
      expect(names).toContain("Two");
      expect(names).toContain("Three");
    });
  });
});
