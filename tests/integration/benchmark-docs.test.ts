import { describe, expect, it } from "vitest";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { JSON_SCHEMA, load as loadYaml } from "js-yaml";
import { loadBenchmarkPresets, loadPresetDialect } from "../../src/benchmark/preset.ts";
import { parseObservedSelector, validateObservedConditions } from "../../src/benchmark/observed.ts";

// The benchmark judge-role contract is user-facing configuration: its documented
// examples must parse and its local links must resolve. Documentation is not a
// source module, so this cross-document acceptance check lives under
// tests/integration.
const repository = fileURLToPath(new URL("../../", import.meta.url));
const readDocument = (path: string): Promise<string> =>
  readFile(path, "utf8").then((text) => text.replace(/\r\n?/g, "\n"));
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
  for (const match of text.replace(/\r\n?/g, "\n").matchAll(/^```(\w*)\n([\s\S]*?)^```$/gm)) {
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

/** Normalize whitespace and split a document into blank-line separated blocks. */
function paragraphsOf(text: string): string[] {
  return text.replace(/\r\n?/g, "\n")
    .split(/\n\s*\n/)
    .map((paragraph) => paragraph.replace(/\s+/g, " ").trim())
    .filter(Boolean);
}

/**
 * The single clause that starts at `marker`. Prose does not put a space after
 * every separator (Chinese uses `。`/`；` without one), so the boundary is the
 * next sentence or list separator instead of a whitespace split.
 */
function clauseContaining(text: string, marker: string): string {
  const start = text.indexOf(marker);
  if (start < 0) return "";
  const tail = text.slice(start);
  const end = tail.search(/[。．；;]|\.\s/);
  return end < 0 ? tail : tail.slice(0, end);
}

async function anchors(path: string): Promise<Set<string>> {
  const text = (await readDocument(path)).replace(/\r\n?/g, "\n");
  return new Set([...text.matchAll(/^#{1,6}\s+(.+)$/gm)].map((match) => githubSlug(match[1]!)));
}

describe("benchmark judge-role documentation", () => {
  it("parses every documented YAML, JSON and JSONL example", async () => {
    for (const document of documents) {
      const text = await readDocument(resolve(repository, document));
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
    const benchmarks = await readDocument(resolve(repository, "docs/benchmarks.md"));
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

    const orchestration = await readDocument(resolve(repository, "skills/rolebox-config/references/orchestration.md"));
    expect(orchestration).toContain("### Judge roles");
    for (const phrase of ["judge.role", "judge.roles", "\"role\":\"strict-judge\"", "judge.preset", "presets.local"]) {
      expect(orchestration).toContain(phrase);
    }

    const changelog = await readDocument(resolve(repository, "CHANGELOG.md"));
    expect(changelog).toContain("docs/benchmarks.md#judge-roles");
    expect(changelog).toContain("docs/benchmarks.md#agent-presets");
    expect(changelog).toContain("skills/rolebox-config/references/orchestration.md");

    const infrastructure = await readDocument(resolve(repository, "docs/benchmark-infrastructure-design.md"));
    expect(infrastructure).toContain("dsh-agent-preset-registry");
    expect(infrastructure).toContain("meta.agentPreset");
    // The obsolete "presets are not supported" limitation must not survive in
    // any document that describes the current contract.
    for (const document of documents) {
      const text = await readDocument(resolve(repository, document));
      expect(text, document).not.toMatch(/agent preset[^.\n]*not supported/i);
      expect(text, document).not.toContain("DSH native agent presets are not used");
    }
  });

  it.skipIf(!presetDialect)("parses the documented preset declaration into a frozen definition", async () => {
    const benchmarks = await readDocument(resolve(repository, "docs/benchmarks.md"));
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

  it("documents the P0 final-reply, topology and judge-evidence contract with valid examples", async () => {
    const benchmarks = await readDocument(resolve(repository, "docs/benchmarks.md"));
    for (const phrase of [
      "result.finalReply", "finalReply", "explicit `turn`", "stopWhen",
      "`[RECOVERY]`", "MISSING <path>", "OMITTED <path>", "judgeEvidence",
      "includePaths", "summaryMaxChars", "`semanticsVersion`", "Each graph node",
    ]) {
      expect(benchmarks, `docs/benchmarks.md -> ${phrase}`).toContain(phrase);
    }
    expect(benchmarks).toContain("### Judge workspace evidence");
    const examples = fences(benchmarks)
      .filter(fence => fence.language === "jsonl" && fence.body.includes("judgeEvidence"))
      .map(fence => JSON.parse(fence.body.trim()) as {
        workspace?: { fixture?: string };
        judgeEvidence?: { includePaths?: string[]; summaryMaxChars?: number };
      });
    expect(examples.length).toBeGreaterThan(0);
    for (const example of examples) {
      expect(example.workspace?.fixture).toBeDefined();
      expect(Array.isArray(example.judgeEvidence?.includePaths)).toBe(true);
      expect(typeof example.judgeEvidence?.summaryMaxChars).toBe("number");
      expect(example.judgeEvidence!.summaryMaxChars!).toBeGreaterThanOrEqual(1_024);
      expect(example.judgeEvidence!.summaryMaxChars!).toBeLessThanOrEqual(65_536);
    }

    const orchestration = await readDocument(resolve(repository, "skills/rolebox-config/references/orchestration.md"));
    expect(orchestration).toContain("### Final reply, topology and judge workspace evidence");
    for (const phrase of [
      "result.finalReply", "explicit `turn`", "stopWhen", "judgeEvidence",
      "includePaths", "summaryMaxChars", "`semanticsVersion`", "`[RECOVERY]`",
    ]) {
      expect(orchestration, `orchestration.md -> ${phrase}`).toContain(phrase);
    }
    for (const fence of fences(orchestration).filter(entry => entry.language === "jsonl" && entry.body.includes("judgeEvidence"))) {
      const example = JSON.parse(fence.body.trim()) as { workspace?: { fixture?: string }; judgeEvidence?: { includePaths?: string[] } };
      expect(example.workspace?.fixture).toBeDefined();
      expect(Array.isArray(example.judgeEvidence?.includePaths)).toBe(true);
    }

    const cli = await readDocument(resolve(repository, "docs/cli.md"));
    for (const phrase of ["judgeEvidence", "semanticsVersion", "0500/0400/0000", "finalReply"]) {
      expect(cli, `docs/cli.md -> ${phrase}`).toContain(phrase);
    }

    const changelog = await readDocument(resolve(repository, "CHANGELOG.md"));
    const entry = paragraphsOf(changelog).find(paragraph => paragraph.includes("docs/benchmarks.md#judge-workspace-evidence"));
    expect(entry).toBeDefined();
    const links = [...entry!.matchAll(/\]\(([^)\s]+)\)/g)].map(match => match[1]!);
    for (const target of [
      "docs/benchmarks.md#cases-and-episodes",
      "docs/benchmarks.md#observed-selectors",
      "docs/benchmarks.md#llm-judge",
      "docs/benchmarks.md#judge-workspace-evidence",
      "docs/cli.md#bench-subcommand",
      "skills/rolebox-config/references/orchestration.md#final-reply-topology-and-judge-workspace-evidence",
    ]) {
      expect(links, `CHANGELOG entry link -> ${target}`).toContain(target);
    }
    for (const link of links) {
      const [path, anchor] = link.split("#") as [string, string | undefined];
      const destination = resolve(repository, path);
      expect(existsSync(destination), `CHANGELOG -> ${link}`).toBe(true);
      if (anchor) expect((await anchors(destination)).has(anchor), `CHANGELOG -> ${link} anchor`).toBe(true);
    }
  });

  it("documents trial-level concurrency, failure isolation and the digest consequence", async () => {
    const benchmarks = await readDocument(resolve(repository, "docs/benchmarks.md"));
    expect(benchmarks).toContain("### Concurrency and cancellation");
    for (const phrase of [
      "run.concurrency",
      "(default `1`, range 1–8)",
      "case × repetition",
      "trial-local infrastructure failure",
      "terminationConfirmed: false",
      "re-run the baseline at the same concurrency",
      "`onTrial` callback",
    ]) {
      expect(benchmarks, phrase).toContain(phrase);
    }

    // A thrown grader exception must be described on the abort path, not in the
    // trial-local convergence narrative. Split by paragraph so the assertion
    // tracks which paragraph owns the exception instead of a line offset.
    const paragraphs = benchmarks.split(/\n\s*\n/).map(paragraph => paragraph.replace(/\s+/g, " "));
    const graderAbort = paragraphs.filter(paragraph => paragraph.includes("thrown grader exception"));
    expect(graderAbort.length).toBeGreaterThan(0);
    expect(graderAbort.some(paragraph =>
      paragraph.includes("aborts")
      && paragraph.includes("terminationConfirmed: false")
      && paragraph.includes("Grading failed; cleanup could not be verified.")
      && paragraph.includes("temporary directory"))).toBe(true);
    // The trial-local failure enumeration must not claim grader exceptions again.
    const localFailures = paragraphs.filter(paragraph =>
      paragraph.includes("temporary-directory cleanup") && paragraph.includes("never aborts the run"));
    expect(localFailures).toHaveLength(1);
    expect(localFailures[0]).not.toContain("grader exception");

    const cli = await readDocument(resolve(repository, "docs/cli.md"));
    expect(cli).toContain("no `--concurrency` flag");
    expect(cli).toContain("trial-local infrastructure failures");
    expect(cli).toContain("runs with a different concurrency are incompatible");
    // The CLI narrative keeps the grader exception on the abort path as well.
    expect(cli).toContain("a thrown grader exception cannot confirm its own teardown and aborts the same way");

    const orchestration = await readDocument(resolve(repository, "skills/rolebox-config/references/orchestration.md"));
    expect(orchestration).toContain("### Concurrency and failure isolation");
    for (const phrase of [
      "not a role-level or provider",
      "trial's `infra_error`/`unscored`",
      "historical comparisons incompatible",
      "same concurrency",
    ]) {
      expect(orchestration, phrase).toContain(phrase);
    }
    expect(orchestration).toContain("a thrown grader exception cannot confirm");

    const infrastructure = await readDocument(resolve(repository, "docs/benchmark-infrastructure-design.md"));
    expect(infrastructure).toContain("并发按 trial");
    expect(infrastructure).toContain("计入 suite digest");

    // The changelog entry must point at both concurrency sections. CHANGELOG.md
    // is not part of `documents` (its fenced blocks are release notes, not
    // configuration examples), so resolve the entry's own links here.
    const changelog = await readDocument(resolve(repository, "CHANGELOG.md"));
    const changelogEntry = paragraphsOf(changelog).find(paragraph =>
      paragraph.includes("docs/benchmarks.md#concurrency-and-cancellation"));
    expect(changelogEntry).toBeDefined();
    const entryLinks = [...changelogEntry!.matchAll(/\]\(([^)\s]+)\)/g)].map(match => match[1]!);
    for (const target of [
      "docs/benchmarks.md#concurrency-and-cancellation",
      "skills/rolebox-config/references/orchestration.md#benchmarking-durable-orchestration",
    ]) {
      expect(entryLinks, `CHANGELOG entry link -> ${target}`).toContain(target);
    }
    for (const link of entryLinks) {
      const [path, anchor] = link.split("#") as [string, string | undefined];
      const destination = resolve(repository, path);
      expect(existsSync(destination), `CHANGELOG -> ${link}`).toBe(true);
      if (anchor) {
        expect((await anchors(destination)).has(anchor), `CHANGELOG -> ${link} anchor`).toBe(true);
      }
    }
  });

  it("separates trial-local creation failures from post-episode capture and cleanup failures", async () => {
    const benchmarks = await readDocument(resolve(repository, "docs/benchmarks.md"));
    const localFailureParagraphs = paragraphsOf(benchmarks)
      .filter(paragraph => paragraph.includes("trial-local infrastructure failure")
        && paragraph.includes("temporary-directory creation"));
    expect(localFailureParagraphs).toHaveLength(1);
    const localFailures = localFailureParagraphs[0]!;
    // Both shapes must stay visible in the trial-local narrative: creation or
    // materialization cannot reach a worker, while capture and cleanup happen
    // after a completed episode and must preserve it.
    for (const phrase of [
      "temporary-directory creation",
      "trial workspace/role/preset materialization",
      "artifact capture",
      "temporary-directory cleanup",
      "`infra_error`/`unscored`",
      "`completed` + `unscored`",
      "never aborts the run",
    ]) {
      expect(localFailures, phrase).toContain(phrase);
    }
    // The second shape is only valid for an episode that already completed.
    expect(clauseContaining(localFailures, "`completed` + `unscored`"))
      .toContain("when the episode itself completed");

    // The documents that previously conflated both shapes must bind each failure
    // class to its own record shape, in its own clause.
    const documentsWithSplitNarrative = [
      {
        document: "CHANGELOG.md",
        creation: "Temporary-directory creation or trial workspace/role/preset materialization failure",
        postEpisode: "Artifact capture or temporary-directory cleanup failure in an already completed episode",
      },
      {
        document: "skills/rolebox-config/references/orchestration.md",
        creation: "temporary-directory or trial workspace/role/preset materialization failure",
        postEpisode: "artifact-capture or temporary-directory cleanup failure in an already completed episode",
      },
      {
        document: "docs/benchmark-infrastructure-design.md",
        creation: "mkdtemp 或 trial 物化失败",
        postEpisode: "已完成 episode 的产物采集或临时目录清理失败",
      },
    ];
    for (const { document, creation, postEpisode } of documentsWithSplitNarrative) {
      const text = await readDocument(resolve(repository, document));
      const paragraphs = paragraphsOf(text);
      const creationParagraphs = paragraphs.filter(paragraph => paragraph.includes(creation));
      expect(creationParagraphs, `${document}: ${creation}`).toHaveLength(1);
      const creationClause = clauseContaining(creationParagraphs[0]!, creation);
      expect(creationClause, `${document}: creation -> infra_error`).toContain("`infra_error`/`unscored`");
      // Creation/materialization never produces a completed episode.
      expect(creationClause, `${document}: creation is not a completed episode`).not.toContain("`completed`");

      const postEpisodeParagraphs = paragraphs.filter(paragraph => paragraph.includes(postEpisode));
      expect(postEpisodeParagraphs, `${document}: ${postEpisode}`).toHaveLength(1);
      const postEpisodeClause = clauseContaining(postEpisodeParagraphs[0]!, postEpisode);
      expect(postEpisodeClause, `${document}: post-episode -> completed`).toContain("`completed`");
      expect(postEpisodeClause, `${document}: post-episode -> unscored`).toContain("`unscored`");
      // The completed-episode clause may not also claim an infrastructure error.
      expect(postEpisodeClause, `${document}: post-episode must not be infra_error`).not.toContain("infra_error");
    }
  });

  it("scopes scoring-preventing trial failures apart from an already scored cleanup failure", async () => {
    const benchmarks = await readDocument(resolve(repository, "docs/benchmarks.md"));
    const scopeParagraphs = paragraphsOf(benchmarks).filter(paragraph =>
      paragraph.includes("trial-local infrastructure failures that prevent scoring"));
    expect(scopeParagraphs).toHaveLength(1);
    const scope = scopeParagraphs[0]!;
    expect(scope).toContain("Exit code `0` means every planned trial passed");
    // Only failures that prevent scoring may send the run to exit 2.
    expect(scope).toContain("trial-local infrastructure failures that prevent scoring");
    const scoredCleanup = clauseContaining(scope, "already scored `task_failure` or `task_timeout`");
    expect(scoredCleanup).toContain("`fail` grade");
    expect(scoredCleanup).toContain("stays `completed`");
    expect(scoredCleanup).toContain("exits `1`");
    // The blanket "trial-local failures are incomplete" wording is gone.
    expect(benchmarks).not.toContain("as well as trial-local");

    const cli = await readDocument(resolve(repository, "docs/cli.md"));
    const cliParagraphs = paragraphsOf(cli);
    const runParagraphs = cliParagraphs.filter(paragraph =>
      paragraph.includes("Local trial failures that prevent scoring"));
    const exitParagraphs = cliParagraphs.filter(paragraph =>
      paragraph.includes("For runs that reach result reporting"));
    const watchParagraphs = cliParagraphs.filter(paragraph =>
      paragraph.includes("Watch polls content every 500 ms"));
    expect(runParagraphs).toHaveLength(1);
    expect(exitParagraphs).toHaveLength(1);
    expect(watchParagraphs).toHaveLength(1);
    // run, exit and watch each bind the incomplete path to scoring prevention.
    for (const [label, paragraph] of [
      ["run", runParagraphs[0]!],
      ["exit", exitParagraphs[0]!],
      ["watch", watchParagraphs[0]!],
    ] as const) {
      expect(paragraph, `${label} -> that prevent scoring`).toContain("that prevent scoring");
    }
    const cliCleanup = clauseContaining(exitParagraphs[0]!, "already scored `task_failure` or `task_timeout`");
    expect(cliCleanup).toContain("is not an incomplete result");
    expect(cliCleanup).toContain("`completed`");
    expect(cliCleanup).toContain("exits `1`");
    const watchCleanup = clauseContaining(watchParagraphs[0]!, "already scored `task_failure` or `task_timeout`");
    expect(watchCleanup).toContain("does not stop the watcher");
    expect(cli).not.toContain("trial-local infrastructure failures and concurrency cancellation");

    const orchestration = await readDocument(resolve(repository, "skills/rolebox-config/references/orchestration.md"));
    const cleanupParagraphs = paragraphsOf(orchestration).filter(paragraph =>
      paragraph.includes("cleanup failure after an already scored `task_failure` or `task_timeout`"));
    expect(cleanupParagraphs).toHaveLength(1);
    const cleanup = cleanupParagraphs[0]!;
    expect(cleanup).toContain("`fail` grade");
    expect(cleanup).toContain("leaves the run `completed`");
    expect(cleanup).toContain("never rewritten to `infra_error` or `unscored`");
  });

  it("scopes the unconfigured interaction keys around the preset ask-tool diagnostic", async () => {
    const cli = await readDocument(resolve(repository, "docs/cli.md"));
    const paragraph = paragraphsOf(cli).find(entry =>
      entry.includes("a suite without an `interaction` block"));
    expect(paragraph).toBeDefined();
    // The same paragraph names the non-fatal diagnostic, so the unconfigured key
    // guarantee may only keep "previous keys exactly" apart from that exception.
    expect(paragraph).toContain("presetMountsAskToolWithoutResponder");
    expect(paragraph).toContain("presetsMountingAskToolWithoutResponder");
    const clause = clauseContaining(paragraph!, "a suite without an `interaction` block");
    expect(clause).toContain("omits those interaction keys");
    expect(clause).toContain("keeps the previous keys exactly");
    expect(clause).toContain("apart from the non-fatal preset ask-tool diagnostic");
    expect(clause).not.toMatch(/keeps the previous keys exactly\./);
  });

  it("resolves every local documentation link and heading anchor", async () => {
    for (const document of documents) {
      const source = resolve(repository, document);
      const text = await readDocument(source);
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

  it("documents P1.6/P1.7 budgets, partial evidence, heartbeat and resume with valid examples", async () => {
    const benchmarks = await readDocument(resolve(repository, "docs/benchmarks.md"));
    for (const heading of [
      "### Run budgets",
      "### Partial artifacts and incremental usage",
      "### Heartbeat and stall observation",
      "### Resume",
    ]) {
      expect(benchmarks).toContain(heading);
    }
    for (const phrase of [
      "run.budget", "run.stallTimeoutMs", "at least one limit", "costUsd: null", "`>=`",
      "interruptionReason", "budget_exceeded", "budget_unknown", "artifacts/<trialId>/workspace",
      "coverage", "Unknown is never reported as `0`", "symbolic links, unsafe entries",
      "progress.json", "262,144", "boot", "activate", "drive", "settle", "teardown",
      "never aborts, retries or changes concurrency", "no automatic retry",
      "rolebox bench run <suite> --resume", "validated no-op",
    ]) {
      expect(benchmarks, `docs/benchmarks.md -> ${phrase}`).toContain(phrase);
    }
    // New YAML examples are valid run configs with a bounded budget and stall threshold.
    const budgetFences = fences(benchmarks)
      .filter((fence) => fence.language === "yaml" && fence.body.includes("budget:"))
      .map((fence) => loadYaml(fence.body, { schema: JSON_SCHEMA }))
      .map((value) => (value as { run?: Record<string, unknown> }).run)
      .filter((run): run is Record<string, unknown> => run !== undefined && typeof run.budget === "object" && run.budget !== null);
    expect(budgetFences.length).toBeGreaterThan(0);
    for (const run of budgetFences) {
      expect(run.stallTimeoutMs).toBe(60_000);
      expect(run.budget).toMatchObject({ wallMs: 900_000, inputTokens: 500_000, outputTokens: 100_000, costUsd: 5 });
    }
    expect(benchmarks).not.toMatch(/does not provide[^.]*\b(budgets|artifact preservation|heartbeat|resume)\b/i);
    expect(benchmarks).toContain("bench run --resume` continues");

    const cli = await readDocument(resolve(repository, "docs/cli.md"));
    for (const phrase of [
      "--resume", "reusedTrials", "rerunTrials", "unstartedTrials", "budgetBlocked",
      "run.stallTimeoutMs", "budget_exceeded", "budget_unknown", "result.progress",
      "workspace.capture", "progress lines", "throttled", "Watch starts fresh runs",
    ]) {
      expect(cli, `docs/cli.md -> ${phrase}`).toContain(phrase);
    }
    expect(cli).not.toContain("Watch has no cumulative cost budget");

    const orchestration = await readDocument(resolve(repository, "skills/rolebox-config/references/orchestration.md"));
    expect(orchestration).toContain("### Run budgets, partial evidence, heartbeat and resume");
    for (const phrase of [
      "run.budget", "run.stallTimeoutMs", "interruptionReason", "budget_exceeded", "budget_unknown",
      "artifacts/<trialId>/workspace", "coverage", "progress.json", "boot`/`activate`/`drive`/`settle`/`teardown",
      "--resume", "validated no-op", "watch` never resumes",
    ]) {
      expect(orchestration, `orchestration.md -> ${phrase}`).toContain(phrase);
    }
    const skillBudgetFences = fences(orchestration)
      .filter((fence) => fence.language === "yaml" && fence.body.includes("budget:"))
      .map((fence) => loadYaml(fence.body, { schema: JSON_SCHEMA }))
      .map((value) => (value as { run?: Record<string, unknown> }).run)
      .filter((run): run is Record<string, unknown> => run !== undefined && typeof run.budget === "object" && run.budget !== null);
    expect(skillBudgetFences.length).toBeGreaterThan(0);
    expect(skillBudgetFences[0]!.budget).toMatchObject({ wallMs: 900_000, inputTokens: 500_000, outputTokens: 100_000, costUsd: 5 });

    const infrastructure = await readDocument(resolve(repository, "docs/benchmark-infrastructure-design.md"));
    for (const phrase of ["P1-6/P1-7", "run.budget", "run.stallTimeoutMs", "progress.json", "workspace.capture", "costUsd: null", "replaceTrial", "terminationConfirmed: false"]) {
      expect(infrastructure, `docs/benchmark-infrastructure-design.md -> ${phrase}`).toContain(phrase);
    }

    const changelog = await readDocument(resolve(repository, "CHANGELOG.md"));
    const entry = paragraphsOf(changelog).find((paragraph) => paragraph.includes("docs/benchmarks.md#run-budgets"));
    expect(entry).toBeDefined();
    const links = [...entry!.matchAll(/\]\(([^)\s]+)\)/g)].map((match) => match[1]!);
    for (const target of [
      "docs/benchmarks.md#run-budgets",
      "docs/benchmarks.md#partial-artifacts-and-incremental-usage",
      "docs/benchmarks.md#heartbeat-and-stall-observation",
      "docs/benchmarks.md#resume",
      "docs/cli.md#bench-subcommand",
      "skills/rolebox-config/references/orchestration.md#run-budgets-partial-evidence-heartbeat-and-resume",
    ]) {
      expect(links, `CHANGELOG P1.6/P1.7 entry link -> ${target}`).toContain(target);
    }
    for (const link of links) {
      const [path, anchor] = link.split("#") as [string, string | undefined];
      const destination = resolve(repository, path);
      expect(existsSync(destination), `CHANGELOG -> ${link}`).toBe(true);
      if (anchor) expect((await anchors(destination)).has(anchor), `CHANGELOG -> ${link} anchor`).toBe(true);
    }
  });


  it("documents trace observations, where assertions and the judge trace summary with valid examples", async () => {
    const benchmarks = await readDocument(resolve(repository, "docs/benchmarks.md"));
    expect(benchmarks).toContain("### Trace observations and query assertions");
    for (const phrase of [
      "Observation version 3", "`sessions`", "`fileEvents`", "`trace`", "`where`",
      "equalsTarget", "notEqualsTarget", "equalsField", "notEqualsField",
      "traceSummary", "4,096", "Shell/bash", "found: false", "lastMutation",
      "readClass", "~external/", "~long/", "source` ", "graph",
      "finalReads", "`final`", "final version", "`fresh`",
    ]) {
      expect(benchmarks, `docs/benchmarks.md -> ${phrase}`).toContain(phrase);
    }
    const whereExamples: Array<Record<string, any>> = [];
    for (const [document, minimum] of [["docs/benchmarks.md", 5], ["skills/rolebox-config/references/orchestration.md", 5]] as const) {
      const text = await readDocument(resolve(repository, document));
      let count = 0;
      for (const fence of fences(text).filter(entry => entry.language === "jsonl" && entry.body.includes('"where"'))) {
        for (const line of fence.body.split("\n")) {
          if (!line.trim()) continue;
          const example = JSON.parse(line) as Record<string, any>;
          expect(example.kind, `${document}: ${line}`).toBe("observed");
          parseObservedSelector(example.selector);
          if (example.where === undefined) {
            // Legacy selector-only assertions share the fence; they still carry
            // exactly one comparator and no where conditions.
            expect(
              [example.equals, example.gte, example.lte, example.contains]
                .filter((entry: unknown) => entry !== undefined).length,
              `${document}: ${line}`,
            ).toBe(1);
            continue;
          }
          expect(Array.isArray(example.where), `${document}: ${line}`).toBe(true);
          validateObservedConditions(example.where);
          expect(
            typeof example.equals === "number" || typeof example.gte === "number" || typeof example.lte === "number",
            `${document}: ${line}`,
          ).toBe(true);
          expect(example.contains, `${document}: ${line}`).toBeUndefined();
          expect(example.where.length, `${document}: ${line}`).toBeLessThanOrEqual(8);
          for (const condition of example.where) {
            expect(Object.keys(condition).length, `${document}: ${line}`).toBe(2);
          }
          whereExamples.push(example);
          count += 1;
        }
      }
      expect(count, document).toBeGreaterThanOrEqual(minimum);
      for (const phrase of ["traceSummary", "version 3", "equalsTarget", "finalReads", "`final`", "stale read"]) {
        expect(text, `${document} -> ${phrase}`).toContain(phrase);
      }
    }
    // The shared examples cover target identity, field comparison, repeated
    // reads and nested graph origins without hardcoding a role name.
    expect(whereExamples.some(example => example.where.some((condition: any) => condition.equalsTarget === "role"))).toBe(true);
    expect(whereExamples.some(example => example.where.some((condition: any) => condition.notEqualsField === "lastMutation.roleId"))).toBe(true);
    expect(whereExamples.some(example => example.where.some((condition: any) => condition.equals === "repeat"))).toBe(true);
    expect(whereExamples.some(example => example.where.some((condition: any) => condition.equals === "descendant"))).toBe(true);
    // Canonical final-version review examples are documented (positive and stale).
    expect(whereExamples.some(example => example.where.some((condition: any) => condition.field === "final" && condition.equals === true))).toBe(true);
    expect(whereExamples.some(example => example.where.some((condition: any) => condition.field === "final" && condition.equals === false))).toBe(true);
    expect(whereExamples.some(example => example.where.some((condition: any) => condition.field === "independent" && condition.equals === true))).toBe(true);

    const orchestration = await readDocument(resolve(repository, "skills/rolebox-config/references/orchestration.md"));
    expect(orchestration).toContain("### Trace observations, query assertions and judge trace summary");
    for (const phrase of ["`sessions`", "`fileEvents`", "`trace`", "truncation", "`trace.sources.fsObserved`", "finalReads", "`final`", "stale read"]) {
      expect(orchestration, `orchestration.md -> ${phrase}`).toContain(phrase);
    }
    const infrastructure = await readDocument(resolve(repository, "docs/benchmark-infrastructure-design.md"));
    for (const phrase of ["observations v3", "traceSummary", "`where`", "fs/observed", "equalsTarget", "finalReads", "`final`"]) {
      expect(infrastructure, `infrastructure design -> ${phrase}`).toContain(phrase);
    }

    const changelog = await readDocument(resolve(repository, "CHANGELOG.md"));
    const entry = paragraphsOf(changelog).find(paragraph =>
      paragraph.includes("docs/benchmarks.md#trace-observations-and-query-assertions"));
    expect(entry).toBeDefined();
    const links = [...entry!.matchAll(/\]\(([^)\s]+)\)/g)].map(match => match[1]!);
    for (const target of [
      "docs/benchmarks.md#trace-observations-and-query-assertions",
      "skills/rolebox-config/references/orchestration.md#trace-observations-query-assertions-and-judge-trace-summary",
    ]) {
      expect(links, `CHANGELOG trace entry link -> ${target}`).toContain(target);
    }
    for (const link of links) {
      const [path, anchor] = link.split("#") as [string, string | undefined];
      const destination = resolve(repository, path);
      expect(existsSync(destination), `CHANGELOG -> ${link}`).toBe(true);
      if (anchor) expect((await anchors(destination)).has(anchor), `CHANGELOG -> ${link} anchor`).toBe(true);
    }
  });
});
