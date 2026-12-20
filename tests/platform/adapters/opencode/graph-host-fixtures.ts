/**
 * Shared fixtures for the opencode graph host tests.
 *
 * Every case drives a REAL `OpencodeGraphHost` — a real `GraphApplication`, a
 * real `OutcomeHost`, a real SQLite acceptance ledger under a temp-dir store
 * root — over a FAKE session port, so the declared-graph path runs END TO END
 * WITH NO LLM: a graph is declared through the shipped `graph_declare` tool from
 * a parent session, the delivery creates a worker session and hands it the
 * attempt prompt (the ONE channel the credential travels over), and the WORKER
 * SESSION settles its own attempt through `graph_submit_outcome`. The
 * authoritative answer is then read back through `graph_status`.
 *
 * NOTHING HERE TOUCHES THE REAL USER DATA DIR: `ROLEBOX_DATA_DIR` is pointed at
 * a temp dir in `beforeEach` and restored in `afterEach`, every host is closed
 * before its temp dir is removed, and the store root each host opens is
 * `graphStoreRoot(getDataDir(), workspace)` — the host's OWN root, deliberately
 * outside the workspace (src/graph/store/schema.ts:58-60). CI asserts a clean
 * tree, so nothing outside those temp dirs is written.
 *
 * The cases are split by responsibility across sibling files that all call
 * `installGraphHostFixture()`: `graph-host.test.ts` (tool face),
 * `graph-host-observation.test.ts` (observation outcomes and degradation),
 * `graph-host-delivery.test.ts` (cancel, delivery failures, post-end reads,
 * watch/cache lifecycle) and `graph-host-notifications.test.ts` (wake-up
 * channel).
 */

import { afterEach, beforeEach, expect, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { getDataDir } from "../../../../src/cli/paths.ts";
import type { GraphDeclarationV3 } from "../../../../src/graph/compiler/declaration-v3.ts";
import type { OutcomeExecutionCancelProbe } from "../../../../src/graph/outcome/cancel.ts";
import type { OutcomeHostAwaitingCompletion } from "../../../../src/graph/host/outcome-host.ts";
import { GraphStore } from "../../../../src/graph/store/graph-store.ts";
import {
  GRAPH_STORE_TABLES,
  graphStoreRoot,
} from "../../../../src/graph/store/schema.ts";
import {
  openOpencodeGraphHost,
  type OpencodeGraphHost,
  type OpencodeGraphHostOptions,
  type OpencodeGraphSessionPort,
  type OpencodeGraphSessionReading,
} from "../../../../src/platform/adapters/opencode/graph-host.ts";
import type { ISessionClient } from "../../../../src/platform/ports/session-client.ts";
import type { CanonicalToolContext, CanonicalToolDef } from "../../../../src/platform/types.ts";

// ── Declarations ────────────────────────────────────────────────────────────

export const SINGLE_NAME = "opencode.host.single";

/** The one-entry node the delivery test settles: explicit completion, a budget. */
export const SINGLE: GraphDeclarationV3 = {
  version: 3,
  name: SINGLE_NAME,
  nodes: [
    {
      id: "solo",
      agent: "agent.worker",
      prompt: "Do the one thing.",
      outcomes: [{ id: "done" }, { id: "failed" }],
      completion: { mode: "explicit" },
      budget: { timeout_ms: 60_000 },
    },
  ],
  edges: [],
};

/** A second graph the WORKER must not be able to declare. */
export const OTHER: GraphDeclarationV3 = {
  version: 3,
  name: "opencode.host.other",
  nodes: [
    {
      id: "only",
      agent: "agent.other",
      prompt: "Do the other thing.",
      outcomes: [{ id: "done" }],
      completion: { mode: "explicit" },
    },
  ],
  edges: [],
};

/** The natural-completion graph and the operator policy that authorizes it. */
export const NATURAL_NAME = "opencode.host.natural";
const NATURAL_POLICY_ID = "opencode.host.natural-policy";
const NATURAL_POLICY_REVISION = "1";
const NATURAL_POLICY_BODY = {
  version: 1 as const,
  default: "ungranted" as const,
  rules: [{ graphId: NATURAL_NAME, nodeId: "solo", outcome: "done", decision: "allow" as const }],
};

export const NATURAL: GraphDeclarationV3 = {
  version: 3,
  name: NATURAL_NAME,
  nodes: [
    {
      id: "solo",
      agent: "agent.worker",
      prompt: "Do the natural thing.",
      outcomes: [{ id: "done" }],
      completion: { mode: "natural", outcome: "done" },
      budget: { timeout_ms: 60_000 },
    },
  ],
  edges: [],
  completion_policy: { id: NATURAL_POLICY_ID, revision: NATURAL_POLICY_REVISION },
};

export const NATURAL_ENV: Readonly<Record<string, string>> = {
  ROLEBOX_GRAPH_COMPLETION_POLICIES: JSON.stringify({
    declare: [{ id: NATURAL_POLICY_ID, revision: NATURAL_POLICY_REVISION, body: NATURAL_POLICY_BODY }],
    authorize: [NATURAL_POLICY_ID + "@" + NATURAL_POLICY_REVISION],
  }),
};

// ── Temp dirs and lifecycle ─────────────────────────────────────────────────

const tmpDirs: string[] = [];
const hosts: OpencodeGraphHost[] = [];
let previousDataDir: string | undefined;

export function makeTmpDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

/** Register the shared per-test lifecycle in a test file. */
export function installGraphHostFixture(): void {
  beforeEach(() => {
    previousDataDir = process.env.ROLEBOX_DATA_DIR;
    process.env.ROLEBOX_DATA_DIR = makeTmpDir("opencode-graph-host-data-");
  });

  afterEach(() => {
    vi.restoreAllMocks();
    for (const host of hosts.splice(0)) host.close();
    if (previousDataDir === undefined) delete process.env.ROLEBOX_DATA_DIR;
    else process.env.ROLEBOX_DATA_DIR = previousDataDir;
    for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });
}

// ── The session double ──────────────────────────────────────────────────────

/** A prompt one fake session received. */
export interface DeliveredPrompt {
  readonly sessionID: string;
  readonly text: string;
  readonly agent?: string;
}

export interface FakeSessionOptions {
  /** Omit the port's `wait` (a host with no turn-end call at all). */
  readonly noWait?: boolean;
  /** Omit the port's `status` (a host with no live status read). */
  readonly noStatus?: boolean;
  /** Omit the port's `interrupt` (a host that cannot stop a turn). */
  readonly noInterrupt?: boolean;
  /**
   * The reading this fake answers, defaults to an idle state with no outcome.
   *
   * It is the port's OWN shape (`OpencodeGraphSessionReading`): a state, and —
   * on a platform that records one — the session's terminal outcome.
   */
  readonly status?: (sessionID: string) => Promise<OpencodeGraphSessionReading | null>;
  /** The interrupt answer, defaults to `true`. */
  readonly interrupt?: (sessionID: string) => Promise<boolean>;
  /** The create answer, defaults to one fresh session id per call. */
  readonly create?: (input: { directory: string; agent?: string }) => Promise<{ id: string } | null>;
  /** The prompt answer, defaults to accepted (`true`). */
  readonly prompt?: (input: { sessionID: string; text: string; agent?: string }) => Promise<boolean>;
}

export interface FakeSession {
  readonly port: OpencodeGraphSessionPort;
  /** Every deliver prompt this session received, in order. */
  readonly prompts: DeliveredPrompt[];
  /** Every create call, in order. */
  readonly createCalls: Array<{ directory: string; agent?: string }>;
  /** Every non-null id returned by create, in order. */
  readonly createdIds: string[];
  /** Every interrupt this session was asked for. */
  readonly interrupted: string[];
  /** Resolve every armed wait for one session (the platform's turn-end signal). */
  endTurn(sessionID: string): void;
}

let sessionCounter = 0;

export function makeSession(options: FakeSessionOptions = {}): FakeSession {
  sessionCounter += 1;
  const prompts: DeliveredPrompt[] = [];
  const createCalls: Array<{ directory: string; agent?: string }> = [];
  const createdIds: string[] = [];
  const interrupted: string[] = [];
  const waits: Array<{ sessionID: string; resolve: () => void }> = [];
  const defaultId = "ses_worker_" + String(sessionCounter);
  const create = options.create;
  const status = options.status;
  const interrupt = options.interrupt;
  const prompt = options.prompt;
  const port: OpencodeGraphSessionPort = {
    create: async (input) => {
      createCalls.push(input);
      const result = create !== undefined ? await create(input) : { id: defaultId };
      if (result !== null) createdIds.push(result.id);
      return result;
    },
    prompt: async (input) => {
      prompts.push(
        input.agent === undefined
          ? { sessionID: input.sessionID, text: input.text }
          : { sessionID: input.sessionID, text: input.text, agent: input.agent },
      );
      if (prompt !== undefined) return prompt(input);
      return true;
    },
    // The wait resolves ONLY when a case ends the turn: a fake that resolved on
    // its own would be a fabricated end signal.
    ...(options.noWait === true
      ? {}
      : {
          wait: (input: { sessionID: string }) =>
            new Promise<void>((resolve) => {
              waits.push({ sessionID: input.sessionID, resolve });
            }),
        }),
    ...(options.noStatus === true
      ? {}
      : {
          status: (input: { sessionID: string }) =>
            status === undefined
              ? Promise.resolve<OpencodeGraphSessionReading>({ state: "idle" })
              : status(input.sessionID),
        }),
    ...(options.noInterrupt === true
      ? {}
      : {
          interrupt: (input: { sessionID: string }) => {
            interrupted.push(input.sessionID);
            return interrupt === undefined ? Promise.resolve(true) : interrupt(input.sessionID);
          },
        }),
  };
  return {
    port,
    prompts,
    createCalls,
    createdIds,
    interrupted,
    endTurn(sessionID: string): void {
      for (const wait of waits.splice(0)) {
        if (wait.sessionID === sessionID) wait.resolve();
        else waits.push(wait);
      }
    },
  };
}

// ── Tool driving ────────────────────────────────────────────────────────────

/** A canonical tool context, as a platform hands one to a tool call. */
export function makeContext(
  sessionID: string,
  agent: string,
  directory: string,
): CanonicalToolContext {
  return {
    sessionID,
    messageID: "m1",
    agent,
    directory,
    worktree: directory,
    abort: new AbortController().signal,
    metadata: () => {},
    ask: async () => {},
  };
}

/** Call one tool and return its raw (string) result. */
export async function callTool(
  tools: Record<string, CanonicalToolDef>,
  name: string,
  args: Record<string, unknown>,
  context: CanonicalToolContext,
): Promise<string> {
  const def = tools[name];
  if (def === undefined) throw new Error("fixture: no tool " + name);
  return String(await def.execute(args, context));
}

/**
 * One `graph_status format=json` reading, as much of it as these cases read.
 *
 * THE RENDERED SNAPSHOT RENAMES `nodeId` TO `node_id`
 * (src/graph/query/render.ts:70) — the node's other fields, `attempts` and the
 * run keep their own spelling, so this view copies the renderer's, not the
 * query layer's.
 */
export interface StatusReading {
  readonly phase: string;
  readonly nodes: ReadonlyArray<{
    readonly node_id: string;
    readonly status: string;
    readonly attemptId?: string;
    readonly outcomeId?: string;
  }>;
  /** Every effect of the current run that has not settled (render.ts:78). */
  readonly unsettled_effects?: ReadonlyArray<{
    readonly effectId: string;
    readonly status: string;
  }>;
  /**
   * The run's recorded control decisions — a node-scoped `failure` recorded on
   * an attempt is visible here, which is how these cases read "the attempt was
   * reported as a failed execution" WITHOUT touching private host state.
   */
  readonly decisions?: ReadonlyArray<{
    readonly nodeId: string;
    readonly attemptId: string;
    readonly command: string;
    readonly reason: string;
  }>;
}

export async function readStatus(
  tools: Record<string, CanonicalToolDef>,
  graphId: string,
  context: CanonicalToolContext,
): Promise<StatusReading> {
  return JSON.parse(
    await callTool(tools, "graph_status", { graph_id: graphId, format: "json" }, context),
  ) as StatusReading;
}

/**
 * Poll `graph_status` until it shows what a platform signal is supposed to have
 * caused. The settlement paths are asynchronous, so the reading is POLLED for
 * (bounded, never slept on) instead of asserted on a guess.
 */
export async function waitForStatus(
  predicate: (reading: StatusReading) => boolean,
  tools: Record<string, CanonicalToolDef>,
  graphId: string,
  context: CanonicalToolContext,
  label: string,
): Promise<StatusReading> {
  let last: StatusReading | undefined;
  try {
    await expect.poll(async () => {
      last = await readStatus(tools, graphId, context);
      return predicate(last);
    }, { timeout: 2000, interval: 5 }).toBe(true);
  } catch (error) {
    throw new Error("fixture: timed out waiting for " + label, { cause: error });
  }
  return last!;
}

export function nodeOf(reading: StatusReading, nodeId: string): StatusReading["nodes"][number] {
  const found = reading.nodes.find((node) => node.node_id === nodeId);
  if (found === undefined) throw new Error("fixture: no status entry for node " + nodeId);
  return found;
}

/** Poll a predicate that a platform signal settles asynchronously. */
export async function waitFor(predicate: () => boolean, label: string): Promise<void> {
  try {
    await expect.poll(predicate, { timeout: 5000, interval: 2 }).toBe(true);
  } catch (error) {
    throw new Error("fixture: timed out waiting for " + label, { cause: error });
  }
}

/**
 * Let every microtask and immediate a settlement started run to completion
 * without depending on a wall-clock sleep window.
 */
export async function settleWindow(): Promise<void> {
  for (let turn = 0; turn < 4; turn += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

export function deferred<T>(): { readonly promise: Promise<T>; resolve(value: T): void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((accept) => {
    resolve = accept;
  });
  return { promise, resolve };
}

/** The durable execution row for the single-node fixture's dispatch effect. */
export function executionRow(
  workspace: string,
  graphId: string,
): { state: string; execution_id: string | null; refused_kind: string | null } | undefined {
  const store = GraphStore.openFile(graphStoreRoot(getDataDir(), workspace));
  try {
    const rows = store.all(
      `SELECT state, execution_id, refused_kind FROM ${GRAPH_STORE_TABLES.executions} WHERE graph_id = ? AND effect_id = ?`,
      graphId,
      "dispatch:solo#1",
    ) as Array<{ state: string; execution_id: string | null; refused_kind: string | null }>;
    return rows[0];
  } finally {
    store.close();
  }
}

/** Rows from the host-owned graph store, for the durable facts these cases read. */
export function readStoreRows<T>(
  workspace: string,
  sql: string,
  ...params: unknown[]
): T[] {
  const store = GraphStore.openFile(graphStoreRoot(getDataDir(), workspace));
  try {
    return store.all(sql, ...params) as T[];
  } finally {
    store.close();
  }
}

/** The cached terminal observation row for one execution, when it was recorded. */
export function executionObservation(
  workspace: string,
  executionId: string,
): { outcome: string; reason: string; observed_at: number } | undefined {
  return readStoreRows<{ outcome: string; reason: string; observed_at: number }>(
    workspace,
    `SELECT outcome, reason, observed_at FROM ${GRAPH_STORE_TABLES.executionObservations} WHERE execution_id = ?`,
    executionId,
  )[0];
}

// ── Host fixtures ───────────────────────────────────────────────────────────

export function track(host: OpencodeGraphHost): OpencodeGraphHost {
  hosts.push(host);
  return host;
}

/** One host over a fresh workspace and the host-owned store root for it. */
export function openHost(
  session: FakeSession,
  options: {
    workspace?: string;
    sessionEndFeed?: boolean;
    /** The declaring session's wake-up channel. Absent → the host installs none. */
    notifyClient?: Pick<ISessionClient, "prompt">;
    /** Whether this port's read names a terminal outcome (the v2 shape). */
    sessionOutcomeRead?: boolean;
    maxTrackedSessions?: number;
    workerTools?: OpencodeGraphHostOptions["workerTools"];
    /** The capability-set environment the host reads at open. */
    env?: Readonly<Record<string, string | undefined>>;
  } = {},
): { readonly host: OpencodeGraphHost; readonly workspace: string } {
  const workspace = options.workspace ?? makeTmpDir("opencode-graph-ws-");
  const host = track(
    openOpencodeGraphHost({
      workspaceDir: workspace,
      storeRoot: graphStoreRoot(getDataDir(), workspace),
      session: session.port,
      env: options.env ?? {},
      ...(options.sessionEndFeed === true ? { sessionEndFeed: true } : {}),
      ...(options.notifyClient === undefined ? {} : { notifyClient: options.notifyClient }),
      ...(options.sessionOutcomeRead === true ? { sessionOutcomeRead: true } : {}),
      ...(options.maxTrackedSessions === undefined ? {} : { maxTrackedSessions: options.maxTrackedSessions }),
      ...(options.workerTools === undefined ? {} : { workerTools: options.workerTools }),
    }),
  );
  return { host, workspace };
}

/** What one delivered attempt handed its worker. */
export interface Delivery {
  readonly graphId: string;
  readonly workerSession: string;
  readonly credential: string;
  readonly text: string;
}

/**
 * Declare a graph from a PARENT session and wait for its delivery to be
 * prompted, returning the worker session and the credential the prompt carried.
 */
export async function declareAndDeliver(
  host: OpencodeGraphHost,
  session: FakeSession,
  workspace: string,
  declaration: GraphDeclarationV3 = SINGLE,
): Promise<Delivery> {
  const tools = host.createTools();
  const parent = makeContext("session-parent", "agent.parent", workspace);
  const declared = JSON.parse(
    await callTool(tools, "graph_declare", { declaration }, parent),
  ) as { persisted: boolean; start: { kind: string }; graph_id: string };
  expect(declared.persisted).toBe(true);
  expect(declared.start.kind).toBe("started");
  await waitFor(() => session.prompts.length === 1, "the delivery prompt for " + declaration.name);
  const prompt = session.prompts[0];
  if (prompt === undefined) throw new Error("fixture: no prompt was delivered");
  const credential = /credential: (\S+)/.exec(prompt.text)?.[1];
  if (credential === undefined) {
    throw new Error("fixture: the delivery prompt carried no credential");
  }
  return { graphId: declared.graph_id, workerSession: prompt.sessionID, credential, text: prompt.text };
}

/**
 * Settle the delivered single-node attempt with `done`, FROM THE WORKER SESSION,
 * carrying back the credential the delivery prompt handed it.
 */
export async function submitDone(
  tools: Record<string, CanonicalToolDef>,
  delivery: Delivery,
  workspace: string,
): Promise<{ readonly decision: string; readonly verdict: string; readonly settled_nodes?: readonly string[] }> {
  return JSON.parse(
    await callTool(
      tools,
      "graph_submit_outcome",
      {
        graph_id: delivery.graphId,
        node_id: "solo",
        outcome_id: "done",
        credential: delivery.credential,
      },
      makeContext(delivery.workerSession, "agent.worker", workspace),
    ),
  ) as { decision: string; verdict: string; settled_nodes?: readonly string[] };
}

/** One attempt the sweep would await, for the watch port. */
export function awaiting(executionId: string): OutcomeHostAwaitingCompletion {
  return {
    graphId: SINGLE_NAME,
    nodeId: "solo",
    attemptId: "solo#1",
    executionId,
    status: "unknown",
    reason: "the sweep could not ask the platform",
  };
}

/** One cancel probe for an attempt the host may or may not be able to name. */
export function cancelProbe(executionId?: string): OutcomeExecutionCancelProbe {
  return {
    effect: { graphId: SINGLE_NAME, effectId: "dispatch:solo#1", attemptId: "solo#1" },
    nodeId: "solo",
    reason: "the operator asked for a stop",
    ...(executionId === undefined ? {} : { execution: { executionId } }),
  };
}

// ── The v2 session double ───────────────────────────────────────────────────

/**
 * An `ISessionClient` as the v2 entry's adapter implements it: `status` answers
 * null (the documented v2 degradation) and `abort` is the platform interrupt.
 * The REAL `Opencode2SessionAdapter` is covered by
 * tests/platform/adapters/opencode2/session.test.ts; this double exists so the v2
 * factory's own wiring (store root, wait passthrough, event feed) is exercised.
 */
export function makeV2Client(): {
  readonly client: ISessionClient;
  readonly wait: (input: { sessionID: string }) => Promise<void>;
  readonly prompts: DeliveredPrompt[];
  readonly sessions: string[];
} {
  const prompts: DeliveredPrompt[] = [];
  const sessions: string[] = [];
  const client: ISessionClient = {
    list: () => Promise.resolve([]),
    get: () => Promise.resolve(null),
    messages: () => Promise.resolve([]),
    children: () => Promise.resolve([]),
    todo: () => Promise.resolve([]),
    diff: () => Promise.resolve([]),
    fork: () => Promise.resolve(null),
    status: () => Promise.resolve(null),
    prompt: (id, options) => {
      prompts.push({
        sessionID: id,
        text: options.parts.map((part) => part.text).join("\n"),
        ...(options.agent === undefined ? {} : { agent: options.agent }),
      });
      return Promise.resolve({ id: "inbox_1" });
    },
    promptSync: () => Promise.resolve(null),
    create: (options) => {
      const id = "ses_v2_" + String(sessions.length + 1);
      sessions.push(id);
      return Promise.resolve({
        id,
        projectID: "project",
        directory: options.directory,
        title: "v2 worker",
        version: "1",
        time: { created: 0, updated: 0 },
      });
    },
    abort: () => Promise.resolve(true),
  };
  return {
    client,
    // The v2 turn-end signal, armed by the delivery and resolved by nothing in
    // this case: a wait that resolved on its own would fabricate an end.
    wait: () => new Promise<void>(() => {}),
    prompts,
    sessions,
  };
}
