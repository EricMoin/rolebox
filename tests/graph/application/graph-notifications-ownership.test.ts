import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { GraphApplication } from "../../../src/graph/application/graph-application.ts";
import {
  GraphNotifications,
  type GraphNotification,
} from "../../../src/graph/application/graph-notifications.ts";
import { GraphStore } from "../../../src/graph/store/graph-store.ts";
import { GRAPH_STORE_TABLES } from "../../../src/graph/store/schema.ts";
import type { OutcomeDispatchRequest } from "../../../src/graph/outcome/dispatch-effects.ts";
import type { CanonicalToolContext } from "../../../src/platform/types.ts";
import { removeTempTrees } from "../helpers/temp-dirs.ts";

const roots: string[] = [];
const closers: { close(): void }[] = [];
afterEach(() => {
  for (const closer of closers.splice(0).reverse()) closer.close();
  removeTempTrees(roots);
});

function declaration(name: string) {
  return {
    version: 3,
    name,
    nodes: [
      { id: "work", agent: "worker", prompt: "Work", outcomes: [{ id: "done" }] },
    ],
    edges: [],
  };
}

describe("GraphNotifications ownership filtering", () => {
  it("skips foreign graphs during capture and delivery without marking their effects done", async () => {
    const root = mkdtempSync(join(tmpdir(), "graph-notification-ownership-"));
    roots.push(root);
    const storeRoot = join(root, "store");
    let now = Date.now();
    const app = GraphApplication.open({
      workspaceDir: root,
      storeRoot,
      env: {},
      declareInvocationIdentity: false,
      workerSessionOf: execution => execution.executionId,
      deliver: (_request: OutcomeDispatchRequest) => {},
      notifications: {
        clock: () => now,
        send: async () => false,
      },
    });
    closers.push(app);
    const tools = app.createTools();
    const call = async (name: string, args: Record<string, unknown>, sessionID: string) => {
      const context: CanonicalToolContext = {
        sessionID,
        messageID: "message",
        agent: "orchestrator",
        directory: root,
        worktree: root,
        abort: new AbortController().signal,
        metadata() {},
        async ask() {},
      };
      return JSON.parse(String(await tools[name]!.execute(args, context)));
    };
    for (const [graphId, sessionId] of [
      ["graph.pi.pending", "pi-session"],
      ["graph.dsh.pending", "dsh-session"],
    ]) {
      await call("graph_declare", { declaration: declaration(graphId) }, sessionId);
      await call(
        "graph_control",
        { graph_id: graphId, command: "cancel", reason: "Stop for notification" },
        sessionId,
      );
    }
    await app.notifications!.flush();
    const store = GraphStore.openFile(storeRoot);
    closers.push(store);
    const pending = store.all(
      `SELECT graph_id FROM ${GRAPH_STORE_TABLES.pendingEffects} WHERE kind = 'graph-notification' ORDER BY graph_id`,
    ) as Array<{ graph_id: string }>;
    expect(pending.map((row) => row.graph_id)).toEqual([
      "graph.dsh.pending",
      "graph.pi.pending",
    ]);
    app.close();
    closers.splice(closers.indexOf(app), 1);
    store.close();
    closers.splice(closers.indexOf(store), 1);
    now += 1_000_000;

    const deliveredFiltered: GraphNotification[] = [];
    const filtered = new GraphNotifications(storeRoot, {
      clock: () => now,
      ownedSessionIds: new Set(["pi-session"]),
      send: async (notification) => {
        deliveredFiltered.push(notification);
        return true;
      },
    });
    closers.push(filtered);
    await filtered.flush();
    expect(deliveredFiltered.map((entry) => entry.graphId)).toEqual(["graph.pi.pending"]);

    const checkStore = GraphStore.openFile(storeRoot);
    closers.push(checkStore);
    const statuses = checkStore
      .all(
        `SELECT graph_id, status FROM ${GRAPH_STORE_TABLES.pendingEffects} WHERE kind = 'graph-notification' ORDER BY graph_id`,
      ) as Array<{ graph_id: string; status: string }>;
    expect(statuses).toEqual([
      { graph_id: "graph.dsh.pending", status: "pending" },
      { graph_id: "graph.pi.pending", status: "done" },
    ]);
    checkStore.close();
    closers.splice(closers.indexOf(checkStore), 1);
    filtered.close();
    closers.splice(closers.indexOf(filtered), 1);

    const deliveredUnfiltered: GraphNotification[] = [];
    const unfiltered = new GraphNotifications(storeRoot, {
      clock: () => now,
      send: async (notification) => {
        deliveredUnfiltered.push(notification);
        return true;
      },
    });
    closers.push(unfiltered);
    await unfiltered.flush();
    expect(deliveredUnfiltered.map((entry) => entry.graphId)).toEqual(["graph.dsh.pending"]);
  });

  it("leaves foreign valid and malformed pending effects untouched and skips foreign capture", async () => {
    const root = mkdtempSync(join(tmpdir(), "graph-notification-ownership-malformed-"));
    roots.push(root);
    const storeRoot = join(root, "store");
    const app = GraphApplication.open({
      workspaceDir: root,
      storeRoot,
      env: {},
      declareInvocationIdentity: false,
      deliver: () => {},
    });
    closers.push(app);
    const tools = app.createTools();
    const call = async (name: string, args: Record<string, unknown>, sessionID: string) => {
      const context: CanonicalToolContext = {
        sessionID,
        messageID: "message",
        agent: "orchestrator",
        directory: root,
        worktree: root,
        abort: new AbortController().signal,
        metadata() {},
        async ask() {},
      };
      return JSON.parse(String(await tools[name]!.execute(args, context)));
    };
    for (const [graphId, sessionId] of [
      ["graph.pi-owned", "pi-session"],
      ["graph.dsh-owned", "dsh-session"],
    ]) {
      await call("graph_declare", { declaration: declaration(graphId) }, sessionId);
      await call(
        "graph_control",
        { graph_id: graphId, command: "cancel", reason: "Stop for notification" },
        sessionId,
      );
    }
    app.close();
    closers.splice(closers.indexOf(app), 1);

    const store = GraphStore.openFile(storeRoot);
    closers.push(store);
    // A malformed pending notification row owned by the foreign DSH session.
    store.run(
      `INSERT INTO ${GRAPH_STORE_TABLES.pendingEffects}
        (graph_id, run_id, effect_id, attempt_id, kind, payload, created_at, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'pending')`,
      "graph.dsh-owned",
      "graph.dsh-owned@1",
      "notify:foreign-malformed",
      "notify:foreign-malformed",
      "graph-notification",
      "{not a delivery envelope",
      1,
    );
    // A valid foreign pending row (no notification session confusion).
    const foreignNotification = {
      id: "notify:foreign-valid",
      graphId: "graph.dsh-owned",
      runId: "graph.dsh-owned@1",
      sessionId: "dsh-session",
      kind: "complete",
      reason: "foreign complete",
    };
    store.run(
      `INSERT INTO ${GRAPH_STORE_TABLES.pendingEffects}
        (graph_id, run_id, effect_id, attempt_id, kind, payload, created_at, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'pending')`,
      "graph.dsh-owned",
      "graph.dsh-owned@1",
      "notify:foreign-valid",
      "notify:foreign-valid",
      "graph-notification",
      JSON.stringify({ notification: foreignNotification, attempts: 0, retryAt: 0 }),
      2,
    );
    store.close();
    closers.splice(closers.indexOf(store), 1);

    const delivered: GraphNotification[] = [];
    const filtered = new GraphNotifications(storeRoot, {
      ownedSessionIds: new Set(["pi-session"]),
      send: async (notification) => {
        delivered.push(notification);
        return true;
      },
    });
    closers.push(filtered);
    await filtered.flush();
    expect(delivered.map((entry) => entry.graphId)).toEqual(["graph.pi-owned"]);

    const checkStore = GraphStore.openFile(storeRoot);
    closers.push(checkStore);
    const rows = checkStore.all(
      `SELECT graph_id, effect_id, status FROM ${GRAPH_STORE_TABLES.pendingEffects} WHERE kind = 'graph-notification' ORDER BY graph_id, effect_id`,
    ) as Array<{ graph_id: string; effect_id: string; status: string }>;
    expect(rows).toEqual([
      { graph_id: "graph.dsh-owned", effect_id: "notify:foreign-malformed", status: "pending" },
      { graph_id: "graph.dsh-owned", effect_id: "notify:foreign-valid", status: "pending" },
      expect.objectContaining({ graph_id: "graph.pi-owned", status: "done" }),
    ]);
    checkStore.close();
    closers.splice(closers.indexOf(checkStore), 1);
    filtered.close();
    closers.splice(closers.indexOf(filtered), 1);
  });

  it("does not capture notification effects for foreign graphs", async () => {
    const root = mkdtempSync(join(tmpdir(), "graph-notification-ownership-capture-"));
    roots.push(root);
    const storeRoot = join(root, "store");
    const delivered: GraphNotification[] = [];
    const app = GraphApplication.open({
      workspaceDir: root,
      storeRoot,
      env: {},
      declareInvocationIdentity: false,
      deliver: () => {},
      notifications: {
        ownedSessionIds: new Set(["pi-session"]),
        send: async (notification) => {
          delivered.push(notification);
          return true;
        },
      },
    });
    closers.push(app);
    const tools = app.createTools();
    const call = async (name: string, args: Record<string, unknown>, sessionID: string) => {
      const context: CanonicalToolContext = {
        sessionID,
        messageID: "message",
        agent: "orchestrator",
        directory: root,
        worktree: root,
        abort: new AbortController().signal,
        metadata() {},
        async ask() {},
      };
      return JSON.parse(String(await tools[name]!.execute(args, context)));
    };
    for (const [graphId, sessionId] of [
      ["graph.pi.captured", "pi-session"],
      ["graph.dsh.skipped", "dsh-session"],
    ]) {
      await call("graph_declare", { declaration: declaration(graphId) }, sessionId);
      await call(
        "graph_control",
        { graph_id: graphId, command: "cancel", reason: "Stop" },
        sessionId,
      );
    }
    await app.notifications!.flush();
    expect(delivered.map((entry) => entry.graphId)).toEqual(["graph.pi.captured"]);
    const store = GraphStore.openFile(storeRoot);
    closers.push(store);
    const rows = store.all(
      `SELECT graph_id FROM ${GRAPH_STORE_TABLES.pendingEffects} WHERE kind = 'graph-notification'`,
    ) as Array<{ graph_id: string }>;
    expect(rows.map((row) => row.graph_id)).toEqual(["graph.pi.captured"]);
  });
});
