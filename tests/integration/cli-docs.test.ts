/**
 * CLI documentation and packaged skill-reference acceptance checks.
 *
 * The batch-9 CLI contract is user-facing configuration: its documented examples
 * must parse, local links and anchors must resolve, and the packaged
 * `rolebox-config` skill must stay self-contained with the same contracts as
 * `docs/`. Documentation is not a source module, so the cross-document checks
 * live under `tests/integration`.
 */

import { describe, expect, it } from "vitest";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { JSON_SCHEMA, load as loadYaml } from "js-yaml";

const repository = fileURLToPath(new URL("../../", import.meta.url));

const cliDocs = [
  "README.md",
  "docs/cli.md",
  "docs/logging.md",
  "docs/logging-architecture.md",
  "docs/limitations.md",
  "docs/memory.md",
  "docs/registry.md",
  "docs/model-aliases.md",
  "docs/subagents.md",
  "skills/rolebox-config/references/configuration.md",
  "skills/rolebox-config/references/roles.md",
  "skills/rolebox-config/references/runtime.md",
] as const;

function markdownFilesIn(directory: string): string[] {
  const files: string[] = [];
  const walk = (current: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const path = join(current, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.name.endsWith(".md")) files.push(relative(repository, path).split("\\").join("/"));
    }
  };
  walk(resolve(repository, directory));
  return files.sort();
}

/** The audited CLI docs plus every packaged `rolebox-config` skill document. */
const documents = [...new Set([...cliDocs, ...markdownFilesIn("skills/rolebox-config")])];

interface Fence {
  readonly language: string;
  readonly body: string;
}

/** Fenced code blocks in the closed ```lang ... ``` form used by these docs. */
function fences(text: string): Fence[] {
  text = text.replace(/\r\n?/g, "\n");
  return [...text.matchAll(/^```(\w*)\n([\s\S]*?)^```$/gm)].map((match) => ({
    language: (match[1] ?? "").toLowerCase(),
    body: match[2] ?? "",
  }));
}

/** Remove fenced code blocks so examples are not mistaken for document links. */
function stripFencedBlocks(text: string): string {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const kept: string[] = [];
  let marker: string | undefined;
  for (const line of lines) {
    const match = /^(\s*)(```|~~~)(.*)$/.exec(line);
    if (marker === undefined) {
      if (match !== null) {
        marker = match[2];
        kept.push("");
        continue;
      }
      kept.push(line);
      continue;
    }
    if (match !== null && match[2] === marker && match[3]!.trim() === "") {
      marker = undefined;
      kept.push("");
      continue;
    }
    kept.push("");
  }
  return kept.join("\n");
}

function githubSlug(heading: string): string {
  return heading
    .toLowerCase()
    .replace(/[`*_~]/g, "")
    .replace(/[^\p{L}\p{N}\s-]/gu, "")
    .trim()
    .replace(/\s+/g, "-");
}

const anchorCache = new Map<string, Set<string>>();

function anchors(path: string): Set<string> {
  const cached = anchorCache.get(path);
  if (cached !== undefined) return cached;
  const text = readFileSync(path, "utf8").replace(/\r\n?/g, "\n");
  const found = new Set(
    [...stripFencedBlocks(text).matchAll(/^#{1,6}\s+(.+)$/gm)].map((match) => githubSlug(match[1] ?? "")),
  );
  anchorCache.set(path, found);
  return found;
}

describe("CLI docs and skill reference examples", () => {
  it("parses every YAML, JSON and JSONL example fence", () => {
    let checked = 0;
    for (const document of documents) {
      const text = readFileSync(resolve(repository, document), "utf8");
      for (const [index, fence] of fences(text).entries()) {
        const label = `${document} fence ${index + 1} (${fence.language || "plain"})`;
        if (fence.language === "yaml" || fence.language === "yml") {
          checked += 1;
          expect(() => loadYaml(fence.body, { schema: JSON_SCHEMA }), label).not.toThrow();
        } else if (fence.language === "json") {
          checked += 1;
          expect(() => JSON.parse(fence.body), label).not.toThrow();
        } else if (fence.language === "jsonl") {
          checked += 1;
          let lineByLine = true;
          for (const line of fence.body.split("\n")) {
            if (!line.trim()) continue;
            try {
              JSON.parse(line);
            } catch {
              lineByLine = false;
              break;
            }
          }
          if (!lineByLine) {
            expect(() => JSON.parse(fence.body), label).not.toThrow();
          }
        }
      }
    }
    expect(checked).toBeGreaterThan(0);
  });

  it("resolves every local link and heading anchor", () => {
    const problems: string[] = [];
    for (const document of documents) {
      const path = resolve(repository, document);
      const text = readFileSync(path, "utf8");
      const stripped = stripFencedBlocks(text).replace(/`[^`\n]*`/g, "");
      const links = [
        ...[...stripped.matchAll(/\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)].map((match) => match[1] ?? ""),
        ...[...stripped.matchAll(/(?:href|src)="([^"]+)"/g)].map((match) => match[1] ?? ""),
      ];
      for (const link of links) {
        if (/^(https?:|mailto:|data:|tel:)/.test(link)) continue;
        if (link.startsWith("#")) {
          if (!anchors(path).has(link.slice(1))) {
            problems.push(`${document}: missing local anchor ${link}`);
          }
          continue;
        }
        if (link.startsWith("/") || link.includes("{{") || link.includes("${") || link.startsWith("<")) {
          continue;
        }
        const [targetPath, anchor] = link.split("#");
        if (targetPath === undefined || targetPath.length === 0) continue;
        const destination = resolve(dirname(path), targetPath);
        if (!existsSync(destination)) {
          problems.push(`${document}: missing local link ${link}`);
          continue;
        }
        if (anchor !== undefined && anchor.length > 0 && destination.endsWith(".md")) {
          if (!anchors(destination).has(anchor)) {
            problems.push(`${document}: missing anchor in ${link}`);
          }
        }
      }
    }
    expect(problems).toEqual([]);
  });
});

describe("batch-9 CLI documentation contracts", () => {
  const doc = (path: string): string => readFileSync(resolve(repository, path), "utf8").replace(/\r\n?/g, "\n");

  it("documents logs --log-file, source mutual exclusion and single-file JSON in docs and skills", () => {
    const cli = doc("docs/cli.md");
    const logging = doc("docs/logging.md");
    const architecture = doc("docs/logging-architecture.md");
    const skillConfig = doc("skills/rolebox-config/references/configuration.md");
    const skillRuntime = doc("skills/rolebox-config/references/runtime.md");

    expect(cli).toContain("--log-file <path>");
    expect(cli).toContain("applies to the query, `files` and `prune`");
    expect(cli).toContain("Cannot be combined with `--log-file`");
    expect(cli).toContain("cannot be combined with `--log-dir` (combining them is a usage error)");
    expect(cli).toContain("Options can be placed before or after a subcommand");

    expect(logging).toContain("an explicit single file (`--log-file <path>`");
    expect(logging).toContain("The CLI rejects `--log-file` together with `--log-dir` as a usage error");
    expect(logging).toContain("`source` is `{ kind: \"file\", path }`");
    expect(logging).toContain("only rotated copies beside that single file");
    expect(architecture).toContain("`rolebox logs --log-file <F>`");

    expect(skillConfig).toContain("`--log-file <path>` selects one file");
    expect(skillConfig).toContain("they are mutually");
    expect(skillConfig).toContain("exclusive (combining them is a usage error)");
    expect(skillConfig).toContain("`source` is `{ kind: \"file\", path }`");
    expect(skillRuntime).toContain("`logs prune --json` emits source/dryRun/removed/freedBytes/kept/activeFiles");
    expect(skillRuntime).toContain("a single-file source reports `source.kind: \"file\"`");
  });

  it("documents empty-store JSON export consistently in docs and skills", () => {
    const memory = doc("docs/memory.md");
    const skillConfig = doc("skills/rolebox-config/references/configuration.md");
    const skillRoles = doc("skills/rolebox-config/references/roles.md");

    expect(memory).toContain("`--format json` and `--json` emit a JSON array even for an empty store");
    expect(memory).toContain("Markdown keeps `No memory entries to export.`");
    expect(memory).toContain("with `--output` either writes the array to the file");
    expect(skillConfig).toContain("emit a JSON array even for");
    expect(skillConfig).toContain("an empty store (Markdown keeps `No memory entries to export.`)");
    expect(skillRoles).toContain("emits a JSON array even for an empty store");
  });

  it("documents backup-directory discovery exclusion and preserved relink behavior", () => {
    const cli = doc("docs/cli.md");
    const limitations = doc("docs/limitations.md");
    const skillConfig = doc("skills/rolebox-config/references/configuration.md");

    expect(cli).toContain("`<role>.backup-<timestamp>` directories from `sync --relink` are excluded from");
    expect(cli).toContain("`rolebox config` is the exception: it may rewrite only the selected `role.yaml`");
    expect(limitations).toContain("optional collision suffix `-<n>`");
    expect(limitations).toContain("backup name is also ignored, while other divergent directories are discovered");
    expect(skillConfig).toContain("optional collision suffix `-<n>`");
    expect(skillConfig).toContain("excluded from\nunmanaged discovery");
  });

  it("documents the five harnesses, MCP targets, model aliases and checkpoint aliases", () => {
    const readme = doc("README.md");
    const cli = doc("docs/cli.md");
    const aliases = doc("docs/model-aliases.md");
    const skillConfig = doc("skills/rolebox-config/references/configuration.md");
    const skillRuntime = doc("skills/rolebox-config/references/runtime.md");

    expect(readme).toContain("opencode, pi, dsh, Codex and Antigravity");
    expect(readme).toContain("docs/antigravity.md");
    expect(readme).toContain("rolebox mcp` | Run the rolebox MCP server on stdio (`--harness codex` or `antigravity`");
    expect(cli).toContain("### `mcp [harness]`");
    expect(cli).toContain("rolebox mcp --harness antigravity");
    expect(skillConfig).toContain("rolebox mcp --harness antigravity");
    expect(cli).toContain("`checkpoint list [--task <id>]` (`-t`)");
    expect(cli).toContain("`--all` (`-a`) removes every `.json` checkpoint file");
    expect(skillConfig).toContain("`--task <id>` (`-t`)");
    expect(skillConfig).toContain("(`--all`/`-a` removes every checkpoint file)");
    expect(skillRuntime).toContain("`checkpoint list --task <id>` (`-t`)");
    expect(skillRuntime).toContain("`checkpoint clean --all` (`-a`)");
    expect(aliases).toContain("`$CODEX_HOME/role_config.yaml`");
    expect(aliases).toContain("`$ANTIGRAVITY_CONFIG_DIR/role_config.yaml`");
  });

  it("documents the full registry/config locking boundary in limitations.md", () => {
    const limitations = doc("docs/limitations.md");
    const bulletMatch = /- \*\*CLI config\/lock persistence boundaries:\*\*([\s\S]*?)(?=\n- \*\*)/.exec(
      limitations,
    );
    expect(bulletMatch, "limitations.md lock boundary bullet").not.toBeNull();
    const bullet = bulletMatch![1]!.replace(/`/g, "").replace(/\s+/g, " ");
    expect(bullet).toContain("addToLock/removeFromLock");
    const listsAllLockedRegistryMutations =
      bullet.includes("registry add/update/ref/remove/default") ||
      ["add", "update", "ref", "remove", "default"].every((verb) =>
        bullet.includes(`registry ${verb}`),
      );
    expect(listsAllLockedRegistryMutations, "all locked registry mutations").toBe(true);
    const validationClauses = bullet
      .split(".")
      .filter((clause) => /outside the lock|validat/i.test(clause))
      .join(". ");
    expect(validationClauses, "manifest validation wording").toMatch(/validat/i);
    expect(validationClauses, "validation outside the lock").toContain("outside the lock");
    for (const verb of ["add", "update", "ref"]) {
      expect(validationClauses, `manifest validation for registry ${verb}`).toMatch(
        new RegExp(`\\b${verb}\\b`),
      );
    }
    expect(bullet).toContain("unrelated top-level config keys");
    expect(bullet).toContain("Direct callers");
    expect(bullet).toContain("not transactionally merged across processes");
  });

  it("documents install/update progress options and registry update --clear-ref in docs/cli.md", () => {
    const cli = doc("docs/cli.md");
    const section = (heading: string): string => {
      const lines = cli.split("\n");
      const start = lines.findIndex((line) => line.trim() === heading);
      expect(start, `${heading} heading`).toBeGreaterThanOrEqual(0);
      const level = /^#+/.exec(lines[start]!)![0].length;
      let end = lines.length;
      for (let index = start + 1; index < lines.length; index += 1) {
        const match = /^(#+)\s/.exec(lines[index]!);
        if (match !== null && match[1]!.length <= level) {
          end = index;
          break;
        }
      }
      return lines.slice(start, end).join("\n");
    };
    const normalize = (text: string): string =>
      text.replace(/`/g, "").replace(/\s+/g, " ");
    const hasShortAlias = (text: string, alias: string): boolean =>
      new RegExp(`(?:^|[\\s(,|;:/])${alias}(?:$|[\\s),|;:])`).test(text);
    const optionContext = (text: string, option: string): string => {
      const index = text.indexOf(option);
      expect(index, `${option} documented`).toBeGreaterThanOrEqual(0);
      return text.slice(index, index + 240);
    };

    for (const heading of ["### `install [role]`", "### `update [role]`"]) {
      const text = normalize(section(heading));
      expect(text, `${heading} --quiet`).toContain("--quiet");
      expect(text, `${heading} --verbose`).toContain("--verbose");
      expect(text, `${heading} --no-progress`).toContain("--no-progress");
      expect(hasShortAlias(text, "-q"), `${heading} -q`).toBe(true);
      expect(hasShortAlias(text, "-v"), `${heading} -v`).toBe(true);
      expect(optionContext(text, "--quiet"), `${heading} quiet semantics`).toMatch(/suppress/i);
      expect(optionContext(text, "--verbose"), `${heading} verbose semantics`).toMatch(
        /detail/i,
      );
      const noProgress = optionContext(text, "--no-progress");
      expect(noProgress, `${heading} no-progress plain progress`).toMatch(/plain|line/i);
      expect(noProgress, `${heading} no-progress TTY behavior`).toMatch(/TTY/);
    }

    const registry = normalize(section("### `registry <subcommand>`"));
    expect(registry).toContain("registry update");
    expect(registry).toContain("--clear-ref");
    const clearRefIndex = registry.indexOf("--clear-ref");
    const clearRefContext = registry.slice(
      Math.max(0, clearRefIndex - 160),
      clearRefIndex + 160,
    );
    expect(clearRefContext).toMatch(/update|pinned ref/i);
  });
});
