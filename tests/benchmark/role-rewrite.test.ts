import { describe, expect, it } from "vitest";
import {
  MODEL_REWRITE_VERSION,
  isUnrewritableModel,
  rewriteRoleModels,
  rewriteRoleYamlModels,
  roleRoute,
  yamlScalar,
} from "../../src/benchmark/role-rewrite.ts";

const route = "suite-provider/suite-model";

function rewrite(text: string, nextRoute = route): { text: string; lines: number } {
  const result = rewriteRoleYamlModels(Buffer.from(text, "utf8"), nextRoute);
  return { text: result.content.toString("utf8"), lines: result.lines };
}

describe("model route rewriting", () => {
  it("pins the rewrite algorithm version used in cache keys", () => {
    expect(MODEL_REWRITE_VERSION).toBe(1);
    expect(roleRoute("example-provider", "model-name")).toBe("example-provider/model-name");
  });

  it("rewrites only column-0 top-level model lines and leaves every other byte intact", () => {
    const source = [
      "name: Alpha",
      "model: provider/tier-1",
      "prompt: |",
      "  model: provider/tier-2",
      "  keep this indented line",
      "subagents:",
      "  - name: Helper",
      "model:",
      "\tmodel: tab-indented",
      "xmodel: not-a-key",
      "model:no-space-value",
      "$model: shell-like",
      "notes: model: inline mention",
      "",
    ].join("\n");
    const result = rewriteRoleYamlModels(Buffer.from(source, "utf8"), route);
    expect(result.lines).toBe(2);
    expect(result.content.toString("utf8")).toBe([
      "name: Alpha",
      `model: ${route}`,
      "prompt: |",
      "  model: provider/tier-2",
      "  keep this indented line",
      "subagents:",
      "  - name: Helper",
      `model: ${route}`,
      "\tmodel: tab-indented",
      "xmodel: not-a-key",
      "model:no-space-value",
      "$model: shell-like",
      "notes: model: inline mention",
      "",
    ].join("\n"));
  });

  it("preserves CRLF endings, a missing final newline and removes only the rewritten line's inline comment", () => {
    const crlf = "name: Alpha\r\nmodel: old/route # routing note\r\nprompt: Work.\r\n";
    expect(rewrite(crlf)).toEqual({
      text: `name: Alpha\r\nmodel: ${route}\r\nprompt: Work.\r\n`,
      lines: 1,
    });
    expect(rewrite("name: Alpha\nmodel: old/route")).toEqual({
      text: `name: Alpha\nmodel: ${route}`,
      lines: 1,
    });
    expect(rewrite("model:\told/route\n")).toEqual({ text: `model: ${route}\n`, lines: 1 });
    expect(rewrite("name: Alpha\nprompt: Work.\n")).toEqual({ text: "name: Alpha\nprompt: Work.\n", lines: 0 });
  });

  it("returns the original buffer and file objects untouched when nothing is rewritten", () => {
    const original = Buffer.from("name: Alpha\nprompt: Work.\n", "utf8");
    const result = rewriteRoleYamlModels(original, route);
    expect(result.lines).toBe(0);
    expect(result.content).toBe(original);

    const files = [
      { path: "role.yaml", content: original, executable: false },
      { path: "PROMPT.md", content: Buffer.from("model: x/y\n"), executable: true },
      { path: "roles.yaml", content: Buffer.from("model: old/route\n"), executable: false },
      { path: "subagents/helper/role.yaml", content: Buffer.from("model: old/route"), executable: true },
    ];
    const rewritten = rewriteRoleModels(files, route);
    expect(rewritten.filesChanged).toBe(1);
    expect(rewritten.linesChanged).toBe(1);
    expect([...rewritten.linesByPath.entries()]).toEqual([["subagents/helper/role.yaml", 1]]);
    expect(rewritten.files[0]).toBe(files[0]);
    expect(rewritten.files[1]).toBe(files[1]);
    expect(rewritten.files[2]).toBe(files[2]);
    expect(rewritten.files[3]).not.toBe(files[3]);
    expect(rewritten.files[3]!.executable).toBe(true);
    expect(rewritten.files[3]!.content.toString("utf8")).toBe(`model: ${route}`);
    // Non-role.yaml bytes are never consulted for model lines.
    expect(rewritten.files[1]!.content.toString("utf8")).toBe("model: x/y\n");
    expect(rewritten.files[2]!.content.toString("utf8")).toBe("model: old/route\n");
  });

  it("counts root and arbitrarily nested role.yaml files and multiple model lines per file", () => {
    const files = [
      { path: "role.yaml", content: Buffer.from("model: a/b\nmodel: c/d\nprompt: P\n"), executable: false },
      { path: "subagents/one/role.yaml", content: Buffer.from("name: One\nmodel: a/b\nprompt: P\n"), executable: false },
      { path: "subagents/one/subagents/two/role.yaml", content: Buffer.from("model: a/b\n"), executable: true },
      { path: "subagents/one/role.yml", content: Buffer.from("model: a/b\n"), executable: false },
      { path: "PROMPT.md", content: Buffer.from("model: a/b\n"), executable: false },
    ];
    const rewritten = rewriteRoleModels(files, route);
    expect(rewritten.filesChanged).toBe(3);
    expect(rewritten.linesChanged).toBe(4);
    expect([...rewritten.linesByPath.entries()].sort()).toEqual([
      ["role.yaml", 2],
      ["subagents/one/role.yaml", 1],
      ["subagents/one/subagents/two/role.yaml", 1],
    ]);
    expect(rewritten.files[0]!.content.toString("utf8")).toBe(`model: ${route}\nmodel: ${route}\nprompt: P\n`);
    expect(rewritten.files[2]!.content.toString("utf8")).toBe(`model: ${route}\n`);
    expect(rewritten.files[2]!.executable).toBe(true);
    expect(rewritten.files[3]).toBe(files[3]);
    expect(rewritten.files[4]).toBe(files[4]);
  });

  it("quotes routes that are unsafe as a plain YAML scalar, keeping plain routes bare", () => {
    expect(yamlScalar("example-provider/model-name")).toBe("example-provider/model-name");
    expect(yamlScalar("provider/model:v2@2026+rc1")).toBe("provider/model:v2@2026+rc1");
    expect(yamlScalar("provider/model with space")).toBe('"provider/model with space"');
    expect(yamlScalar("provider/model#hash")).toBe('"provider/model#hash"');
    expect(yamlScalar("-provider/model")).toBe('"-provider/model"');
    expect(yamlScalar("提供者/模型")).toBe('"提供者/模型"');
    expect(rewrite("model: old/route\n", "provider/model with space")).toEqual({
      text: 'model: "provider/model with space"\n',
      lines: 1,
    });
  });

  it("rejects non-UTF-8 role content and unusable routes without echoing content", () => {
    expect(() => rewriteRoleYamlModels(Buffer.from([0xff, 0xfe, 0x00]), route))
      .toThrow("role.yaml is not valid UTF-8 text");
    const secret = Buffer.concat([Buffer.from("model: old/route\n"), Buffer.from([0xc3, 0x28])]);
    let message = "";
    try { rewriteRoleYamlModels(secret, route); } catch (error) { message = (error as Error).message; }
    expect(message).toBe("role.yaml is not valid UTF-8 text");
    expect(message).not.toContain("old/route");
    for (const bad of ["", "provider/model\nx", "provider/model\r", "provider\0/model"]) {
      expect(() => rewriteRoleYamlModels(Buffer.from("model: x\n"), bad)).toThrow(/model route is empty|role\.yaml/);
    }
    expect(() => rewriteRoleModels([], "")).toThrow("The model route is empty");
  });

  it("detects a parsed string model that the line rewrite could not replace", () => {
    expect(isUnrewritableModel({ model: "provider/tier-1" }, 0)).toBe(true);
    expect(isUnrewritableModel({ model: "provider/tier-1" }, 1)).toBe(false);
    expect(isUnrewritableModel({ model: { nested: true } }, 0)).toBe(false);
    expect(isUnrewritableModel({ model: 7 }, 0)).toBe(false);
    expect(isUnrewritableModel(null, 0)).toBe(false);
    expect(isUnrewritableModel([], 0)).toBe(false);
  });
});
