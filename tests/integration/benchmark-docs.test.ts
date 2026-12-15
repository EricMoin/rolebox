import { describe, expect, it } from "vitest";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { JSON_SCHEMA, load as loadYaml } from "js-yaml";
import { loadBenchmarkPresets, loadPresetDialect } from "../../src/benchmark/preset.ts";

// The benchmark judge-role contract is user-facing configuration: its documented
// examples must parse and its local links must resolve. Documentation is not a
// source module, so this cross-document acceptance check lives under
// tests/integration.
const repository = fileURLToPath(new URL("../../", import.meta.url));
const presetDialect = await loadPresetDialect().then(() => true, () => false);
const documents = [
  "docs/benchmarks.md",
  "docs/cli.md",
  "docs/benchmark-infrastructure-design.md",
  "skills/rolebox-config/references/orchestration.md",
];

interface Fence { language: string; body: string }

function fences(text: string): Fence[] {
  const result: Fence[] = [];
  for (const match of text.matchAll(/^```(\w*)\n([\s\S]*?)^```$/gm)) {
    result.push({ language: match[1]!.toLowerCase(), body: match[2]! });
  }
  return result;
}

function githubSlug(heading: string): string {
  return heading
    .toLowerCase()
    .replace(/[`*_~]/g, "")
    .replace(/[^\p{L}\p{N}\s-]/gu, "")
    .trim()
    .replace(/\s+/g, "-");
}

async function anchors(path: string): Promise<Set<string>> {
  const text = await readFile(path, "utf8");
  return new Set([...text.matchAll(/^#{1,6}\s+(.+)$/gm)].map((match) => githubSlug(match[1]!)));
}

describe("benchmark judge-role documentation", () => {
  it("parses every documented YAML, JSON and JSONL example", async () => {
    for (const document of documents) {
      const text = await readFile(resolve(repository, document), "utf8");
      for (const [index, fence] of fences(text).entries()) {
        const label = `${document} fence ${index + 1} (${fence.language || "plain"})`;
        if (fence.language === "yaml") {
          expect(() => loadYaml(fence.body, { schema: JSON_SCHEMA }), label).not.toThrow();
        } else if (fence.language === "json") {
          expect(() => JSON.parse(fence.body), label).not.toThrow();
        } else if (fence.language === "jsonl") {
          // A jsonl fence may show one multi-line pretty-printed object; accept
          // line-per-record or a single document, never silently skip content.
          let parsed = true;
          for (const line of fence.body.split("\n")) {
            if (!line.trim()) continue;
            try { JSON.parse(line); }
            catch { parsed = false; break; }
          }
          if (!parsed) expect(() => JSON.parse(fence.body), label).not.toThrow();
        }
      }
    }
  });

  it("documents the judge role and agent preset configuration", async () => {
    const benchmarks = await readFile(resolve(repository, "docs/benchmarks.md"), "utf8");
    const suiteExample = fences(benchmarks).filter((fence) => fence.language === "yaml")
      .map((fence) => loadYaml(fence.body, { schema: JSON_SCHEMA }))
      .find((value) => value !== null && typeof value === "object" && "judge" in value) as {
        presets?: { local?: Array<{ file: string }>; expectPromptContains?: Record<string, string> };
        target?: { preset?: string };
        judge?: { role?: string; roles?: string[]; preset?: string; presets?: string[] };
      } | undefined;
    expect(suiteExample?.judge).toMatchObject({ role: "./roles/judge", roles: ["reviewer"], preset: "standard" });
    expect(suiteExample?.target?.preset).toBe("focused");
    expect(suiteExample?.presets?.local?.[0]?.file).toBe("./presets/focused.patch.yml");
    expect(benchmarks).toContain("### Judge roles");
    expect(benchmarks).toContain("### Agent presets");
    expect(benchmarks).toContain("presets.expectPromptContains");
    expect(benchmarks).not.toContain("DSH native agent presets are not used by the judge");

    const orchestration = await readFile(resolve(repository, "skills/rolebox-config/references/orchestration.md"), "utf8");
    expect(orchestration).toContain("### Judge roles");
    for (const phrase of ["judge.role", "judge.roles", "\"role\":\"strict-judge\"", "judge.preset", "presets.local"]) {
      expect(orchestration).toContain(phrase);
    }

    const changelog = await readFile(resolve(repository, "CHANGELOG.md"), "utf8");
    expect(changelog).toContain("docs/benchmarks.md#judge-roles");
    expect(changelog).toContain("docs/benchmarks.md#agent-presets");
    expect(changelog).toContain("skills/rolebox-config/references/orchestration.md");

    const infrastructure = await readFile(resolve(repository, "docs/benchmark-infrastructure-design.md"), "utf8");
    expect(infrastructure).toContain("dsh-agent-preset-registry");
    expect(infrastructure).toContain("meta.agentPreset");
    // The obsolete "presets are not supported" limitation must not survive in
    // any document that describes the current contract.
    for (const document of documents) {
      const text = await readFile(resolve(repository, document), "utf8");
      expect(text, document).not.toMatch(/agent preset[^.\n]*not supported/i);
      expect(text, document).not.toContain("DSH native agent presets are not used");
    }
  });

  it.skipIf(!presetDialect)("parses the documented preset declaration into a frozen definition", async () => {
    const benchmarks = await readFile(resolve(repository, "docs/benchmarks.md"), "utf8");
    const declaration = fences(benchmarks).find((fence) =>
      fence.language === "yaml" && fence.body.includes("@deepseek-ai/dsh-agent-preset"));
    expect(declaration, "the documented Loader declaration fence").toBeDefined();
    const root = await mkdtemp(join(tmpdir(), "rolebox-benchmark-doc-preset-"));
    try {
      await mkdir(join(root, "presets"), { recursive: true });
      await writeFile(join(root, "presets", "focused.patch.yml"), declaration!.body);
      const presets = await loadBenchmarkPresets({
        local: [{ file: "./presets/focused.patch.yml" }],
        expectPromptContains: { focused: "FOCUSED_MODE" },
      }, { suiteDirectory: root, dialect: await loadPresetDialect() });
      expect(presets).toHaveLength(1);
      expect(presets[0]).toMatchObject({
        id: "focused", source: "suite", promptContains: "FOCUSED_MODE",
        requiredModules: expect.arrayContaining(["@deepseek-ai/dsh-tool-fs"]),
      });
      expect(presets[0]!.digest).toMatch(/^[a-f0-9]{64}$/);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("resolves every local documentation link and heading anchor", async () => {
    for (const document of documents) {
      const source = resolve(repository, document);
      const text = await readFile(source, "utf8");
      for (const match of text.matchAll(/\]\(([^)\s]+)\)/g)) {
        const link = match[1]!;
        if (/^(?:https?:|mailto:)/.test(link)) continue;
        const [path, anchor] = link.split("#") as [string, string | undefined];
        const target = path ? resolve(dirname(source), path) : source;
        expect(existsSync(target), `${document} -> ${link}`).toBe(true);
        if (anchor) {
          expect((await anchors(target)).has(anchor), `${document} -> ${link}`).toBe(true);
        }
      }
    }
  });
});
