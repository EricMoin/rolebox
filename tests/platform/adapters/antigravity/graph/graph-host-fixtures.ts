/**
 * Shared fixtures for the Antigravity graph host tests.
 *
 * Every case drives the real `AntigravityGraphHost` (and, in ConversationService
 * mode, the real `AntigravityConversationClient` over a fake fetch) against
 * isolated state/store directories. This module owns only the setup: roles,
 * canonical contexts, tool-result parsing, hook invocation and the fake
 * ConversationService transport. Assertions stay in the test files.
 */

import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync, rmSync } from "node:fs";
import type { ResolvedRole } from "../../../../../src/types.ts";
import type {
  CanonicalToolContext,
  CanonicalToolDef,
  ToolResult,
} from "../../../../../src/platform/types.ts";
import {
  AntigravityConversationClient,
  type FetchLike,
} from "../../../../../src/platform/adapters/antigravity/conversation-client.ts";
import { AntigravitySessionStateStore } from "../../../../../src/platform/adapters/antigravity/hooks/state.ts";
import {
  handleAntigravityHook,
  type AntigravityHookInput,
  type AntigravityHookOutput,
} from "../../../../../src/platform/adapters/antigravity/hooks/handler.ts";
import { AntigravitySessionAdapter } from "../../../../../src/platform/adapters/antigravity/session.ts";
import {
  AntigravityGraphHost,
  type AntigravitySubagentDispatch,
} from "../../../../../src/platform/adapters/antigravity/graph/graph-host.ts";

export const leadRole: ResolvedRole = {
  id: "lead",
  config: {
    name: "Lead",
    description: "Coordinates work.",
    prompt: "Coordinate workers.",
    model: "pro",
  },
  prompt: "Coordinate workers.",
  skills: [],
  functions: [],
  references: [],
  subagents: [
    {
      id: "lead--worker",
      parentId: "lead",
      inheritedFrom: {},
      config: {
        name: "Worker",
        description: "Direct private worker.",
        prompt: "Do the assigned task.",
        model: "flash",
      },
      prompt: "Do the assigned task.",
      skills: [],
      functions: [],
      references: [],
      subagents: [],
    },
    {
      id: "lead--reviewer",
      parentId: "lead",
      inheritedFrom: {},
      config: {
        name: "Read Only Reviewer",
        description: "Direct read-only verifier.",
        prompt: "Review without editing files.",
        model: "pro",
        tools: { edit: false, write: false, bash: false },
      },
      prompt: "Review without editing files.",
      skills: [],
      functions: [],
      references: [],
      subagents: [],
    },
  ],
};

export const otherRole: ResolvedRole = {
  id: "other",
  config: {
    name: "Other",
    description: "Unrelated role.",
    prompt: "Other prompt.",
  },
  prompt: "Other prompt.",
  skills: [],
  functions: [],
  references: [],
  subagents: [
    {
      id: "other--secret",
      parentId: "other",
      inheritedFrom: {},
      config: {
        name: "Secret",
        description: "Foreign private child.",
        prompt: "Private.",
      },
      prompt: "Private.",
      skills: [],
      functions: [],
      references: [],
      subagents: [],
    },
    {
      id: "lead--reviewer",
      parentId: "lead",
      inheritedFrom: {},
      config: {
        name: "Read Only Reviewer",
        description: "Direct read-only verifier.",
        prompt: "Review without editing files.",
        model: "pro",
        tools: { edit: false, write: false, bash: false },
      },
      prompt: "Review without editing files.",
      skills: [],
      functions: [],
      references: [],
      subagents: [],
    },
  ],
};

export function makeContext(
  sessionID: string,
  agent: string,
  directory: string,
): CanonicalToolContext {
  return {
    sessionID,
    messageID: "msg-1",
    agent,
    directory,
    worktree: directory,
    abort: new AbortController().signal,
    metadata() {},
    async ask() {},
  };
}

export function parseToolResult<T>(result: ToolResult): T {
  return JSON.parse(typeof result === "string" ? result : result.output) as T;
}

type ToolArgs = Parameters<CanonicalToolDef["execute"]>[0];

export async function executeToolRaw(
  tools: Record<string, CanonicalToolDef>,
  name: string,
  args: ToolArgs,
  context: CanonicalToolContext,
): Promise<ToolResult> {
  const tool = tools[name];
  if (tool === undefined) throw new Error("fixture: missing tool " + name);
  return tool.execute(args, context);
}

export async function executeToolJson<T>(
  tools: Record<string, CanonicalToolDef>,
  name: string,
  args: ToolArgs,
  context: CanonicalToolContext,
): Promise<T> {
  return parseToolResult<T>(await executeToolRaw(tools, name, args, context));
}

/** Tracked temp directories removed at the end of each test that owns them. */
export function makeTrackedTempDirs(): {
  readonly make: (prefix: string) => string;
  readonly cleanup: () => void;
} {
  const dirs: string[] = [];
  return {
    make(prefix: string): string {
      const dir = mkdtempSync(join(tmpdir(), prefix));
      dirs.push(dir);
      return dir;
    },
    cleanup(): void {
      for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
    },
  };
}

export interface GraphHostHarnessOptions {
  readonly workspaceDir: string;
  readonly stateDir: string;
  readonly storeRoot: string;
  readonly roles?: readonly ResolvedRole[];
  readonly stateStore?: AntigravitySessionStateStore;
  readonly fetch?: FetchLike;
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Applied to both the session adapter and the graph host when set. */
  readonly pollIntervalMs?: number;
  readonly sessionPollIntervalMs?: number;
  readonly hostPollIntervalMs?: number;
  readonly launchTtlMs?: number;
}

export interface GraphHostHarness {
  readonly workspaceDir: string;
  readonly stateStore: AntigravitySessionStateStore;
  readonly sessions: AntigravitySessionAdapter;
  readonly graphHost: AntigravityGraphHost;
  readonly roles: readonly ResolvedRole[];
  readonly loadRoles: () => Promise<ResolvedRole[]>;
  readonly hook: (input: AntigravityHookInput) => Promise<AntigravityHookOutput>;
  readonly context: (sessionID: string, agent: string) => CanonicalToolContext;
  close(): void;
}

/** One real host over the given isolated directories and session transport. */
export function openGraphHostHarness(options: GraphHostHarnessOptions): GraphHostHarness {
  const roles = options.roles ?? [leadRole, otherRole];
  const stateStore =
    options.stateStore ?? new AntigravitySessionStateStore({ stateDir: options.stateDir });
  const client =
    options.fetch === undefined
      ? undefined
      : new AntigravityConversationClient({
          address: "127.0.0.1:5387",
          csrfToken: "csrf",
          fetch: options.fetch,
        });
  const sessionPollIntervalMs = options.sessionPollIntervalMs ?? options.pollIntervalMs;
  const hostPollIntervalMs = options.hostPollIntervalMs ?? options.pollIntervalMs;
  const sessions = new AntigravitySessionAdapter({
    directory: options.workspaceDir,
    roles: [...roles],
    stateStore,
    ...(client === undefined ? {} : { client }),
    ...(options.env === undefined ? {} : { env: options.env }),
    ...(sessionPollIntervalMs === undefined ? {} : { pollIntervalMs: sessionPollIntervalMs }),
  });
  const graphHost = new AntigravityGraphHost({
    directory: options.workspaceDir,
    storeRoot: options.storeRoot,
    roles: [...roles],
    sessions,
    ...(options.env === undefined ? {} : { env: options.env }),
    ...(hostPollIntervalMs === undefined ? {} : { pollIntervalMs: hostPollIntervalMs }),
    ...(options.launchTtlMs === undefined ? {} : { launchTtlMs: options.launchTtlMs }),
  });
  const loadRoles = async (): Promise<ResolvedRole[]> => [...roles];
  let closed = false;
  return {
    workspaceDir: options.workspaceDir,
    stateStore,
    sessions,
    graphHost,
    roles,
    loadRoles,
    hook: (input) => handleAntigravityHook(input, { stateStore, loadRoles }),
    context: (sessionID, agent) => makeContext(sessionID, agent, options.workspaceDir),
    close() {
      if (closed) return;
      closed = true;
      graphHost.close();
      sessions.close();
    },
  };
}

export interface CreatedConversationPrompt {
  readonly id: string;
  readonly model?: string;
  readonly text: string;
}

export interface ConversationServiceFixture {
  readonly fetch: FetchLike;
  readonly createdPrompts: CreatedConversationPrompt[];
  readonly deletedIds: string[];
  setWorkerDone(done: boolean): void;
}

/**
 * The fake ConversationService transport: CreateConversation records the
 * delivered prompt/model, GetConversation reflects the workerDone switch, and
 * DeleteConversation is accepted only when the case exercises cleanup.
 */
export function makeConversationServiceFetch(options: {
  readonly conversationId?: string | ((index: number) => string);
  readonly handleDelete?: boolean;
} = {}): ConversationServiceFixture {
  const createdPrompts: CreatedConversationPrompt[] = [];
  const deletedIds: string[] = [];
  let workerDone = false;
  const nextId = (): string => {
    const index = createdPrompts.length + 1;
    if (typeof options.conversationId === "function") return options.conversationId(index);
    return options.conversationId ?? `worker-conv-${index}`;
  };
  const fetch: FetchLike = async (url, init) => {
    const body = init?.body ? (JSON.parse(init.body) as Record<string, unknown>) : {};
    if (url.endsWith("/CreateConversation")) {
      const id = nextId();
      const promptItems = Array.isArray(body.prompt) ? body.prompt : [];
      const text = typeof promptItems[0]?.text === "string" ? promptItems[0].text : "";
      createdPrompts.push({
        id,
        model: typeof body.model === "string" ? body.model : undefined,
        text,
      });
      return {
        ok: true,
        status: 200,
        statusText: "OK",
        async text() {
          return JSON.stringify({
            conversation: { id, state: { runState: "RUN_STATE_RUNNING" } },
          });
        },
      };
    }
    if (url.endsWith("/GetConversation")) {
      const id = typeof body.conversationId === "string" ? body.conversationId : nextId();
      return {
        ok: true,
        status: 200,
        statusText: "OK",
        async text() {
          return JSON.stringify({
            id,
            state: { runState: workerDone ? "RUN_STATE_IDLE" : "RUN_STATE_RUNNING" },
          });
        },
      };
    }
    if (url.endsWith("/DeleteConversation") && options.handleDelete === true) {
      if (typeof body.conversationId === "string") deletedIds.push(body.conversationId);
      return {
        ok: true,
        status: 200,
        statusText: "OK",
        async text() {
          return "{}";
        },
      };
    }
    return { ok: false, status: 404, statusText: "Not Found", async text() { return ""; } };
  };
  return {
    fetch,
    createdPrompts,
    deletedIds,
    setWorkerDone(done) {
      workerDone = done;
    },
  };
}

export interface HostDrivenSingleDeclaration {
  readonly execution_mode?: string;
  readonly pending_subagent_dispatches: AntigravitySubagentDispatch[];
  readonly graph_id?: string;
}

/** Declare one explicit-completion node as a host-driven subagent graph. */
export async function declareHostDrivenSingle(
  tools: Record<string, CanonicalToolDef>,
  parentCtx: CanonicalToolContext,
  options: {
    readonly name: string;
    readonly nodeId?: string;
    readonly agent?: string;
    readonly prompt?: string;
    readonly timeoutMs?: number;
  },
): Promise<HostDrivenSingleDeclaration> {
  return executeToolJson<HostDrivenSingleDeclaration>(
    tools,
    "graph_declare",
    {
      declaration: {
        version: 3,
        name: options.name,
        nodes: [
          {
            id: options.nodeId ?? "step1",
            agent: options.agent ?? "lead--worker",
            prompt: options.prompt ?? "Work.",
            outcomes: [{ id: "done" }],
            completion: { mode: "explicit" },
            ...(options.timeoutMs === undefined
              ? {}
              : { budget: { timeout_ms: options.timeoutMs } }),
          },
        ],
        edges: [],
      },
    },
    parentCtx,
  );
}
