import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { TeamStore } from "../../src/team/store.ts";
import { cleanupTeamRuntimeFixtures, owner, setup } from "./helpers/runtime-fixture.ts";

afterEach(cleanupTeamRuntimeFixtures);

describe("durable team runtime: durability and recovery", () => {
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
});
