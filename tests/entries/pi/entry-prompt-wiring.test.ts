/**
 * Pi entry wiring guards after moving the process prompt builder to the core
 * prompt layer.
 *
 * The behavioral probe imports and runs the real entry against a hermetic
 * fixture and spies on the session adapter prototype to prove the constructor /
 * setter / recovery wiring is still executed. The only remaining source scan
 * is the architecture-boundary check that the entry (and adapter) does not own
 * or import a local process system-prompt builder.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import initExtension from "../../../src/entries/pi.ts";
import { roleFunctionsMap } from "../../../src/resolver/registry.ts";
import { PiEventBridge } from "../../../src/platform/adapters/pi/hooks/event-bridge.ts";
import { PiProcessSessionAdapter } from "../../../src/platform/adapters/pi/session/process-session.ts";
import { encodePiWorkspaceDirName } from "../../../src/platform/adapters/pi/session/native-session.ts";
import type { PiWorkerToolConfig } from "../../../src/platform/adapters/pi/tools/worker-tools.ts";
import { OutcomeHost } from "../../../src/graph/host/outcome-host.ts";
import { WORKER_DELEGATION_GRAPH_TOOLS } from "../../../src/graph/domain/worker-tools.ts";

const repoRoot = join(import.meta.dirname, "../../..");

function writeRole(workspace: string): void {
  const roleDir = join(workspace, "rolebox", "engineer");
  mkdirSync(roleDir, { recursive: true });
  writeFileSync(
    join(roleDir, "role.yaml"),
    [
      "name: Engineer",
      "description: Test role",
      "prompt: You are a test engineer.",
      "subagents:",
      "  - name: Worker",
      "    description: Test child worker",
      "    prompt: You are a test worker.",
      "",
    ].join("\n"),
    "utf-8",
  );
}

function createMockPi(sessionDir: string) {
  const handlers = new Map<string, Array<(...args: any[]) => any>>();
  const registeredTools: string[] = [];
  const pi: any = {
    on: (event: string, handler: (...args: any[]) => any) => {
      handlers.set(event, [...(handlers.get(event) ?? []), handler]);
    },
    registerTool: (toolDef: { name: string }) => {
      registeredTools.push(toolDef.name);
    },
    registerCommand: () => {},
    registerShortcut: () => {},
    appendEntry: () => {},
    setModel: async () => true,
    getAllTools: () => [],
    sendUserMessage: () => {},
    ctx: { sessionDir },
  };
  return { pi, handlers, registeredTools };
}

describe("Pi entry session-adapter wiring", () => {
  it("constructs the real adapter with the session directory and wires the graph-worker callbacks", async () => {
    const originalCwd = process.cwd();
    const originalPiDir = process.env.PI_CODING_AGENT_DIR;
    const originalEngineRecovery = process.env.ROLEBOX_ENGINE_RECOVERY;
    const workspace = realpathSync(mkdtempSync(join(tmpdir(), "rolebox-pi-wiring-")));
    const piDir = join(workspace, "pi-agent");
    const sessionsDir = join(workspace, "sessions");
    mkdirSync(piDir, { recursive: true });
    writeRole(workspace);

    const setEventBridgeSpy = vi.spyOn(PiProcessSessionAdapter.prototype, "setEventBridge");
    const recoverSpy = vi.spyOn(PiProcessSessionAdapter.prototype, "recoverOrphanedSessions");
    const setConfigSpy = vi.spyOn(PiProcessSessionAdapter.prototype, "setGraphWorkerToolConfig");
    const setChannelSpy = vi.spyOn(PiProcessSessionAdapter.prototype, "setGraphWorkerChannel");
    const registerConfigSpy = vi.spyOn(PiProcessSessionAdapter.prototype, "registerAgentConfig");
    const outcomeOpenSpy = vi.spyOn(OutcomeHost, "open");

    try {
      process.env.PI_CODING_AGENT_DIR = piDir;
      process.env.ROLEBOX_ENGINE_RECOVERY = "off";
      process.chdir(workspace);
      const mock = createMockPi(sessionsDir);
      await initExtension(mock.pi);

      // Pi writes resolved functions into the shared resolver-registry map
      // (live binding), so leaf tools like the signal tool see the same map.
      expect(roleFunctionsMap.has("engineer")).toBe(true);
      expect(roleFunctionsMap.get("engineer")?.map(fn => fn.name)).toContain("plan");

      // Entry executes the adapter wiring with the real PiEventBridge and
      // recovers orphaned sessions before any worker is spawned.
      expect(setEventBridgeSpy).toHaveBeenCalledTimes(1);
      expect(setEventBridgeSpy.mock.instances[0]).toBeInstanceOf(PiProcessSessionAdapter);
      expect(setEventBridgeSpy.mock.calls[0]?.[0]).toBeInstanceOf(PiEventBridge);
      expect(recoverSpy).toHaveBeenCalledTimes(1);
      expect(recoverSpy.mock.instances[0]).toBeInstanceOf(PiProcessSessionAdapter);

      // The injected worker-tool-config resolver is the real piWorkerToolConfig
      // wrapper: it preserves the baseline, accepts code presentation, and
      // carries role-resolved delegation tools (none for this leaf role).
      expect(setConfigSpy).toHaveBeenCalledTimes(1);
      const resolver = setConfigSpy.mock.calls[0]?.[0] as (
        request: unknown,
        baseline: readonly string[],
      ) => PiWorkerToolConfig;
      expect(typeof resolver).toBe("function");
      const resolved = resolver(undefined, ["read", "bash"]);
      expect(resolved.baseline).toEqual(["read", "bash"]);
      expect(Array.isArray(resolved.proxies)).toBe(true);
      const childId = registerConfigSpy.mock.calls
        .map((call) => call[0])
        .find((id) => id.startsWith("engineer--"));
      expect(childId).toBeDefined();
      const code = resolver(
        { agent: "engineer", declaredTools: [], toolPresentation: { mode: "code", preload: [] } },
        ["read"],
      );
      expect(code.presentation).toEqual({ mode: "code", preload: [] });
      expect(code.baseline).toEqual(["bash", "graph_submit_outcome"]);
      expect(code.delegationTools).toEqual(WORKER_DELEGATION_GRAPH_TOOLS);
      const leafCode = resolver(
        { agent: childId, declaredTools: [], toolPresentation: { mode: "discover", preload: [] } },
        ["read"],
      );
      expect(leafCode.delegationTools).toEqual([]);

      // The worker role prompt advertises delegation only for the delegating role.
      const configOf = (id: string) =>
        registerConfigSpy.mock.calls.find((call) => call[0] === id)?.[1];
      const coordinatorPrompt = configOf("engineer")?.graphWorkerSystemPrompt ?? "";
      expect(coordinatorPrompt).toContain("## Available sub-agents");
      expect(coordinatorPrompt).toContain(childId);
      expect(coordinatorPrompt).toContain("call graph_wait(graph_id=...) in the SAME turn");
      const leafPrompt = configOf(childId!)?.graphWorkerSystemPrompt ?? "";
      expect(leafPrompt).not.toContain("## Available sub-agents");
      expect(leafPrompt).not.toContain("call graph_wait(graph_id=...)");

      // The Pi OutcomeHost receives the role delegation policy.
      const openOptions = outcomeOpenSpy.mock.calls[0]?.[0] as {
        workerDelegationToolsOf?: (invocation: { sessionId?: string; agent?: string }, workerAgent: string) => readonly string[];
      };
      expect(typeof openOptions.workerDelegationToolsOf).toBe("function");
      expect(openOptions.workerDelegationToolsOf?.({ sessionId: "parent" }, "engineer"))
        .toEqual(WORKER_DELEGATION_GRAPH_TOOLS);
      expect(openOptions.workerDelegationToolsOf?.({ sessionId: "parent" }, childId!)).toEqual([]);

      // The graph-worker channel issuer is injected too.
      expect(setChannelSpy).toHaveBeenCalledTimes(1);
      expect(typeof setChannelSpy.mock.calls[0]?.[0]).toBe("function");

      // Shut the extension down cleanly before restoring the process state.
      for (const handler of mock.handlers.get("session_shutdown") ?? []) {
        await handler({}, {});
      }
    } finally {
      roleFunctionsMap.delete("engineer");
      setEventBridgeSpy.mockRestore();
      recoverSpy.mockRestore();
      setConfigSpy.mockRestore();
      setChannelSpy.mockRestore();
      registerConfigSpy.mockRestore();
      outcomeOpenSpy.mockRestore();
      process.chdir(originalCwd);
      if (originalPiDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = originalPiDir;
      if (originalEngineRecovery === undefined) delete process.env.ROLEBOX_ENGINE_RECOVERY;
      else process.env.ROLEBOX_ENGINE_RECOVERY = originalEngineRecovery;
      rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }, 30_000);

  it("forwards the sessionDir constructor argument to the filesystem-backed session delegate", async () => {
    const sessionDir = mkdtempSync(join(tmpdir(), "rolebox-pi-adapter-dir-"));
    try {
      // Current Pi hosts (1.9.x) store v3 header + typed entries under the
      // encoded workspace directory with a timestamp-prefixed file name.
      const workspace = resolve("/workspace/wiring-project");
      const wsDir = join(sessionDir, encodePiWorkspaceDirName(workspace));
      mkdirSync(wsDir, { recursive: true });
      const lines = [
        {
          type: "session",
          version: 3,
          id: "wiring-session",
          timestamp: "2026-01-01T00:00:00.000Z",
          cwd: workspace,
        },
        {
          type: "message",
          id: "entry-1",
          parentId: null,
          timestamp: "2026-01-01T00:00:01.000Z",
          message: { role: "user", content: "hi", timestamp: 10 },
        },
      ];
      writeFileSync(
        join(wsDir, "2026-01-01T00-00-00-000Z_wiring-session.jsonl"),
        lines.map((line) => JSON.stringify(line)).join("\n") + "\n",
        "utf-8",
      );
      const adapter = new PiProcessSessionAdapter(undefined, sessionDir);
      const sessions = await adapter.list();
      expect(sessions.map((session) => session.id)).toContain("wiring-session");
    } finally {
      rmSync(sessionDir, { recursive: true, force: true });
    }
  });
});

describe("Pi entry architecture boundary", () => {
  it("does not own or import an adapter-local process system-prompt builder", () => {
    const entryPath = join(repoRoot, "src/entries/pi.ts");
    const entry = readFileSync(entryPath, "utf8");
    expect(entry).not.toContain("buildProcessSystemPrompt");
    expect(entry).not.toContain("process-system-prompt");
    const specifiers = [...entry.matchAll(/from\s+"([^"]+)"/g)].map((match) => match[1]!);
    for (const specifier of specifiers) {
      expect(specifier).not.toMatch(/process-system-prompt/);
    }
    expect(
      existsSync(join(repoRoot, "src/platform/adapters/pi/session/process-system-prompt.ts")),
    ).toBe(false);
  });
});
