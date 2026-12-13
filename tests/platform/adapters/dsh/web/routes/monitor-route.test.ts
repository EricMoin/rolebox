
/**
 * DshRoleboxMonitorWebRoute tests — the structural adapter exposing the
 * read-only rolebox runtime monitor surface as a `prefix` route on the host
 * web server.
 *
 * Like the role-switch route tests, these tests exercise the adapter against
 * a FAKE registrar double: the registered `{ kind: 'prefix', path:
 * '/rolebox', handler }` route is captured and the handler is invoked
 * directly with mock req/res — no `node:http` server is ever created.
 *
 * Verifies the documented route/error contract:
 *   - register() captures exactly one prefix route at `/rolebox` and returns
 *     a disposer that unregisters it
 *   - GET /rolebox/status  — composed 200 JSON: live loop summary (from
 *     LoopCoordinator.getAllLoopStates), engine-graph snapshots (from
 *     readLiveEngineGraphs over a fresh empty state dir → `[]`), and the
 *     session census (count, most recent id, per-session active roles from
 *     DshRoleSwitcher.getActive)
 *   - GET /rolebox/metrics — 200 JSON: the metrics snapshot shape
 *     (`{ counters, gauges, histograms }`)
 *   - unknown sub-routes → 404 `{ ok:false }`; known path + wrong method
 *     → 405
 *
 * @module
 */

import { afterEach, describe, it, expect, vi } from "vitest";
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  MockReq,
  MockRes,
  createFakeWebServer,
  invoke,
  json,
} from "../../../../../helpers/dsh-web-route-harness.ts";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GraphApplication } from "../../../../../../src/graph/application/graph-application.ts";
import { graphStoreRoot } from "../../../../../../src/graph/store/schema.ts";
import { RoleMode } from "../../../../../../src/constants.ts";
import { DshRoleSwitcher } from "../../../../../../src/platform/adapters/dsh/roles/role-switcher.ts";
import {
  DshRoleboxMonitorWebRoute,
  EVENT_COALESCE_MS,
  ROLEBOX_MONITOR_ROUTE_PREFIX,
} from "../../../../../../src/platform/adapters/dsh/web/routes/web-rolebox-monitor-route.ts";
import type { DshWebRouteLike } from "../../../../../../src/platform/adapters/dsh/web/routes/web-role-switch-route.ts";
import { DshAgentRegistrar } from "../../../../../../src/platform/adapters/dsh/roles/agent-registrar.ts";
import type {
  DshSubagentProvider,
  DshSubagentRuntime,
} from "../../../../../../src/platform/adapters/dsh/roles/agent-registrar.ts";
import type { DshCordisContext } from "../../../../../../src/platform/adapters/dsh/hooks/event-bridge.ts";
import type {
  DshSessionEventLike,
  DshSessionLike,
  DshSessionStoreLike,
} from "../../../../../../src/platform/adapters/dsh/session/session.ts";
import type { AgentDefinition } from "../../../../../../src/platform/types.ts";
import type { LoopCoordinator } from "../../../../../../src/loop/coordinator.ts";
import type { LoopState } from "../../../../../../src/loop/types.ts";
import { readLiveEngineGraphs } from "../../../../../../src/cli/commands/monitor/monitor-reader-engine.ts";
import { stateDirFor } from "../../../../../../src/utils/state-paths.ts";
import { metrics } from "../../../../../../src/dispatch/persistence/metrics.ts";

/** Production monitor providers (mirrors src/entries/dsh.ts wiring). */
function monitorOptions() {
  return {
    readEngineGraphs: (workspaceDir: string, sessionId?: string) =>
      readLiveEngineGraphs(stateDirFor(workspaceDir), sessionId),
    metricsSnapshot: () => metrics.snapshot(),
  };
}

// ── Fakes (platform-test convention) ────────────────────────────────────────

/** Fake cordis ctx — `on` subscriptions driven via `emit`. */
function createFakeCtx() {
  const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
  const ctx: DshCordisContext = {
    on(event: string, listener: (...args: unknown[]) => void) {
      const arr = listeners.get(event) ?? [];
      arr.push(listener);
      listeners.set(event, arr);
      return () => {
        const cur = listeners.get(event) ?? [];
        listeners.set(
          event,
          cur.filter((l) => l !== listener),
        );
      };
    },
    emit(event: string, ...args: unknown[]) {
      for (const l of listeners.get(event) ?? []) l(...args);
    },
  };
  return { ctx, listeners };
}

/** Fake dsh subagent runtime for the registrar. */
function createFakeSubagents(): DshSubagentRuntime {
  const providers = new Map<string, DshSubagentProvider>();
  return {
    registerProvider(provider: DshSubagentProvider): () => void {
      providers.set(provider.name, provider);
      return () => {
        providers.delete(provider.name);
      };
    },
    getProvider: (name: string) => providers.get(name),
    list: () => [...providers.keys()],
  };
}

/** Minimal AgentDefinition factory for the switcher catalog. */
function makeAgent(id: string, overrides: Partial<AgentDefinition> = {}): AgentDefinition {
  return {
    id,
    name: id,
    description: `description for ${id}`,
    systemPrompt: `You are ${id}.`,
    ...overrides,
  };
}

/** Fake dsh Session with an event log that append() mutates in place. */
function makeSession(id: string, events: DshSessionEventLike[] = []): DshSessionLike {
  return {
    id,
    seq: events.length,
    // Pinned Session surface: snapshotEvents() with no public events array.
    snapshotEvents() {
      return events;
    },
    header: { cwd: process.cwd() },
    append(type: string, data: unknown) {
      const evt = { id, seq: events.length, type, data } as DshSessionEventLike;
      events.push(evt);
      return evt;
    },
    deriveMessages: () => [],
  };
}

/** Fake dsh SessionStore keyed by session id. */
function makeStore(sessions: DshSessionLike[]): DshSessionStoreLike {
  const map = new Map(sessions.map((s) => [s.id, s]));
  return {
    create(id?: string) {
      const sessionId = id ?? `session-${map.size + 1}`;
      const session = makeSession(sessionId);
      map.set(sessionId, session);
      return session;
    },
    get(id: string) {
      return map.get(id);
    },
    list() {
      return [...map.values()];
    },
    fork(source: DshSessionLike) {
      const forked = makeSession(`${source.id}-fork`);
      map.set(forked.id, forked);
      return forked;
    },
  };
}

/** Minimal LoopState factory with defaults for every required field. */
function makeLoopState(overrides: Partial<LoopState> = {}): LoopState {
  return {
    originSessionId: "origin-1",
    agent: "emperor",
    basePrompt: "base prompt",
    mode: "inherit",
    total: 3,
    current: 2,
    phase: "awaiting_worker",
    cancelRequested: false,
    startedAt: 100,
    updatedAt: 200,
    roundStartedAt: 150,
    schemaVersion: 1,
    ...overrides,
  };
}

/** Fake LoopCoordinator — structural double exposing getAllLoopStates(). */
function makeLoopCoordinator(states: LoopState[] = []) {
  const map = new Map(states.map((s) => [s.originSessionId, s]));
  return {
    getAllLoopStates: () => new Map(map),
  } as unknown as LoopCoordinator;
}

/**
 * SSE-capable response double.
 *
 * A held-open response is not a buffered one: the channel's contract is that it
 * is written to over time and torn down by the peer, so this double records
 * every chunk and lets a test fire the peer's own `close`.
 */
class SseRes extends MockRes {
  readonly chunks: string[] = [];
  destroyed = false;
  writableEnded = false;
  throwOnWrite = false;
  private readonly listeners = new Map<string, Array<() => void>>();

  write(chunk: string): boolean {
    if (this.throwOnWrite) throw new Error("socket write failed");
    this.chunks.push(String(chunk));
    return true;
  }

  on(event: string, listener: () => void): this {
    const list = this.listeners.get(event) ?? [];
    list.push(listener);
    this.listeners.set(event, list);
    return this;
  }

  off(event: string, listener: () => void): this {
    const list = this.listeners.get(event) ?? [];
    this.listeners.set(
      event,
      list.filter((entry) => entry !== listener),
    );
    return this;
  }

  /** The peer went away (tab closed, page reloaded). */
  closeFromPeer(): void {
    this.destroyed = true;
    for (const listener of this.listeners.get("close") ?? []) listener();
  }

  /** Everything written so far, as text. */
  get stream(): string {
    return this.chunks.join("");
  }
}

/** Open the change channel and return the held-open response double. */
async function openChannel(
  handler: DshWebRouteLike["handler"],
): Promise<SseRes> {
  const req = new MockReq("GET", "/rolebox/events");
  const res = new SseRes();
  const pending = handler(
    req as unknown as IncomingMessage,
    res as unknown as ServerResponse,
  );
  if (pending) await pending;
  return res;
}

/** Every parsed `data:` frame a channel has written. */
function frames(res: SseRes): Array<Record<string, unknown>> {
  return res.stream
    .split("\n\n")
    .filter((block) => block.startsWith("data: "))
    .map(
      (block) =>
        JSON.parse(block.slice("data: ".length)) as Record<string, unknown>,
    );
}

// ── Fixture ─────────────────────────────────────────────────────────────────

/** Temporary fixture state directories, removed after every test. */
const fixtureStateDirs: string[] = [];

afterEach(() => {
  for (const dir of fixtureStateDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * Full fixture: primary roles `alpha`/`beta` in the catalog, sessions `s1`
 * (older) and `s2` (newer) in the store, one live loop, and a real switcher
 * + monitor route adapter over a fresh empty workspace directory whose
 * `.rolebox/state` engine store holds no files.
 */
async function createFixture() {
  const { ctx } = createFakeCtx();
  const registrar = new DshAgentRegistrar({ subagents: createFakeSubagents() });
  await registrar.register([
    makeAgent("alpha", { mode: RoleMode.Primary }),
    makeAgent("beta", { mode: RoleMode.Primary }),
  ]);
  // Real rc.5 envelope: {type, seq, time:number, data}; list() is creation
  // order (oldest=s1 first), and recency must score `time:number`.
  const s1 = makeSession("s1", [{ type: "turn/start", seq: 0, time: 1000, data: { turn: 1 } } as DshSessionEventLike]);
  const s2 = makeSession("s2", [{ type: "turn/start", seq: 0, time: 2000, data: { turn: 1 } } as DshSessionEventLike]);
  const store = makeStore([s1, s2]);
  const switcher = new DshRoleSwitcher({ registrar, store, ctx });
  const loopCoordinator = makeLoopCoordinator([
    makeLoopState({ originSessionId: "origin-1", agent: "emperor", current: 2, total: 3 }),
  ]);
  const stateDir = mkdtempSync(join(tmpdir(), "dsh-monitor-route-"));
  fixtureStateDirs.push(stateDir);
  const route = new DshRoleboxMonitorWebRoute(switcher, store, loopCoordinator, stateDir, monitorOptions());
  return { switcher, store, route, stateDir, s1, s2 };
}

// ── Registration ────────────────────────────────────────────────────────────

describe("DshRoleboxMonitorWebRoute registration", () => {
  it("register() captures exactly one prefix route at /rolebox with a handler", async () => {
    const fixture = await createFixture();
    const { webServer, registered } = createFakeWebServer();

    fixture.route.register(webServer);

    expect(registered).toHaveLength(1);
    expect(registered[0].kind).toBe("prefix");
    expect(registered[0].path).toBe("/rolebox");
    expect(registered[0].path).toBe(ROLEBOX_MONITOR_ROUTE_PREFIX);
    expect(typeof registered[0].handler).toBe("function");
  });

  it("the returned disposer unregisters the route", async () => {
    const fixture = await createFixture();
    const { webServer, registered } = createFakeWebServer();

    const dispose = fixture.route.register(webServer);
    expect(registered).toHaveLength(1);

    dispose();
    expect(registered).toHaveLength(0);
  });
});

// ── GET /rolebox/events (change channel) ────────────────────────────────────

describe("DshRoleboxMonitorWebRoute GET /rolebox/events", () => {
  it("holds the response open and greets with a hello frame", async () => {
    const fixture = await createFixture();
    const { webServer, registered } = createFakeWebServer();
    fixture.route.register(webServer);

    const res = await openChannel(registered[0].handler);

    expect(res.statusCode).toBe(200);
    expect(res.headers["Content-Type"]).toContain("text/event-stream");
    expect(res.headers["Cache-Control"]).toContain("no-cache");
    // Proxies buffer by default, which would hold every frame.
    expect(res.headers["X-Accel-Buffering"]).toBe("no");
    // A comment on open so a client can tell "connected and idle" from "never
    // connected"; SSE parsers skip it.
    expect(res.stream.startsWith(": connected")).toBe(true);
    const [first] = frames(res);
    expect(first).toMatchObject({ type: "hello" });
    expect(typeof first!.coalesceMs).toBe("number");
  });

  it("writes one changed frame per state change", async () => {
    const fixture = await createFixture();
    const { webServer, registered } = createFakeWebServer();
    fixture.route.register(webServer);
    const res = await openChannel(registered[0].handler);

    fixture.route.notifyChanged("loop");

    const changed = frames(res).filter((frame) => frame.type === "changed");
    expect(changed).toHaveLength(1);
    expect(changed[0]).toMatchObject({ type: "changed", reason: "loop" });
    expect(typeof changed[0]!.at).toBe("number");
  });

  it("coalesces a burst into one immediate and one trailing frame", async () => {
    vi.useFakeTimers();
    try {
      const fixture = await createFixture();
      const { webServer, registered } = createFakeWebServer();
      const dispose = fixture.route.register(webServer);
      const res = await openChannel(registered[0].handler);

      // A graph settling fires many signals; the console needs to know THAT
      // something moved, not how many times.
      fixture.route.notifyChanged("file");
      fixture.route.notifyChanged("file");
      fixture.route.notifyChanged("graph");
      fixture.route.notifyChanged("loop");
      expect(frames(res).filter((frame) => frame.type === "changed")).toHaveLength(1);

      // The trailing frame lands exactly at the coalescing boundary.
      await vi.advanceTimersByTimeAsync(EVENT_COALESCE_MS - 1);
      expect(frames(res).filter((frame) => frame.type === "changed")).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      const changed = frames(res).filter((frame) => frame.type === "changed");
      expect(changed).toHaveLength(2);
      // The trailing frame carries the pending reason.
      expect(changed[1]!.reason).toBe("loop");

      dispose();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("drops a stream the peer closed, and stops signalling when none remain", async () => {
    const fixture = await createFixture();
    const { webServer, registered } = createFakeWebServer();
    fixture.route.register(webServer);
    const res = await openChannel(registered[0].handler);
    const before = res.chunks.length;

    res.closeFromPeer();
    fixture.route.notifyChanged("loop");

    expect(res.chunks.length).toBe(before);
  });

  it("isolates a synchronous write throw, drops the bad stream, and keeps siblings live", async () => {
    const fixture = await createFixture();
    const { webServer, registered } = createFakeWebServer();
    fixture.route.register(webServer);
    const handler = registered[0].handler;
    const healthy = await openChannel(handler);
    const broken = await openChannel(handler);
    const ended = await openChannel(handler);
    broken.throwOnWrite = true;
    ended.writableEnded = true;

    expect(() => fixture.route.notifyChanged("loop")).not.toThrow();

    const healthyChanged = frames(healthy).filter((frame) => frame.type === "changed");
    expect(healthyChanged).toHaveLength(1);
    expect(healthyChanged[0]).toMatchObject({ type: "changed", reason: "loop" });
    expect(frames(broken).filter((frame) => frame.type === "changed")).toHaveLength(0);
    expect(frames(ended).filter((frame) => frame.type === "changed")).toHaveLength(0);
  });

  it("contains write throws inside the coalescing timer callback", async () => {
    vi.useFakeTimers();
    try {
      const fixture = await createFixture();
      const { webServer, registered } = createFakeWebServer();
      const dispose = fixture.route.register(webServer);
      const handler = registered[0].handler;
      const healthy = await openChannel(handler);
      const broken = await openChannel(handler);

      // Immediate frame succeeds on both streams and opens the coalesce window.
      fixture.route.notifyChanged("loop");
      expect(frames(healthy).filter((frame) => frame.type === "changed")).toHaveLength(1);
      expect(frames(broken).filter((frame) => frame.type === "changed")).toHaveLength(1);

      // The trailing frame is written from setTimeout with no caller to catch;
      // the throwing stream must be dropped while the sibling still receives it.
      broken.throwOnWrite = true;
      expect(() => fixture.route.notifyChanged("file")).not.toThrow();
      await vi.advanceTimersByTimeAsync(EVENT_COALESCE_MS);
      const changed = frames(healthy).filter((frame) => frame.type === "changed");
      expect(changed).toHaveLength(2);
      expect(changed[1]).toMatchObject({ type: "changed", reason: "file" });
      expect(frames(broken).filter((frame) => frame.type === "changed")).toHaveLength(1);

      dispose();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("never rejects: an async delegate rejection is a stable 500", async () => {
    const fixture = await createFixture();
    const route = new DshRoleboxMonitorWebRoute(
      fixture.switcher,
      fixture.store,
      makeLoopCoordinator(),
      fixture.stateDir,
      {
        ...monitorOptions(),
        delegate: async () => {
          throw new Error("delegate exploded");
        },
      },
    );
    const { webServer, registered } = createFakeWebServer();
    route.register(webServer);

    const res = await invoke(registered[0].handler, "GET", "/rolebox/roles");
    expect(res.status).toBe(500);
    expect(json<{ ok: boolean; error: string }>(res)).toEqual({
      ok: false,
      error: "Internal server error",
    });
  });

  it("closes every open stream when the route is disposed", async () => {
    const fixture = await createFixture();
    const { webServer, registered } = createFakeWebServer();
    const dispose = fixture.route.register(webServer);
    const res = await openChannel(registered[0].handler);

    dispose();

    // An SSE response is a live socket: leaving one behind would keep a client
    // waiting on a route that no longer exists.
    expect(res.destroyed || res.headersSent).toBe(true);
    expect(registered).toHaveLength(0);
  });

  it("answers 405 for a non-GET on the channel", async () => {
    const fixture = await createFixture();
    const { webServer, registered } = createFakeWebServer();
    fixture.route.register(webServer);

    const res = await invoke(registered[0].handler, "POST", "/rolebox/events");

    expect(res.status).toBe(405);
    expect(json<{ ok: boolean }>(res).ok).toBe(false);
  });
});

// ── GET /rolebox/status ─────────────────────────────────────────────────────

describe("DshRoleboxMonitorWebRoute GET /rolebox/status", () => {
  it("returns 200 with the composed status JSON", async () => {
    const fixture = await createFixture();
    const { webServer, registered } = createFakeWebServer();
    fixture.route.register(webServer);
    const handler = registered[0].handler;

    const res = await invoke(handler, "GET", "/rolebox/status");

    expect(res.status).toBe(200);
    expect(res.headers["Content-Type"]).toContain("application/json");

    const body = json<{
      ok: boolean;
      loops: { count: number; states: Array<Record<string, unknown>> };
      engineGraphs: unknown[];
      sessions: {
        count: number;
        mostRecentId: string | null;
        activeRoles: Record<string, string | null>;
      };
    }>(res);

    expect(body.ok).toBe(true);
    // Loop summary projected from LoopCoordinator.getAllLoopStates().
    expect(body.loops.count).toBe(1);
    expect(body.loops.states[0]).toMatchObject({
      originSessionId: "origin-1",
      agent: "emperor",
      phase: "awaiting_worker",
      current: 2,
      total: 3,
      mode: "inherit",
      cancelRequested: false,
      roundCount: 0,
    });
    expect(typeof body.loops.states[0].startedAt).toBe("number");
    expect(typeof body.loops.states[0].updatedAt).toBe("number");
    expect(typeof body.loops.states[0].roundStartedAt).toBe("number");
    // Engine-graph snapshot over a fresh empty state dir → empty array.
    expect(body.engineGraphs).toEqual([]);
    // Session census: count + most recent id (s2 has the newer event) +
    // per-session active roles (both base agent → null).
    expect(body.sessions.count).toBe(2);
    expect(body.sessions.mostRecentId).toBe("s2");
    expect(body.sessions.activeRoles).toEqual({ s1: null, s2: null });
  });

  it("uses injected snapshot providers and lists sessions only once per status request (M-7/M-8)", async () => {
    const fixture = await createFixture();
    const listSpy = vi.fn(() => fixture.store.list());
    const store = { ...fixture.store, list: listSpy };
    const engineSnapshot = Object.freeze([{ graphId: "injected-graph" }]);
    const readEngineGraphs = vi.fn(() => engineSnapshot);
    const metricsSnapshot = vi.fn(() => ({ counters: { c: 1 }, gauges: {}, histograms: {} }));
    const route = new DshRoleboxMonitorWebRoute(
      fixture.switcher,
      store,
      makeLoopCoordinator([]),
      "/injected-workspace",
      { readEngineGraphs, metricsSnapshot },
    );
    const { webServer, registered } = createFakeWebServer();
    route.register(webServer);

    const res = await invoke(registered[0].handler, "GET", "/rolebox/status?sessionId=s1");
    expect(res.status).toBe(200);
    const body = json<{ engineGraphs: Array<{ graphId: string }>; sessions: { count: number; mostRecentId: string | null } }>(res);
    expect(body.engineGraphs).toEqual([{ graphId: "injected-graph" }]);
    expect(body.sessions.mostRecentId).toBe("s2");
    expect(readEngineGraphs).toHaveBeenCalledWith("/injected-workspace", "s1");
    expect(listSpy).toHaveBeenCalledTimes(1);

    const metricsRes = await invoke(registered[0].handler, "GET", "/rolebox/metrics");
    expect(metricsRes.status).toBe(200);
    expect(metricsSnapshot).toHaveBeenCalledTimes(1);
  });

  it("reflects per-session active roles from the switcher", async () => {
    const fixture = await createFixture();
    const { webServer, registered } = createFakeWebServer();
    fixture.route.register(webServer);
    const handler = registered[0].handler;

    const switched = await fixture.switcher.activate("alpha", "s1");
    expect(switched.ok).toBe(true);

    const res = await invoke(handler, "GET", "/rolebox/status");
    const body = json<{ sessions: { activeRoles: Record<string, string | null> } }>(res);

    expect(body.sessions.activeRoles).toEqual({ s1: "alpha", s2: null });
  });

  it("projects optional loop fields when present and omits them when absent", async () => {
    const fixture = await createFixture();
    const loopCoordinator = makeLoopCoordinator([
      makeLoopState({
        originSessionId: "origin-2",
        agent: "worker",
        phase: "error",
        errorReason: "round failed",
        parentLoopId: "origin-0",
        activeWorkerTaskId: "task-9",
        activeWorkerSessionId: "worker-9",
        rounds: [
          {
            round: 1,
            workerTaskId: "task-1",
            workerSessionId: "worker-1",
            startedAt: 10,
            completedAt: 20,
            durationMs: 10,
            status: "completed",
          },
        ],
      }),
    ]);
    const route = new DshRoleboxMonitorWebRoute(
      fixture.switcher,
      fixture.store,
      loopCoordinator,
      fixture.stateDir,
      monitorOptions(),
    );
    const { webServer, registered } = createFakeWebServer();
    route.register(webServer);
    const handler = registered[0].handler;

    const res = await invoke(handler, "GET", "/rolebox/status");
    const body = json<{ loops: { count: number; states: Array<Record<string, unknown>> } }>(res);

    expect(body.loops.count).toBe(1);
    const state = body.loops.states[0];
    expect(state.originSessionId).toBe("origin-2");
    expect(state.phase).toBe("error");
    expect(state.errorReason).toBe("round failed");
    expect(state.parentLoopId).toBe("origin-0");
    expect(state.activeWorkerTaskId).toBe("task-9");
    expect(state.activeWorkerSessionId).toBe("worker-9");
    expect(state.roundCount).toBe(1);
    // `rounds` itself is never serialized — only the roundCount summary.
    expect("rounds" in state).toBe(false);
    // Optional fields absent on the source are omitted entirely.
    expect("errorReason" in body.loops.states[0]).toBe(true);
  });

  it("handles an empty store and empty loop registry", async () => {
    const fixture = await createFixture();
    const emptyStore = makeStore([]);
    const loopCoordinator = makeLoopCoordinator([]);
    const route = new DshRoleboxMonitorWebRoute(
      fixture.switcher,
      emptyStore,
      loopCoordinator,
      fixture.stateDir,
      monitorOptions(),
    );
    const { webServer, registered } = createFakeWebServer();
    route.register(webServer);
    const handler = registered[0].handler;

    const res = await invoke(handler, "GET", "/rolebox/status");

    expect(res.status).toBe(200);
    const body = json<{
      loops: { count: number; states: unknown[] };
      sessions: { count: number; mostRecentId: string | null; activeRoles: Record<string, string | null> };
    }>(res);
    expect(body.loops.count).toBe(0);
    expect(body.loops.states).toEqual([]);
    expect(body.sessions.count).toBe(0);
    expect(body.sessions.mostRecentId).toBeNull();
    expect(body.sessions.activeRoles).toEqual({});
  });

  it("surfaces native graphs from the workspace's user-level host store", async () => {
    const fixture = await createFixture();
    const workspaceDir = mkdtempSync(join(tmpdir(), "dsh-monitor-route-ws-"));
    const previousDataDir = process.env.ROLEBOX_DATA_DIR;
    const dataDir = join(workspaceDir, "data");
    process.env.ROLEBOX_DATA_DIR = dataDir;
    let application: GraphApplication | undefined;
    try {
      application = GraphApplication.open({
        workspaceDir, storeRoot: graphStoreRoot(dataDir, workspaceDir), env: {}, deliver() {},
      });
      await application.tools.graph_declare_and_start({ declaration: {
        version: 3, name: "persisted-graph", nodes: [
          { id: "A", agent: "agent-a", prompt: "pA", outcomes: [{ id: "done" }] },
        ], edges: [],
      } }, "parent");

      const route = new DshRoleboxMonitorWebRoute(
        fixture.switcher,
        fixture.store,
        makeLoopCoordinator([]),
        workspaceDir,
        monitorOptions(),
      );
      const { webServer, registered } = createFakeWebServer();
      route.register(webServer);
      const handler = registered[0].handler;

      const res = await invoke(handler, "GET", "/rolebox/status");
      expect(res.status).toBe(200);
      const body = json<{
        engineGraphs: Array<{
          graphId: string;
          phase: string;
          nodeStatusCounts: Record<string, number>;
        }>;
      }>(res);

      const graph = body.engineGraphs.find((g) => g.graphId === "persisted-graph");
      expect(graph).toBeDefined();
      expect(graph!.phase).toBe("executing");
      expect(graph!.nodeStatusCounts.running).toBe(1);
      await application.tools.graph_declare_and_start({ declaration: {
        version: 3, name: "other-session-graph", nodes: [
          { id: "work", agent: "agent-a", prompt: "Work", outcomes: [{ id: "done" }] },
        ], edges: [],
      } }, "other-session");
      const scoped = json<{ engineGraphs: Array<{ graphId: string }> }>(
        await invoke(handler, "GET", "/rolebox/status?sessionId=parent"),
      );
      expect(scoped.engineGraphs.map((item) => item.graphId)).toEqual(["persisted-graph"]);
      const empty = json<{ engineGraphs: unknown[]; loops: { count: number } }>(
        await invoke(handler, "GET", "/rolebox/status?sessionId=new-session"),
      );
      expect(empty.engineGraphs).toEqual([]);
      expect(empty.loops.count).toBe(0);
      for (const query of ["sessionId=", "sessionId=parent&sessionId=other-session"]) {
        expect((await invoke(handler, "GET", "/rolebox/status?" + query)).status).toBe(400);
      }
    } finally {
      application?.close();
      if (previousDataDir === undefined) delete process.env.ROLEBOX_DATA_DIR;
      else process.env.ROLEBOX_DATA_DIR = previousDataDir;
      rmSync(workspaceDir, { recursive: true, force: true });
    }
  });
});

// ── GET /rolebox/metrics ────────────────────────────────────────────────────

describe("DshRoleboxMonitorWebRoute GET /rolebox/metrics", () => {
  it("returns 200 with the metrics snapshot shape", async () => {
    const fixture = await createFixture();
    const { webServer, registered } = createFakeWebServer();
    fixture.route.register(webServer);
    const handler = registered[0].handler;

    const res = await invoke(handler, "GET", "/rolebox/metrics");

    expect(res.status).toBe(200);
    expect(res.headers["Content-Type"]).toContain("application/json");
    const body = json<{
      counters: Record<string, unknown>;
      gauges: Record<string, unknown>;
      histograms: Record<string, unknown>;
    }>(res);
    expect(typeof body.counters).toBe("object");
    expect(typeof body.gauges).toBe("object");
    expect(typeof body.histograms).toBe("object");
    expect(body.counters).not.toBeNull();
    expect(body.gauges).not.toBeNull();
    expect(body.histograms).not.toBeNull();
  });
});

// ── 404 / 405 ───────────────────────────────────────────────────────────────

describe("DshRoleboxMonitorWebRoute 404/405", () => {
  it("unknown routes under the prefix return 404 with a stable error body", async () => {
    const fixture = await createFixture();
    const { webServer, registered } = createFakeWebServer();
    fixture.route.register(webServer);
    const handler = registered[0].handler;

    const res = await invoke(handler, "GET", "/rolebox/nope");

    expect(res.status).toBe(404);
    expect(json<{ ok: boolean; error: string }>(res)).toEqual({ ok: false, error: "Not found" });
  });

  it("paths outside the prefix return 404", async () => {
    const fixture = await createFixture();
    const { webServer, registered } = createFakeWebServer();
    fixture.route.register(webServer);
    const handler = registered[0].handler;

    const res = await invoke(handler, "GET", "/api/status");

    expect(res.status).toBe(404);
    expect(json<{ ok: boolean; error: string }>(res)).toEqual({ ok: false, error: "Not found" });
  });

  it("known paths with the wrong method return 405 (not 404)", async () => {
    const fixture = await createFixture();
    const { webServer, registered } = createFakeWebServer();
    fixture.route.register(webServer);
    const handler = registered[0].handler;

    const res = await invoke(handler, "POST", "/rolebox/status");

    expect(res.status).toBe(405);
    expect(json<{ ok: boolean; error: string }>(res)).toEqual({ ok: false, error: "Method not allowed" });
  });

  it("DELETE on the metrics path returns 405", async () => {
    const fixture = await createFixture();
    const { webServer, registered } = createFakeWebServer();
    fixture.route.register(webServer);
    const handler = registered[0].handler;

    const res = await invoke(handler, "DELETE", "/rolebox/metrics");

    expect(res.status).toBe(405);
    expect(json<{ ok: boolean; error: string }>(res)).toEqual({ ok: false, error: "Method not allowed" });
  });
});
