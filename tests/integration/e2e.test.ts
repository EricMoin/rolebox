/**
 * End-to-end integration tests for the rolebox plugin.
 *
 * These tests exercise the full pipeline using the example role
 * configurations under examples/:
 *
 *   1. Role discovery (discoverRoles)
 *   2. Role config validation
 *   3. Skill resolution (resolveSkills)
 *   4. Prompt construction (buildAgentPrompt)
 *   5. Full plugin config hook integration
 */

import { describe, it, expect } from "vitest";
import { cpSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import path from "node:path";
import { tmpdir as osTmpdir } from "node:os";
import type { Hooks, PluginInput } from "@opencode-ai/plugin";
import type { Config } from "@opencode-ai/sdk";

import { removeTempTree } from "../helpers/temp-dirs.ts";
import { discoverRoles } from "../../src/loader/role-loader.js";
import { resolveSkills } from "../../src/resolver/skill-resolver.js";
import { buildAgentPrompt } from "../../src/prompt/builder.js";
import { toPosixPath } from "../../src/utils/paths.js";
import RoleboxModule from "../../src/entries/opencode.ts";
const RoleboxPlugin = RoleboxModule.server;

const examplesDir = path.join(import.meta.dirname, "../../examples");

// ── helpers ──────────────────────────────────────────────────────

function createPluginInput(directory: string): PluginInput {
  return {
    client: {} as never,
    project: {
      id: "test",
      worktree: directory,
      time: { created: Date.now() },
    },
    directory,
    worktree: directory,
    experimental_workspace: { register: () => {} },
    serverUrl: new URL("http://localhost:0"),
    $: {} as never,
  };
}

function emptyConfig(): Config {
  return {};
}

// ── tests ────────────────────────────────────────────────────────

describe("End-to-end", () => {
  // ── Discovery ──────────────────────────────────────────────

  describe("role discovery", () => {
    it("discovers every example role under examples/", async () => {
      const roles = await discoverRoles(examplesDir);

      expect(roles.size).toBe(6);
      expect(roles.has("code-reviewer")).toBe(true);
      expect(roles.has("tech-writer")).toBe(true);
      expect(roles.has("team-lead")).toBe(true);
      expect(roles.has("review-team")).toBe(true);
      expect(roles.has("review-team-custom")).toBe(true);
      expect(roles.has("computer-use")).toBe(true);
    });

    it("returns an empty Map for a non-existent directory", async () => {
      const roles = await discoverRoles(
        path.join(examplesDir, "no-such-subdir"),
      );

      expect(roles.size).toBe(0);
    });
  });

  // ── Role config validation ─────────────────────────────────

  describe("role configs", () => {
    it("code-reviewer has all optional fields populated", async () => {
      const roles = await discoverRoles(examplesDir);
      const cr = roles.get("code-reviewer")!;

      expect(cr.name).toBe("Code Reviewer");
      expect(cr.description).toContain("Expert code reviewer");
      expect(cr.model).toBe("gpt-4");
      expect(cr.mode).toBe("subagent");
      expect(cr.color).toBe("#4CAF50");
      expect(cr.variant).toBe("thorough");
      expect(cr.temperature).toBe(0.2);
      expect(cr.top_p).toBe(0.95);
      expect(cr.skills).toEqual(["review-checklist"]);
      expect(cr.permission).toEqual({
        allow: ["Read", "Grep", "Glob", "Edit"],
      });
      expect(cr.prompt).toContain("You are an expert code reviewer");
      expect(cr.prompt).toContain("correctness");
      expect(cr.prompt).toContain("security issues");
      expect(cr.prompt).toContain("actionable feedback");
    });

    it("tech-writer has only minimal required fields", async () => {
      const roles = await discoverRoles(examplesDir);
      const tw = roles.get("tech-writer")!;

      expect(tw.name).toBe("Tech Writer");
      expect(tw.description).toBe("Technical documentation specialist");
      expect(tw.prompt).toContain("You are a technical writer");
      expect(tw.opencode_skills).toEqual(["humanizer"]);

      expect(tw.model).toBeUndefined();
      expect(tw.mode).toBeUndefined();
      expect(tw.color).toBeUndefined();
      expect(tw.variant).toBeUndefined();
      expect(tw.temperature).toBeUndefined();
      expect(tw.top_p).toBeUndefined();
      expect(tw.skills).toBeUndefined();
      expect(tw.permission).toBeUndefined();
    });
  });

    it("team-lead has model, temperature, and two subagents", async () => {
      const roles = await discoverRoles(examplesDir);
      const tl = roles.get("team-lead")!;

      expect(tl.name).toBe("Team Lead");
      expect(tl.description).toBe("Delegates work to specialist sub-agents");
      expect(tl.model).toBe("gpt-4");
      expect(tl.temperature).toBe(0.3);
      expect(tl.prompt).toContain("You are a team lead");
      expect(tl.prompt).toContain("coordinate work across your sub-agents");

      const subagents = tl.subagents;
      expect(subagents).toBeDefined();
      expect(subagents!.length).toBe(2);

      const implementer = subagents!.find((s) => s.name === "Implementer")!;
      expect(implementer).toBeDefined();
      expect(implementer.description).toBe("Writes production code");
      expect(implementer.prompt).toContain("You are a senior software engineer");
      expect(implementer.temperature).toBe(0.1);

      const researcher = subagents!.find((s) => s.name === "Researcher")!;
      expect(researcher).toBeDefined();
      expect(researcher.description).toBe("Finds and synthesizes information");
      expect(researcher.prompt).toContain("You are a research specialist");
      expect(researcher.skills).toEqual(["research-checklist"]);
    });
  });

  // ── Skill resolution ───────────────────────────────────────

  describe("skill resolution", () => {
    it("resolves review-checklist from code-reviewer's role-local skills/ dir", async () => {
      const roleDir = path.join(examplesDir, "code-reviewer");
      const skills = await resolveSkills(
        ["review-checklist"],
        roleDir,
        "/nonexistent/global/skills",
      );

      expect(skills.length).toBe(1);

      const skill = skills[0];
      expect(skill.name).toBe("review-checklist");
      expect(skill.scope).toBe("rolebox");
      expect(skill.description).toContain(
        "Standard code review checklist",
      );
      expect(toPosixPath(skill.filePath)).toContain("review-checklist/SKILL.md");
    });

    it("skips skills that cannot be found in any candidate location", async () => {
      const roleDir = path.join(examplesDir, "tech-writer");
      const skills = await resolveSkills(
        ["humanizer"],
        roleDir,
        "/nonexistent/global/skills",
      );

      expect(skills.length).toBe(0);
    });

    it("resolves research-checklist from team-lead's file-based subagent skills/ dir", async () => {
      const roleDir = path.join(
        examplesDir,
        "team-lead",
        "subagents",
        "researcher",
      );
      const skills = await resolveSkills(
        ["research-checklist"],
        roleDir,
        "/nonexistent/global/skills",
      );

      expect(skills.length).toBe(1);

      const skill = skills[0];
      expect(skill.name).toBe("research-checklist");
      expect(skill.scope).toBe("rolebox");
      expect(skill.description).toContain(
        "Thorough research verification checklist",
      );
      expect(toPosixPath(skill.filePath)).toContain("research-checklist/SKILL.md");
    });
  });

  // ── Prompt building ────────────────────────────────────────

  describe("prompt building", () => {
    it("code-reviewer prompt includes the Available skills section", async () => {
      const roles = await discoverRoles(examplesDir);
      const cr = roles.get("code-reviewer")!;

      const skills = await resolveSkills(
        ["review-checklist"],
        path.join(examplesDir, "code-reviewer"),
        "/nonexistent/global/skills",
      );

      const prompt = buildAgentPrompt(cr, skills);

      expect(prompt).toContain("You are an expert code reviewer");

      expect(prompt).toContain("## Available skills");
      expect(prompt).toContain(
        "- `review-checklist` — Standard code review checklist covering correctness, security, performance, and style",
      );
    });

    it("tech-writer prompt labels its role instructions when no skills are resolved", async () => {
      const roles = await discoverRoles(examplesDir);
      const tw = roles.get("tech-writer")!;

      const prompt = buildAgentPrompt(tw, []);

      expect(prompt).toStartWith("## Role instructions\n\n");
      expect(prompt).not.toContain("## Available skills");
      expect(prompt).toContain("You are a technical writer");
      expect(prompt).toContain("accurate, well-structured");
    });

    it("team-lead prompt includes the Available sub-agents section", async () => {
      const roles = await discoverRoles(examplesDir);
      const tl = roles.get("team-lead")!;

      const subagentMetadata = [
        { id: "team-lead--implementer", name: "Implementer", description: "Writes production code" },
        { id: "team-lead--researcher", name: "Researcher", description: "Finds and synthesizes information" },
      ];

      const prompt = buildAgentPrompt(tl, [], { subagents: subagentMetadata });

      expect(prompt).toContain("You are a team lead");

      expect(prompt).toContain("## Available sub-agents");
      expect(prompt).toContain("- `team-lead--implementer` — Writes production code");
      expect(prompt).toContain("- `team-lead--researcher` — Finds and synthesizes information");
    });
  });

  // ── Full plugin integration ────────────────────────────────

  describe("plugin config hook integration", () => {
    it("registers both example roles as opencode agents", async () => {
      const tmpDir = mkdtempSync(path.join(osTmpdir(), "rolebox-e2e-"));
      const roleboxDir = path.join(tmpDir, "rolebox");
      mkdirSync(roleboxDir, { recursive: true });

      const originalXdg = process.env.XDG_CONFIG_HOME;
      const originalDataDir = process.env.ROLEBOX_DATA_DIR;
      const originalLogFile = process.env.ROLEBOX_LOG_FILE;
      process.env.XDG_CONFIG_HOME = tmpDir;
      // DATA-DIR REDIRECT: `RoleboxPlugin` opens the declared-graph host during
      // setup, and opening it CREATES `<getDataDir()>/host/<workspaceHash>`
      // (src/graph/store/schema.ts:58-60). `getDataDir()` resolves
      // ROLEBOX_DATA_DIR first (src/cli/paths.ts:61-86), so without this the
      // boot below writes into the developer's real data directory.
      process.env.ROLEBOX_DATA_DIR = path.join(tmpDir, "data");
      // LOG-FILE REDIRECT: the boot's file logger is a process-wide stream that
      // `configureLogDirectory` points at the workspace — a handle inside the
      // tree the finally below removes, which fails on Windows (EBUSY). Nothing
      // here asserts on the log file, so it goes to the OS temp root instead and
      // is removed in the finally below.
      const logFile = path.join(
        osTmpdir(),
        "rolebox-e2e-logs-" + process.pid + ".log",
      );
      process.env.ROLEBOX_LOG_FILE = logFile;

      let hooks: Hooks | undefined;
      try {
        cpSync(
          path.join(examplesDir, "code-reviewer"),
          path.join(roleboxDir, "code-reviewer"),
          { recursive: true },
        );
        cpSync(
          path.join(examplesDir, "tech-writer"),
          path.join(roleboxDir, "tech-writer"),
          { recursive: true },
        );

        hooks = await RoleboxPlugin(createPluginInput(tmpDir));
        const cfg = emptyConfig();
        await hooks.config!(cfg);

        const agents = cfg.agent ?? {};
        const keys = Object.keys(agents).sort();
        expect(keys).toEqual(["code-reviewer", "tech-writer"]);

        const cr = agents["code-reviewer"]!;
        expect(cr.prompt).toContain("You are an expert code reviewer");
        expect(cr.prompt).toContain("## Available skills");
        expect(cr.prompt).toContain("- `review-checklist` — ");
        expect(cr.mode).toBe("subagent");
        expect(cr.model).toBe("gpt-4");
        expect(cr.description).toContain("Expert code reviewer");
        expect(cr.color).toBe("#4CAF50");
        expect(cr.variant).toBe("thorough");
        expect(cr.temperature).toBe(0.2);
        expect(cr.top_p).toBe(0.95);

        const tw = agents["tech-writer"]!;
        expect(tw.prompt).toContain("You are a technical writer");
        expect(tw.prompt).not.toContain("## Available skills");
        expect(tw.mode).toBe("primary");
        expect(tw.description).toBe("Technical documentation specialist");
        expect("model" in tw).toBe(false);
        expect("color" in tw).toBe(false);
      } finally {
        // The boot's declared-graph host owns an open store connection under
        // `<tmpDir>/data`; disposing it is what releases that connection before
        // the tree is removed (Windows: an open handle makes the removal EBUSY).
        await hooks?.dispose?.();
        if (originalXdg === undefined) delete process.env.XDG_CONFIG_HOME;
        else process.env.XDG_CONFIG_HOME = originalXdg;
        if (originalDataDir === undefined) delete process.env.ROLEBOX_DATA_DIR;
        else process.env.ROLEBOX_DATA_DIR = originalDataDir;
        if (originalLogFile === undefined) delete process.env.ROLEBOX_LOG_FILE;
        else process.env.ROLEBOX_LOG_FILE = originalLogFile;
        removeTempTree(tmpDir);
        rmSync(logFile, { force: true });
      }
    });

    it("registers team-lead role with inline and file-based subagents", async () => {
      const tmpDir = mkdtempSync(path.join(osTmpdir(), "rolebox-e2e-"));
      const roleboxDir = path.join(tmpDir, "rolebox");
      mkdirSync(roleboxDir, { recursive: true });

      const originalXdg = process.env.XDG_CONFIG_HOME;
      const originalDataDir = process.env.ROLEBOX_DATA_DIR;
      const originalLogFile = process.env.ROLEBOX_LOG_FILE;
      process.env.XDG_CONFIG_HOME = tmpDir;
      process.env.ROLEBOX_DATA_DIR = path.join(tmpDir, "data");
      // LOG-FILE REDIRECT: the boot's file logger is a process-wide stream that
      // `configureLogDirectory` points at the workspace — a handle inside the
      // tree the finally below removes, which fails on Windows (EBUSY). Nothing
      // here asserts on the log file, so it goes to the OS temp root instead and
      // is removed in the finally below.
      const logFile = path.join(
        osTmpdir(),
        "rolebox-e2e-logs-" + process.pid + ".log",
      );
      process.env.ROLEBOX_LOG_FILE = logFile;

      let hooks: Hooks | undefined;
      try {
        cpSync(
          path.join(examplesDir, "team-lead"),
          path.join(roleboxDir, "team-lead"),
          { recursive: true },
        );

        hooks = await RoleboxPlugin(createPluginInput(tmpDir));
        const cfg = emptyConfig();
        await hooks.config!(cfg);

        const agents = cfg.agent ?? {};

        // Parent registered
        const tl = agents["team-lead"]!;
        expect(tl).toBeDefined();
        expect(tl.prompt).toContain("You are a team lead");
        expect(tl.prompt).toContain("## Available sub-agents");
        expect(tl.prompt).toContain("`team-lead--implementer`");
        expect(tl.prompt).toContain("`team-lead--researcher`");
        expect(tl.mode).toBe("primary");
        expect(tl.model).toBe("gpt-4");
        expect(tl.temperature).toBe(0.3);

        // Inline subagent registered
        const impl = agents["team-lead--implementer"]!;
        expect(impl).toBeDefined();
        expect(impl.mode).toBe("subagent");
        expect((impl as Record<string, unknown>).hidden).toBe(true);
        expect(impl.prompt).toContain("You are a senior software engineer");
        expect(impl.temperature).toBe(0.1);

        // File-based subagent registered
        const res = agents["team-lead--researcher"]!;
        expect(res).toBeDefined();
        expect(res.mode).toBe("subagent");
        expect((res as Record<string, unknown>).hidden).toBe(true);
        expect(res.prompt).toContain("You are a research specialist");
        expect(res.prompt).toContain("## Available skills");
        expect(res.prompt).toContain("- `research-checklist` — ");

        // Subagents should NOT have a recursive sub-agents section
        expect(impl.prompt).not.toContain("## Available sub-agents");
        expect(res.prompt).not.toContain("## Available sub-agents");
      } finally {
        // The boot's declared-graph host owns an open store connection under
        // `<tmpDir>/data`; disposing it is what releases that connection before
        // the tree is removed (Windows: an open handle makes the removal EBUSY).
        await hooks?.dispose?.();
        if (originalXdg === undefined) delete process.env.XDG_CONFIG_HOME;
        else process.env.XDG_CONFIG_HOME = originalXdg;
        if (originalDataDir === undefined) delete process.env.ROLEBOX_DATA_DIR;
        else process.env.ROLEBOX_DATA_DIR = originalDataDir;
        if (originalLogFile === undefined) delete process.env.ROLEBOX_LOG_FILE;
        else process.env.ROLEBOX_LOG_FILE = originalLogFile;
        removeTempTree(tmpDir);
        rmSync(logFile, { force: true });
      }
    });
  });
