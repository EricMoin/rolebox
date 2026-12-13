import { describe, it, expect } from "vitest";
import { discoverRoles } from "../../src/loader/role-loader.js";
import {
  capturedLogs,
  registerRoleLoaderFixture,
  tmpDir,
  writeRoleYaml,
} from "./helpers/role-loader-fixture.ts";

registerRoleLoaderFixture();

describe("discoverRoles", () => {
  describe("dispatch block parsing", () => {
    it("parses a valid dispatch: block with all numeric fields", async () => {
      await writeRoleYaml(
        "dispatcher",
        [
          "name: Dispatcher",
          "description: Has dispatch config",
          "prompt: I dispatch tasks.",
          "dispatch:",
          "  backgroundStaleTimeoutMs: 600000",
          "  syncPromptTimeoutMs: 300000",
          "  maxInputTokensPerRequest: 1000",
          "  maxOutputTokensPerRequest: 2000",
          "  maxCostPerRequest: 0.25",
          "  maxInputTokensPerSession: 500",
          "  maxCostPerSession: 0.1",
          "  budgetSampleIntervalMs: 1000",
        ].join("\n"),
      );

      const roles = await discoverRoles(tmpDir);

      expect(roles.size).toBe(1);
      const config = roles.get("dispatcher")!;
      expect(config.dispatch).toBeDefined();
      expect(config.dispatch!.backgroundStaleTimeoutMs).toBe(600000);
      expect(config.dispatch!.syncPromptTimeoutMs).toBe(300000);
      expect(config.dispatch).toMatchObject({
        maxInputTokensPerRequest: 1000,
        maxOutputTokensPerRequest: 2000,
        maxCostPerRequest: 0.25,
        maxInputTokensPerSession: 500,
        maxCostPerSession: 0.1,
        budgetSampleIntervalMs: 1000,
      });
      expect(capturedLogs.length).toBe(0);
    });

    it("parses a partial dispatch: block with only some fields", async () => {
      await writeRoleYaml(
        "partial-dispatch",
        [
          "name: Partial",
          "description: Some dispatch fields",
          "prompt: I dispatch.",
          "dispatch:",
          "  syncPromptTimeoutMs: 300000",
        ].join("\n"),
      );

      const roles = await discoverRoles(tmpDir);

      expect(roles.size).toBe(1);
      const config = roles.get("partial-dispatch")!;
      expect(config.dispatch).toBeDefined();
      expect(config.dispatch!.syncPromptTimeoutMs).toBe(300000);
      expect(config.dispatch!.backgroundStaleTimeoutMs).toBeUndefined();
      expect(capturedLogs.length).toBe(0);
    });

    it("drops invalid dispatch values (NaN, ≤0, non-number) with warnings, role still loads", async () => {
      await writeRoleYaml(
        "bad-dispatch",
        [
          "name: BadDispatch",
          "description: Has bad dispatch values",
          "prompt: I dispatch badly.",
          "dispatch:",
          '  backgroundStaleTimeoutMs: "not-a-number"',
          "  syncPromptTimeoutMs: 300000",
        ].join("\n"),
      );

      const roles = await discoverRoles(tmpDir);

      expect(roles.size).toBe(1);
      const config = roles.get("bad-dispatch")!;
      expect(config.dispatch).toBeDefined();
      // Invalid value should be dropped
      expect(config.dispatch!.backgroundStaleTimeoutMs).toBeUndefined();
      // Valid value should survive
      expect(config.dispatch!.syncPromptTimeoutMs).toBe(300000);

      // Should have a warning about the invalid entry
      const warnings = capturedLogs as string[][];
      const warningCount = warnings.filter((c) =>
        c[0].includes("bad-dispatch") && c[0].includes("dispatch"),
      ).length;
      expect(warningCount).toBeGreaterThanOrEqual(1);
    });

    it("role without dispatch: block loads normally with dispatch undefined", async () => {
      await writeRoleYaml(
        "plain",
        "name: Plain\ndescription: No dispatch\nprompt: I am plain.\n",
      );

      const roles = await discoverRoles(tmpDir);

      expect(roles.size).toBe(1);
      const config = roles.get("plain")!;
      expect(config.dispatch).toBeUndefined();
      expect(capturedLogs.length).toBe(0);
    });

    it("dispatch: block with empty object yields dispatch undefined (no valid fields)", async () => {
      await writeRoleYaml(
        "empty-dispatch",
        [
          "name: EmptyDispatch",
          "description: Empty dispatch block",
          "prompt: I have empty dispatch.",
          "dispatch: {}",
        ].join("\n"),
      );

      const roles = await discoverRoles(tmpDir);

      expect(roles.size).toBe(1);
      const config = roles.get("empty-dispatch")!;
      expect(config.dispatch).toBeUndefined();
      expect(capturedLogs.length).toBe(0);
    });

    it("resolves env vars in dispatch values", async () => {
      process.env.ROLEBOX_TEST_DISPATCH_STALE = "600000";
      await writeRoleYaml(
        "env-dispatch",
        [
          "name: EnvDispatch",
          "description: Dispatch with env vars",
          "prompt: I dispatch with env.",
          "dispatch:",
          "  backgroundStaleTimeoutMs: \"{env:ROLEBOX_TEST_DISPATCH_STALE}\"",
          "  syncPromptTimeoutMs: 300000",
        ].join("\n"),
      );

      const roles = await discoverRoles(tmpDir);

      expect(roles.size).toBe(1);
      const config = roles.get("env-dispatch")!;
      expect(config.dispatch).toBeDefined();
      expect(config.dispatch!.backgroundStaleTimeoutMs).toBe(600000);
      expect(config.dispatch!.syncPromptTimeoutMs).toBe(300000);

      delete process.env.ROLEBOX_TEST_DISPATCH_STALE;
    });

    it("rejects booleans, numeric strings, Infinity and NaN in dispatch fields with warnings", async () => {
      await writeRoleYaml(
        "strict-dispatch",
        [
          "name: StrictDispatch",
          "description: Boundary values",
          "prompt: I dispatch.",
          "dispatch:",
          "  maxInputTokensPerRequest: true",
          "  maxOutputTokensPerRequest: \"300000\"",
          "  maxCostPerRequest: .inf",
          "  maxInputTokensPerSession: .nan",
          "  maxCostPerSession: 0",
          "  budgetSampleIntervalMs: -5",
          "  backgroundStaleTimeoutMs: 300000",
        ].join("\n"),
      );

      const roles = await discoverRoles(tmpDir);
      const config = roles.get("strict-dispatch")!;
      expect(config.dispatch).toEqual({ backgroundStaleTimeoutMs: 300000 });
      const warnings = capturedLogs.map((args) => args.map(String).join(" ")).join("\n");
      for (const field of [
        "maxInputTokensPerRequest",
        "maxOutputTokensPerRequest",
        "maxCostPerRequest",
        "maxInputTokensPerSession",
        "maxCostPerSession",
        "budgetSampleIntervalMs",
      ]) {
        expect(warnings).toContain(`dispatch.${field}`);
      }
    });

    it("drops a dispatch block containing only invalid values and warns", async () => {
      await writeRoleYaml(
        "all-invalid-dispatch",
        [
          "name: AllInvalidDispatch",
          "description: No valid numbers",
          "prompt: I dispatch.",
          "dispatch:",
          "  syncPromptTimeoutMs: Infinity",
          "  maxCostPerRequest: \"0.25\"",
        ].join("\n"),
      );
      const roles = await discoverRoles(tmpDir);
      expect(roles.get("all-invalid-dispatch")!.dispatch).toBeUndefined();
      expect(capturedLogs.length).toBeGreaterThanOrEqual(2);
    });
  });

  describe("sampling parameter validation", () => {
    it("accepts inclusive temperature [0,2] and top_p [0,1] boundaries", async () => {
      await writeRoleYaml(
        "sampling-ok",
        [
          "name: SamplingOk", "description: ok", "prompt: hi",
          "temperature: 0", "top_p: 0",
        ].join("\n"),
      );
      await writeRoleYaml(
        "sampling-max",
        [
          "name: SamplingMax", "description: ok", "prompt: hi",
          "temperature: 2", "top_p: 1",
        ].join("\n"),
      );
      const roles = await discoverRoles(tmpDir);
      expect(roles.get("sampling-ok")!.temperature).toBe(0);
      expect(roles.get("sampling-ok")!.top_p).toBe(0);
      expect(roles.get("sampling-max")!.temperature).toBe(2);
      expect(roles.get("sampling-max")!.top_p).toBe(1);
      expect(capturedLogs.length).toBe(0);
    });

    it("omits NaN, Infinity, out-of-range and non-number sampling values with warnings", async () => {
      await writeRoleYaml(
        "sampling-bad",
        [
          "name: SamplingBad", "description: bad", "prompt: hi",
          "temperature: .nan",
          "top_p: .inf",
        ].join("\n"),
      );
      await writeRoleYaml(
        "sampling-high",
        [
          "name: SamplingHigh", "description: high", "prompt: hi",
          "temperature: 2.1",
          "top_p: 1.1",
        ].join("\n"),
      );
      await writeRoleYaml(
        "sampling-types",
        [
          "name: SamplingTypes", "description: types", "prompt: hi",
          'temperature: "0.5"',
          "top_p: true",
        ].join("\n"),
      );
      await writeRoleYaml(
        "sampling-neg",
        [
          "name: SamplingNeg", "description: neg", "prompt: hi",
          "temperature: -0.1",
          "top_p: -0.1",
        ].join("\n"),
      );

      const roles = await discoverRoles(tmpDir);
      for (const id of ["sampling-bad", "sampling-high", "sampling-types", "sampling-neg"]) {
        const config = roles.get(id)!;
        expect(config).not.toHaveProperty("temperature");
        expect(config).not.toHaveProperty("top_p");
      }
      const warnings = capturedLogs.map((args) => args.map(String).join(" ")).join("\n");
      expect(warnings).toContain("temperature");
      expect(warnings).toContain("top_p");
    });

    it("keeps a valid sampling field when the sibling field is invalid", async () => {
      await writeRoleYaml(
        "sampling-mixed",
        [
          "name: SamplingMixed", "description: mixed", "prompt: hi",
          "temperature: 42",
          "top_p: 0.5",
        ].join("\n"),
      );
      const config = (await discoverRoles(tmpDir)).get("sampling-mixed")!;
      expect(config).not.toHaveProperty("temperature");
      expect(config.top_p).toBe(0.5);
    });

    it("validates inline and file-based subagent sampling values and warns", async () => {
      await writeRoleYaml(
        "parent-sampling",
        [
          "name: ParentSampling",
          "description: parent",
          "prompt: hi",
          "subagents:",
          "  - name: ValidChild",
          "    description: valid",
          "    prompt: child",
          "    temperature: 1.5",
          "    top_p: 1",
          "  - name: InvalidChild",
          "    description: invalid",
          "    prompt: child",
          "    temperature: 42",
          "    top_p: .nan",
        ].join("\n"),
      );
      const config = (await discoverRoles(tmpDir)).get("parent-sampling")!;
      const valid = config.subagents!.find((s) => s.name === "ValidChild")!;
      const invalid = config.subagents!.find((s) => s.name === "InvalidChild")!;
      expect(valid.temperature).toBe(1.5);
      expect(valid.top_p).toBe(1);
      expect(invalid).not.toHaveProperty("temperature");
      expect(invalid).not.toHaveProperty("top_p");
      const warnings = capturedLogs.map((args) => args.map(String).join(" ")).join("\n");
      expect(warnings).toContain("temperature");
      expect(warnings).toContain("top_p");
    });
  });

  describe("graph block parsing", () => {
    it("surfaces a valid graph: block and warns it is not yet wired (never silently dropped)", async () => {
      await writeRoleYaml(
        "graph-role",
        [
          "name: GraphRole",
          "description: Has graph config",
          "prompt: I orchestrate.",
          "graph:",
          "  orchestration: graph_v2",
        ].join("\n"),
      );

      const roles = await discoverRoles(tmpDir);

      expect(roles.size).toBe(1);
      const config = roles.get("graph-role")!;
      // Surfaced, not dropped
      expect(config.graph).toBeDefined();
      expect(config.graph!.orchestration).toBe("graph_v2");

      // And warned, naming the role and the key
      const warnings = capturedLogs as string[][];
      const graphWarnings = warnings.filter((c) =>
        typeof c[0] === "string" && c[0].includes("graph-role") && c[0].includes("graph"),
      );
      expect(graphWarnings.length).toBeGreaterThanOrEqual(1);
    });

    it("role without graph: block loads normally with graph undefined and no logs", async () => {
      await writeRoleYaml(
        "plain-graph",
        "name: Plain\ndescription: No graph\nprompt: I am plain.\n",
      );

      const roles = await discoverRoles(tmpDir);

      expect(roles.size).toBe(1);
      const config = roles.get("plain-graph")!;
      expect(config.graph).toBeUndefined();
      expect(capturedLogs.length).toBe(0);
    });

    it("warns and drops an unknown graph.orchestration, role still loads", async () => {
      await writeRoleYaml(
        "bad-graph",
        [
          "name: BadGraph",
          "description: Unknown orchestration",
          "prompt: I orchestrate oddly.",
          "graph:",
          "  orchestration: graph_v9",
        ].join("\n"),
      );

      const roles = await discoverRoles(tmpDir);

      expect(roles.size).toBe(1);
      const config = roles.get("bad-graph")!;
      expect(config.graph).toBeUndefined();

      const warnings = capturedLogs as string[][];
      const warningCount = warnings.filter((c) =>
        typeof c[0] === "string" && c[0].includes("bad-graph") && c[0].includes("graph"),
      ).length;
      expect(warningCount).toBeGreaterThanOrEqual(1);
    });

    it("warns on a graph: block with no orchestration selector, role still loads", async () => {
      await writeRoleYaml(
        "empty-graph",
        [
          "name: EmptyGraph",
          "description: Empty graph block",
          "prompt: I have an empty graph.",
          "graph: {}",
        ].join("\n"),
      );

      const roles = await discoverRoles(tmpDir);

      expect(roles.size).toBe(1);
      const config = roles.get("empty-graph")!;
      expect(config.graph).toBeUndefined();

      const warnings = capturedLogs as string[][];
      const warningCount = warnings.filter((c) =>
        typeof c[0] === "string" && c[0].includes("empty-graph") && c[0].includes("graph"),
      ).length;
      expect(warningCount).toBeGreaterThanOrEqual(1);
    });
  });
});
