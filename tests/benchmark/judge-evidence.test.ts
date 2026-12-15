import { describe, expect, it } from "vitest";
import {
  JUDGE_WORKSPACE_SUMMARY_DEFAULT_CHARS,
  JUDGE_WORKSPACE_SUMMARY_MAX_CHARS,
  JUDGE_WORKSPACE_SUMMARY_MIN_CHARS,
  buildJudgeWorkspaceSummary,
  legacyWorkspaceSummary,
} from "../../src/benchmark/judge-evidence.ts";
import type {
  BenchmarkFileSnapshot,
  BenchmarkJudgeEvidenceConfig,
  BenchmarkWorkspaceEvidence,
} from "../../src/benchmark/types.ts";

function snapshot(entries: Record<string, string | Buffer>): BenchmarkFileSnapshot {
  const files = Object.entries(entries)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([path, value]) => {
      const bytes = typeof value === "string" ? Buffer.from(value, "utf8") : value;
      return { path, content: bytes.toString("base64"), executable: false };
    });
  return { digest: "0".repeat(64), files };
}

function change(
  path: string,
  kind: BenchmarkWorkspaceEvidence["changes"][number]["kind"],
  body: string | null,
  contentOmitted = false,
): BenchmarkWorkspaceEvidence["changes"][number] {
  return {
    path,
    kind,
    beforeDigest: kind === "added" ? null : "1".repeat(64),
    afterDigest: kind === "deleted" ? null : "2".repeat(64),
    beforeText: kind === "added" ? null : body,
    afterText: kind === "deleted" ? null : body,
    beforeExecutable: kind === "added" ? null : false,
    afterExecutable: kind === "deleted" ? null : false,
    contentOmitted,
  };
}

function evidence(changes: BenchmarkWorkspaceEvidence["changes"]): BenchmarkWorkspaceEvidence {
  return {
    fixtureDigest: "3".repeat(64),
    resultDigest: "4".repeat(64),
    artifactDirectory: "artifacts/000000/workspace",
    changes,
  };
}

describe("judge workspace evidence selection", () => {
  it("places a lexicographically late selected file first under a tight budget", () => {
    const early = Array.from({ length: 8 }, (_, index) => {
      const path = `a/${String(index).padStart(2, "0")}-notes.txt`;
      const content = `${path} ${"early ".repeat(120)}`;
      return { path, content };
    });
    const workspace = snapshot({
      "src/z/core.mjs": "export const core = () => 'CORE_MARKER';\n",
      ...Object.fromEntries(early.map(({ path, content }) => [path, content])),
    });
    const changes = evidence(early.map(({ path, content }) => change(path, "added", content)));

    const result = buildJudgeWorkspaceSummary({
      config: { includePaths: ["src/z/core.mjs"], summaryMaxChars: 1024 },
      workspace,
      evidence: changes,
    });

    expect(result.summary).toBeDefined();
    expect(result.summary!.startsWith("SELECTED src/z/core.mjs\nexport const core = () => 'CORE_MARKER';\n")).toBe(true);
    expect(result.summary!.length).toBeLessThanOrEqual(1024);
    expect(result.evidence).toEqual({
      budgetChars: 1024,
      includePaths: ["src/z/core.mjs"],
      includedPaths: ["src/z/core.mjs", "a/00-notes.txt", "a/01-notes.txt"],
      missingPaths: [],
      includedCount: 3,
      omittedCount: 6,
      truncated: true,
      redacted: false,
    });
    expect(result.summary).toContain("\n[truncated]");
    // The late selected file wins even though every early path is changed and
    // the lexicographic order would have cut it completely.
    expect(result.summary).not.toContain("a/07-notes.txt");

    const repeated = buildJudgeWorkspaceSummary({
      config: { includePaths: ["src/z/core.mjs"], summaryMaxChars: 1024 },
      workspace,
      evidence: changes,
    });
    expect(repeated).toEqual(result);
  });

  it("includes an unchanged selected file and does not duplicate a changed selection", () => {
    const workspace = snapshot({
      "src/keep.mjs": "UNCHANGED_SELECTED",
      "other.txt": "FINAL_OTHER",
    });
    const result = buildJudgeWorkspaceSummary({
      config: { includePaths: ["src/keep.mjs"] },
      workspace,
      evidence: evidence([
        change("other.txt", "modified", "FINAL_OTHER"),
        change("src/keep.mjs", "modified", "UNCHANGED_SELECTED"),
      ]),
    });

    expect(result.summary).toBe("SELECTED src/keep.mjs\nUNCHANGED_SELECTED\n\nMODIFIED other.txt\nFINAL_OTHER");
    expect(result.evidence).toMatchObject({
      includePaths: ["src/keep.mjs"],
      includedPaths: ["src/keep.mjs", "other.txt"],
      includedCount: 2,
      omittedCount: 0,
      truncated: false,
    });
  });

  it("keeps declaration priority order and appends remaining changed files in path order", () => {
    const workspace = snapshot({ "a.txt": "A_FINAL", "b.txt": "B_FINAL" });
    const result = buildJudgeWorkspaceSummary({
      config: { includePaths: ["b.txt", "a.txt"] },
      workspace,
      evidence: evidence([
        change("a.txt", "modified", "A_FINAL"),
        change("b.txt", "modified", "B_FINAL"),
        change("c.txt", "added", "C_FINAL"),
      ]),
    });

    expect(result.summary).toBe("SELECTED b.txt\nB_FINAL\n\nSELECTED a.txt\nA_FINAL\n\nADDED c.txt\nC_FINAL");
    expect(result.evidence?.includePaths).toEqual(["b.txt", "a.txt"]);
    expect(result.evidence?.includedPaths).toEqual(["b.txt", "a.txt", "c.txt"]);
  });

  it("records missing, deleted and binary selected paths as explicit markers", () => {
    const workspace = snapshot({
      "bin.dat": Buffer.from([0xff, 0xfe, 0x00]),
      "control.txt": "visible\u0000hidden",
    });
    const result = buildJudgeWorkspaceSummary({
      config: { includePaths: ["gone.txt", "bin.dat", "control.txt"] },
      workspace,
      evidence: evidence([change("gone.txt", "deleted", "OLD_CONTENT")]),
    });

    expect(result.summary).toBe("MISSING gone.txt\n\nOMITTED bin.dat\n\nOMITTED control.txt");
    expect(result.summary).not.toContain("OLD_CONTENT");
    expect(result.summary).not.toContain("DELETED gone.txt");
    expect(result.evidence).toEqual({
      budgetChars: 16_384,
      includePaths: ["gone.txt", "bin.dat", "control.txt"],
      includedPaths: ["gone.txt", "bin.dat", "control.txt"],
      missingPaths: ["gone.txt"],
      includedCount: 3,
      omittedCount: 0,
      truncated: false,
      redacted: false,
    });
  });

  it("omits non-canonical base64 content rather than decoding it", () => {
    const workspace: BenchmarkFileSnapshot = {
      digest: "0".repeat(64),
      files: [{ path: "bad.b64", content: "not base64!!", executable: false }],
    };
    const result = buildJudgeWorkspaceSummary({
      config: { includePaths: ["bad.b64"] },
      workspace,
    });
    expect(result.summary).toBe("OMITTED bad.b64");
    expect(result.evidence?.missingPaths).toEqual([]);
  });

  it("renders an empty selected file without a trailing body newline", () => {
    const result = buildJudgeWorkspaceSummary({
      config: { includePaths: ["empty.txt"] },
      workspace: snapshot({ "empty.txt": "" }),
    });
    expect(result.summary).toBe("SELECTED empty.txt");
    expect(result.evidence?.includedPaths).toEqual(["empty.txt"]);
  });
});

describe("judge workspace evidence budget and truncation", () => {
  it("truncates deterministically without splitting a UTF-16 surrogate pair", () => {
    const content = `${"a".repeat(1_000)}\u{1F600}${"tail".repeat(100)}`;
    const result = buildJudgeWorkspaceSummary({
      config: { includePaths: ["p"], summaryMaxChars: 1024 },
      workspace: snapshot({ p: content }),
    });

    const summary = result.summary!;
    expect(summary.length).toBeLessThanOrEqual(1024);
    expect(summary.isWellFormed()).toBe(true);
    expect(summary.endsWith("\n[truncated]")).toBe(true);
    expect(result.evidence).toMatchObject({ truncated: true, includedCount: 1, omittedCount: 0 });
    // The surrogate pair is either fully present or fully removed; no lone
    // high surrogate survives at the cut.
    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(summary)).toBe(false);
  });

  it("stops at the first block that cannot fit and counts every remaining block as omitted", () => {
    const result = buildJudgeWorkspaceSummary({
      config: { includePaths: ["first.txt", "second.txt", "third.txt"], summaryMaxChars: 1024 },
      workspace: snapshot({
        "first.txt": "one",
        "second.txt": "two".repeat(600),
        "third.txt": "three",
      }),
    });

    expect(result.summary!.startsWith("SELECTED first.txt\none\n\nSELECTED second.txt\ntwo")).toBe(true);
    expect(result.summary).toContain("\n[truncated]");
    expect(result.summary).not.toContain("three");
    expect(result.evidence).toMatchObject({
      includedPaths: ["first.txt", "second.txt"],
      includedCount: 2,
      omittedCount: 1,
      truncated: true,
    });
  });

  it("normalizes direct-caller budgets to the documented bounds", () => {
    const workspace = snapshot({ "a.txt": "hello" });
    const cases: Array<[BenchmarkJudgeEvidenceConfig, number]> = [
      [{ includePaths: ["a.txt"] }, JUDGE_WORKSPACE_SUMMARY_DEFAULT_CHARS],
      [{ includePaths: ["a.txt"], summaryMaxChars: 100 }, JUDGE_WORKSPACE_SUMMARY_MIN_CHARS],
      [{ includePaths: ["a.txt"], summaryMaxChars: 1024 }, 1024],
      [{ includePaths: ["a.txt"], summaryMaxChars: 65_536 }, 65_536],
      [{ includePaths: ["a.txt"], summaryMaxChars: 100_000 }, JUDGE_WORKSPACE_SUMMARY_MAX_CHARS],
      [{ includePaths: ["a.txt"], summaryMaxChars: 2_048.9 }, 2_048],
      [{ includePaths: ["a.txt"], summaryMaxChars: Number.NaN }, JUDGE_WORKSPACE_SUMMARY_DEFAULT_CHARS],
      [{ includePaths: ["a.txt"], summaryMaxChars: Number.POSITIVE_INFINITY }, JUDGE_WORKSPACE_SUMMARY_DEFAULT_CHARS],
    ];
    for (const [config, budget] of cases) {
      const result = buildJudgeWorkspaceSummary({ config, workspace });
      expect(result.evidence?.budgetChars, JSON.stringify(config)).toBe(budget);
      expect(result.summary!.length).toBeLessThanOrEqual(budget);
    }
    expect(JUDGE_WORKSPACE_SUMMARY_DEFAULT_CHARS).toBe(16_384);
    expect(JUDGE_WORKSPACE_SUMMARY_MIN_CHARS).toBe(1_024);
    expect(JUDGE_WORKSPACE_SUMMARY_MAX_CHARS).toBe(65_536);
  });

  it("honors the maximum budget exactly and marks truncation beyond it", () => {
    const content = "x".repeat(70_000);
    const result = buildJudgeWorkspaceSummary({
      config: { includePaths: ["big.txt"], summaryMaxChars: 65_536 },
      workspace: snapshot({ "big.txt": content }),
    });
    expect(result.evidence?.budgetChars).toBe(65_536);
    expect(result.summary!.length).toBeLessThanOrEqual(65_536);
    expect(result.evidence?.truncated).toBe(true);
    expect(result.summary!.endsWith("\n[truncated]")).toBe(true);
  });

  it("caps selected include paths at 64 while counting every included block", () => {
    const entries: Record<string, string> = {};
    const includePaths: string[] = [];
    for (let index = 0; index < 70; index++) {
      const path = `f${String(index).padStart(2, "0")}.txt`;
      entries[path] = `content ${index}`;
      includePaths.push(path);
    }
    const result = buildJudgeWorkspaceSummary({
      config: { includePaths, summaryMaxChars: 65_536 },
      workspace: snapshot(entries),
    });
    expect(result.evidence?.includePaths).toHaveLength(64);
    expect(result.evidence?.includedCount).toBe(64);
    expect(result.evidence?.includedPaths).toHaveLength(64);
    expect(result.evidence?.omittedCount).toBe(0);
    expect(result.summary).not.toContain("f69.txt");
  });

  it("counts changed blocks past the 64 included-path cap in includedCount", () => {
    const entries: Record<string, string> = {};
    const includePaths: string[] = [];
    for (let index = 0; index < 64; index++) {
      const path = `s${String(index).padStart(2, "0")}.txt`;
      entries[path] = `selected ${index}`;
      includePaths.push(path);
    }
    const result = buildJudgeWorkspaceSummary({
      config: { includePaths, summaryMaxChars: 65_536 },
      workspace: snapshot(entries),
      evidence: evidence([change("z-extra.txt", "added", "extra")]),
    });
    expect(result.evidence?.includedCount).toBe(65);
    expect(result.evidence?.includedPaths).toHaveLength(64);
    expect(result.summary).toContain("ADDED z-extra.txt\nextra");
  });

  it("returns undefined pieces when there is nothing to include", () => {
    expect(buildJudgeWorkspaceSummary({ config: {}, workspace: snapshot({}) })).toEqual({});
    expect(buildJudgeWorkspaceSummary({
      config: {},
      workspace: snapshot({}),
      evidence: evidence([]),
    })).toEqual({});
  });
});

describe("judge workspace evidence redaction", () => {
  it("redacts raw and JSON-escaped allowed environment values before measuring the budget", () => {
    const secret = 'synthetic-"quoted"\\value';
    const escaped = JSON.stringify(secret).slice(1, -1);
    const overflow = "x".repeat(2_000);
    const result = buildJudgeWorkspaceSummary({
      config: { includePaths: ["s.txt"], summaryMaxChars: 1024 },
      workspace: snapshot({ "s.txt": `${secret}\n${escaped}\n${overflow}` }),
      redactValues: [secret],
    });

    expect(result.summary).toBeDefined();
    expect(result.summary!.startsWith("SELECTED s.txt\n[redacted]\n[redacted]\n")).toBe(true);
    expect(result.summary).not.toContain(secret);
    expect(result.summary).not.toContain(escaped);
    expect(result.summary!.length).toBeLessThanOrEqual(1024);
    expect(result.evidence).toMatchObject({ redacted: true, truncated: true });
  });

  it("marks redaction only when a value is actually replaced and ignores empty values", () => {
    const clean = buildJudgeWorkspaceSummary({
      config: { includePaths: ["a.txt"] },
      workspace: snapshot({ "a.txt": "nothing secret here" }),
      redactValues: ["a-missing-value", ""],
    });
    expect(clean.evidence?.redacted).toBe(false);
    expect(clean.summary).toBe("SELECTED a.txt\nnothing secret here");
  });

  it("redacts changed-file blocks too", () => {
    const result = buildJudgeWorkspaceSummary({
      config: {},
      workspace: snapshot({ "a.txt": "token=fixture-value" }),
      evidence: evidence([change("a.txt", "modified", "token=fixture-value")]),
      redactValues: ["fixture-value"],
    });
    expect(result.summary).toBe("MODIFIED a.txt\ntoken=[redacted]");
    expect(result.evidence?.redacted).toBe(true);
  });
});

describe("legacy workspace summary compatibility", () => {
  it("keeps the legacy changed-file summary byte-for-byte", () => {
    const value = evidence([
      change("a-added.txt", "added", "added body"),
      change("b-modified.txt", "modified", "new body"),
      change("c-deleted.txt", "deleted", "old body"),
      change("d-omitted.bin", "modified", null, true),
      change("e-empty.txt", "modified", ""),
    ]);
    expect(legacyWorkspaceSummary(value)).toBe(
      "ADDED a-added.txt\nadded body\n\nMODIFIED b-modified.txt\nnew body\n\nDELETED c-deleted.txt\nold body\n\nMODIFIED d-omitted.bin\n\nMODIFIED e-empty.txt",
    );
    expect(legacyWorkspaceSummary(evidence([]))).toBeUndefined();
  });

  it("differs from the explicit builder only by the omission marker on legacy content", () => {
    const value = evidence([
      change("a-added.txt", "added", "added body"),
      change("d-omitted.bin", "modified", null, true),
    ]);
    const legacy = legacyWorkspaceSummary(value);
    const explicit = buildJudgeWorkspaceSummary({
      config: {},
      workspace: snapshot({ "a-added.txt": "added body" }),
      evidence: value,
    });
    expect(legacy).toBe("ADDED a-added.txt\nadded body\n\nMODIFIED d-omitted.bin");
    expect(explicit.summary).toBe("ADDED a-added.txt\nadded body\n\nMODIFIED d-omitted.bin\n[content omitted]");
  });
});
