/**
 * Real Pi entry integration for durable teams:
 *   - the parent Pi process registers the full team tool surface and can
 *     create a team, add a role and read status;
 *   - a spawned team-member Pi process registers only the member-safe team
 *     tools and operates on the shared workspace team store with its seeded
 *     role and real Pi session id;
 *   - an ordinary child process receives no team tools.
 */
import { describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import initExtension from "../../../src/entries/pi.ts";
import { PI_TEAM_MEMBER_TOOLS, PI_TEAM_TOOL_NAMES } from "../../../src/platform/adapters/pi/team-wiring.ts";
import { createMockPi, type MockPiFixture } from "../../helpers/pi-mocks.ts";
import type { ISessionClient } from "../../../src/platform/ports/session-client.ts";
import type { ResolvedRole } from "../../../src/types.ts";
import { TeamRuntime } from "../../../src/team/runtime.ts";
import { TeamStore } from "../../../src/team/store.ts";
import { appendTeamEvent } from "../../../src/team/runtime-model.ts";
import type { TeamState } from "../../../src/team/types.ts";

function writeRoles(workspace: string): void {
  const rolebox = join(workspace, "rolebox");
  const developer = join(rolebox, "developer");
  const designer = join(rolebox, "designer");
  mkdirSync(developer, { recursive: true });
  mkdirSync(designer, { recursive: true });
  writeFileSync(
    join(developer, "role.yaml"),
    "name: Developer\ndescription: Builds the page\nprompt: You are the developer.\n",
    "utf-8",
  );
  writeFileSync(
    join(designer, "role.yaml"),
    "name: Designer\ndescription: Designs the page\nprompt: You are the designer.\nmodel: test-provider/designer-model\n",
    "utf-8",
  );
}

interface EnvSnapshot {
  readonly cwd: string;
  readonly piDir: string | undefined;
  readonly engineRecovery: string | undefined;
  readonly dataDir: string | undefined;
  readonly activeAgent: string | undefined;
  readonly teamMember: string | undefined;
  readonly teamWorkspace: string | undefined;
}

function snapshotEnv(): EnvSnapshot {
  return {
    cwd: process.cwd(),
    piDir: process.env.PI_CODING_AGENT_DIR,
    engineRecovery: process.env.ROLEBOX_ENGINE_RECOVERY,
    dataDir: process.env.ROLEBOX_DATA_DIR,
    activeAgent: process.env.ROLEBOX_ACTIVE_AGENT,
    teamMember: process.env.ROLEBOX_TEAM_MEMBER,
    teamWorkspace: process.env.ROLEBOX_TEAM_WORKSPACE,
  };
}

function restoreEnv(snapshot: EnvSnapshot): void {
  process.chdir(snapshot.cwd);
  const assign = (key: string, value: string | undefined) => {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  };
  assign("PI_CODING_AGENT_DIR", snapshot.piDir);
  assign("ROLEBOX_ENGINE_RECOVERY", snapshot.engineRecovery);
  assign("ROLEBOX_DATA_DIR", snapshot.dataDir);
  assign("ROLEBOX_ACTIVE_AGENT", snapshot.activeAgent);
  assign("ROLEBOX_TEAM_MEMBER", snapshot.teamMember);
  assign("ROLEBOX_TEAM_WORKSPACE", snapshot.teamWorkspace);
}

function prepareWorkspace(): { workspace: string; snapshot: EnvSnapshot } {
  const snapshot = snapshotEnv();
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), "rolebox-pi-team-entry-")));
  writeRoles(workspace);
  process.env.PI_CODING_AGENT_DIR = join(workspace, "pi-agent");
  process.env.ROLEBOX_ENGINE_RECOVERY = "off";
  process.env.ROLEBOX_DATA_DIR = join(workspace, "rolebox-data");
  delete process.env.ROLEBOX_ACTIVE_AGENT;
  delete process.env.ROLEBOX_TEAM_MEMBER;
  delete process.env.ROLEBOX_TEAM_WORKSPACE;
  process.chdir(workspace);
  return { workspace, snapshot };
}

function sessionCtx(workspace: string, sessionID: string) {
  return {
    cwd: workspace,
    directory: workspace,
    hasUI: false,
    sessionManager: {
      getSessionId: () => sessionID,
      getEntries: () => [],
    },
  };
}

function toolDef(mock: MockPiFixture, name: string): {
  execute(
    callId: string,
    args: Record<string, unknown>,
    signal: AbortSignal,
    onUpdate: () => void,
    ctx: Record<string, unknown>,
  ): Promise<{ content: Array<{ text?: string }> }>;
} {
  const def = mock.registeredToolDefs.find((candidate) => candidate.name === name);
  expect(def, `tool ${name} should be registered`).toBeDefined();
  return def as never;
}

async function callPiTool(
  mock: MockPiFixture,
  workspace: string,
  sessionID: string,
  name: string,
  args: Record<string, unknown>,
): Promise<string> {
  const result = await toolDef(mock, name).execute(
    `call-${name}`,
    args,
    new AbortController().signal,
    () => {},
    sessionCtx(workspace, sessionID),
  );
  return result.content.map((block) => block.text ?? "").join("\n");
}

async function shutdown(mock: MockPiFixture): Promise<void> {
  for (const handler of [...(mock.allHandlers.get("session_shutdown") ?? [])]) {
    await handler({ type: "session_shutdown" }, {});
  }
}

function roleList(workspace: string): ResolvedRole[] {
  return [
    {
      id: "developer",
      config: { name: "Developer", description: "Builds the page", prompt: "You are the developer." },
      prompt: "You are the developer.",
      skills: [],
      functions: [],
      references: [],
      subagents: [],
    },
    {
      id: "designer",
      config: {
        name: "Designer",
        description: "Designs the page",
        prompt: "You are the designer.",
        model: "test-provider/designer-model",
      },
      prompt: "You are the designer.",
      skills: [],
      functions: [],
      references: [],
      subagents: [],
    },
  ] as unknown as ResolvedRole[];
}

describe("Pi entry — durable team wiring", () => {
  it("registers the full team surface in the parent process and creates/reads a team", async () => {
    const { workspace, snapshot } = prepareWorkspace();
    const mock = createMockPi(join(workspace, "sessions"));
    let initialized = false;
    try {
      await initExtension(mock.pi as never);
      initialized = true;
      expect(mock.registeredTools).toEqual(expect.arrayContaining([...PI_TEAM_TOOL_NAMES]));

      const listed = JSON.parse(
        await callPiTool(mock, workspace, "unselected-session", "team_list_roles", {}),
      ) as Array<{ id: string }>;
      expect(listed.map((entry) => entry.id)).toEqual(expect.arrayContaining(["developer", "designer"]));
      await expect(
        callPiTool(mock, workspace, "unselected-session", "team_create", { name: "No role", goal: "Nope" }),
      ).rejects.toThrow("active top-level role");

      const roleCommand = mock.registeredCommands.find((command) => command.name === "role");
      expect(roleCommand).toBeDefined();
      await (roleCommand!.options as { handler: (args: string, ctx: unknown) => Promise<void> })
        .handler("developer", sessionCtx(workspace, "owner-session"));

      const created = JSON.parse(
        await callPiTool(mock, workspace, "owner-session", "team_create", {
          name: "Page",
          goal: "Build the page together",
        }),
      ) as { id: string; ownerRoleId: string };
      expect(created.ownerRoleId).toBe("developer");
      const added = JSON.parse(
        await callPiTool(mock, workspace, "owner-session", "team_add", {
          team_id: created.id,
          role_id: "designer",
        }),
      ) as { roleId: string };
      expect(added.roleId).toBe("designer");
      const status = JSON.parse(
        await callPiTool(mock, workspace, "owner-session", "team_status", { team_id: created.id }),
      ) as { id: string; members: Array<{ roleId: string }> };
      expect(status.id).toBe(created.id);
      expect(status.members.map((member) => member.roleId)).toEqual(["developer", "designer"]);
    } finally {
      if (initialized) await shutdown(mock);
      restoreEnv(snapshot);
      rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }, 30_000);

  it("registers only member team tools in a team peer process and uses the shared store", async () => {
    const { workspace, snapshot } = prepareWorkspace();
    const memberId = "team-member-session";
    const seed = new TeamRuntime({
      directory: workspace,
      platformId: "pi",
      session: {
        async create() {
          return { id: memberId, directory: workspace, title: "designer", version: "1", time: { created: 1, updated: 1 } };
        },
        async prompt() { return { id: "prompt-1" }; },
        async status() { return { type: "idle" }; },
        async messages() { return []; },
        async abort() { return true; },
      } as unknown as ISessionClient,
      roles: () => roleList(workspace),
      canPollStatus: true,
    });
    const owner = { sessionID: "owner-session", agent: "developer" };
    const team = seed.create(owner, "Shared", "Work together");
    const member = seed.add(owner, team.id, "designer");
    seed.send(owner, team.id, { kind: "message", content: "Start work" });
    await seed.tick();
    const seeded = seed.status(owner, team.id);
    expect(seeded.members.find((entry) => entry.id === member.id)?.sessionId).toBe(memberId);
    await seed.dispose();

    process.env.ROLEBOX_ACTIVE_AGENT = "designer";
    process.env.ROLEBOX_TEAM_MEMBER = "1";
    process.env.ROLEBOX_TEAM_WORKSPACE = workspace;
    const mock = createMockPi(join(workspace, "sessions"));
    let initialized = false;
    try {
      await initExtension(mock.pi as never);
      initialized = true;
      expect(mock.registeredTools).toEqual(expect.arrayContaining([...PI_TEAM_MEMBER_TOOLS]));
      for (const lifecycleTool of ["team_create", "team_add", "team_remove", "team_delete", "team_resume"]) {
        expect(mock.registeredTools).not.toContain(lifecycleTool);
      }

      const receipt = JSON.parse(
        await callPiTool(mock, workspace, memberId, "team_send_event", {
          team_id: team.id,
          kind: "message",
          content: "Peer progress update",
        }),
      ) as { type: string; sender: string };
      expect(receipt.type).toBe("message");
      expect(receipt.sender).toBe(member.id);
      const status = JSON.parse(
        await callPiTool(mock, workspace, memberId, "team_status", { team_id: team.id }),
      ) as { events: Array<{ content: string }> };
      expect(status.events.some((event) => event.content === "Peer progress update")).toBe(true);
    } finally {
      if (initialized) await shutdown(mock);
      restoreEnv(snapshot);
      rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }, 30_000);

  it("keeps team tools out of ordinary child processes", async () => {
    const { workspace, snapshot } = prepareWorkspace();
    process.env.ROLEBOX_ACTIVE_AGENT = "designer";
    const mock = createMockPi(join(workspace, "sessions"));
    let initialized = false;
    try {
      await initExtension(mock.pi as never);
      initialized = true;
      for (const teamTool of PI_TEAM_TOOL_NAMES) {
        expect(mock.registeredTools).not.toContain(teamTool);
      }
    } finally {
      if (initialized) await shutdown(mock);
      restoreEnv(snapshot);
      rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }, 30_000);
  it("auto-wakes the interactive creator from a restored team and acknowledges the marker from host entries", async () => {
    const { workspace, snapshot } = prepareWorkspace();
    const seed = new TeamRuntime({
      directory: workspace,
      platformId: "pi",
      session: {} as ISessionClient,
      roles: () => roleList(workspace),
      canPollStatus: false,
    });
    const owner = { sessionID: "owner-live", agent: "developer" };
    const team = seed.create(owner, "Boot wake", "Wake the interactive creator");
    const peer = seed.add(owner, team.id, "designer");
    await seed.dispose();
    const store = new TeamStore(join(workspace, ".rolebox", "team"));
    store.update(team.id, (state) => {
      appendTeamEvent(state, {
        type: "message",
        sender: peer.id,
        recipient: state.members[0]!.id,
        content: "Design ready for review",
        wake: true,
      });
    });
    store.close();

    const entries: unknown[] = [];
    let entrySeq = 0;
    let parentId: string | null = null;
    const baseTime = Date.now();
    const sessionManager = {
      getSessionId: () => "owner-live",
      getSessionFile: () => undefined,
      getEntries: () => [...entries],
    };
    const mock = createMockPi({
      sessionDir: join(workspace, "sessions"),
      ctx: { sessionManager },
    });
    const sent: Array<{ message: any; options: any }> = [];
    mock.pi.sendMessage.mockImplementation((message: any, options?: any) => {
      sent.push({ message, options });
      const customId = `e${++entrySeq}`;
      entries.push({
        type: "custom_message",
        id: customId,
        parentId,
        timestamp: new Date(baseTime + entrySeq).toISOString(),
        customType: message.customType,
        content: message.content,
        display: message.display ?? true,
        ...(message.details === undefined ? {} : { details: message.details }),
      });
      parentId = customId;
      const assistantId = `e${++entrySeq}`;
      entries.push({
        type: "message",
        id: assistantId,
        parentId,
        timestamp: new Date(baseTime + entrySeq).toISOString(),
        message: {
          role: "assistant",
          content: [{ type: "text", text: "I reviewed the team update." }],
          stopReason: "stop",
          timestamp: baseTime + entrySeq,
          provider: "test",
          model: "test-model",
        },
      });
      parentId = assistantId;
    });
    let initialized = false;
    try {
      await initExtension(mock.pi as never);
      initialized = true;

      await vi.waitFor(() => {
        expect(sent).toHaveLength(1);
      }, { timeout: 3_000, interval: 10 });
      const injected = sent[0]!;
      expect(injected.message.customType).toBe("rolebox-team-delivery");
      expect(injected.options).toEqual({ triggerTurn: true, deliverAs: "followUp" });
      expect(String(injected.message.content).startsWith("[rolebox-team ")).toBe(true);
      expect(String(injected.message.content)).toContain("Design ready for review");
      expect(String(injected.message.content)).toContain(`Team: ${team.id}`);

      const ownerToolCtx = {
        ...sessionCtx(workspace, "owner-live"),
        agent: "developer",
      };
      const callStatus = async (): Promise<TeamState> => {
        const result = await toolDef(mock, "team_status").execute(
          "call-status",
          { team_id: team.id },
          new AbortController().signal,
          () => {},
          ownerToolCtx,
        );
        return JSON.parse(result.content.map((block) => block.text ?? "").join("\n")) as TeamState;
      };
      const before = await callStatus();
      expect(before.members[0]!.delivery).toBeDefined();
      expect(before.members[0]!.cursor).toBe(0);
      expect(before.turns).toBe(1);

      // The host context keeps the same session manager/entries. A mid-run
      // agent_end (Pi's extension shape has no willRetry and ctx is still busy)
      // must not reconcile/acknowledge the marker; settling does.
      const liveCtx = {
        cwd: workspace,
        directory: workspace,
        hasUI: false,
        sessionManager,
        isIdle: () => false,
      };
      await mock.emit("agent_end", { type: "agent_end", messages: [] }, liveCtx);
      await new Promise((resolve) => setTimeout(resolve, 25));
      const midRun = await callStatus();
      expect(midRun.status).toBe("active");
      expect(midRun.members[0]!.delivery).toBeDefined();
      expect(midRun.members[0]!.cursor).toBe(0);
      expect(midRun.events.some((event) =>
        event.type === "member_failed" && event.sender === midRun.members[0]!.id)).toBe(false);
      expect(sent).toHaveLength(1);

      await mock.emit("agent_settled", { type: "agent_settled", aborted: false }, {
        ...liveCtx,
        isIdle: () => true,
      });
      await vi.waitFor(async () => {
        const state = await callStatus();
        expect(state.members[0]!.delivery).toBeUndefined();
        expect(state.members[0]!.cursor).toBeGreaterThan(0);
        expect(state.events.some((event) =>
          event.type === "turn_completed" && event.sender === state.members[0]!.id)).toBe(true);
      }, { timeout: 3_000, interval: 10 });
      expect(sent).toHaveLength(1);
      const after = await callStatus();
      expect(after.turns).toBe(1);
      expect(after.events.some((event) =>
        event.type === "member_failed" && event.sender === after.members[0]!.id)).toBe(false);
    } finally {
      if (initialized) await shutdown(mock);
      restoreEnv(snapshot);
      rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }, 30_000);

});
