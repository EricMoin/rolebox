import { afterEach, describe, expect, it } from "vitest";
import {
  cleanupTeamRuntimeFixtures,
  gateSecondSessionCreation,
  owner,
  setup,
} from "./helpers/runtime-fixture.ts";

afterEach(cleanupTeamRuntimeFixtures);

describe("durable team runtime: lifecycle control", () => {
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
      const sessionGate = gateSecondSessionCreation(f);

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
      await sessionGate.createEntered;
      const controlling = operation === "remove"
        ? f.runtime.remove(owner, f.team.id, first.id)
        : f.runtime.delete(owner, f.team.id);
      await abortStarted;

      sessionGate.releaseCreate();
      await pumping;
      const during = f.runtime.status(owner, f.team.id);
      expect(sessionGate.secondSessionId).not.toBe("");
      expect(during.members[2].sessionId).toBeUndefined();

      releaseAbort();
      await controlling;

      expect(f.abortedSessions).toContain(sessionGate.secondSessionId);
      expect(sessionGate.forget).toHaveBeenCalledWith(sessionGate.secondSessionId);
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
    const sessionGate = gateSecondSessionCreation(f);

    f.wake();
    const pumping = f.runtime.tick();
    await sessionGate.createEntered;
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
    sessionGate.releaseCreate();
    await pumping;
    expect(f.runtime.status(owner, f.team.id).members[2].sessionId).toBeUndefined();
    expect(sessionGate.secondSessionId).not.toBe("");

    releasePrepare();
    await resuming;

    expect(f.abortedSessions).toContain(sessionGate.secondSessionId);
    expect(sessionGate.forget).toHaveBeenCalledWith(sessionGate.secondSessionId);
    const state = f.runtime.status(owner, f.team.id);
    expect(state.status).toBe("active");
    expect(state.members[2].sessionId).toBeUndefined();
    expect(state.members[2].delivery).toBeUndefined();
    // Both reservations are refunded: the unbound delivery and the peer whose
    // resumed delivery was cancelled because its activity was unconfirmed.
    expect(state.turns).toBe(0);
  });
});
