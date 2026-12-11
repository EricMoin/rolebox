import { describe, it, expect } from "vitest";
import type { ResolvedRole } from "../../src/types.ts";
import { ReferenceScope, FunctionSource } from "../../src/constants.ts";
import { createAssetValidateTool } from "../../src/asset/asset-validate.ts";
import { renderIssues, type ValidationIssue } from "../../src/asset/issue-renderer.ts";
import { makeToolContext } from "./helpers.ts";

function makeMinimalRole(overrides: Record<string, any> = {}): ResolvedRole {
  return {
    id: "test-role",
    config: {
      name: "Test Role",
      description: "A minimal test role",
      prompt: "You are a test.",
    },
    prompt: "You are a test.",
    skills: [],
    functions: [],
    references: [],
    subagents: [],
    ...overrides,
  } as unknown as ResolvedRole;
}

function buildFn(name: string, overrides: Record<string, any> = {}): Record<string, any> {
  return {
    name,
    description: `The ${name} function`,
    content: `export function ${name}() {}`,
    filePath: `/roles/test/functions/${name}.ts`,
    source: FunctionSource.RoleLocal,
    ...overrides,
  };
}

describe("asset-validate — reference path resilience", () => {
  it("survives an unreadable/invalid reference path without crashing", async () => {
    const role = makeMinimalRole({
      references: [
        {
          name: "unreadable-ref",
          filePath: "/tmp/\0nonexistent",
          description: "A reference at a null-byte path that throws on exists()",
          scope: ReferenceScope.Role,
          relativePath: "references/\0nonexistent",
        },
        {
          name: "missing-ref",
          filePath: "/tmp/definitely-does-not-exist-12345",
          description: "A reference that cleanly does not exist",
          scope: ReferenceScope.Role,
          relativePath: "references/missing.md",
        },
      ],
    });

    const tool = createAssetValidateTool([role]);
    const result: string = await tool.execute({}, makeToolContext()) as string;

    expect(typeof result).toBe("string");
    expect(result).toContain("unreadable-ref");
    expect(result).toContain("warning");
    expect(result).toContain("could not be verified");
    expect(result).toContain("missing-ref");
    expect(result).toContain("error");
    expect(result).toContain("file not found");
  });

  it("returns clean validation for roles with valid references", async () => {
    const role = makeMinimalRole({ references: [] });
    const tool = createAssetValidateTool([role]);
    const result: string = await tool.execute({}, makeToolContext()) as string;
    expect(result).toContain("All assets are valid");
  });
});

describe("asset-validate — missing dependencies", () => {
  it("detects requires referencing a nonexistent function", async () => {
    const role = makeMinimalRole({
      functions: [buildFn("my-fn", { requires: ["missing-dep"] })],
    });
    const tool = createAssetValidateTool([role]);
    const result: string = await tool.execute({}, makeToolContext()) as string;
    expect(result).toContain("missing-dep");
    expect(result).toContain("requires nonexistent function");
    expect(result).toContain("error");
  });

  it("passes when requires references an existing function", async () => {
    const role = makeMinimalRole({
      functions: [
        buildFn("base-fn"),
        buildFn("dependent-fn", { requires: ["base-fn"] }),
      ],
    });
    const tool = createAssetValidateTool([role]);
    const result: string = await tool.execute({}, makeToolContext()) as string;
    expect(result).not.toContain("requires nonexistent function");
  });

  it("passes when function has no requires field", async () => {
    const role = makeMinimalRole({
      functions: [buildFn("standalone-fn")],
    });
    const tool = createAssetValidateTool([role]);
    const result: string = await tool.execute({}, makeToolContext()) as string;
    expect(result).toContain("All assets are valid");
  });

  it("detects multiple missing dependencies", async () => {
    const role = makeMinimalRole({
      functions: [buildFn("my-fn", { requires: ["missing-a", "missing-b", "missing-c"] })],
    });
    const tool = createAssetValidateTool([role]);
    const result: string = await tool.execute({}, makeToolContext()) as string;
    expect(result).toContain("missing-a");
    expect(result).toContain("missing-b");
    expect(result).toContain("missing-c");
  });

  it("validates dependencies in subagent functions", async () => {
    const role = makeMinimalRole({
      subagents: [{
        id: "child",
        config: { name: "Child", description: "A child", prompt: "I am child." },
        prompt: "I am child.",
        skills: [],
        functions: [buildFn("sub-fn", { requires: ["nonexistent-in-parent"] })],
        references: [],
        subagents: [],
        parentId: "test-role",
        inheritedFrom: {},
      }],
    });
    const tool = createAssetValidateTool([role]);
    const result: string = await tool.execute({}, makeToolContext({ agent: "test-role" })) as string;
    expect(result).toContain("nonexistent-in-parent");
    expect(result).toContain("requires nonexistent function");
  });
});

describe("asset-validate — broken reference paths", () => {
  it("detects reference filePath pointing to nonexistent file", async () => {
    const role = makeMinimalRole({
      references: [{
        name: "broken-ref",
        filePath: "/tmp/definitely-missing-file-98765.md",
        description: "A reference to a file that does not exist",
        scope: ReferenceScope.Role,
        relativePath: "references/missing.md",
      }],
    });
    const tool = createAssetValidateTool([role]);
    const result: string = await tool.execute({}, makeToolContext()) as string;
    expect(result).toContain("broken-ref");
    expect(result).toContain("file not found");
    expect(result).toContain("error");
  });

  it("skips references with empty filePath", async () => {
    const role = makeMinimalRole({
      references: [{
        name: "empty-path-ref",
        filePath: "",
        description: "Reference without a path",
        scope: ReferenceScope.Role,
        relativePath: "",
      }],
    });
    const tool = createAssetValidateTool([role]);
    const result: string = await tool.execute({}, makeToolContext()) as string;
    expect(result).toContain("All assets are valid");
  });
});

describe("asset-validate — unknown transition conditions", () => {
  it("detects unknown condition names in transitions", async () => {
    const role = makeMinimalRole({
      functions: [buildFn("my-fn", {
        transitions: [{ when: { all: ["bogus_condition_xyz()", "user_approval()"] } }],
      })],
    });
    const tool = createAssetValidateTool([role]);
    const result: string = await tool.execute({}, makeToolContext()) as string;
    expect(result).toContain("unknown condition");
    expect(result).toContain("bogus_condition_xyz");
    expect(result).toContain("warning");
  });

  it("passes when all transition conditions are known", async () => {
    const role = makeMinimalRole({
      functions: [buildFn("my-fn", {
        transitions: [{ when: "user_approval()", activate: ["next-fn"], deactivate: [] }],
      })],
    });
    const tool = createAssetValidateTool([role]);
    const result: string = await tool.execute({}, makeToolContext()) as string;
    expect(result).not.toContain("unknown condition");
  });

  it("passes when function has no transitions", async () => {
    const role = makeMinimalRole({
      functions: [buildFn("simple-fn")],
    });
    const tool = createAssetValidateTool([role]);
    const result: string = await tool.execute({}, makeToolContext()) as string;
    expect(result).toContain("All assets are valid");
  });

  it("detects unknown conditions in subagent transitions", async () => {
    const role = makeMinimalRole({
      subagents: [{
        id: "sub1",
        config: { name: "Sub1", description: "A subagent", prompt: "I am sub." },
        prompt: "I am sub.",
        skills: [],
        functions: [buildFn("sub-fn", {
          transitions: [{ when: "not_a_real_condition()" }],
        })],
        references: [],
        subagents: [],
        parentId: "test-role",
        inheritedFrom: {},
      }],
    });
    const tool = createAssetValidateTool([role]);
    const result: string = await tool.execute({}, makeToolContext({ agent: "test-role" })) as string;
    expect(result).toContain("unknown condition");
    expect(result).toContain("not_a_real_condition");
  });

  it("handles nested compound conditions (all/any/not)", async () => {
    const role = makeMinimalRole({
      functions: [buildFn("complex-fn", {
        transitions: [{
          when: {
            all: [
              { any: ["user_approval()", "fake_cond_a()"] },
              { not: "fake_cond_b()" },
            ],
          },
        }],
      })],
    });
    const tool = createAssetValidateTool([role]);
    const result: string = await tool.execute({}, makeToolContext()) as string;
    expect(result).toContain("fake_cond_a");
    expect(result).toContain("fake_cond_b");
  });
});

describe("asset-validate — empty / edge cases", () => {
  it("handles empty roles array", async () => {
    const tool = createAssetValidateTool([]);
    const result: string = await tool.execute({}, makeToolContext()) as string;
    expect(result).toBe("No roles loaded. Cannot validate assets.");
  });

  it("role_id filters missing dependencies, references and transition checks", async () => {
    const missingRef = (name: string) => ({
      name,
      filePath: `/tmp/rolebox-missing-${name}.md`,
      description: name,
      scope: ReferenceScope.Role,
      relativePath: `references/${name}.md`,
    });
    const roleA = makeMinimalRole({
      id: "role-a",
      functions: [buildFn("fn-a", {
        requires: ["missing-a"],
        transitions: [{ when: "bogus_role_a()" }],
      })],
      references: [missingRef("ref-a")],
    }) as ResolvedRole;
    const roleB = makeMinimalRole({
      id: "role-b",
      functions: [buildFn("fn-b", {
        requires: ["missing-b"],
        transitions: [{ when: "bogus_role_b()" }],
      })],
      references: [missingRef("ref-b")],
    }) as ResolvedRole;
    const tool = createAssetValidateTool([roleA, roleB]);

    const scoped: string = await tool.execute({ role_id: "role-a" }, makeToolContext()) as string;
    for (const expected of ["missing-a", "ref-a", "bogus_role_a"]) expect(scoped).toContain(expected);
    for (const foreign of ["missing-b", "ref-b", "bogus_role_b", "role-b/"]) expect(scoped).not.toContain(foreign);
    expect(scoped).toContain("for role `role-a`");

    const all: string = await tool.execute({}, makeToolContext()) as string;
    for (const expected of ["missing-a", "ref-a", "bogus_role_a", "missing-b", "ref-b", "bogus_role_b"]) {
      expect(all).toContain(expected);
    }
  });

  it("role_id accepts a production-form resolved subagent id without including its parent or siblings", async () => {
    const child = (id: string, suffix: string) => ({
      id,
      config: { name: id, description: id, prompt: id },
      prompt: id,
      skills: [],
      functions: [buildFn(`${id}-fn`, { requires: [`missing-${suffix}`] })],
      references: [],
      subagents: [],
      parentId: "parent",
      inheritedFrom: {},
    });
    const role = makeMinimalRole({
      id: "parent",
      functions: [buildFn("parent-fn", { requires: ["missing-parent"] })],
      subagents: [child("parent--one", "one"), child("parent--two", "two")],
    });
    const tool = createAssetValidateTool([role]);
    for (const roleId of ["parent--one", "parent/parent--one"]) {
      const result: string = await tool.execute(
        { role_id: roleId }, makeToolContext({ agent: "parent" }),
      ) as string;
      expect(result).toContain("missing-one");
      expect(result).not.toContain("missing-parent");
      expect(result).not.toContain("missing-two");
    }
  });

  it("keeps a single production validation implementation and renderer", async () => {
    const { existsSync } = await import("node:fs");
    const { join, resolve } = await import("node:path");
    const assetDir = resolve(import.meta.dirname, "..", "..", "src", "asset");
    expect(existsSync(join(assetDir, "asset-validators.ts"))).toBe(false);
    const missingPath = join(assetDir, "does-not-exist.md");
    const role = makeMinimalRole({
      functions: [buildFn("bad-fn", {
        requires: ["missing-dep"],
        transitions: [{ when: "missing_condition()" }],
      })],
      references: [{
        name: "missing-ref",
        filePath: missingPath,
        description: "missing reference",
        scope: ReferenceScope.Role,
        relativePath: "references/does-not-exist.md",
      }],
    });
    const result = await createAssetValidateTool([role]).execute({}, makeToolContext()) as string;
    const expectedIssues: ValidationIssue[] = [
      { asset: "test-role/bad-fn", type: "function", issue: "requires nonexistent function: missing-dep", severity: "error" },
      { asset: "test-role/missing-ref", type: "reference", issue: `file not found: ${missingPath}`, severity: "error" },
      { asset: "test-role/bad-fn", type: "function", issue: "unknown condition: missing_condition", severity: "warning" },
    ];
    expect(result).toBe(renderIssues(expectedIssues));
  });
});
