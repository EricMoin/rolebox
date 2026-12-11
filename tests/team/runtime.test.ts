import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ISessionClient } from "../../src/platform/ports/session-client.ts";
import type { CanonicalToolContext, Message, SessionStatus } from "../../src/platform/types.ts";
import type { ResolvedRole } from "../../src/types.ts";
import { TeamRuntime } from "../../src/team/runtime.ts";
import { TeamStore } from "../../src/team/store.ts";
import { createTeamTools } from "../../src/team/tools.ts";
import type { TeamMember } from "../../src/team/types.ts";

const owner = { sessionID: "owner", agent: "developer" };
const directories: string[] = [];
const runtimes: TeamRuntime[] = [];
afterEach(async () => {
  for (const runtime of runtimes.splice(0)) await runtime.dispose();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

/**
 * Build a team fixture. `memberProblem` models the host's role-model gate (the
 * dsh entry's "no usable provider/model" check) so its precedence against
 * authorization and team state can be pinned. `memberAuthorized` models the
 * dsh entry's role binding: a session switched to another role is unauthorized.
 */
function setup(memberProblem?: (roleId: string) => string | undefined,
  memberAuthorized?: (member: TeamMember) => boolean, creatorPreset?: (sessionId: string) => string | undefined) {
  const directory = mkdtempSync(join(tmpdir(), "team-runtime-"));
  directories.push(directory);
  const roles = ["developer", "designer", "reviewer"].map(id => ({ id, config: { name: id }, subagents: [] }) as unknown as ResolvedRole);
  const messages = new Map<string, Message[]>();
  const statuses = new Map<string, SessionStatus>([["owner", { type: "busy" }]]);
  const prompts: Array<{ id: string; text: string }> = [];
  const abortedSessions: string[] = [];
  const attached: string[] = [];
  let attachFailure: string | undefined;
  let nextSession = 0;
  let accept = true;
  let aborted = true;
  let onAbort: ((id: string) => void | Promise<void>) | undefined;
  const session = {
    async create() { const id = `peer-${++nextSession}`; statuses.set(id, { type: "idle" }); return { id }; },
    async prompt(id: string, options: { parts: Array<{ text: string }> }) {
      prompts.push({ id, text: options.parts[0].text });
      if (!accept) return null;
      statuses.set(id, { type: "busy" });
      const messageId = `prompt-${prompts.length}`;
      messages.set(id, [...(messages.get(id) ?? []), {
        info: { id: messageId, sessionID: id, role: "user", time: { created: Date.now() } },
        parts: [{ type: "text", id: messageId, messageID: messageId, sessionID: id, text: options.parts[0].text }],
      }]);
      return { id: `prompt-${prompts.length}` };
    },
    async status(id: string) { return statuses.get(id) ?? null; },
    async messages(id: string) { return messages.get(id) ?? []; },
    async abort(id: string) { abortedSessions.push(id); await onAbort?.(id); if (aborted) statuses.set(id, { type: "idle" }); return aborted; },
    async attachWorkspace(id: string) { attached.push(id); if (attachFailure === id) throw new Error("Workspace registry unavailable"); },
  } as unknown as ISessionClient;
  function make(platformId = "opencode") {
    const runtime = new TeamRuntime({ directory, platformId, session, roles: () => roles, canPollStatus: true, creatorPreset,
      ...(memberProblem ? { memberProblem } : {}), ...(memberAuthorized ? { memberAuthorized } : {}) });
    runtimes.push(runtime);
    return runtime;
  }
  const runtime = make();
  const team = runtime.create(owner, "Screen", "Design and implement the screen");
  // Adding a member only records membership; the first woken event starts it.
  function wake(content = "Start the collaboration") {
    runtime.send(owner, team.id, { kind: "message", content });
  }
  async function wakePeer(content?: string) {
    wake(content);
    await runtime.tick();
  }
  function finish(id: string, messageId = `final-${id}`) {
    statuses.set(id, { type: "idle" });
    messages.set(id, [...(messages.get(id) ?? []), { info: { id: messageId, sessionID: id, role: "assistant", finish: "stop", time: { created: 1, completed: 2 } },
      parts: [{ type: "text", id: "part", messageID: messageId, sessionID: id, text: "Design ready" }] }]);
  }
  /** A host turn that ended in a structured error, as dsh reports it. */
  function fail(id: string, reason: string, messageId = `failed-${id}`) {
    statuses.set(id, { type: "idle" });
    messages.set(id, [...(messages.get(id) ?? []), { info: { id: `${messageId}-reply`, sessionID: id, role: "assistant", time: { created: 1 } }, parts: [] },
      { info: { id: messageId, sessionID: id, role: "idle", finish: "failed", error: { message: reason, code: "MODEL_ERROR" },
        time: { created: 1, completed: 2 } }, parts: [] }]);
  }
  return { runtime, team, make, finish, fail, wake, wakePeer, prompts, messages, statuses, directory, attached, session, abortedSessions,
    accept(value: boolean) { accept = value; }, abort(value: boolean) { aborted = value; },
    failAttach(id: string) { attachFailure = id; },
    onAbort(hook: (id: string) => void | Promise<void>) { onAbort = hook; } };
}

describe("durable team runtime", () => {
  it("keeps reconciliation and listing working when another team record is corrupt", async () => {
    const f = setup();
    const teamDir = join(f.directory, ".rolebox", "team");
    mkdirSync(join(teamDir, "broken"), { recursive: true });
    writeFileSync(join(teamDir, "broken", "team.sqlite"), "not a SQLite database");
    f.runtime.add(owner, f.team.id, "designer");
    f.runtime.send(owner, f.team.id, { kind: "message", content: "Start collaboration" });
    await expect(f.runtime.tick()).resolves.toBeUndefined();
    expect(f.prompts.length).toBeGreaterThanOrEqual(1);
    expect(f.runtime.list(owner).map(team => team.id)).toContain(f.team.id);
  });
  it.each(["rolebox-workbench", undefined])("retains the team's initial preset (%s) when a peer first wakes after restart", async initial => {
    const creatorPreset = vi.fn((): string | undefined => initial);
    const f = setup(undefined, undefined, creatorPreset);
    const createPeer = vi.spyOn(f.session, "create");
    expect(creatorPreset).toHaveBeenCalledWith(owner.sessionID);
    creatorPreset.mockReturnValue("standard");
    f.runtime.add(owner, f.team.id, "designer");
    expect(createPeer).not.toHaveBeenCalled();
    await f.runtime.dispose();

    const recovered = f.make();
    recovered.send(owner, f.team.id, { kind: "message", content: "Design the screen" });
    await recovered.tick();
    expect(creatorPreset).toHaveBeenCalledTimes(1);
    expect(createPeer.mock.calls).toStrictEqual([[{
      directory: f.directory, agent: "designer", ...(initial ? { agentPreset: initial } : {}),
    }]]);
  });

  it("keeps a live member running beyond fifteen minutes without cancelling or replaying it", async () => {
    const f = setup();
    f.session.observeActivity = async id => f.statuses.get(id)?.type === "busy" ? "running" : "idle";
    f.runtime.add(owner, f.team.id, "designer");
    await f.wakePeer();
    const store = new TeamStore(join(f.directory, ".rolebox", "team"));
    store.update(f.team.id, state => { state.members[1].delivery!.startedAt = Date.now() - 2 * 60 * 60_000; });
    store.close();
    const delivery = f.runtime.status(owner, f.team.id).members[1].delivery;

    await f.runtime.tick();
    await f.runtime.tick();

    const state = f.runtime.status(owner, f.team.id);
    expect(state.status).toBe("active");
    expect(state.members[1]).toMatchObject({ cursor: 0, delivery });
    expect(state.members[1].error).toBeUndefined();
    expect(state.turns).toBe(1);
    expect(f.abortedSessions).toEqual([]);
    expect(f.prompts).toHaveLength(1);
  });

  it("keeps a confirmed live delivery after the scheduling runtime is replaced", async () => {
    const f = setup();
    f.session.observeActivity = async id => f.statuses.get(id)?.type === "busy" ? "running" : "idle";
    f.runtime.add(owner, f.team.id, "designer");
    await f.wakePeer();
    const delivery = f.runtime.status(owner, f.team.id).members[1].delivery;
    await f.runtime.dispose();
    const recovered = f.make();

    await recovered.tick();

    const state = recovered.status(owner, f.team.id);
    expect(state.status).toBe("active");
    expect(state.members[1].delivery).toEqual(delivery);
    expect(state.members[1].error).toBeUndefined();
    expect(f.abortedSessions).toEqual([]);
    expect(f.prompts).toHaveLength(1);
  });

  it("resumes a failed member while preserving a healthy sibling's in-flight work", async () => {
    const f = setup();
    f.session.observeActivity = async id => f.statuses.get(id)?.type === "busy" ? "running" : "idle";
    f.session.prepareResume = async () => true;
    f.runtime.add(owner, f.team.id, "designer");
    f.runtime.add(owner, f.team.id, "reviewer");
    await f.wakePeer();
    const healthyDelivery = f.runtime.status(owner, f.team.id).members[2].delivery;
    f.fail("peer-1", "provider temporarily unavailable");
    await f.runtime.tick();
    expect(f.runtime.status(owner, f.team.id).status).toBe("paused");

    await f.runtime.resume(owner, f.team.id);
    await f.runtime.tick();

    const state = f.runtime.status(owner, f.team.id);
    expect(state.status).toBe("active");
    expect(state.members[2]).toMatchObject({ delivery: healthyDelivery, cursor: 0 });
    expect(f.abortedSessions).toEqual([]);
    expect(f.prompts.map(prompt => prompt.id)).toEqual(["peer-1", "peer-2", "peer-1"]);
    expect(state.turns).toBe(2);
  });

  it("refuses to resume a live peer whose assigned role changed while the team was paused", async () => {
    let reviewerAuthorized = true;
    const f = setup(undefined, member => member.roleId !== "reviewer" || reviewerAuthorized);
    f.session.observeActivity = async id => f.statuses.get(id)?.type === "busy" ? "running" : "idle";
    f.session.prepareResume = async () => true;
    f.runtime.add(owner, f.team.id, "designer");
    f.runtime.add(owner, f.team.id, "reviewer");
    await f.wakePeer();
    f.fail("peer-1", "provider temporarily unavailable");
    await f.runtime.tick();
    reviewerAuthorized = false;

    await expect(f.runtime.resume(owner, f.team.id)).rejects.toThrow("assigned role");

    const state = f.runtime.status(owner, f.team.id);
    expect(state.status).toBe("paused");
    expect(state.members[2].delivery).toBeDefined();
    expect(state.members[2].cursor).toBe(0);
    expect(f.abortedSessions).toEqual([]);
  });

  it.each(["unavailable", "error"])("keeps failed work paused when restoring its session returns %s", async mode => {
    const f = setup();
    f.session.prepareResume = async () => {
      if (mode === "error") throw new Error("host session restore failed");
      return false;
    };
    f.runtime.add(owner, f.team.id, "designer");
    await f.wakePeer();
    f.fail("peer-1", "provider temporarily unavailable");
    await f.runtime.tick();
    const before = f.runtime.status(owner, f.team.id);

    await expect(f.runtime.resume(owner, f.team.id)).rejects.toThrow(mode === "error" ? "host session restore failed" : "could not restore");

    const state = f.runtime.status(owner, f.team.id);
    expect(state.status).toBe("paused");
    expect(state.members[1]).toEqual(before.members[1]);
    expect(state.turns).toBe(before.turns);
    expect(state.control).toBeUndefined();
    expect(state.events.some(event => event.type === "team_resumed")).toBe(false);
    expect(f.prompts).toHaveLength(1);
    expect(f.abortedSessions).toEqual([]);
  });

  it("allows an active peer to resume while preserving its own running delivery", async () => {
    const f = setup();
    f.session.observeActivity = async id => f.statuses.get(id)?.type === "busy" ? "running" : "idle";
    f.session.prepareResume = async () => true;
    f.runtime.add(owner, f.team.id, "designer");
    f.runtime.add(owner, f.team.id, "reviewer");
    await f.wakePeer();
    const caller = { sessionID: "peer-2", agent: "reviewer" };
    const delivery = f.runtime.status(owner, f.team.id).members[2].delivery;
    f.fail("peer-1", "provider temporarily unavailable");
    await f.runtime.tick();

    await f.runtime.resume(caller, f.team.id);
    await f.runtime.tick();

    const state = f.runtime.status(owner, f.team.id);
    expect(state.status).toBe("active");
    expect(state.members[2].delivery).toEqual(delivery);
    expect(state.events.findLast(event => event.type === "team_resumed")?.sender).toBe(state.members[2].id);
    expect(f.abortedSessions).toEqual([]);
    expect(f.prompts.map(prompt => prompt.id)).toEqual(["peer-1", "peer-2", "peer-1"]);
    expect(() => f.runtime.add(caller, f.team.id, "developer")).toThrow("creator");
    await expect(f.runtime.remove(caller, f.team.id, state.members[1].id)).rejects.toThrow("creator");
    await expect(f.runtime.delete(caller, f.team.id)).rejects.toThrow("creator");
  });

  it("lets a peer continue its confirmed delivery after an old error without resetting an exhausted budget", async () => {
    const f = setup();
    f.session.observeActivity = async id => f.statuses.get(id)?.type === "busy" ? "running" : "idle";
    f.session.prepareResume = async () => true;
    f.runtime.add(owner, f.team.id, "designer");
    await f.wakePeer();
    const store = new TeamStore(join(f.directory, ".rolebox", "team"));
    store.update(f.team.id, state => {
      state.status = "paused";
      state.maxTurns = 1;
      state.members[1].error = "Previous execution timeout";
    });
    store.close();
    const delivery = f.runtime.status(owner, f.team.id).members[1].delivery!;

    await f.runtime.resume({ sessionID: "peer-1", agent: "designer" }, f.team.id);
    await f.runtime.tick();

    const state = f.runtime.status(owner, f.team.id);
    expect(state.status).toBe("active");
    expect(state.turns).toBe(1);
    expect(state.members[1].delivery).toEqual(delivery);
    expect(state.members[1].error).toBeUndefined();
    expect(state.members[1].cursor).toBe(0);
    expect(f.abortedSessions).toEqual([]);
    expect(f.prompts).toHaveLength(1);
    f.finish("peer-1", "continued-final");
    await f.runtime.tick();
    expect(f.runtime.status(owner, f.team.id).members[1].cursor).toBe(delivery.throughSeq);
    expect(f.runtime.status(owner, f.team.id).turns).toBe(1);
  });

  it("permits already authorized sibling work to finish when removal exhausted the dispatch budget", async () => {
    const f = setup();
    f.session.observeActivity = async id => f.statuses.get(id)?.type === "busy" ? "running" : "idle";
    f.session.prepareResume = async () => true;
    const removed = f.runtime.add(owner, f.team.id, "designer");
    f.runtime.add(owner, f.team.id, "reviewer");
    await f.wakePeer();
    const store = new TeamStore(join(f.directory, ".rolebox", "team"));
    store.update(f.team.id, state => { state.maxTurns = 2; });
    store.close();
    const delivery = f.runtime.status(owner, f.team.id).members[2].delivery;
    await f.runtime.remove(owner, f.team.id, removed.id);

    await f.runtime.resume(owner, f.team.id);
    f.runtime.send({ sessionID: "peer-2", agent: "reviewer" }, f.team.id,
      { kind: "message", content: "Review is still running", recipient: "developer" });
    f.statuses.set("owner", { type: "idle" });
    await f.runtime.tick();

    const state = f.runtime.status(owner, f.team.id);
    expect(state.status).toBe("active");
    expect(state.turns).toBe(2);
    expect(state.members[2].delivery).toEqual(delivery);
    expect(f.abortedSessions).toEqual(["peer-1"]);
    expect(f.prompts).toHaveLength(2);
    f.finish("peer-2");
    await f.runtime.tick();
    await f.runtime.tick();
    expect(f.runtime.status(owner, f.team.id).status).toBe("paused");
    expect(f.prompts).toHaveLength(2);
  });

  it("rechecks role authority after awaiting session restoration", async () => {
    let authorized = true;
    const f = setup(undefined, () => authorized);
    f.runtime.add(owner, f.team.id, "designer");
    await f.wakePeer();
    f.fail("peer-1", "provider temporarily unavailable");
    await f.runtime.tick();
    f.session.prepareResume = async () => {
      await Promise.resolve();
      authorized = false;
      return true;
    };

    await expect(f.runtime.resume(owner, f.team.id)).rejects.toThrow("assigned role");

    const state = f.runtime.status(owner, f.team.id);
    expect(state.status).toBe("paused");
    expect(state.members[1].cursor).toBe(0);
    expect(state.events.some(event => event.type === "team_resumed")).toBe(false);
    expect(f.abortedSessions).toEqual([]);
  });

  it("refuses an ambiguous caller delivery without cancelling the tool's own running turn", async () => {
    const f = setup();
    f.session.observeActivity = async id => f.statuses.get(id)?.type === "busy" ? "running" : "idle";
    f.session.prepareResume = async () => true;
    f.runtime.add(owner, f.team.id, "designer");
    f.accept(false);
    await f.wakePeer();
    f.statuses.set("peer-1", { type: "busy" });
    const before = f.runtime.status(owner, f.team.id).members[1];

    await expect(f.runtime.resume({ sessionID: "peer-1", agent: "designer" }, f.team.id)).rejects.toThrow();

    const state = f.runtime.status(owner, f.team.id);
    expect(state.status).toBe("paused");
    expect(state.members[1].delivery).toEqual(before.delivery);
    expect(state.members[1].cursor).toBe(0);
    expect(f.abortedSessions).toEqual([]);
    expect(f.prompts).toHaveLength(1);
  });

  it("refuses resume from nonmembers, mismatched roles and removed members", async () => {
    const f = setup();
    const peer = f.runtime.add(owner, f.team.id, "designer");
    await f.wakePeer();
    await f.runtime.remove(owner, f.team.id, peer.id);
    for (const actor of [
      { sessionID: "unrelated-session", agent: "designer" },
      { sessionID: "owner", agent: "designer" },
      { sessionID: "peer-1", agent: "designer" },
    ]) {
      await expect(f.runtime.resume(actor, f.team.id)).rejects.toThrow("active member");
    }
    expect(f.runtime.status(owner, f.team.id).status).toBe("paused");
  });

  it("restores an interrupted member without a delivery and delivers pending events in its existing session", async () => {
    const f = setup();
    let disconnected = false;
    const restored: Array<{ id: string; agent: string }> = [];
    f.session.observeActivity = async id => id === "peer-1" && disconnected
      ? "interrupted" : f.statuses.get(id)?.type === "busy" ? "running" : "idle";
    f.session.prepareResume = async (id, options) => {
      restored.push({ id, agent: options.agent });
      disconnected = false;
      f.statuses.set(id, { type: "idle" });
      return true;
    };
    f.runtime.add(owner, f.team.id, "designer");
    await f.wakePeer();
    f.finish("peer-1");
    await f.runtime.tick();
    const before = f.runtime.status(owner, f.team.id).members[1];
    expect(before.delivery).toBeUndefined();
    f.wake("Continue from the existing design artifact");
    disconnected = true;
    f.statuses.set("peer-1", { type: "busy" });
    await f.runtime.tick();
    expect(f.runtime.status(owner, f.team.id).status).toBe("paused");

    await f.runtime.resume(owner, f.team.id);
    await f.runtime.tick();

    const state = f.runtime.status(owner, f.team.id);
    expect(restored).toEqual([{ id: "peer-1", agent: "designer" }]);
    expect(state.status).toBe("active");
    expect(state.members[1]).toMatchObject({ sessionId: "peer-1", lastTurnId: before.lastTurnId, cursor: before.cursor });
    expect(state.members[1].delivery).toBeDefined();
    expect(f.prompts.map(prompt => prompt.id)).toEqual(["peer-1", "peer-1"]);
    expect(f.prompts[1].text).toContain("Continue from the existing design artifact");
    expect(f.abortedSessions).toEqual([]);
  });

  it("does not treat unknown activity as confirmed idle when another delivery is pending", async () => {
    const f = setup();
    let unknown = false;
    f.session.observeActivity = async id => id === "peer-1" && unknown
      ? "unknown" : f.statuses.get(id)?.type === "busy" ? "running" : "idle";
    f.runtime.add(owner, f.team.id, "designer");
    await f.wakePeer();
    f.finish("peer-1");
    await f.runtime.tick();
    const before = f.runtime.status(owner, f.team.id).members[1];
    f.wake("Pending review");
    unknown = true;

    await f.runtime.tick();

    const state = f.runtime.status(owner, f.team.id);
    expect(state.members[1].cursor).toBe(before.cursor);
    expect(state.members[1].delivery).toBeUndefined();
    expect(f.prompts).toHaveLength(1);
    expect(f.abortedSessions).toEqual([]);
  });

  it("refunds a confirmed failed delivery so a one-turn team can recover without resetting completed work", async () => {
    const f = setup();
    f.session.observeActivity = async id => f.statuses.get(id)?.type === "busy" ? "running" : "idle";
    f.session.prepareResume = async () => true;
    f.runtime.add(owner, f.team.id, "designer");
    const store = new TeamStore(join(f.directory, ".rolebox", "team"));
    store.update(f.team.id, state => { state.maxTurns = 1; });
    store.close();
    await f.wakePeer();
    expect(f.runtime.status(owner, f.team.id).turns).toBe(1);
    f.statuses.set("peer-1", { type: "idle" });

    await f.runtime.handleEvent({ type: "session.error", rawType: "session.error", properties: { sessionID: "peer-1" } });
    const failed = f.runtime.status(owner, f.team.id);
    expect(failed.status).toBe("paused");
    expect(failed.turns).toBe(0);
    expect(failed.members[1].delivery).toBeUndefined();
    expect(failed.members[1].cursor).toBe(0);
    await f.runtime.resume(owner, f.team.id);
    await f.runtime.tick();
    expect(f.prompts.map(prompt => prompt.id)).toEqual(["peer-1", "peer-1"]);
    expect(f.runtime.status(owner, f.team.id).turns).toBe(1);

    f.finish("peer-1", "successful-retry");
    await f.runtime.tick();
    f.wake("Another task after the completed turn");
    await f.runtime.tick();
    await expect(f.runtime.resume(owner, f.team.id)).rejects.toThrow("budget exhausted");
    expect(f.runtime.status(owner, f.team.id).turns).toBe(1);
    expect(f.prompts).toHaveLength(2);
  });

  it("settles a durable final before applying an expired delivery timeout after restart", async () => {
    const f = setup();
    f.runtime.add(owner, f.team.id, "designer");
    await f.wakePeer();
    f.finish("peer-1");
    const store = new TeamStore(join(f.directory, ".rolebox", "team"));
    store.update(f.team.id, state => { state.members[1].delivery!.startedAt = Date.now() - 60 * 60_000; });
    store.close();
    await f.runtime.dispose();
    const recovered = f.make();
    await recovered.tick();
    const state = recovered.status(owner, f.team.id);
    expect(state.status).toBe("active");
    expect(state.members[1].delivery).toBeUndefined();
    expect(state.members[1].cursor).toBe(3);
    expect(state.events.filter(event => event.type === "turn_completed")).toHaveLength(1);
    expect(f.prompts).toHaveLength(1);
  });

  it("waits for the host to confirm an evicted creator is idle despite cached events", async () => {
    const f = setup();
    f.runtime.add(owner, f.team.id, "designer");
    await f.wakePeer();
    f.runtime.send({ sessionID: "peer-1", agent: "designer" }, f.team.id, { kind: "message", content: "Ready for review" });
    f.statuses.delete("owner");
    await f.runtime.handleEvent({ type: "session.idle", rawType: "session.idle", properties: { sessionID: "owner" } });
    await f.runtime.tick();
    expect(f.prompts.map(prompt => prompt.id)).toEqual(["peer-1"]);
    f.statuses.set("owner", { type: "idle" });
    await f.runtime.tick();
    expect(f.prompts.map(prompt => prompt.id)).toEqual(["peer-1", "owner"]);
  });

  it("binds a peer session, claims tasks atomically, and rejects nonmembers or private roles", async () => {
    const f = setup();
    const peer = f.runtime.add(owner, f.team.id, "designer");
    expect(() => f.runtime.add(owner, f.team.id, "developer--private")).toThrow("top-level");
    await f.wakePeer();
    const actual = f.runtime.status(owner, f.team.id).members.find(m => m.id === peer.id)!;
    const actor = { sessionID: actual.sessionId!, agent: "designer" };
    const offer = f.runtime.send(owner, f.team.id, { kind: "task_offer", content: "Design the screen" });
    // A task can only be completed or released after a member claimed it.
    expect(() => f.runtime.send(owner, f.team.id, { kind: "task_complete", content: "not claimed yet", task_id: offer.taskId })).toThrow("Task is not claimed");
    expect(() => f.runtime.send(owner, f.team.id, { kind: "task_release", content: "nothing to release", task_id: offer.taskId })).toThrow("Task is not claimed");
    f.runtime.send(actor, f.team.id, { kind: "task_claim", content: "I will design", task_id: offer.taskId });
    expect(() => f.runtime.send(owner, f.team.id, { kind: "task_claim", content: "I will take it", task_id: offer.taskId })).toThrow("already claimed");
    expect(() => f.runtime.send({ ...actor, sessionID: "unrelated" }, f.team.id, { kind: "message", content: "spoof" })).toThrow("not an active member");
    expect(() => f.runtime.send(owner, f.team.id, { kind: "task_complete", content: "not mine", task_id: offer.taskId })).toThrow("current task owner");
    f.runtime.send(actor, f.team.id, { kind: "task_complete", content: "Design spec", task_id: offer.taskId });
    expect(f.runtime.status(owner, f.team.id).tasks[0]).toMatchObject({ status: "completed", owner: peer.id, result: "Design spec" });
    expect(() => f.runtime.send(actor, f.team.id, { kind: "task_complete", content: "again", task_id: offer.taskId })).toThrow("Task is already completed");
    expect(() => f.runtime.send(actor, f.team.id, { kind: "task_claim", content: "reclaim", task_id: offer.taskId })).toThrow("Task is already completed");
    // The rejected branches left the completed task untouched.
    expect(f.runtime.status(owner, f.team.id).tasks[0]).toMatchObject({ status: "completed", result: "Design spec" });
  });

  it("reports authorization and team state before a member's role-model problem", async () => {
    const f = setup(() => "no usable provider/model");
    const outsider = { sessionID: "unrelated", agent: "designer" };
    expect(f.runtime.list(outsider)).toEqual([]);
    expect(() => f.runtime.status(outsider, f.team.id)).toThrow("not an active member");

    // A call that may not change membership is told exactly that; the model
    // gate belongs to a call that reached the mutation.
    expect(() => f.runtime.add(outsider, f.team.id, "designer")).toThrow("not an active member");
    // The creator passes the checks and still gets the real role-model reason,
    // with no member recorded.
    expect(() => f.runtime.add(owner, f.team.id, "designer")).toThrow("no usable provider/model");
    expect(f.runtime.status(owner, f.team.id).members.map(member => member.roleId)).toEqual(["developer"]);
    // A deleted team reports its own state rather than the model problem.
    await f.runtime.delete(owner, f.team.id);
    expect(() => f.runtime.add(owner, f.team.id, "designer")).toThrow("Team is deleted");
  });

  it("deduplicates turns and does not wake agents for completion or membership notices", async () => {
    const f = setup();
    f.runtime.add(owner, f.team.id, "designer");
    await f.wakePeer();
    f.finish("peer-1");
    await f.runtime.tick();
    await f.runtime.tick();
    const state = f.runtime.status(owner, f.team.id);
    expect(state.events.filter(e => e.type === "turn_completed")).toHaveLength(1);
    expect(state.members[1].cursor).toBe(3);
    expect(f.prompts).toHaveLength(1);
  });

  it("publishes turn status without disclosing a member's private final transcript", async () => {
    const f = setup();
    f.runtime.add(owner, f.team.id, "designer");
    await f.wakePeer();
    f.finish("peer-1");
    const final = f.messages.get("peer-1")!.at(-1)!;
    final.parts = [{ type: "text", id: "private", messageID: final.info.id, sessionID: "peer-1",
      text: "Internal work used designer--private-review and its private skill." }];
    await f.runtime.tick();
    const state = f.runtime.status(owner, f.team.id);
    expect(state.events.some(event => event.type === "turn_completed" && !event.wake)).toBe(true);
    expect(JSON.stringify(state.events)).not.toContain("designer--private-review");
    expect(f.messages.get("peer-1")!.at(-1)!.parts).toEqual(final.parts);
    expect(f.prompts).toHaveLength(1);
  });

  it("coalesces messages while a member is busy, then delivers once", async () => {
    const f = setup();
    f.runtime.add(owner, f.team.id, "designer");
    await f.wakePeer();
    f.runtime.send(owner, f.team.id, { kind: "message", content: "Use a warm palette" });
    f.runtime.send(owner, f.team.id, { kind: "message", content: "Check contrast" });
    await f.runtime.tick();
    expect(f.prompts).toHaveLength(1);
    f.finish("peer-1");
    await f.runtime.tick();
    expect(f.prompts).toHaveLength(2);
    expect(f.prompts[1].text).toContain("Check contrast");
    expect(f.prompts[1].text).toContain("Use a warm palette");
  });

  it("recovers a completed in-flight delivery without executing it again", async () => {
    const f = setup();
    f.runtime.add(owner, f.team.id, "designer");
    await f.wakePeer();
    await f.runtime.dispose();
    f.finish("peer-1");
    const recovered = f.make();
    await recovered.tick();
    expect(recovered.status(owner, f.team.id).members[1].delivery).toBeUndefined();
    expect(f.prompts).toHaveLength(1);
  });

  it("pauses ambiguous delivery and preserves its cursor until confirmed cancellation and resumption", async () => {
    const f = setup();
    f.runtime.add(owner, f.team.id, "designer");
    f.accept(false);
    await f.wakePeer();
    let state = f.runtime.status(owner, f.team.id);
    expect(state.status).toBe("paused");
    expect(state.members[1].cursor).toBe(0);
    expect(state.members[1].delivery).toBeDefined();
    f.abort(false);
    await expect(f.runtime.resume(owner, f.team.id)).rejects.toThrow("not confirmed");
    f.abort(true);
    f.accept(true);
    await f.runtime.resume(owner, f.team.id);
    await f.runtime.tick();
    expect(f.prompts).toHaveLength(2);
    state = f.runtime.status(owner, f.team.id);
    expect(state.status).toBe("active");
  });

  it("uses durable reservations across runtimes and retains a hard turn budget", async () => {
    const f = setup();
    f.runtime.add(owner, f.team.id, "designer");
    const second = f.make();
    f.wake();
    await Promise.all([f.runtime.tick(), second.tick()]);
    expect(f.prompts).toHaveLength(1);
    const store = new TeamStore(join(f.directory, ".rolebox", "team"));
    store.update(f.team.id, state => { state.maxTurns = 1; });
    store.close();
    f.finish("peer-1");
    f.runtime.send(owner, f.team.id, { kind: "message", content: "One more revision" });
    await second.tick();
    expect(second.status(owner, f.team.id).status).toBe("paused");
    expect(f.prompts).toHaveLength(1);
    await expect(second.resume(owner, f.team.id)).rejects.toThrow("budget exhausted");
  });

  it("prevents another host platform from mutating a team even with colliding identities", () => {
    const f = setup();
    const otherHost = f.make("other");
    expect(() => otherHost.add(owner, f.team.id, "designer")).toThrow("another host");
    expect(() => otherHost.send(owner, f.team.id, { kind: "message", content: "collision" })).toThrow("another host");
  });

  it("repairs workspace grouping for active managed peers only", async () => {
    const f = setup();
    f.runtime.add(owner, f.team.id, "designer");
    const reviewer = f.runtime.add(owner, f.team.id, "reviewer");
    await f.wakePeer();
    f.finish("peer-1"); f.finish("peer-2");
    await f.runtime.tick();
    expect(f.runtime.status(owner, f.team.id).members.map(member => member.sessionId)).toEqual(["owner", "peer-1", "peer-2"]);

    // A removed member keeps its session id in the store, and a re-added role
    // has no session until the host creates one.
    await f.runtime.remove(owner, f.team.id, reviewer.id);
    await f.runtime.resume(owner, f.team.id);
    expect(f.runtime.add(owner, f.team.id, "reviewer").sessionId).toBeUndefined();

    await f.runtime.adoptSessions();

    expect(f.attached).toEqual(["peer-1"]);
  });

  it("continues workspace repair after a host rejection and skips other platforms", async () => {
    const f = setup();
    f.runtime.add(owner, f.team.id, "designer");
    f.runtime.add(owner, f.team.id, "reviewer");
    await f.wakePeer();
    expect(f.runtime.status(owner, f.team.id).members.map(member => member.sessionId)).toEqual(["owner", "peer-1", "peer-2"]);

    // A runtime for another host platform must not touch these teams.
    await f.make("other").adoptSessions();
    expect(f.attached).toEqual([]);

    f.failAttach("peer-1");
    await f.runtime.adoptSessions();
    expect(f.attached).toEqual(["peer-1", "peer-2"]);
  });

  it("broadcasts departure, releases claims, and retains a closed team's history", async () => {
    const f = setup();
    const peer = f.runtime.add(owner, f.team.id, "designer");
    await f.wakePeer();
    const offer = f.runtime.send(owner, f.team.id, { kind: "task_offer", content: "Design" });
    f.runtime.send({ sessionID: "peer-1", agent: "designer" }, f.team.id, { kind: "task_claim", content: "Claim", task_id: offer.taskId });
    await f.runtime.remove(owner, f.team.id, peer.id);
    const state = f.runtime.status(owner, f.team.id);
    expect(state.status).toBe("paused");
    expect(state.tasks[0].status).toBe("offered");
    expect(state.events.at(-1)?.type).toBe("member_left");
    await f.runtime.delete(owner, f.team.id);
    expect(f.runtime.status(owner, f.team.id).status).toBe("deleted");
    expect(() => f.runtime.send(owner, f.team.id, { kind: "message", content: "late" })).toThrow("deleted");
  });

  it("releases expired claims and wakes peers, while a running owner keeps its claim", async () => {
    const f = setup();
    f.runtime.add(owner, f.team.id, "designer");
    await f.wakePeer();
    const offer = f.runtime.send(owner, f.team.id, { kind: "task_offer", content: "Design" });
    f.runtime.send({ sessionID: "peer-1", agent: "designer" }, f.team.id, { kind: "task_claim", content: "Claim", task_id: offer.taskId });
    const store = new TeamStore(join(f.directory, ".rolebox", "team"));
    store.update(f.team.id, state => { state.tasks[0].leaseUntil = 0; });
    store.close();
    await f.runtime.tick();
    expect(f.runtime.status(owner, f.team.id).tasks[0].status).toBe("claimed");
    f.finish("peer-1");
    await f.runtime.tick();
    await f.runtime.tick();
    // Another queued task event may start a new owner turn; complete it before the lease can be released.
    if (f.runtime.status(owner, f.team.id).members[1].delivery) { f.finish("peer-1", "second-final"); await f.runtime.tick(); }
    await f.runtime.tick();
    expect(f.runtime.status(owner, f.team.id).tasks[0].status).toBe("offered");
    expect(f.runtime.status(owner, f.team.id).events.some(e => e.sender === "system" && e.type === "task_release")).toBe(true);
  });

  it("does not let a managed peer create independent teams to reset its turn budget", async () => {
    const f = setup();
    f.runtime.add(owner, f.team.id, "designer");
    await f.wakePeer();
    expect(() => f.runtime.create({ sessionID: "peer-1", agent: "designer" }, "Nested", "More work")).toThrow("existing team");
  });

  it("keeps a failed turn's real reason, refunds its turn, and replays the pending event after resume", async () => {
    const f = setup();
    f.runtime.add(owner, f.team.id, "designer");
    await f.wakePeer();
    const delivered = f.runtime.status(owner, f.team.id).members[1].delivery!;
    expect(f.runtime.status(owner, f.team.id).turns).toBe(1);

    f.fail("peer-1", "provider returned 500");
    await f.runtime.tick();
    let state = f.runtime.status(owner, f.team.id);
    expect(state.status).toBe("paused");
    expect(state.turns).toBe(0);
    expect(state.members[1].error).toBe("provider returned 500 (MODEL_ERROR)");
    expect(state.members[1].delivery).toBeUndefined();
    expect(state.members[1].cursor).toBe(0);
    const failures = state.events.filter(event => event.type === "member_failed");
    expect(failures).toHaveLength(1);
    expect(failures[0].content).toBe("Member turn failed: provider returned 500 (MODEL_ERROR)");

    expect(await f.runtime.resume(owner, f.team.id)).toEqual(["designer: provider returned 500 (MODEL_ERROR)"]);
    await f.runtime.tick();
    expect(f.prompts).toHaveLength(2);
    expect(f.prompts[1].text).toContain("Start the collaboration");

    f.finish("peer-1", "recovered-final");
    await f.runtime.tick();
    state = f.runtime.status(owner, f.team.id);
    expect(state.status).toBe("active");
    // The replayed batch also carried the failure and resume notices.
    expect(state.members[1].cursor).toBeGreaterThan(delivered.throughSeq);
    expect(state.members[1].error).toBeUndefined();
    expect(state.events.filter(event => event.type === "turn_completed")).toHaveLength(1);
  });

  it("does not refund a failed peer turn without a team delivery", async () => {
    const f = setup();
    f.runtime.add(owner, f.team.id, "designer");
    await f.wakePeer();
    f.finish("peer-1");
    await f.runtime.tick();
    expect(f.runtime.status(owner, f.team.id).turns).toBe(1);

    f.fail("peer-1", "Ordinary turn failed");
    await f.runtime.tick();
    const failed = f.runtime.status(owner, f.team.id);
    expect(failed.status).toBe("paused");
    expect(failed.members[1].delivery).toBeUndefined();
    expect(failed.turns).toBe(1);

    await f.runtime.resume(owner, f.team.id);
    await f.runtime.tick();
    expect(f.runtime.status(owner, f.team.id).turns).toBe(1);
    expect(f.prompts).toHaveLength(1);
  });

  it("does not record the creator's ordinary turns as team turns", async () => {
    const f = setup();
    f.runtime.add(owner, f.team.id, "designer");
    await f.wakePeer();
    const before = f.runtime.status(owner, f.team.id);

    // The creator's own chat turn: a final answer with no team delivery.
    f.finish("owner", "owner-final");
    await f.runtime.tick();
    let state = f.runtime.status(owner, f.team.id);
    expect(state.nextSeq).toBe(before.nextSeq);
    expect(state.events.some(event => event.type === "turn_completed")).toBe(false);

    // A failed ordinary turn is equally not a team turn: nothing is recorded.
    f.fail("owner", "Ordinary turn failed");
    await f.runtime.tick();
    state = f.runtime.status(owner, f.team.id);
    expect(state.status).toBe("active");
    expect(state.nextSeq).toBe(before.nextSeq);
    expect(state.members[0].error).toBeUndefined();
    expect(state.events.some(event => event.type === "member_failed")).toBe(false);
  });

  it("stops reconciling a member whose session switched to another role", async () => {
    let authorized = true;
    const f = setup(undefined, () => authorized);
    f.runtime.add(owner, f.team.id, "designer");
    await f.wakePeer();
    expect(f.runtime.status(owner, f.team.id).members[1].delivery).toBeDefined();

    // The session was switched to another role while its team turn was running.
    authorized = false;
    f.finish("peer-1");
    await f.runtime.tick();
    const state = f.runtime.status(owner, f.team.id);
    expect(state.status).toBe("paused");
    expect(state.members[1].error).toBe("Member session is no longer the assigned role; restore its assigned role before resuming the team");
    expect(state.events.some(event => event.type === "turn_completed")).toBe(false);
    expect(state.events.filter(event => event.type === "member_failed")).toHaveLength(1);
    expect(state.members[1].cursor).toBe(0);
  });

  it("removes a busy member without recording its intentional abort as a failure", async () => {
    const f = setup();
    const peer = f.runtime.add(owner, f.team.id, "designer");
    await f.wakePeer();
    const offer = f.runtime.send(owner, f.team.id, { kind: "task_offer", content: "Design" });
    f.runtime.send({ sessionID: "peer-1", agent: "designer" }, f.team.id, { kind: "task_claim", content: "Claim", task_id: offer.taskId });
    // The host reports the aborted turn end while the removal is aborting it.
    f.onAbort(id => { f.fail(id, "DSH turn ended: aborted"); return f.runtime.tick(); });

    await f.runtime.remove(owner, f.team.id, peer.id);
    const state = f.runtime.status(owner, f.team.id);
    expect(state.events.some(event => event.type === "member_left")).toBe(true);
    expect(state.events.some(event => event.type === "task_release")).toBe(true);
    expect(state.events.some(event => event.type === "member_failed")).toBe(false);
    expect(await f.runtime.resume(owner, f.team.id)).toEqual([]);
  });

  it("notices a silent member completion without disclosing its private answer", async () => {
    const f = setup();
    const peer = f.runtime.add(owner, f.team.id, "designer");
    await f.wakePeer();
    f.finish("peer-1");
    const final = f.messages.get("peer-1")!.at(-1)!;
    final.parts = [{ type: "text", id: "private", messageID: final.info.id, sessionID: "peer-1",
      text: "Internal work used designer--private-review and its private skill." }];
    await f.runtime.tick();
    const state = f.runtime.status(owner, f.team.id);
    const notices = state.events.filter(event => event.type === "member_silent");
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({ sender: peer.id, recipient: state.members[0].id, wake: true });
    expect(notices[0].content).toBe("Member completed a turn without publishing a team event; its answer stays private. " +
      "Ask it to publish with team_send_event if you need the result.");
    expect(JSON.stringify(state.events)).not.toContain("designer--private-review");
  });

  it("does not notice a member that published during its turn", async () => {
    const f = setup();
    f.runtime.add(owner, f.team.id, "designer");
    await f.wakePeer();
    f.runtime.send({ sessionID: "peer-1", agent: "designer" }, f.team.id, { kind: "message", content: "Design ready" });
    f.finish("peer-1");
    await f.runtime.tick();
    const state = f.runtime.status(owner, f.team.id);
    expect(state.events.filter(event => event.type === "turn_completed")).toHaveLength(1);
    expect(state.events.some(event => event.type === "member_silent")).toBe(false);
  });

  it("still notices a member that only claimed a task during its turn", async () => {
    const f = setup();
    f.runtime.add(owner, f.team.id, "designer");
    await f.wakePeer();
    const offer = f.runtime.send(owner, f.team.id, { kind: "task_offer", content: "Design quietly", wake: false });
    f.runtime.send({ sessionID: "peer-1", agent: "designer" }, f.team.id, { kind: "task_claim", content: "Claim", task_id: offer.taskId });
    f.finish("peer-1");
    await f.runtime.tick();
    const state = f.runtime.status(owner, f.team.id);
    expect(state.events.filter(event => event.type === "member_silent")).toHaveLength(1);
  });

  it("reports budget exhaustion in the single-team status", async () => {
    const f = setup();
    const tools = createTeamTools(f.runtime);
    const read = async () => JSON.parse(String(await tools.team_status.execute({ team_id: f.team.id },
      owner as unknown as CanonicalToolContext)));
    f.runtime.add(owner, f.team.id, "designer");
    await f.wakePeer();
    expect(await read()).toMatchObject({ turns: 1, maxTurns: 40, budgetExhausted: false });

    const store = new TeamStore(join(f.directory, ".rolebox", "team"));
    store.update(f.team.id, state => { state.maxTurns = 1; });
    store.close();
    expect(await read()).toMatchObject({ turns: 1, maxTurns: 1, budgetExhausted: true });
  });

  it("registers a quiet task offer without waking anyone while a normal offer still wakes", async () => {
    const f = setup();
    f.runtime.add(owner, f.team.id, "designer");
    await f.wakePeer();
    f.finish("peer-1");
    await f.runtime.tick();
    expect(f.prompts).toHaveLength(1);

    const quiet = f.runtime.send(owner, f.team.id, { kind: "task_offer", content: "Design quietly", wake: false });
    await f.runtime.tick();
    expect(f.prompts).toHaveLength(1);
    // The offer is recorded, so the offerer can claim it without a wake-up.
    f.runtime.send(owner, f.team.id, { kind: "task_claim", content: "I will take it", task_id: quiet.taskId });
    expect(f.runtime.status(owner, f.team.id).tasks.find(task => task.id === quiet.taskId))
      .toMatchObject({ status: "claimed", owner: f.runtime.status(owner, f.team.id).members[0].id });

    const loud = f.runtime.send(owner, f.team.id, { kind: "task_offer", content: "Design loudly" });
    await f.runtime.tick();
    expect(f.prompts).toHaveLength(2);
    expect(f.prompts[1].text).toContain("Design loudly");
    expect(f.runtime.status(owner, f.team.id).tasks.find(task => task.id === loud.taskId)?.status).toBe("offered");
  });
  it("defers event and pump mutations while a lifecycle control awaits host calls", async () => {
    const f = setup();
    f.session.observeActivity = async id => f.statuses.get(id)?.type === "busy" ? "running" : "idle";
    const member = f.runtime.add(owner, f.team.id, "designer");
    f.runtime.add(owner, f.team.id, "reviewer");
    await f.wakePeer();
    expect(f.prompts).toHaveLength(2);

    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let entered!: () => void;
    const enteredPromise = new Promise<void>((resolve) => { entered = resolve; });
    f.onAbort(async id => {
      if (id === "peer-1") {
        entered();
        await gate;
      }
    });
    const removing = f.runtime.remove(owner, f.team.id, member.id);
    await enteredPromise;
    const before = f.runtime.status(owner, f.team.id);
    expect(before.control).toBeDefined();
    expect(before.members[2].delivery).toBeDefined();

    await f.runtime.handleEvent({
      type: "session.error",
      rawType: "session.error",
      properties: { sessionID: "peer-2" },
    } as never);
    f.finish("peer-2");
    await f.runtime.tick();

    const during = f.runtime.status(owner, f.team.id);
    expect(during.status).toBe("paused");
    expect(during.members[2].error).toBeUndefined();
    expect(during.members[2].delivery).toEqual(before.members[2].delivery);
    expect(during.turns).toBe(before.turns);
    expect(during.events.some(event => event.type === "turn_completed")).toBe(false);

    release();
    await removing;
    const after = f.runtime.status(owner, f.team.id);
    expect(after.members[1].status).toBe("removed");
    expect(after.members[2].delivery).toBeDefined();
    expect(after.events.some(event => event.type === "member_failed")).toBe(false);

    await f.runtime.resume(owner, f.team.id);
    const resumed = f.runtime.status(owner, f.team.id);
    expect(resumed.status).toBe("active");
    expect(resumed.members[2].delivery).toBeUndefined();
    expect(resumed.events.some(event => event.type === "turn_completed")).toBe(true);
  });

  it.each(["remove", "delete"] as const)(
    "reclaims an unbound delivery when session creation completes during %s control",
    async operation => {
      const f = setup();
      const first = f.runtime.add(owner, f.team.id, "designer");
      f.runtime.add(owner, f.team.id, "reviewer");
      const forget = vi.fn();
      (f.session as unknown as { forget?: (id: string) => Promise<void> }).forget = forget;
      let createCalls = 0;
      let secondSessionId = "";
      let releaseCreate!: () => void;
      const createGate = new Promise<void>((resolve) => { releaseCreate = resolve; });
      let enteredCreate!: () => void;
      const createEntered = new Promise<void>((resolve) => { enteredCreate = resolve; });
      const originalCreate = f.session.create.bind(f.session);
      f.session.create = (async (opts: Parameters<typeof f.session.create>[0]) => {
        createCalls++;
        if (createCalls === 2) {
          enteredCreate();
          await createGate;
        }
        const info = await originalCreate(opts);
        if (info === null) throw new Error("team member session creation failed");
        if (createCalls === 2) secondSessionId = info.id;
        return info;
      }) as typeof f.session.create;

      let abortEntered!: () => void;
      const abortStarted = new Promise<void>((resolve) => { abortEntered = resolve; });
      let releaseAbort!: () => void;
      const abortGate = new Promise<void>((resolve) => { releaseAbort = resolve; });
      f.onAbort(async id => {
        if (id === "peer-1") {
          abortEntered();
          await abortGate;
        }
      });

      f.wake();
      const pumping = f.runtime.tick();
      await createEntered;
      const controlling = operation === "remove"
        ? f.runtime.remove(owner, f.team.id, first.id)
        : f.runtime.delete(owner, f.team.id);
      await abortStarted;

      releaseCreate();
      await pumping;
      const during = f.runtime.status(owner, f.team.id);
      expect(secondSessionId).not.toBe("");
      expect(during.members[2].sessionId).toBeUndefined();

      releaseAbort();
      await controlling;

      expect(f.abortedSessions).toContain(secondSessionId);
      expect(forget).toHaveBeenCalledWith(secondSessionId);
      const state = f.runtime.status(owner, f.team.id);
      expect(state.members[2].sessionId).toBeUndefined();
      expect(state.members[2].delivery).toBeUndefined();
      expect(state.turns).toBe(1);
      if (operation === "remove") {
        expect(state.members[1].status).toBe("removed");
        expect(state.members[1].delivery).toBeUndefined();
        await expect(f.runtime.resume(owner, f.team.id)).resolves.toBeDefined();
        expect(f.runtime.status(owner, f.team.id).status).toBe("active");
      } else {
        expect(state.status).toBe("deleted");
      }
      expect(f.prompts).toHaveLength(1);
    },
  );

  it("resumes cleanly when session creation completes during resume control", async () => {
    const f = setup();
    f.runtime.add(owner, f.team.id, "designer");
    f.runtime.add(owner, f.team.id, "reviewer");
    const forget = vi.fn();
    (f.session as unknown as { forget?: (id: string) => Promise<void> }).forget = forget;
    let createCalls = 0;
    let secondSessionId = "";
    let releaseCreate!: () => void;
    const createGate = new Promise<void>((resolve) => { releaseCreate = resolve; });
    let enteredCreate!: () => void;
    const createEntered = new Promise<void>((resolve) => { enteredCreate = resolve; });
    const originalCreate = f.session.create.bind(f.session);
    f.session.create = (async (opts: Parameters<typeof f.session.create>[0]) => {
      createCalls++;
      if (createCalls === 2) {
        enteredCreate();
        await createGate;
      }
      const info = await originalCreate(opts);
      if (info === null) throw new Error("team member session creation failed");
      if (createCalls === 2) secondSessionId = info.id;
      return info;
    }) as typeof f.session.create;

    f.wake();
    const pumping = f.runtime.tick();
    await createEntered;
    await f.runtime.handleEvent({
      type: "session.error",
      rawType: "session.error",
      properties: { sessionID: "owner" },
    } as never);
    expect(f.runtime.status(owner, f.team.id).status).toBe("paused");

    let prepareEntered!: () => void;
    const prepareStarted = new Promise<void>((resolve) => { prepareEntered = resolve; });
    let releasePrepare!: () => void;
    const prepareGate = new Promise<void>((resolve) => { releasePrepare = resolve; });
    (f.session as unknown as { prepareResume?: (id: string, options: unknown) => Promise<boolean> })
      .prepareResume = async (id: string) => {
      if (id === "peer-1") {
        prepareEntered();
        await prepareGate;
      }
      return true;
    };

    const resuming = f.runtime.resume(owner, f.team.id);
    await prepareStarted;
    releaseCreate();
    await pumping;
    expect(f.runtime.status(owner, f.team.id).members[2].sessionId).toBeUndefined();
    expect(secondSessionId).not.toBe("");

    releasePrepare();
    await resuming;

    expect(f.abortedSessions).toContain(secondSessionId);
    expect(forget).toHaveBeenCalledWith(secondSessionId);
    const state = f.runtime.status(owner, f.team.id);
    expect(state.status).toBe("active");
    expect(state.members[2].sessionId).toBeUndefined();
    expect(state.members[2].delivery).toBeUndefined();
    // Both reservations are refunded: the unbound delivery and the peer whose
    // resumed delivery was cancelled because its activity was unconfirmed.
    expect(state.turns).toBe(0);
  });
});
