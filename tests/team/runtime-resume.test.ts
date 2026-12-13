import { afterEach, describe, expect, it } from "vitest";
import { join } from "node:path";
import { TeamStore } from "../../src/team/store.ts";
import { cleanupTeamRuntimeFixtures, owner, setup } from "./helpers/runtime-fixture.ts";

afterEach(cleanupTeamRuntimeFixtures);

describe("durable team runtime: resume and authority", () => {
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
});
