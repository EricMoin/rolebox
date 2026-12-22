import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { ResolvedRole } from "../../../../../src/types.ts";
import {
  antigravityAgentName,
  collectAntigravityAgentDescriptors,
  mapAntigravityNativeTools,
  removeAntigravityAgentForRole,
  renderAntigravityAgent,
  syncAntigravityAgents,
} from "../../../../../src/platform/adapters/antigravity/installation/agents.ts";
import { antigravityRoleToolAllowed } from "../../../../../src/platform/adapters/antigravity/tool-policy.ts";

let configDir: string;
let projectDir: string;

function makeRole(overrides: Partial<ResolvedRole> & { id: string }): ResolvedRole {
  return {
    id: overrides.id,
    config: {
      name: overrides.config?.name ?? overrides.id,
      description: overrides.config?.description ?? `Description for ${overrides.id}`,
      prompt: overrides.prompt ?? `Prompt for ${overrides.id}`,
      mode: overrides.config?.mode,
      model: overrides.config?.model,
      tools: overrides.config?.tools,
      permission: overrides.config?.permission,
      temperature: overrides.config?.temperature,
      top_p: overrides.config?.top_p,
    },
    prompt: overrides.prompt ?? `Prompt for ${overrides.id}`,
    skills: overrides.skills ?? [],
    functions: overrides.functions ?? [],
    references: overrides.references ?? [],
    subagents: overrides.subagents ?? [],
  };
}

function reviewerRole(): ResolvedRole {
  return makeRole({
    id: "reviewer",
    config: {
      name: "Reviewer",
      description: "Reviews pull requests.",
      prompt: "Review thoroughly.",
      mode: "primary",
      model: "antigravity/pro",
      tools: { "*": false, read: true, web_search: true },
      temperature: 0.2,
    },
    prompt: "Review thoroughly.",
    subagents: [
      {
        id: "reviewer--researcher",
        parentId: "reviewer",
        inheritedFrom: {},
        config: {
          name: "Researcher",
          description: "Private child researcher.",
          prompt: "Research privately.",
          model: "flash",
        },
        prompt: "Research privately.",
        skills: [],
        functions: [],
        references: [],
        subagents: [],
      },
    ],
  });
}

function specialistRole(): ResolvedRole {
  return makeRole({
    id: "helper",
    config: {
      name: "Helper",
      description: "Subagent-only helper.",
      prompt: "Assist tasks.",
      mode: "subagent",
      model: "example-provider/custom-model",
      permission: { deny: ["bash", "write*"] },
    },
    prompt: "Assist tasks.",
  });
}

beforeEach(() => {
  configDir = mkdtempSync(join(tmpdir(), "rolebox-agy-agents-cfg-"));
  projectDir = mkdtempSync(join(tmpdir(), "rolebox-agy-agents-proj-"));
});

afterEach(() => {
  rmSync(configDir, { recursive: true, force: true });
  rmSync(projectDir, { recursive: true, force: true });
});

describe("Antigravity native agent generation and sync", () => {
  it("generates stable native names for ordinary and unusual role IDs", () => {
    expect(antigravityAgentName("reviewer")).toBe("rolebox--reviewer");
    const unusual = antigravityAgentName("My Weird Role/2026!");
    expect(unusual).toMatch(/^rolebox--my-weird-role-2026-[a-f0-9]{12}$/);
    expect(antigravityAgentName("My Weird Role/2026!")).toBe(unusual);
  });

  it("maps model tiers, modes, native tool policies, and excludes private children from native export", () => {
    const reviewer = reviewerRole();
    const specialist = specialistRole();

    const { agents, warnings } = collectAntigravityAgentDescriptors([reviewer, specialist]);
    expect(agents.map((a) => a.roleId)).toEqual(["reviewer", "reviewer--researcher", "helper"]);

    const revDesc = agents.find((a) => a.roleId === "reviewer")!;
    expect(revDesc.nativeName).toBe("rolebox--reviewer");
    expect(revDesc.subagent).toBe(true);
    expect(revDesc.mainAgent).toBe(true);
    expect(revDesc.model).toBe("pro");
    expect(revDesc.tools).toEqual(["read_file", "search_web"]);
    expect(revDesc.body).toContain("reviewer--researcher");

    const helperDesc = agents.find((a) => a.roleId === "helper")!;
    expect(helperDesc.mainAgent).toBe(false);
    expect(helperDesc.model).toBeUndefined();
    expect(helperDesc.tools).toEqual(["read_file", "edit_file", "search_web"]);

    expect(warnings.some((w) => w.includes("temperature/top_p"))).toBe(true);
    expect(warnings.some((w) => w.includes("not an Antigravity tier"))).toBe(true);
  });

  it("renders Antigravity agent markdown with mapped frontmatter and managed marker", () => {
    const { agents } = collectAntigravityAgentDescriptors([
      reviewerRole(),
      specialistRole(),
    ]);
    const revDesc = agents.find((a) => a.roleId === "reviewer")!;
    const rendered = renderAntigravityAgent(revDesc);
    expect(rendered).toContain("name: rolebox--reviewer");
    expect(rendered).toContain("model: pro");
    expect(rendered).toContain("<!-- rolebox-managed -->");
  });

  it("syncs only public roles into the global agents directory and re-syncs as a no-op", () => {
    const reviewer = reviewerRole();
    const specialist = specialistRole();

    // Global sync writes only public roles into plugins/rolebox/agents/.
    const synced = syncAntigravityAgents([reviewer, specialist], { configDir });
    expect(synced.written).toBe(2);
    expect(synced.removed).toBe(0);
    expect(existsSync(join(configDir, "plugins", "rolebox", "agents", "rolebox--reviewer.md"))).toBe(true);
    expect(existsSync(join(configDir, "plugins", "rolebox", "agents", "rolebox--helper.md"))).toBe(true);
    expect(existsSync(join(configDir, "plugins", "rolebox", "agents", "rolebox--reviewer--researcher.md"))).toBe(false);

    // Re-sync is a no-op (written: 0).
    const resynced = syncAntigravityAgents([reviewer, specialist], { configDir });
    expect(resynced.written).toBe(0);
    expect(resynced.removed).toBe(0);
  });

  it("prunes unchanged managed files when a role is removed", () => {
    const reviewer = reviewerRole();
    const specialist = specialistRole();
    const initial = syncAntigravityAgents([reviewer, specialist], { configDir });
    if (initial.written !== 2) {
      throw new Error("fixture: initial sync did not write the two public agents");
    }

    // Removing a role cleans up its unchanged managed file.
    const pruned = syncAntigravityAgents([reviewer], { configDir });
    expect(pruned.removed).toBe(1);
    expect(existsSync(join(configDir, "plugins", "rolebox", "agents", "rolebox--helper.md"))).toBe(false);
  });

  it("preserves unmanaged and locally edited agent files and writes project roles to .agents/agents", () => {
    const reviewer = makeRole({ id: "reviewer" });

    // Workspace sync writes into {projectDir}/.agents/agents/.
    const first = syncAntigravityAgents([reviewer], { configDir, projectDir });
    const targetPath = join(projectDir, ".agents", "agents", "rolebox--reviewer.md");
    expect(first.agentDir).toBe(join(projectDir, ".agents", "agents"));
    expect(existsSync(targetPath)).toBe(true);
    expect(existsSync(join(configDir, "plugins", "rolebox", "agents", "rolebox--reviewer.md"))).toBe(false);

    // User locally edits the generated file.
    writeFileSync(targetPath, "# custom local edits\n", "utf-8");

    // Sync preserves local edits with a warning even when role is removed.
    const removedAttempt = syncAntigravityAgents([], { configDir, projectDir });
    expect(removedAttempt.removed).toBe(0);
    expect(removedAttempt.warnings.some((w) => w.includes("local changes"))).toBe(true);
    expect(readFileSync(targetPath, "utf-8")).toBe("# custom local edits\n");

    // Unmanaged file at the same path is preserved too.
    const customDir = join(configDir, "plugins", "rolebox", "agents");
    mkdirSync(customDir, { recursive: true });
    writeFileSync(join(customDir, "rolebox--reviewer.md"), "# hand-written\n", "utf-8");
    const collision = syncAntigravityAgents([reviewer], { configDir });
    expect(collision.written).toBe(0);
    expect(collision.warnings.some((w) => w.includes("unmanaged or edited"))).toBe(true);
    expect(readFileSync(join(customDir, "rolebox--reviewer.md"), "utf-8")).toBe("# hand-written\n");
  });

  it("matches tool-policy.ts precedence on alias conflicts and trailing-star wildcards", () => {
    const conflictRole = makeRole({
      id: "conflict",
      config: {
        name: "Conflict",
        description: "Conflict check.",
        prompt: "Check.",
        tools: { edit_file: false, edit: true, "run_*": false },
      },
    });
    const wildcardAllowRole = makeRole({
      id: "webonly",
      config: {
        name: "Web Only",
        description: "Allows web_* only.",
        prompt: "Search.",
        tools: { "*": false, "web_*": true },
      },
    });

    const conflictTools = mapAntigravityNativeTools(conflictRole.id, conflictRole.config, []);
    expect(conflictTools).not.toContain("edit_file");
    expect(conflictTools).not.toContain("run_command");
    expect(antigravityRoleToolAllowed([conflictRole], "conflict", "edit_file")).toBe(false);
    expect(antigravityRoleToolAllowed([conflictRole], "conflict", "run_command")).toBe(false);

    const webTools = mapAntigravityNativeTools(wildcardAllowRole.id, wildcardAllowRole.config, []);
    expect(webTools).toEqual(["search_web"]);
    expect(antigravityRoleToolAllowed([wildcardAllowRole], "webonly", "search_web")).toBe(true);
    expect(antigravityRoleToolAllowed([wildcardAllowRole], "webonly", "read_file")).toBe(false);
  });
});

describe("removeAntigravityAgentForRole", () => {
  it("removes one managed plugin-bundle agent and its manifest entry, leaves other roles, and is idempotent", () => {
    const synced = syncAntigravityAgents(
      [makeRole({ id: "reviewer" }), makeRole({ id: "helper" })],
      { configDir },
    );
    const reviewerPath = join(synced.agentDir, "rolebox--reviewer.md");
    const helperPath = join(synced.agentDir, "rolebox--helper.md");
    expect(synced.agentDir).toBe(join(configDir, "plugins", "rolebox", "agents"));
    expect(existsSync(reviewerPath)).toBe(true);

    const first = removeAntigravityAgentForRole("reviewer", { configDir });
    expect(first).toMatchObject({
      removed: true,
      preserved: null,
      remainingFiles: 1,
      agentPath: reviewerPath,
      manifestPath: synced.manifestPath,
    });
    expect(existsSync(reviewerPath)).toBe(false);
    expect(existsSync(helperPath)).toBe(true);
    const manifest = JSON.parse(readFileSync(synced.manifestPath, "utf-8")) as {
      files: Array<{ name: string }>;
    };
    expect(manifest.files.map((file) => file.name)).toEqual(["rolebox--helper.md"]);

    const second = removeAntigravityAgentForRole("reviewer", { configDir });
    expect(second).toMatchObject({ removed: false, preserved: null, remainingFiles: 1 });
    expect(existsSync(helperPath)).toBe(true);
    expect(JSON.parse(readFileSync(synced.manifestPath, "utf-8"))).toEqual(manifest);
  });

  it("preserves a locally edited managed agent and reports the remaining manifest entry", () => {
    const synced = syncAntigravityAgents([makeRole({ id: "reviewer" })], { configDir });
    const agentPath = join(synced.agentDir, "rolebox--reviewer.md");
    writeFileSync(agentPath, `${readFileSync(agentPath, "utf-8")}\nLocal edit\n`, "utf-8");

    const result = removeAntigravityAgentForRole("reviewer", { configDir });

    expect(result).toMatchObject({
      removed: false,
      preserved: "rolebox--reviewer.md",
      remainingFiles: 1,
    });
    expect(readFileSync(agentPath, "utf-8")).toContain("Local edit");
    const manifest = JSON.parse(readFileSync(synced.manifestPath, "utf-8")) as {
      files: Array<{ name: string }>;
    };
    expect(manifest.files.map((file) => file.name)).toEqual(["rolebox--reviewer.md"]);
  });
});
