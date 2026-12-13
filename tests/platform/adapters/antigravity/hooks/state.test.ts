import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { AntigravitySessionStateStore } from "../../../../../src/platform/adapters/antigravity/hooks/state.ts";

let stateDir: string;

beforeEach(() => {
  stateDir = mkdtempSync(join(tmpdir(), "rolebox-agy-hook-state-"));
});
afterEach(() => {
  rmSync(stateDir, { recursive: true, force: true });
});

describe("Antigravity worker launch inspection", () => {
  it("inspects expired dispatched launch tokens idempotently without deleting the file", () => {
    const store = new AntigravitySessionStateStore({ stateDir });
    const token = store.registerWorkerLaunch("builder", "/workspace", 60_000, 1_000);
    expect(store.markWorkerLaunchDispatched(token, 1_500)).toBe(true);
    const filesBefore = readdirSync(stateDir).filter((name) => name.startsWith("worker-launch-"));
    expect(filesBefore).toHaveLength(1);

    expect(store.isWorkerLaunchDispatched(token, 100_000)).toBe(true);
    expect(store.isWorkerLaunchDispatched(token, 100_000)).toBe(true);
    expect(store.inspectWorkerLaunch(token, 100_000)).toEqual({
      kind: "expired",
      wasDispatched: true,
    });
    expect(store.inspectWorkerLaunch(token, 100_000)).toEqual({
      kind: "expired",
      wasDispatched: true,
    });
    expect(readdirSync(stateDir).filter((name) => name.startsWith("worker-launch-"))).toEqual(
      filesBefore,
    );

    expect(store.pruneStaleWorkerFiles(100_000)).toBe(1);
    expect(store.inspectWorkerLaunch(token, 100_000)).toEqual({ kind: "absent" });
  });
});

describe("Antigravity session state malformed files", () => {
  it("degrades malformed persisted records without throwing", () => {
    const store = new AntigravitySessionStateStore({ stateDir });
    store.update("conv-malformed", { activeRoleId: "builder", injectedRoleId: null });
    const sessionFile = join(
      stateDir,
      `${createHash("sha256").update("conv-malformed").digest("hex")}.json`,
    );
    writeFileSync(sessionFile, "{ not json", "utf-8");
    expect(store.read("conv-malformed")).toBeNull();

    const token = store.registerWorkerLaunch("builder", "/workspace");
    const tokenFile = join(
      stateDir,
      `worker-launch-${createHash("sha256").update(token).digest("hex")}.json`,
    );
    writeFileSync(tokenFile, "{ not json", "utf-8");
    expect(store.inspectWorkerLaunch(token)).toEqual({ kind: "absent" });
    expect(store.consumeWorkerLaunchResult(token)).toEqual({ kind: "absent" });
    expect(existsSync(tokenFile)).toBe(true);
  });
});

describe("Antigravity session state facade domains", () => {
  it("preserves session state and workspace pointer behavior across split repositories", () => {
    const store = new AntigravitySessionStateStore({ stateDir });
    store.write({
      conversationId: "conv-1",
      activeRoleId: "builder",
      injectedRoleId: null,
      updatedAt: 1,
    });
    expect(store.update("conv-1", { workspaceDir: "/ws-one" })).toMatchObject({
      conversationId: "conv-1",
      activeRoleId: "builder",
      injectedRoleId: null,
      workspaceDir: "/ws-one",
    });
    expect(store.read("conv-1")).toMatchObject({
      activeRoleId: "builder",
      workspaceDir: "/ws-one",
    });

    store.recordWorkspaceConversation("/ws-one", "conv-pointer");
    expect(store.latestWorkspaceConversation("/ws-one")).toBe("conv-pointer");
    expect(store.latestInteractiveConversation()).toBe("conv-pointer");
    expect(store.latestWorkspaceConversation("")).toBeNull();

    expect(store.delete("conv-1")).toBe(true);
    expect(store.delete("conv-1")).toBe(false);
    expect(store.read("conv-1")).toBeNull();
  });

  it("preserves pending tool-call attribution preference, ambiguity, clearing, and expiry", () => {
    const store = new AntigravitySessionStateStore({ stateDir });
    store.recordPendingToolCall("/ws-a", "role_switch", "conv-a", 30_000, 1_000);
    store.recordPendingToolCall("/ws-b", "role_switch", "conv-b", 30_000, 1_000);

    // Exact workspace match wins even when another conversation is queued.
    expect(
      store.consumePendingToolCall("/ws-b", "role_switch", 1_000, {
        failClosedOnAmbiguous: true,
      }),
    ).toBe("conv-b");
    // Queue another conversation so cross-workspace fallback is ambiguous.
    store.recordPendingToolCall("/ws-b", "role_switch", "conv-b2", 30_000, 1_000);
    // Fallback across workspaces refuses ambiguity when requested.
    expect(
      store.consumePendingToolCall("/ws-other", "role_switch", 1_000, {
        failClosedOnAmbiguous: true,
      }),
    ).toBeNull();
    expect(store.consumePendingToolCall("/ws-other", "role_switch", 1_000)).toBe("conv-a");

    store.recordPendingToolCall("/ws-c", "graph_status", "conv-clear", 30_000, 1_000);
    store.clearPendingToolCall("conv-clear", "graph_status", 1_000);
    expect(store.consumePendingToolCall("/ws-c", "graph_status", 1_000)).toBeNull();

    const expiryDir = join(stateDir, "expiry");
    const expiryStore = new AntigravitySessionStateStore({ stateDir: expiryDir });
    expiryStore.recordPendingToolCall("/ws-exp", "graph_status", "conv-exp", 10, 1_000);
    expect(expiryStore.consumePendingToolCall("/ws-exp", "graph_status", 2_000)).toBeNull();
    expect(existsSync(join(expiryDir, "pending-calls.json"))).toBe(false);
  });

  it("preserves worker launch consumption and confirmed/terminal record lifecycle", () => {
    const store = new AntigravitySessionStateStore({ stateDir });
    const binding = {
      graphId: "graph-1",
      nodeId: "node-1",
      attemptId: "attempt-1",
      effectId: "effect-1",
    };
    const token = store.registerWorkerLaunch("builder", "/workspace", 60_000, 1_000, binding);
    expect(store.inspectWorkerLaunch(token, 1_000)).toEqual({
      kind: "pending",
      expiresAt: 61_000,
    });
    expect(store.consumeWorkerLaunchResult(token, 1_000)).toEqual({
      kind: "matched",
      roleId: "builder",
      workspaceDir: "/workspace",
      workerGraph: binding,
    });
    expect(store.consumeWorkerLaunchResult(token, 1_000)).toEqual({ kind: "absent" });

    const expired = store.registerWorkerLaunch("builder", "/workspace", 10, 1_000, binding);
    expect(store.consumeWorkerLaunch(expired, 2_000)).toBeNull();
    expect(store.inspectWorkerLaunch(expired, 2_000)).toEqual({ kind: "absent" });

    const confirmed = {
      ...binding,
      conversationId: "conv-worker",
      workspaceDir: "/workspace",
      confirmedAt: 2_000,
    };
    store.recordConfirmedWorker(confirmed);
    expect(store.readConfirmedWorker("graph-1", "attempt-1")).toEqual(confirmed);
    store.clearConfirmedWorker("graph-1", "attempt-1");
    expect(store.readConfirmedWorker("graph-1", "attempt-1")).toBeNull();

    const terminal = {
      graphId: "graph-1",
      nodeId: "node-1",
      attemptId: "attempt-1",
      conversationId: "conv-worker",
      outcome: "failed" as const,
      reason: "crash",
      stoppedAt: 3_000,
    };
    store.recordWorkerTerminal(terminal);
    expect(store.readWorkerTerminal("graph-1", "attempt-1")).toEqual(terminal);
    store.clearWorkerTerminal("graph-1", "attempt-1");
    expect(store.readWorkerTerminal("graph-1", "attempt-1")).toBeNull();
  });

  it("keeps the explicit worker-file GC boundary intact", () => {
    const store = new AntigravitySessionStateStore({ stateDir });
    const now = 10_000_000;
    const maxAgeMs = 24 * 60 * 60_000;
    store.update("conv-session", { activeRoleId: "builder", injectedRoleId: null });
    store.recordWorkspaceConversation("/workspace", "conv-session");
    store.recordPendingToolCall("/workspace", "graph_status", "conv-session", 30_000, now);

    store.recordConfirmedWorker({
      graphId: "g-aged",
      nodeId: "n1",
      attemptId: "a1",
      effectId: "e1",
      conversationId: "conv-aged",
      workspaceDir: "/workspace",
      confirmedAt: now - maxAgeMs - 1,
    });
    store.recordConfirmedWorker({
      graphId: "g-fresh",
      nodeId: "n1",
      attemptId: "a1",
      effectId: "e1",
      conversationId: "conv-fresh",
      workspaceDir: "/workspace",
      confirmedAt: now - 1_000,
    });
    store.recordWorkerTerminal({
      graphId: "g-term",
      nodeId: "n1",
      attemptId: "a1",
      conversationId: "conv-term",
      outcome: "completed",
      stoppedAt: now - maxAgeMs - 1,
    });
    const expiredToken = store.registerWorkerLaunch("builder", "/workspace", 10, 1_000);
    const pendingToken = store.registerWorkerLaunch("builder", "/workspace", 30_000, now);

    expect(store.pruneStaleWorkerFiles(now, maxAgeMs)).toBe(3);
    expect(store.readConfirmedWorker("g-aged", "a1")).toBeNull();
    expect(store.readConfirmedWorker("g-fresh", "a1")?.conversationId).toBe("conv-fresh");
    expect(store.readWorkerTerminal("g-term", "a1")).toBeNull();
    expect(store.inspectWorkerLaunch(expiredToken, now)).toEqual({ kind: "absent" });
    expect(store.inspectWorkerLaunch(pendingToken, now).kind).toBe("pending");

    // Session, workspace-pointer, and pending-call files remain outside this GC
    // (retention policy change requires an owner decision).
    expect(store.read("conv-session")?.activeRoleId).toBe("builder");
    expect(store.latestWorkspaceConversation("/workspace")).toBe("conv-session");
    expect(existsSync(join(stateDir, "pending-calls.json"))).toBe(true);
  });
});

describe("Antigravity malformed persistence and worker TTL validation", () => {
  it("treats non-finite timestamps as malformed across worker records and pending calls", () => {
    const store = new AntigravitySessionStateStore({ stateDir });
    const now = 10_000_000;
    const token = store.registerWorkerLaunch("builder", "/workspace", 60_000, now);
    const tokenFile = join(
      stateDir,
      `worker-launch-${createHash("sha256").update(token).digest("hex")}.json`,
    );
    writeFileSync(
      tokenFile,
      JSON.stringify({ token, roleId: "builder", workspaceDir: "/workspace", expiresAt: 1 }).replace(
        '"expiresAt":1',
        '"expiresAt":1e400',
      ),
      "utf-8",
    );
    expect(store.inspectWorkerLaunch(token, now)).toEqual({ kind: "absent" });
    expect(store.markWorkerLaunchDispatched(token, now)).toBe(false);
    expect(store.consumeWorkerLaunchResult(token, now)).toEqual({ kind: "absent" });

    writeFileSync(
      join(stateDir, "worker-confirmed-bad.json"),
      '{"graphId":"g","attemptId":"a","nodeId":"n","effectId":"e","conversationId":"c","workspaceDir":"/w","confirmedAt":1e400}',
      "utf-8",
    );
    writeFileSync(
      join(stateDir, "worker-terminal-bad.json"),
      '{"graphId":"g","attemptId":"a","nodeId":"n","conversationId":"c","outcome":"completed","stoppedAt":1e400}',
      "utf-8",
    );
    expect(store.readConfirmedWorker("g", "a")).toBeNull();
    expect(store.readWorkerTerminal("g", "a")).toBeNull();
  });

  it("prunes malformed JSON and non-finite worker files and filters malformed pending entries", () => {
    const store = new AntigravitySessionStateStore({ stateDir });
    const now = 10_000_000;
    writeFileSync(join(stateDir, "worker-launch-bad.json"), "{not json", "utf-8");
    writeFileSync(
      join(stateDir, "worker-launch-infinite.json"),
      '{"token":"t","roleId":"builder","workspaceDir":"/w","expiresAt":1e400}',
      "utf-8",
    );
    writeFileSync(
      join(stateDir, "worker-confirmed-infinite.json"),
      '{"graphId":"g","attemptId":"a","nodeId":"n","effectId":"e","conversationId":"c","workspaceDir":"/w","confirmedAt":1e400}',
      "utf-8",
    );
    writeFileSync(
      join(stateDir, "worker-terminal-infinite.json"),
      '{"graphId":"g","attemptId":"a","nodeId":"n","conversationId":"c","outcome":"completed","stoppedAt":1e400}',
      "utf-8",
    );
    expect(store.pruneStaleWorkerFiles(now, 60_000)).toBe(4);
    expect(readdirSync(stateDir).filter((name) => name.startsWith("worker-"))).toEqual([]);

    const pendingFile = join(stateDir, "pending-calls.json");
    writeFileSync(
      pendingFile,
      JSON.stringify({
        calls: [
          { toolName: "graph_status", conversationId: "", expiresAt: now + 30_000 },
          { toolName: "graph_status", conversationId: "conv-inf", expiresAt: 1e400 },
          { toolName: "graph_status", conversationId: "conv-ok", workspaceDir: "/ws", expiresAt: now + 30_000 },
        ],
      }).replace('"expiresAt":1', '"expiresAt":1e400'),
      "utf-8",
    );
    // Only the well-formed finite entry is consumable.
    expect(store.consumePendingToolCall("/ws", "graph_status", now)).toBe("conv-ok");
    expect(store.consumePendingToolCall("/ws", "graph_status", now)).toBeNull();
    expect(existsSync(pendingFile)).toBe(false);
  });

  it("degrades malformed session metadata without accepting empty ids or non-finite timestamps", () => {
    const store = new AntigravitySessionStateStore({ stateDir });
    const sessionFile = (id: string) =>
      join(stateDir, `${createHash("sha256").update(id).digest("hex")}.json`);
    writeFileSync(
      sessionFile("conv-empty"),
      JSON.stringify({ conversationId: "", activeRoleId: "builder" }),
      "utf-8",
    );
    expect(store.read("conv-empty")).toBeNull();
    writeFileSync(
      sessionFile("conv-inf"),
      '{"conversationId":"conv-inf","activeRoleId":"builder","updatedAt":1e400}',
      "utf-8",
    );
    expect(store.read("conv-inf")?.updatedAt).toBe(0);
  });
});
