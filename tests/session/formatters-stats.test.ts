import { describe, it, expect } from "vitest";
import { formatStats } from "../../src/session/formatters.ts";

describe("formatStats", () => {
  const sampleStats = {
    totalInputTokens: 1000,
    totalOutputTokens: 500,
    totalReasoningTokens: 200,
    totalCacheRead: 300,
    totalCacheWrite: 100,
    totalCost: 0.015,
    toolFrequencies: { read: 3, bash: 5 },
    modelDistribution: { "openai/gpt-4": 2 },
    totalAdditions: 50,
    totalDeletions: 10,
    filesModified: 3,
    diffs: [
      { file: "src/a.ts", before: "a", after: "b", additions: 10, deletions: 2 },
    ],
  };

  it("renders token section", () => {
    const result = formatStats(sampleStats);
    expect(result).toContain("### Token Usage");
    expect(result).toContain("Input:");
    expect(result).toContain("1,000");
    expect(result).toContain("Output:");
    expect(result).toContain("500");
  });

  it("renders cost", () => {
    const result = formatStats(sampleStats);
    expect(result).toContain("Total Cost: $0.015000");
  });

  it("renders model distribution sorted", () => {
    const result = formatStats(sampleStats);
    expect(result).toContain("### Models Used");
    expect(result).toContain("openai/gpt-4: 2 messages");
  });

  it("renders tool frequencies sorted by count desc", () => {
    const result = formatStats(sampleStats);
    expect(result).toContain("### Tool Usage");
    expect(result).toContain("bash: 5 calls");
    expect(result).toContain("read: 3 calls");
    // bash (5) should appear before read (3) sorted desc
    expect(result.indexOf("bash: 5")).toBeLessThan(result.indexOf("read: 3"));
  });

  it("renders file changes when diffs present", () => {
    const result = formatStats(sampleStats);
    expect(result).toContain("### File Changes");
    expect(result).toContain("Files modified: 3");
    expect(result).toContain("Additions: 50");
    expect(result).toContain("Deletions: 10");
  });

  it("omits models section when no distribution", () => {
    const noModels = { ...sampleStats, modelDistribution: {} };
    const result = formatStats(noModels);
    expect(result).not.toContain("### Models Used");
  });

  it("omits tools section when no frequencies", () => {
    const noTools = { ...sampleStats, toolFrequencies: {} };
    const result = formatStats(noTools);
    expect(result).not.toContain("### Tool Usage");
  });

  it("omits file changes section when no diffs", () => {
    const noDiffs = { ...sampleStats, diffs: [], filesModified: 0 };
    const result = formatStats(noDiffs);
    expect(result).not.toContain("### File Changes");
  });

  it("renders empty stats gracefully", () => {
    const empty = {
      totalInputTokens: 0, totalOutputTokens: 0, totalReasoningTokens: 0,
      totalCacheRead: 0, totalCacheWrite: 0, totalCost: 0,
      toolFrequencies: {}, modelDistribution: {},
      totalAdditions: 0, totalDeletions: 0, filesModified: 0, diffs: [],
    };
    const result = formatStats(empty);
    expect(result).toContain("Token Usage");
    expect(result).not.toContain("Models Used");
    expect(result).not.toContain("Tool Usage");
  });

  it("renders token counts with locale-independent separators", () => {
    const result = formatStats(sampleStats);
    // Deterministic grouping via formatCount, never toLocaleString.
    expect(result).toContain("1,000");
    expect(result).toContain("\n  Input:       1,000\n");
  });

  it("aligns the token label column", () => {
    const lines = formatStats(sampleStats).split("\n");
    expect(lines).toContain("  Input:       1,000");
    expect(lines).toContain("  Output:      500");
    expect(lines).toContain("  Reasoning:   200");
    expect(lines).toContain("  Cache read:  300");
    expect(lines).toContain("  Cache write: 100");
  });

  it("does not render NaN for a non-finite cost", () => {
    const result = formatStats({ ...sampleStats, totalCost: NaN });
    expect(result).toContain("Total Cost: $?");
    expect(result).not.toContain("NaN");
  });

  it("degrades non-finite counts instead of rendering NaN", () => {
    const result = formatStats({ ...sampleStats, totalInputTokens: NaN });
    expect(result).toContain("  Input:       ?");
    expect(result).not.toContain("NaN");
  });
});
