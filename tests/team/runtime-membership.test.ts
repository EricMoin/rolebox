import { afterEach, describe, expect, it } from "vitest";
import { join } from "node:path";
import { TeamStore } from "../../src/team/store.ts";
import { createDatabaseSync } from "../../src/memory/db-driver.ts";
import { cleanupTeamRuntimeFixtures, owner, setup } from "./helpers/runtime-fixture.ts";

afterEach(cleanupTeamRuntimeFixtures);

function leaseRows(directory: string): unknown[] {
  const db = createDatabaseSync(
    join(directory, ".rolebox", "team", "scheduler.sqlite"),
    { readonly: true },
  );
  try {
    return db.query("SELECT session_key, delivery_id FROM session_leases").all();
  } finally {
    db.close();
  }
}

describe("durable team runtime: membership and tasks", () => {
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

  it("releases the session lease when a busy member is removed", async () => {
    const f = setup();
    const peer = f.runtime.add(owner, f.team.id, "designer");
    await f.wakePeer();
    expect(f.runtime.status(owner, f.team.id).members.find(m => m.id === peer.id)?.delivery).toBeDefined();
    expect(leaseRows(f.directory)).toHaveLength(1);

    await f.runtime.remove(owner, f.team.id, peer.id);

    expect(leaseRows(f.directory)).toEqual([]);
  });

  it("releases every session lease when a team is deleted", async () => {
    const f = setup();
    f.runtime.add(owner, f.team.id, "designer");
    await f.wakePeer();
    expect(leaseRows(f.directory)).toHaveLength(1);

    await f.runtime.delete(owner, f.team.id);

    expect(leaseRows(f.directory)).toEqual([]);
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
});
