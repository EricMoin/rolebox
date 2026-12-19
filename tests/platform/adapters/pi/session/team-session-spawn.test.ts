/**
 * Child-process identity/seed alignment for Pi team peers.
 *
 * Uses a fake child process to prove the real PiProcessSessionAdapter spawn
 * path gives a team member the same session id as the team state/session file,
 * seeds ROLEBOX_ACTIVE_AGENT with the assigned role and marks the child as a
 * team member with the shared workspace and the team tool allowlist.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTempWorkspaces } from "../../../../helpers/temp-workspace.ts";
import { drainSidecarPersistence } from "../helpers/sidecar-persistence-tracker.ts";

interface FakeChildProcess extends EventEmitter {
  stdin: { end(): void };
  stdout: EventEmitter;
  stderr: EventEmitter;
  killed: boolean;
  exitCode: number | null;
  signalCode: NodeJS.Signals | null;
  signals: string[];
  kill(signal?: string): boolean;
}

interface SpawnedChild {
  readonly command: string;
  readonly argv: string[];
  readonly env: NodeJS.ProcessEnv;
  readonly proc: FakeChildProcess;
}

const spawned = vi.hoisted(() => [] as unknown[]);

vi.mock("../../../../../src/platform/adapters/pi/session/sidecar-persister.ts", async (importOriginal) => {
  const actual = await importOriginal<
    typeof import("../../../../../src/platform/adapters/pi/session/sidecar-persister.ts")
  >();
  const { trackSidecarPersistence } = await import("../helpers/sidecar-persistence-tracker.ts");
  return trackSidecarPersistence(actual);
});

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  const { EventEmitter: FakeEmitter } = await import("node:events");
  return {
    ...actual,
    spawn: (command: string, args: string[], options?: { env?: NodeJS.ProcessEnv }) => {
      const proc = new FakeEmitter() as unknown as FakeChildProcess;
      proc.stdin = { end: () => {} };
      proc.stdout = new FakeEmitter();
      proc.stderr = new FakeEmitter();
      proc.killed = false;
      proc.exitCode = null;
      proc.signalCode = null;
      proc.signals = [];
      proc.kill = (signal?: string) => {
        if (signal) proc.signals.push(signal);
        proc.killed = true;
        return true;
      };
      spawned.push({ command, argv: args, env: options?.env ?? {}, proc } satisfies SpawnedChild);
      return proc;
    },
  };
});

const { PiProcessSessionAdapter } = await import(
  "../../../../../src/platform/adapters/pi/session/process-session.ts"
);
const { PiTeamSessionAdapter } = await import(
  "../../../../../src/platform/adapters/pi/session/team-session.ts"
);
const { readPiSessionHeader } = await import(
  "../../../../../src/platform/adapters/pi/session/native-session.ts"
);
const { PI_TEAM_MEMBER_TOOLS } = await import(
  "../../../../../src/platform/adapters/pi/team-wiring.ts"
);
const { PI_SUBAGENT_TOOLS } = await import("../../../../../src/entries/pi.ts");

function spawnedAt(index: number): SpawnedChild {
  const entry = spawned[index] as SpawnedChild | undefined;
  if (!entry) throw new Error(`expected child #${index + 1} to be spawned`);
  return entry;
}

function emitJson(proc: FakeChildProcess, event: Record<string, unknown>): void {
  proc.stdout.emit("data", Buffer.from(JSON.stringify(event) + "\n", "utf8"));
}

function finishTurn(proc: FakeChildProcess, text = "Done"): void {
  emitJson(proc, {
    type: "message_end",
    messageID: "assistant-1",
    message: { role: "assistant", content: [{ type: "text", text }], stopReason: "stop", timestamp: 20 },
  });
  emitJson(proc, { type: "turn_end", turnIndex: 0 });
  proc.exitCode = 0;
  proc.emit("close", 0, null);
}

const workspaces = createTempWorkspaces();
let workspace: string;
let originalCwd: string;
let originalBin: string | undefined;

beforeEach(() => {
  spawned.length = 0;
  const created = realpathSync(mkdtempSync(join(tmpdir(), "pi-team-spawn-")));
  workspaces.adopt(created);
  workspace = created;
  originalCwd = process.cwd();
  originalBin = process.env.PI_BIN_PATH;
  process.chdir(workspace);
  process.env.PI_BIN_PATH = join(workspace, "fake-pi-binary");
});

afterEach(async () => {
  try {
    await drainSidecarPersistence();
  } finally {
    process.chdir(originalCwd);
    if (originalBin === undefined) delete process.env.PI_BIN_PATH;
    else process.env.PI_BIN_PATH = originalBin;
    await workspaces.disposeAll();
  }
});

describe("Pi team peer child process identity and role seed", () => {
  it("spawns the team peer with its real session id, role seed, team marker and team tool allowlist", async () => {
    const processes = new PiProcessSessionAdapter();
    const events: unknown[] = [];
    processes.setEventBridge({
      emit: async (event: unknown) => {
        events.push(event);
      },
    } as never);
    const roles = new Map<string, ReturnType<typeof roleConfig>>();
    function roleConfig(roleId: string) {
      return {
        model: `provider/${roleId}-model`,
        tools: [...PI_SUBAGENT_TOOLS, ...PI_TEAM_MEMBER_TOOLS],
        systemPrompt: `You are the ${roleId} specialist.`,
      };
    }
    roles.set("designer", roleConfig("designer"));
    const adapter = new PiTeamSessionAdapter({
      directory: workspace,
      processes,
      resolveRole: (roleId) => roles.get(roleId),
    });
    try {
      const session = await adapter.create({ directory: workspace, agent: "designer" });
      expect(session).not.toBeNull();
      const id = session!.id;
      const nativePath = join(workspace, ".rolebox", "pi-sessions", "native", `${id}.jsonl`);
      expect(readPiSessionHeader(nativePath)?.id).toBe(id);

      const delivery = "[rolebox-team delivery-spawn-1]\nTeam: team-1; member: member-1; goal: Build it";
      expect(await adapter.prompt(id, {
        agent: "designer",
        parts: [{ type: "text", text: delivery }],
      })).not.toBeNull();
      expect(spawned).toHaveLength(1);
      const child = spawnedAt(0);
      expect(child.argv).toEqual(expect.arrayContaining([
        "--mode", "json", "-p",
        "--session", nativePath,
        "--model", "provider/designer-model",
      ]));
      const toolsArg = child.argv[child.argv.indexOf("--tools") + 1] ?? "";
      const tools = toolsArg.split(",");
      expect(tools).toEqual(expect.arrayContaining([
        ...PI_SUBAGENT_TOOLS,
        ...PI_TEAM_MEMBER_TOOLS,
      ]));
      const systemPromptIndex = child.argv.indexOf("--append-system-prompt");
      const systemPromptPath = child.argv[systemPromptIndex + 1]!;
      const systemPrompt = readFileSync(systemPromptPath, "utf8");
      expect(systemPrompt).toContain("You are the designer specialist.");
      expect(systemPrompt).toContain("durable team member session");
      expect(systemPrompt).toContain("team_send_event");
      expect(child.env.ROLEBOX_ACTIVE_AGENT).toBe("designer");
      expect(child.env.ROLEBOX_TEAM_MEMBER).toBe("1");
      expect(child.env.ROLEBOX_TEAM_WORKSPACE).toBe(workspace);
      expect(child.env.ROLEBOX_GRAPH_WORKER_ENDPOINT).toBeUndefined();

      emitJson(child.proc, {
        type: "message_start",
        messageID: "user-1",
        message: { role: "user", content: `Task: ${delivery}`, timestamp: 10 },
      });
      emitJson(child.proc, {
        type: "message_end",
        messageID: "user-1",
        message: { role: "user", content: `Task: ${delivery}`, timestamp: 10 },
      });
      finishTurn(child.proc, "Design ready");
      const messages = await adapter.messages(id);
      const firstText = (messages[0]!.parts[0] as { text?: string }).text;
      expect(firstText?.startsWith("[rolebox-team delivery-spawn-1]")).toBe(true);
      expect(messages.at(-1)!.info.role).toBe("assistant");
      expect((messages.at(-1)!.parts[0] as { text?: string }).text).toBe("Design ready");
      expect(existsSync(nativePath)).toBe(true);

      // The real process adapter can also restore a team session by id without
      // spawning, which is what the parent process uses after a restart.
      const restored = new PiProcessSessionAdapter();
      expect(restored.restoreSession(id, {
        model: "provider/designer-model",
        tools: [...PI_SUBAGENT_TOOLS, ...PI_TEAM_MEMBER_TOOLS],
        systemPrompt: "You are the designer specialist.",
        teamMember: true,
        teamWorkspace: workspace,
      })).toBe(true);
      expect(restored.hasSession(id)).toBe(true);
      expect(restored.hasRunningProcess(id)).toBe(false);
      expect(restored.dropSession(id)).toBe(true);
      expect(restored.hasSession(id)).toBe(false);
      expect(restored.restoreSession("../escape")).toBe(false);
    } finally {
      await adapter.dispose();
    }
  });
});
