import { afterEach, describe, expect, it } from "vitest";
import { join } from "node:path";
import type { CanonicalToolContext } from "../../src/platform/types.ts";
import { TEAM_MARKER } from "../../src/team/runtime.ts";
import { TeamStore } from "../../src/team/store.ts";
import { createTeamTools } from "../../src/team/tools.ts";
import { cleanupTeamRuntimeFixtures, owner, setup } from "./helpers/runtime-fixture.ts";

afterEach(cleanupTeamRuntimeFixtures);

describe("durable team runtime: delivery, turns and budget", () => {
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

  it("preserves the public delivery marker and protocol header on member prompts", async () => {
    const f = setup();
    f.runtime.add(owner, f.team.id, "designer");
    await f.wakePeer();
    const member = f.runtime.status(owner, f.team.id).members[1];
    expect(TEAM_MARKER).toBe("[rolebox-team ");
    expect(member.delivery).toBeDefined();
    expect(f.prompts[0].text.startsWith(`${TEAM_MARKER}${member.delivery!.id}]`)).toBe(true);
    expect(f.prompts[0].text).toContain(`Team: ${f.team.id}; member: ${member.id}; goal: ${f.team.goal}`);
    expect(f.prompts[0].text).toContain(`Events through ${member.delivery!.throughSeq}:`);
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
});
