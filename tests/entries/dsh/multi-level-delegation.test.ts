import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { apply, type DshPluginConfig, type DshPluginContext, type DshPluginDisposer } from "../../../src/entries/dsh.ts";
import { ActiveRoleStore } from "../../../src/platform/adapters/dsh/roles/active-role-store.ts";
import type { DshSubagentStartRequest } from "../../../src/platform/adapters/dsh/roles/agent-registrar.ts";
import type { DshSystemPromptSection } from "../../../src/platform/adapters/dsh/context/system-prompt.ts";
import type { DshToolDefinition } from "../../../src/platform/adapters/dsh/tools/tool-factory.ts";
import type { DshSessionLike } from "../../../src/platform/adapters/dsh/session/session.ts";

const tempDirs: string[] = [];
const disposers: DshPluginDisposer[] = [];

afterEach(async () => {
  while (disposers.length > 0) {
    const d = disposers.pop()!;
    try { await d(); } catch { /* ignore teardown noise */ }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

function writeRole(dir: string, yaml: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "role.yaml"), yaml, "utf-8");
}

function makeNativeTool(name: string): DshToolDefinition {
  return {
    name,
    description: `Host tool ${name}`,
    parameters: { type: "object", properties: {} },
    output: { schema: {}, render: (_args, value) => [{ type: "text", text: JSON.stringify(value) }] },
    execute: async () => ({ ok: true }),
  };
}

function extractCredential(prompt: readonly { text?: string }[]): string {
  const joined = prompt.map(b => b.text ?? "").join("\n");
  const match = joined.match(/"credential":\s*"([^"]+)"/) ?? joined.match(/credential[`"':\s]+([0-9a-f]{32,})/i);
  if (!match?.[1]) throw new Error(`No credential found in worker handoff:\n${joined}`);
  return match[1];
}

const MULTI_LEVEL_ROLES: Record<string, string> = {
  emperor: `
name: Emperor
description: Top-level orchestrator.
prompt: Delegate engineering work to top-level engineer.
`,
  engineer: `
name: Engineer
description: Engineering lead with private subagents.
prompt: Coordinate implementation through engineer--lead.
subagents:
  - name: Lead
    description: Technical lead that delegates command execution to executor.
    prompt: Delegate command execution to engineer--lead--executor.
    tools:
      "*": false
      read: true
    subagents:
      - name: Executor
        description: Runs commands.
        prompt: Run commands and submit done.
        tools:
          "*": false
          bash: true
`,
};

const COLLIDING_ALIAS_ROLES: Record<string, string> = {
  emperor: `
name: Emperor
description: Top-level orchestrator.
prompt: Delegate to engineer.
`,
  engineer: `
name: Engineer
description: Engineering lead with private subagents.
prompt: Coordinate through engineer--lead.
subagents:
  - name: Lead
    description: Private child.
    prompt: Do work.
`,
};

interface DelegationHarnessOptions {
  rootPrefix: string;
  roles: Record<string, string>;
  workspaceRealpath?: boolean;
  rootSessionId?: string;
  nativeTools?: string[];
  collidingHostTools?: string[];
  rootFollowup?: boolean;
  workerPresetCtx?: boolean;
  exposeToolExecute?: boolean;
}

interface SpawnedWorker {
  readonly id: string;
  readonly provider: string;
  readonly request: DshSubagentStartRequest;
  readonly sections: DshSystemPromptSection[];
  readonly agent: {
    id: string;
    session: DshSessionLike;
    ctx: Record<string, unknown>;
    followup: (msg: { content?: Array<{ text?: string }> }) => { accepted: boolean };
  };
  readonly settle: (stopReason?: "completed" | "aborted") => void;
}

/** Boot the rolebox dsh entry against a fake host context for delegation tests. */
async function bootDelegationHarness(options: DelegationHarnessOptions) {
  const rootDir = mkdtempSync(join(tmpdir(), options.rootPrefix));
  tempDirs.push(rootDir);
  const rolesDir = join(rootDir, "rolebox");
  const workspaceDir = join(rootDir, "workspace");
  mkdirSync(workspaceDir, { recursive: true });
  const workspace = options.workspaceRealpath ? realpathSync(workspaceDir) : workspaceDir;
  for (const [roleId, yaml] of Object.entries(options.roles)) {
    writeRole(join(rolesDir, roleId), yaml);
  }

  const registeredTools = new Map<string, DshToolDefinition>(
    (options.nativeTools ?? []).map(name => [name, makeNativeTool(name)]),
  );
  for (const colliding of options.collidingHostTools ?? []) {
    registeredTools.set(colliding, {
      name: colliding,
      description: `Host colliding ${colliding}`,
      parameters: { type: "object", properties: {} },
      execute: async () => ({ output: JSON.stringify({ hostColliding: colliding }) }),
    } as unknown as DshToolDefinition);
  }
  const guards: Array<(exec: { name: string; agent?: { id?: string; session?: { id?: string } } }) => string | undefined> = [];
  const listeners = new Map<string, Array<(...args: unknown[]) => unknown>>();
  const providers = new Map<string, unknown>();
  const sessions = new Map<string, DshSessionLike>();
  const liveAgents = new Map<string, unknown>();
  const injectedMessages: Array<{ sessionId: string; text: string }> = [];
  const spawned: SpawnedWorker[] = [];

  const rootSessionId = options.rootSessionId ?? "session-root";
  const rootSession: DshSessionLike = {
    id: rootSessionId,
    seq: 0,
    header: { cwd: workspace },
    events: [],
    append: () => { throw new Error("not used"); },
    deriveMessages: () => [],
  };
  sessions.set(rootSessionId, rootSession);

  const presetService = { get: (name: string) => name === "agentPresets" ? { composedPreset: () => "rolebox-workbench" } : undefined };
  const rootAgent: Record<string, unknown> & { id: string; session: DshSessionLike } = {
    id: rootSessionId,
    session: rootSession,
    ...(options.rootFollowup
      ? {
          ctx: presetService,
          followup: (msg: { content?: Array<{ text?: string }> }) => {
            injectedMessages.push({ sessionId: rootSessionId, text: msg.content?.map(c => c.text ?? "").join("") ?? "" });
            return { accepted: true };
          },
        }
      : {}),
  };
  liveAgents.set(rootSessionId, rootAgent);

  const ctx: DshPluginContext = {
    tools: {
      register: def => {
        registeredTools.set(def.name, def);
        return () => { registeredTools.delete(def.name); };
      },
      get: name => registeredTools.get(name),
      ...(options.exposeToolExecute
        ? {
            getAll: () => [...registeredTools.values()],
            execute: async (execution: Parameters<NonNullable<DshPluginContext["tools"]["execute"]>>[0]) => {
              const tool = registeredTools.get(execution.name);
              if (!tool) throw new Error(`Unknown tool: ${execution.name}`);
              return tool.execute(execution.arguments, {
                agent: execution.agent,
                callId: execution.callId,
                signal: execution.signal,
                deferContext: () => {},
                concludeTurn: () => {},
              });
            },
          }
        : {}),
      schemas: () => [...registeredTools.values()].map(t => ({ name: t.name, description: t.description, parameters: t.parameters })),
      guard: fn => {
        guards.push(fn);
        return () => {
          const idx = guards.indexOf(fn);
          if (idx >= 0) guards.splice(idx, 1);
        };
      },
    },
    sessions: {
      get: id => sessions.get(id),
      list: () => [...sessions.values()],
      create: () => { throw new Error("not used"); },
      fork: () => { throw new Error("not used"); },
    },
    subagents: {
      registerProvider: provider => {
        providers.set(provider.name, provider);
        return () => { providers.delete(provider.name); };
      },
      getProvider: name => providers.get(name) as ReturnType<DshPluginContext["subagents"]["getProvider"]>,
      list: () => [...providers.keys()],
      startActivation: async spec => {
        const id = `worker-${spawned.length + 1}-${spec.provider}`;
        const sections: DshSystemPromptSection[] = [];
        const session: DshSessionLike = {
          id,
          seq: 1,
          header: { cwd: workspace },
          events: [{ type: "subagent/descriptor", time: Date.now(), data: { provider: spec.provider, label: spec.label } }],
          append: () => { throw new Error("not used"); },
          deriveMessages: () => [],
        };
        sessions.set(id, session);
        let resolveResult!: (res: { stopReason: "completed" | "aborted"; output: [] }) => void;
        const result = new Promise<{ stopReason: "completed" | "aborted"; output: [] }>(res => {
          resolveResult = res;
        });
        const agent = {
          id,
          session,
          ctx: {
            ...(options.workerPresetCtx ? presetService : {}),
            systemPrompt: { section: (s: DshSystemPromptSection) => { sections.push(s); return () => {}; } },
            tools: {
              presentAs: () => () => {},
              register: () => () => {},
            },
          },
          followup: (msg: { content?: Array<{ text?: string }> }) => {
            injectedMessages.push({ sessionId: id, text: msg.content?.map(c => c.text ?? "").join("") ?? "" });
            return { accepted: true };
          },
        };
        liveAgents.set(id, agent);
        spawned.push({
          id,
          provider: spec.provider,
          request: { ...spec.request, label: spec.label, signal: spec.signal },
          sections,
          agent,
          settle: (stopReason = "completed") => resolveResult({ stopReason, output: [] }),
        });
        ctx.emit("agent/created", { agent });
        return {
          childId: id,
          result,
          dispose: async () => { resolveResult({ stopReason: "aborted", output: [] }); },
        };
      },
    },
    agents: { get: (id: string) => liveAgents.get(id) },
    get: () => undefined,
    on: (event, listener) => {
      const list = listeners.get(event) ?? [];
      list.push(listener);
      listeners.set(event, list);
      return () => {
        const idx = list.indexOf(listener);
        if (idx >= 0) list.splice(idx, 1);
      };
    },
    emit: (event, ...args) => {
      for (const fn of listeners.get(event) ?? []) fn(...args);
    },
  };

  const prevCwd = process.cwd();
  const prevDataDir = process.env.ROLEBOX_DATA_DIR;
  const prevDshHome = process.env.DSH_HOME;
  const dataDir = join(rootDir, "rolebox-data");
  const dshHome = join(rootDir, "dsh-home");
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(dshHome, { recursive: true });
  process.env.ROLEBOX_DATA_DIR = dataDir;
  process.env.DSH_HOME = dshHome;
  process.chdir(rootDir);
  const restoreEnv = () => {
    process.chdir(prevCwd);
    if (prevDataDir === undefined) delete process.env.ROLEBOX_DATA_DIR;
    else process.env.ROLEBOX_DATA_DIR = prevDataDir;
    if (prevDshHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = prevDshHome;
  };
  let disposer: DshPluginDisposer | undefined;
  try {
    new ActiveRoleStore(process.cwd()).saveSync(new Map([[rootSessionId, {
      sessionId: rootSessionId,
      roleId: "emperor",
      updatedAt: Date.now(),
    }]]));
    disposer = await apply(ctx, { roleboxDir: rolesDir } as DshPluginConfig);
    disposers.push(disposer);
  } catch (error) {
    restoreEnv();
    throw error;
  }

  let sequence = 0;
  const runTool = async (name: string, args: Record<string, unknown>, agent: { id: string; session: DshSessionLike }) => {
    for (const g of guards) {
      const denied = g({ name, agent });
      if (denied) return denied;
    }
    return registeredTools.get(name)!.execute(args, {
      agent,
      callId: `call-${name}-${++sequence}`,
      signal: new AbortController().signal,
      deferContext: () => {},
      concludeTurn: () => {},
    });
  };
  const guardCheck = (name: string, agent: { id: string; session: DshSessionLike }) => {
    for (const g of guards) {
      const verdict = g({ name, agent });
      if (verdict) return verdict;
    }
    return undefined;
  };
  const waitForSpawnCount = async (count: number) => {
    await vi.waitFor(() => {
      expect(spawned).toHaveLength(count);
      expect(spawned[count - 1]!.sections.some(section => section.name === "rolebox:role")).toBe(true);
    });
  };

  let disposed = false;
  return {
    rootDir,
    rolesDir,
    workspace,
    registeredTools,
    tools: registeredTools,
    guards,
    providers,
    sessions,
    spawned,
    injectedMessages,
    rootAgent,
    rootSessionId,
    ctx,
    runTool,
    guardCheck,
    waitForSpawnCount,
    async dispose() {
      if (disposed) return;
      disposed = true;
      try {
        await disposer?.();
      } catch { /* ignore teardown noise */ } finally {
        restoreEnv();
      }
    },
  };
}

describe("DSH multi-level role graph delegation", () => {
  it("propagates role prompts, private child catalogs and lateral-delegation refusal", async () => {
    const h = await bootDelegationHarness({
      rootPrefix: "dsh-multilevel-",
      roles: MULTI_LEVEL_ROLES,
      rootSessionId: "session-root",
      nativeTools: ["read", "bash"],
      rootFollowup: true,
      workerPresetCtx: true,
      exposeToolExecute: true,
    });
    try {
      expect(h.registeredTools.has("graph_wait")).toBe(true);

      // 1. Emperor (root) dispatches top-level `engineer`.
      const rootDecl = await h.runTool("graph_declare", {
        declaration: {
          version: 3,
          name: "g-root",
          nodes: [{ id: "eng", agent: "engineer", prompt: "Build it", outcomes: [{ id: "done" }] }],
          edges: [],
        },
      }, h.rootAgent);
      expect(JSON.stringify(rootDecl)).toContain('"kind":"started"');
      await h.waitForSpawnCount(1);
      const engWorker = h.spawned[0]!;
      expect(engWorker.provider).toBe("engineer");

      // Engineer role prompt exposes its direct child `engineer--lead`, NOT public top-level agents.
      const engRoleText = engWorker.sections.find(s => s.name === "rolebox:role")!.text({});
      expect(engRoleText).toContain("## Available sub-agents");
      expect(engRoleText).toContain("engineer--lead");
      expect(engRoleText).not.toContain("engineer--lead--executor");
      expect(engRoleText).not.toContain("## Available public agents");

      // 2. Engineer (running as a worker) CANNOT delegate laterally back to top-level `emperor` or `engineer`.
      const lateralRefused = await h.runTool("graph_declare", {
        declaration: {
          version: 3,
          name: "g-lateral",
          nodes: [{ id: "back", agent: "emperor", prompt: "Loop back", outcomes: [{ id: "done" }] }],
          edges: [],
        },
      }, engWorker.agent);
      expect(String(lateralRefused)).toContain("graph_declare refused");
      expect(String(lateralRefused)).toContain("direct child subagents");
    } finally {
      await h.dispose();
    }
  });

  it("declares nested sub-graphs and grants independent tool permissions at each level", async () => {
    const h = await bootDelegationHarness({
      rootPrefix: "dsh-multilevel-",
      roles: MULTI_LEVEL_ROLES,
      rootSessionId: "session-root",
      nativeTools: ["read", "bash"],
      rootFollowup: true,
      workerPresetCtx: true,
      exposeToolExecute: true,
    });
    try {
      const rootDecl = await h.runTool("graph_declare", {
        declaration: {
          version: 3,
          name: "g-root",
          nodes: [{ id: "eng", agent: "engineer", prompt: "Build it", outcomes: [{ id: "done" }] }],
          edges: [],
        },
      }, h.rootAgent);
      expect(JSON.stringify(rootDecl)).toContain('"kind":"started"');
      await h.waitForSpawnCount(1);
      const engWorker = h.spawned[0]!;

      // 3. Engineer declares sub-graph `g-eng` targeting `engineer--lead`.
      const engDecl = await h.runTool("graph_declare", {
        declaration: {
          version: 3,
          name: "g-eng",
          nodes: [{ id: "lead", agent: "engineer--lead", prompt: "Lead it", outcomes: [{ id: "done" }] }],
          edges: [],
        },
      }, engWorker.agent);
      expect(JSON.stringify(engDecl)).toContain('"kind":"started"');
      await h.waitForSpawnCount(2);
      const leadWorker = h.spawned[1]!;
      expect(leadWorker.provider).toBe("engineer--lead");

      // Lead has `tools: { "*": false, read: true }`: read allowed, bash denied, graph_declare allowed!
      expect(h.guards.some(g => g({ name: "read", agent: leadWorker.agent }))).toBe(false);
      expect(h.guards.some(g => g({ name: "bash", agent: leadWorker.agent })?.includes("was refused"))).toBe(true);
      expect(h.guards.some(g => g({ name: "graph_declare", agent: leadWorker.agent }))).toBe(false);

      // 4. Lead declares sub-graph `g-lead` targeting `engineer--lead--executor`.
      const leadDecl = await h.runTool("graph_declare", {
        declaration: {
          version: 3,
          name: "g-lead",
          nodes: [{ id: "exec", agent: "engineer--lead--executor", prompt: "Run bash", outcomes: [{ id: "done" }] }],
          edges: [],
        },
      }, leadWorker.agent);
      expect(JSON.stringify(leadDecl)).toContain('"kind":"started"');
      await h.waitForSpawnCount(3);
      const execWorker = h.spawned[2]!;
      expect(execWorker.provider).toBe("engineer--lead--executor");

      // Executor has `tools: { "*": false, bash: true }`: receives `bash` from full preset catalog
      // despite Lead only having `read`, and as a leaf is refused `graph_declare` and `graph_wait`!
      expect(h.guards.some(g => g({ name: "bash", agent: execWorker.agent }))).toBe(false);
      expect(h.guards.some(g => g({ name: "read", agent: execWorker.agent })?.includes("was refused"))).toBe(true);
      expect(h.guards.some(g => g({ name: "graph_declare", agent: execWorker.agent })?.includes("Graph workers may only"))).toBe(true);
      expect(h.guards.some(g => g({ name: "graph_wait", agent: execWorker.agent })?.includes("Graph workers may only"))).toBe(true);
    } finally {
      await h.dispose();
    }
  });

  it("runs the full emperor -> engineer -> lead -> executor flow with graph_wait and bottom-up settlement", async () => {
    const h = await bootDelegationHarness({
      rootPrefix: "dsh-multilevel-",
      roles: MULTI_LEVEL_ROLES,
      rootSessionId: "session-root",
      nativeTools: ["read", "bash"],
      rootFollowup: true,
      workerPresetCtx: true,
      exposeToolExecute: true,
    });
    try {
      const rootDecl = await h.runTool("graph_declare", {
        declaration: {
          version: 3,
          name: "g-root",
          nodes: [{ id: "eng", agent: "engineer", prompt: "Build it", outcomes: [{ id: "done" }] }],
          edges: [],
        },
      }, h.rootAgent);
      expect(JSON.stringify(rootDecl)).toContain('"kind":"started"');
      await h.waitForSpawnCount(1);
      const engWorker = h.spawned[0]!;

      const engDecl = await h.runTool("graph_declare", {
        declaration: {
          version: 3,
          name: "g-eng",
          nodes: [{ id: "lead", agent: "engineer--lead", prompt: "Lead it", outcomes: [{ id: "done" }] }],
          edges: [],
        },
      }, engWorker.agent);
      expect(JSON.stringify(engDecl)).toContain('"kind":"started"');
      await h.waitForSpawnCount(2);
      const leadWorker = h.spawned[1]!;
      const engWaitPromise = h.runTool("graph_wait", { graph_id: "g-eng", timeout_ms: 5_000 }, engWorker.agent);

      const leadDecl = await h.runTool("graph_declare", {
        declaration: {
          version: 3,
          name: "g-lead",
          nodes: [{ id: "exec", agent: "engineer--lead--executor", prompt: "Run bash", outcomes: [{ id: "done" }] }],
          edges: [],
        },
      }, leadWorker.agent);
      expect(JSON.stringify(leadDecl)).toContain('"kind":"started"');
      await h.waitForSpawnCount(3);
      const execWorker = h.spawned[2]!;
      const leadWaitPromise = h.runTool("graph_wait", { graph_id: "g-lead", timeout_ms: 5_000 }, leadWorker.agent);

      // 5. Settle bottom-up: executor -> lead -> engineer -> emperor.
      const execSubmit = await h.runTool("graph_submit_outcome", {
        graph_id: "g-lead",
        node_id: "exec",
        outcome_id: "done",
        credential: extractCredential(execWorker.request.prompt),
        data: { exitCode: 0 },
      }, execWorker.agent);
      expect(JSON.stringify(execSubmit)).toContain('"decision":"accepted"');
      execWorker.settle("completed");

      const leadWait = await leadWaitPromise;
      expect(JSON.stringify(leadWait)).toContain('"status":"complete"');
      expect(JSON.stringify(leadWait)).toContain('"exitCode":0');

      const leadSubmit = await h.runTool("graph_submit_outcome", {
        graph_id: "g-eng",
        node_id: "lead",
        outcome_id: "done",
        credential: extractCredential(leadWorker.request.prompt),
        data: { verified: true },
      }, leadWorker.agent);
      expect(JSON.stringify(leadSubmit)).toContain('"decision":"accepted"');
      leadWorker.settle("completed");

      const engWait = await engWaitPromise;
      expect(JSON.stringify(engWait)).toContain('"status":"complete"');
      expect(JSON.stringify(engWait)).toContain('"verified":true');

      const engSubmit = await h.runTool("graph_submit_outcome", {
        graph_id: "g-root",
        node_id: "eng",
        outcome_id: "done",
        credential: extractCredential(engWorker.request.prompt),
        data: { shipped: true },
      }, engWorker.agent);
      expect(JSON.stringify(engSubmit)).toContain('"decision":"accepted"');
      engWorker.settle("completed");

      // Wait for GraphNotifications drain: root session receives completion notice,
      // while worker sessions (which observed via graph_wait) receive no spurious followup notices.
      await vi.waitFor(() => expect(
        h.injectedMessages.some(m => m.sessionId === h.rootSessionId && m.text.includes("g-root")),
      ).toBe(true));
      expect(h.injectedMessages.some(m => m.sessionId === engWorker.id)).toBe(false);
      expect(h.injectedMessages.some(m => m.sessionId === leadWorker.id)).toBe(false);
    } finally {
      await h.dispose();
    }
  });

  it("registers rb_graph_* aliases and authorizes only safe delegation aliases for workers", async () => {
    const h = await bootDelegationHarness({
      rootPrefix: "rolebox-dsh-collision-",
      roles: COLLIDING_ALIAS_ROLES,
      workspaceRealpath: true,
      rootSessionId: "dsh-collision-root",
      collidingHostTools: ["graph_declare", "graph_wait", "graph_status", "graph_control", "graph_audit"],
    });
    try {
      // Rolebox registered rb_graph_* aliases because host already owned graph_*.
      expect(h.tools.has("rb_graph_declare")).toBe(true);
      expect(h.tools.has("rb_graph_wait")).toBe(true);
      expect(h.tools.has("rb_graph_status")).toBe(true);
      expect(h.tools.has("rb_graph_control")).toBe(true);
      expect(h.tools.has("graph_submit_outcome")).toBe(true);

      // Root calls rb_graph_declare to dispatch `engineer`.
      const rootDecl = await h.tools.get("rb_graph_declare")!.execute({
        declaration: {
          version: 3,
          name: "g-collision",
          nodes: [{ id: "eng", agent: "engineer", prompt: "Build", outcomes: [{ id: "done" }] }],
          edges: [],
        },
      }, { agent: h.rootAgent, callId: "c1", rootCallId: "c1", signal: new AbortController().signal, deferContext() {}, concludeTurn() {} } as never);
      expect(JSON.stringify(rootDecl)).toContain('"kind":"started"');
      const engWorker = h.spawned[0]!;
      expect(engWorker.provider).toBe("engineer");

      // Delegating worker is authorized for rb_graph_* delegation tools & graph_submit_outcome,
      // NOT colliding host graph_* tools or rb_graph_audit.
      for (const allowed of ["graph_submit_outcome", "rb_graph_declare", "rb_graph_wait", "rb_graph_status", "rb_graph_control"]) {
        expect(h.guardCheck(allowed, engWorker.agent)).toBeUndefined();
      }
      for (const refused of ["graph_declare", "graph_wait", "graph_status", "graph_control", "graph_audit", "rb_graph_audit"]) {
        expect(String(h.guardCheck(refused, engWorker.agent))).toContain("refused");
      }
    } finally {
      await h.dispose();
    }
  });

  it("prompts workers with rb_graph_* aliases rather than colliding host graph_* names", async () => {
    const h = await bootDelegationHarness({
      rootPrefix: "rolebox-dsh-collision-",
      roles: COLLIDING_ALIAS_ROLES,
      workspaceRealpath: true,
      rootSessionId: "dsh-collision-root",
      collidingHostTools: ["graph_declare", "graph_wait", "graph_status", "graph_control", "graph_audit"],
    });
    try {
      const rootDecl = await h.tools.get("rb_graph_declare")!.execute({
        declaration: {
          version: 3,
          name: "g-collision",
          nodes: [{ id: "eng", agent: "engineer", prompt: "Build", outcomes: [{ id: "done" }] }],
          edges: [],
        },
      }, { agent: h.rootAgent, callId: "c1", rootCallId: "c1", signal: new AbortController().signal, deferContext() {}, concludeTurn() {} } as never);
      expect(JSON.stringify(rootDecl)).toContain('"kind":"started"');
      const engWorker = h.spawned[0]!;

      // Prompts reference rb_graph_* aliases rather than colliding host names.
      const execPromptText = engWorker.request.prompt.map(b => b.text).join("\n");
      expect(execPromptText).toContain("rb_graph_declare");
      expect(execPromptText).toContain("rb_graph_wait");
      expect(execPromptText).toContain("graph_submit_outcome");
      const roleSection = engWorker.sections.find(s => s.name === "rolebox:role")!.text({ agent: engWorker.agent });
      expect(roleSection).toContain("rb_graph_declare");
      expect(roleSection).toContain("rb_graph_wait");
      expect(roleSection).toContain("graph_submit_outcome");
    } finally {
      await h.dispose();
    }
  });
});
