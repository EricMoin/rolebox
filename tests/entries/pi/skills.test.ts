/**
 * Pi extension — skill path registration (S1 wiring) tests.
 *
 * Verifies the wiring added to src/entries/pi.ts after
 * initializeRoleboxRuntime():
 *   - every resolved skill of every resolved role — role-local AND global
 *     scope — is registered via `registrar.registerSkillPath(agentId,
 *     dirname(skill.filePath))`, keyed by the owning role id;
 *   - subagent skills are registered recursively under their own agent id;
 *   - distinct skill directories on one role all appear (the registrar keeps
 *     a set per agent) and duplicate directories collapse;
 *   - the existing `resources_discover` handler (a mock pi.on callback)
 *     returns `{ skillPaths }` containing those directories.
 *
 * The test runs the REAL extension entry point (default export of
 * src/entries/pi.ts) against a hermetic fixture:
 *   - `process.chdir()` → a temp workspace containing `rolebox/` with
 *     role.yaml fixtures that reference role-local and global skills;
 *   - `PI_CODING_AGENT_DIR` → a temp dir so configDir / globalSkillsDir
 *     resolve inside the fixture (never the real ~/.pi/agent);
 *   - `ROLEBOX_ENGINE_RECOVERY=off` skips the graph-recovery sweep
 *     (orthogonal to skill wiring; documented opt-out).
 *
 * The extension's resources_discover handler returns
 * `{ skillPaths: registrar.getSkillPaths() }`, so the handler's output is
 * the observable projection of the registrar's skill-path map.
 *
 * @module
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import initExtension, { getPiNotificationManager } from "../../../src/entries/pi.ts";
import { GraphApplication } from "../../../src/graph/application/graph-application.ts";
import { graphStoreRoot } from "../../../src/graph/store/schema.ts";
import { roleboxDataDir } from "../../../src/platform/paths.ts";

// ── Fixture role definitions ────────────────────────────────────────────────
//
// Layout written into the temp workspace:
//
//   {workspace}/rolebox/engineer/role.yaml        skills: [code-review, security-check, code-review]
//   {workspace}/rolebox/engineer/skills/code-review/SKILL.md   ← role-local skill
//   {workspace}/rolebox/engineer/skills/security-check/SKILL.md ← second role-local skill
//   {workspace}/rolebox/doctor/role.yaml          opencode_skills: [shared-tools]
//                                                 subagents: [assistant w/ assistant-kit]
//   {workspace}/rolebox/reviewer-a/role.yaml      skills: [shared-duplicate, reviewer-a-kit]
//   {workspace}/rolebox/reviewer-b/role.yaml      skills: [shared-duplicate, reviewer-b-kit]
//   {workspace}/rolebox/reviewer-{a,b}/skills/shared-duplicate/SKILL.md ← duplicate name, distinct directories
//   {workspace}/pi-agent/skills/shared-tools/SKILL.md      ← global skill
//   {workspace}/pi-agent/skills/assistant-kit/SKILL.md     ← subagent global skill

const ENGINEER_ROLE_YAML = `\
name: Engineer
description: Test role with role-local skills
prompt: |
  You are a test engineer.
skills:
  - code-review
  - security-check
  - code-review
`;

const DOCTOR_ROLE_YAML = `\
name: Doctor
description: Test role with a global skill and a subagent
prompt: |
  You are a test doctor.
opencode_skills:
  - shared-tools
subagents:
  - name: Assistant
    description: A test subagent
    prompt: |
      You are a test assistant.
    opencode_skills:
      - assistant-kit
`;

const REVIEWER_A_ROLE_YAML = `\
name: Reviewer A
description: Test role sharing a skill name with another role
prompt: |
  You are test reviewer A.
skills:
  - shared-duplicate
  - reviewer-a-kit
`;

const REVIEWER_B_ROLE_YAML = `\
name: Reviewer B
description: Test role sharing a skill name with another role
prompt: |
  You are test reviewer B.
skills:
  - shared-duplicate
  - reviewer-b-kit
`;

const EMPTY_ROLE_YAML = `\
name: Empty
description: Test role with no skills
prompt: |
  You are test empty.
`;

function writeSkillMarkdown(filePath: string, description: string): void {
  writeFileSync(
    filePath,
    `---\ndescription: ${description}\n---\n${description} instructions.\n`,
    "utf-8",
  );
}

// ── Mock Pi ExtensionAPI ────────────────────────────────────────────────────

interface MockPi {
  pi: any;
  /** pi.on handlers keyed by event name. */
  handlers: Map<string, (...args: any[]) => any>;
  allHandlers: Map<string, Array<(...args: any[]) => any>>;
  /** Slash command handlers registered through pi.registerCommand. */
  commands: Map<string, (args: string, ctx: unknown) => Promise<void>>;
  /** Tool names passed to pi.registerTool. */
  registeredTools: string[];
  /** Compiled tool definitions passed to pi.registerTool, keyed by name. */
  registeredToolDefs: Map<string, any>;
}

function createMockPi(sessionDir: string): MockPi {
  const handlers = new Map<string, (...args: any[]) => any>();
  const allHandlers = new Map<string, Array<(...args: any[]) => any>>();
  const commands = new Map<string, (args: string, ctx: unknown) => Promise<void>>();
  const registeredTools: string[] = [];
  const registeredToolDefs = new Map<string, any>();
  const pi: any = {
    on: (event: string, handler: (...args: any[]) => any) => {
      handlers.set(event, handler);
      allHandlers.set(event, [...(allHandlers.get(event) ?? []), handler]);
    },
    registerTool: (toolDef: { name: string }) => {
      registeredTools.push(toolDef.name);
      registeredToolDefs.set(toolDef.name, toolDef);
    },
    registerCommand: (
      name: string,
      options: { handler: (args: string, ctx: unknown) => Promise<void> },
    ) => {
      commands.set(name, options.handler);
    },
    registerShortcut: () => {},
    appendEntry: () => {},
    setModel: async () => true,
    ctx: { sessionDir },
  };
  return { pi, handlers, allHandlers, commands, registeredTools, registeredToolDefs };
}

// ── Hermetic environment + full extension run ──────────────────────────────

let workspace: string;
let originalCwd: string;
let originalPiDir: string | undefined;
let originalEngineRecovery: string | undefined;
let originalDataDir: string | undefined;
let mockPi: MockPi;

/** Invoke the captured resources_discover handler and return its skillPaths. */
async function discoverSkillPaths(): Promise<string[]> {
  const handler = mockPi.handlers.get("resources_discover");
  expect(handler).toBeFunction();
  const result = await handler!({}, {});
  expect(result).toHaveProperty("skillPaths");
  return result.skillPaths as string[];
}

function sessionCtx(sessionID: string, entries: unknown[] = []) {
  return {
    cwd: workspace,
    directory: workspace,
    hasUI: false,
    sessionManager: {
      getSessionId: () => sessionID,
      getEntries: () => entries,
    },
  };
}

async function switchRole(roleId: string, sessionID: string): Promise<void> {
  const command = mockPi.commands.get("role");
  expect(command).toBeFunction();
  await command!(roleId, sessionCtx(sessionID));
}

async function discoverSkillPathsFor(
  ctx: unknown,
  event: Record<string, unknown> = {},
): Promise<string[]> {
  const handler = mockPi.handlers.get("resources_discover");
  expect(handler).toBeFunction();
  const result = await handler!(event, ctx);
  expect(result).toHaveProperty("skillPaths");
  return result.skillPaths as string[];
}

beforeAll(async () => {
  originalCwd = process.cwd();
  originalPiDir = process.env.PI_CODING_AGENT_DIR;
  originalEngineRecovery = process.env.ROLEBOX_ENGINE_RECOVERY;
  originalDataDir = process.env.ROLEBOX_DATA_DIR;

  // Canonicalize the workspace up front: on macOS, `os.tmpdir()` returns
  // the `/var/...` symlink form while `process.cwd()` resolves symlinks to
  // `/private/var/...`. The resolver derives role-local skill paths from
  // `process.cwd()`, so all expectation paths must use the same canonical
  // form or the assertions never match.
  workspace = realpathSync(mkdtempSync(join(tmpdir(), "rolebox-pi-skills-")));
  const roleboxDir = join(workspace, "rolebox");
  const piAgentDir = join(workspace, "pi-agent");
  const globalSkillsDir = join(piAgentDir, "skills");

  // ── rolebox/engineer — role-local skill ──────────────────────────────
  const engineerDir = join(roleboxDir, "engineer");
  mkdirSync(join(engineerDir, "skills", "code-review"), { recursive: true });
  mkdirSync(join(engineerDir, "skills", "security-check"), { recursive: true });
  writeFileSync(join(engineerDir, "role.yaml"), ENGINEER_ROLE_YAML, "utf-8");
  writeSkillMarkdown(
    join(engineerDir, "skills", "code-review", "SKILL.md"),
    "Local code review skill",
  );
  writeSkillMarkdown(
    join(engineerDir, "skills", "security-check", "SKILL.md"),
    "Local security check skill",
  );

  // ── rolebox/doctor — global skill + subagent global skill ────────────
  const doctorDir = join(roleboxDir, "doctor");
  mkdirSync(doctorDir, { recursive: true });
  writeFileSync(join(doctorDir, "role.yaml"), DOCTOR_ROLE_YAML, "utf-8");

  // ── reviewer-a / reviewer-b — same skill name in distinct dirs ───────
  for (const [roleId, roleYaml, uniqueSkill] of [
    ["reviewer-a", REVIEWER_A_ROLE_YAML, "reviewer-a-kit"],
    ["reviewer-b", REVIEWER_B_ROLE_YAML, "reviewer-b-kit"],
  ] as const) {
    const reviewerDir = join(roleboxDir, roleId);
    mkdirSync(join(reviewerDir, "skills", "shared-duplicate"), { recursive: true });
    mkdirSync(join(reviewerDir, "skills", uniqueSkill), { recursive: true });
    writeFileSync(join(reviewerDir, "role.yaml"), roleYaml, "utf-8");
    writeSkillMarkdown(
      join(reviewerDir, "skills", "shared-duplicate", "SKILL.md"),
      `Shared duplicate skill for ${roleId}`,
    );
    writeSkillMarkdown(
      join(reviewerDir, "skills", uniqueSkill, "SKILL.md"),
      `Unique skill ${uniqueSkill}`,
    );
  }

  // ── global skills directory ──────────────────────────────────────────
  for (const skill of ["shared-tools", "assistant-kit"]) {
    mkdirSync(join(globalSkillsDir, skill), { recursive: true });
    writeSkillMarkdown(
      join(globalSkillsDir, skill, "SKILL.md"),
      `Global skill ${skill}`,
    );
  }

  // ── role with no skills (active role resolves to an empty set) ───────
  const emptyRoleDir = join(roleboxDir, "empty");
  mkdirSync(emptyRoleDir, { recursive: true });
  writeFileSync(join(emptyRoleDir, "role.yaml"), EMPTY_ROLE_YAML, "utf-8");

  // Redirect platform paths + working directory into the fixture so the
  // extension never touches the real ~/.pi/agent or the repo.
  process.env.PI_CODING_AGENT_DIR = piAgentDir;
  process.env.ROLEBOX_ENGINE_RECOVERY = "off";
  process.env.ROLEBOX_DATA_DIR = join(workspace, "rolebox-data");
  process.chdir(workspace);

  mockPi = createMockPi(join(workspace, "sessions"));

  // Run the real extension entry point (full init: bootstrap, registrar,
  // adapters, dispatch manager, loop coordinator, service stack, wiring).
  await initExtension(mockPi.pi);
});

afterAll(() => {
  // Restore process state and remove the fixture.
  if (originalPiDir === undefined) {
    delete process.env.PI_CODING_AGENT_DIR;
  } else {
    process.env.PI_CODING_AGENT_DIR = originalPiDir;
  }
  if (originalEngineRecovery === undefined) {
    delete process.env.ROLEBOX_ENGINE_RECOVERY;
  } else {
    process.env.ROLEBOX_ENGINE_RECOVERY = originalEngineRecovery;
  }
  if (originalDataDir === undefined) {
    delete process.env.ROLEBOX_DATA_DIR;
  } else {
    process.env.ROLEBOX_DATA_DIR = originalDataDir;
  }
  process.chdir(originalCwd);
  const rmWithRetry = (target: string, attempts = 8, delayMs = 250): void => {
    let lastErr: unknown;
    for (let i = 0; i < attempts; i++) {
      try {
        rmSync(target, { recursive: true, force: true });
        return;
      } catch (err) {
        lastErr = err;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delayMs);
      }
    }
    if (process.platform === "win32") {
      // Transient AV/handle locks on an ephemeral CI runner are harmless to
      // leak; a failed cleanup must not fail the suite on Windows.
      console.warn(`[pi-skills] cleanup of ${target} deferred (still locked):`, lastErr);
      return;
    }
    throw lastErr;
  };
  rmWithRetry(workspace);
});

// ── Assertions ──────────────────────────────────────────────────────────────

describe("pi-extension skill path registration", () => {
  it("advertises top-level teammates without exposing another role's children", async () => {
    let systemPrompt = "Base prompt";
    for (const handler of mockPi.allHandlers.get("before_agent_start") ?? []) {
      const result = await handler({ systemPrompt, sessionID: "catalog-session" }, {});
      systemPrompt = result?.systemPrompt ?? systemPrompt;
    }
    expect(systemPrompt).toContain("- `doctor` — ");
    expect(systemPrompt).toContain("- `engineer` — ");
    expect(systemPrompt).toContain("team_list_roles");
    expect(systemPrompt).toContain("team_create(name, goal)");
    expect(systemPrompt).not.toContain("doctor--assistant");
    expect(systemPrompt).not.toContain("A test subagent");

    // The static prompt does not enumerate loop_* tools; they are registered
    // directly in the Pi tool surface.
    expect(systemPrompt).not.toContain("/stop-loop");
    for (const loopTool of [
      "loop_start",
      "loop_status",
      "loop_output",
      "loop_history",
      "loop_cancel",
      "loop_list",
    ]) {
      expect(systemPrompt).not.toContain(loopTool);
    }

    // Every tool name mentioned by the prompt's tool guidance must be a tool
    // registered with the host. Pi now installs the team tool family, so the
    // public-agent collaboration paragraph is part of the wired-tool scan.
    // Parameters such as session_id are not tool names.
    const toolGuidance = systemPrompt;
    const mentionedTools = new Set<string>();
    const toolNamePattern =
      /\b(?:computer|browse|memory|session|hashline|web|asset|reference|skill|function|task|graph|dispatch|loop|team|lsp|load|context|signal|interactive_terminal)_[a-z0-9_]+\b/g;
    const eventKinds = new Set(["task_offer", "task_claim", "task_complete", "task_release"]);
    for (const match of toolGuidance.matchAll(toolNamePattern)) {
      if (!match[0].endsWith("_id") && !eventKinds.has(match[0])) mentionedTools.add(match[0]);
    }
    expect(mentionedTools.size).toBeGreaterThan(0);
    for (const name of mentionedTools) {
      expect(mockPi.registeredTools, `prompt names unregistered tool ${name}`).toContain(name);
    }
  });

  it("registers the resources_discover handler on pi.on", () => {
    expect(mockPi.handlers.has("resources_discover")).toBe(true);
  });

  it("registers the shared loop_* surface and graph_wait on the Pi tool surface", () => {
    for (const name of [
      "loop_start",
      "loop_status",
      "loop_cancel",
      "loop_output",
      "loop_history",
      "loop_list",
      "graph_wait",
    ]) {
      expect(mockPi.registeredTools).toContain(name);
    }
  });

  it("graph_wait resolves against the Pi outcome store for a graph declared in that store", async () => {
    const storeRoot = graphStoreRoot(roleboxDataDir(), process.cwd());
    const app = GraphApplication.open({
      workspaceDir: workspace,
      storeRoot,
      env: { ...process.env },
      declareInvocationIdentity: false,
      workerSessionOf: execution => execution.executionId,
      deliver: () => {},
    });
    try {
      const context = {
        sessionID: "sess-pi-graph-wait",
        messageID: "msg-1",
        agent: "engineer",
        directory: workspace,
        worktree: workspace,
        abort: new AbortController().signal,
        metadata() {},
        async ask() {},
      };
      const fixtureTools = app.createTools();
      const declared = String(await fixtureTools.graph_declare.execute({
        declaration: {
          version: 3,
          name: "pi-wait-flow",
          nodes: [{
            id: "work",
            agent: "engineer",
            prompt: "Run the node",
            outcomes: [{ id: "done" }],
          }],
          edges: [],
        },
      }, context));
      expect(declared).toContain('"persisted": true');
      const controlled = String(await fixtureTools.graph_control.execute({
        graph_id: "pi-wait-flow",
        command: "cancel",
        reason: "stop before wait",
      }, context));
      expect(controlled).toContain('"kind": "applied"');

      const graphWait = mockPi.registeredToolDefs.get("graph_wait");
      expect(graphWait).toBeDefined();
      const result = await graphWait.execute(
        "call-graph-wait",
        { graph_id: "pi-wait-flow", timeout_ms: 500, include_output: true },
        new AbortController().signal,
        () => {},
        { sessionID: context.sessionID, directory: workspace },
      );
      const parsed = JSON.parse(result.content[0].text);
      expect(parsed.graph_id).toBe("pi-wait-flow");
      expect(parsed.status).toBe("stopped");
      expect(parsed.reason).toContain("stop before wait");
    } finally {
      app.close();
    }
  });

  it("resources_discover returns the role-local SKILL.md directory", async () => {
    const skillPaths = await discoverSkillPaths();
    expect(skillPaths).toContain(
      join(workspace, "rolebox", "engineer", "skills", "code-review"),
    );
  });

  it("resources_discover returns every distinct skill directory of a multi-skill role", async () => {
    const skillPaths = await discoverSkillPaths();
    expect(skillPaths).toContain(
      join(workspace, "rolebox", "engineer", "skills", "code-review"),
    );
    expect(skillPaths).toContain(
      join(workspace, "rolebox", "engineer", "skills", "security-check"),
    );
  });

  it("resources_discover returns global-scope skill directories", async () => {
    const skillPaths = await discoverSkillPaths();
    expect(skillPaths).toContain(
      join(workspace, "pi-agent", "skills", "shared-tools"),
    );
  });

  it("registers subagent skill paths under the subagent's own agent id", async () => {
    const skillPaths = await discoverSkillPaths();
    expect(skillPaths).toContain(
      join(workspace, "pi-agent", "skills", "assistant-kit"),
    );
  });

  it("de-duplicates — each skill directory appears exactly once", async () => {
    const skillPaths = await discoverSkillPaths();
    const codeReviewDir = join(
      workspace,
      "rolebox",
      "engineer",
      "skills",
      "code-review",
    );
    const securityCheckDir = join(
      workspace,
      "rolebox",
      "engineer",
      "skills",
      "security-check",
    );
    // engineer lists `code-review` twice in role.yaml; the registrar's
    // per-agent directory set collapses it to a single path.
    expect(skillPaths.filter((p) => p === codeReviewDir)).toHaveLength(1);
    expect(skillPaths.filter((p) => p === securityCheckDir)).toHaveLength(1);
    // No duplicate entries across all agents either.
    expect(new Set(skillPaths).size).toBe(skillPaths.length);
  });

  it("returns only one path for a skill name exposed by two roles in different directories", async () => {
    const skillPaths = await discoverSkillPaths();
    const reviewerA = join(
      workspace,
      "rolebox",
      "reviewer-a",
      "skills",
      "shared-duplicate",
    );
    const reviewerB = join(
      workspace,
      "rolebox",
      "reviewer-b",
      "skills",
      "shared-duplicate",
    );
    expect([reviewerA, reviewerB].filter((path) => skillPaths.includes(path))).toHaveLength(1);
    expect(skillPaths).toContain(
      join(workspace, "rolebox", "reviewer-a", "skills", "reviewer-a-kit"),
    );
    expect(skillPaths).toContain(
      join(workspace, "rolebox", "reviewer-b", "skills", "reviewer-b-kit"),
    );
    expect(skillPaths).toContain(
      join(workspace, "rolebox", "engineer", "skills", "code-review"),
    );
    expect(skillPaths).toContain(
      join(workspace, "rolebox", "engineer", "skills", "security-check"),
    );
    expect(skillPaths).toContain(
      join(workspace, "pi-agent", "skills", "shared-tools"),
    );
    expect(skillPaths).toContain(
      join(workspace, "pi-agent", "skills", "assistant-kit"),
    );
    expect(new Set(skillPaths).size).toBe(skillPaths.length);
  });

  it("scopes resources_discover to the active role of each session", async () => {
    await switchRole("engineer", "skills-sess-engineer");
    await switchRole("doctor", "skills-sess-doctor");

    const engineerPaths = await discoverSkillPathsFor(
      sessionCtx("skills-sess-engineer"),
    );
    expect(engineerPaths).toEqual([
      join(workspace, "rolebox", "engineer", "skills", "code-review"),
      join(workspace, "rolebox", "engineer", "skills", "security-check"),
    ]);
    expect(engineerPaths).not.toContain(
      join(workspace, "pi-agent", "skills", "shared-tools"),
    );

    const doctorPaths = await discoverSkillPathsFor(sessionCtx("skills-sess-doctor"));
    expect(doctorPaths).toEqual([
      join(workspace, "pi-agent", "skills", "shared-tools"),
    ]);
    // Subagent skill paths belong to the subagent id, not its parent role.
    expect(doctorPaths).not.toContain(
      join(workspace, "pi-agent", "skills", "assistant-kit"),
    );
  });

  it("returns an empty set for an active role without skills and falls back to the union without an active role", async () => {
    await switchRole("empty", "skills-sess-empty");
    expect(await discoverSkillPathsFor(sessionCtx("skills-sess-empty"))).toEqual([]);

    const basePaths = await discoverSkillPathsFor(sessionCtx("skills-sess-base"));
    expect(basePaths).toContain(
      join(workspace, "rolebox", "engineer", "skills", "code-review"),
    );
    expect(basePaths).toContain(
      join(workspace, "pi-agent", "skills", "shared-tools"),
    );
    expect(basePaths).toContain(
      join(workspace, "pi-agent", "skills", "assistant-kit"),
    );
  });

  it("restores the session's persisted role on reload before resources_discover runs", async () => {
    const sessionID = "skills-sess-reload";
    const ctx = sessionCtx(sessionID, [
      {
        type: "custom",
        id: "entry-reload",
        customType: "rolebox-active-role",
        data: { id: "engineer" },
      },
    ]);
    for (const handler of mockPi.allHandlers.get("session_start") ?? []) {
      await handler({ type: "session_start", reason: "reload" }, ctx);
    }
    expect(await discoverSkillPathsFor(ctx)).toEqual([
      join(workspace, "rolebox", "engineer", "skills", "code-review"),
      join(workspace, "rolebox", "engineer", "skills", "security-check"),
    ]);
  });

  it("merges the entry's stop-loop and prompt work into one before_agent_start registration", () => {
    const entrySource = readFileSync(
      join(import.meta.dirname, "../../../src/entries/pi.ts"),
      "utf-8",
    );
    expect(entrySource.match(/pi\.on\("before_agent_start"/g)).toHaveLength(1);
    // The role switcher may add its own injection handler; the entry owns one.
    expect(mockPi.allHandlers.get("before_agent_start")?.length ?? 0).toBeGreaterThanOrEqual(1);
  });

  it("awaits shutdown from session_shutdown and clears the notification singleton", async () => {
    expect(getPiNotificationManager()).toBeDefined();
    const shutdownHandlers = mockPi.allHandlers.get("session_shutdown") ?? [];
    expect(shutdownHandlers.length).toBeGreaterThan(0);
    await shutdownHandlers[0]!({}, {});
    expect(getPiNotificationManager()).toBeUndefined();
  });

});
