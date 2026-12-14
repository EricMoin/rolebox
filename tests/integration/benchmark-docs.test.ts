import { describe, expect, it } from "vitest";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { JSON_SCHEMA, load as loadYaml } from "js-yaml";

// The benchmark judge-role contract is user-facing configuration: its documented
// examples must parse and its local links must resolve. Documentation is not a
// source module, so this cross-document acceptance check lives under
// tests/integration.
const repository = fileURLToPath(new URL("../../", import.meta.url));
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

  it("documents the judge role configuration and its preset limitation", async () => {
    const benchmarks = await readFile(resolve(repository, "docs/benchmarks.md"), "utf8");
    const suiteExample = fences(benchmarks).filter((fence) => fence.language === "yaml")
      .map((fence) => loadYaml(fence.body, { schema: JSON_SCHEMA }))
      .find((value) => value !== null && typeof value === "object" && "judge" in value) as {
        judge?: { role?: string; roles?: string[] };
      } | undefined;
    expect(suiteExample?.judge).toMatchObject({ role: "./roles/judge", roles: ["reviewer"] });
    expect(benchmarks).toContain("### Judge roles");
    expect(benchmarks).toContain("DSH native agent presets are not used by the judge");

    const orchestration = await readFile(resolve(repository, "skills/rolebox-config/references/orchestration.md"), "utf8");
    expect(orchestration).toContain("### Judge roles");
    for (const phrase of ["judge.role", "judge.roles", "\"role\":\"strict-judge\"", "`judge.preset` field"]) {
      expect(orchestration).toContain(phrase);
    }

    const changelog = await readFile(resolve(repository, "CHANGELOG.md"), "utf8");
    expect(changelog).toContain("docs/benchmarks.md#judge-roles");
    expect(changelog).toContain("skills/rolebox-config/references/orchestration.md");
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
