import { afterEach, describe, expect, it, vi } from "vitest";
import {
  __resetForTests,
  closeSession,
  getOwned,
  listSessions,
  openOrReuseSession,
  openSession,
  readSession,
  writeSession,
  type OpenOptions,
} from "../../src/terminal/session-registry.ts";

const echo: OpenOptions = {
  command: process.execPath,
  args: ["-e", 'console.log("ready"); process.stdin.pipe(process.stdout)'],
  backend: "pipe",
};
const allow = async () => {};

describe("named terminal sessions", () => {
  afterEach(() => __resetForTests());

  it("coalesces concurrent starts and preserves the read cursor and unread output on reconnect", async () => {
    const permission = Promise.withResolvers<void>();
    const ask = vi.fn(() => permission.promise);
    const first = openOrReuseSession("owner", "repl", echo, ask);
    const next = openOrReuseSession("owner", "repl", {}, ask);
    await expect(openOrReuseSession("owner", "repl", { shell: true }, ask)).rejects.toThrow(/different shell/);
    permission.resolve();
    const [created, joined] = await Promise.all([first, next]);
    expect(ask).toHaveBeenCalledOnce();
    expect(created.reused).toBe(false);
    expect(joined).toEqual({ reused: true, session: created.session });
    expect(listSessions("owner")).toHaveLength(1);
    expect(created.session.reuseKey).toBe("repl");
    expect((await readSession(created.session, { until: "ready" })).text).toContain("ready");
    writeSession(created.session, "unread\n");
    const previousIdleTimer = created.session.idleTimer;
    const reconnected = await openOrReuseSession("owner", "repl", {}, ask);
    expect(reconnected.session).toBe(created.session);
    expect(reconnected.session.idleTimer).not.toBe(previousIdleTimer);
    const { text } = await readSession(reconnected.session, { until: "unread" });
    expect(text).toContain("unread");
    expect(text).not.toContain("ready");
    expect(ask).toHaveBeenCalledOnce();
  });

  it("isolates equal names across owners and checks only explicit launch settings", async () => {
    const a = await openOrReuseSession("first", "repl", { ...echo, env: { A: "one", B: "two" } }, allow, process.cwd());
    const b = await openOrReuseSession("second", "repl", echo, allow);
    expect(a.session.id).not.toBe(b.session.id);
    expect(() => getOwned("first", b.session.id)).toThrow("not owned");
    const same = await openOrReuseSession("first", "repl", { env: { B: "two", A: "one" }, cwd: "." }, allow, "/other");
    expect(same.session).toBe(a.session);
    expect((await openOrReuseSession("first", "repl", {}, allow, "/other")).session).toBe(a.session);
    await expect(openOrReuseSession("first", "repl", { cwd: "/other" }, allow)).rejects.toThrow(/different cwd/);
    const conflicting = openOrReuseSession("first", "repl", { env: { TOKEN: "secret-value" } }, allow);
    await expect(conflicting).rejects.toThrow("different env");
    await expect(conflicting).rejects.not.toThrow("secret-value");
    await expect(openOrReuseSession("", "repl", {}, allow)).rejects.toThrow("session owner");
    await expect(openOrReuseSession("first", "", {}, allow)).rejects.toThrow("reuse_key");
  });

  it("allows a retry after permission rejection or spawn failure", async () => {
    const denied = vi.fn(async () => { throw new Error("permission denied"); });
    const first = openOrReuseSession("owner", "app", echo, denied);
    const joined = openOrReuseSession("owner", "app", {}, denied);
    await Promise.all([expect(first).rejects.toThrow("denied"), expect(joined).rejects.toThrow("denied")]);
    expect(denied).toHaveBeenCalledOnce();
    await expect(openOrReuseSession("owner", "app", { command: "missing-rolebox-terminal-fixture", backend: "pipe" }, allow))
      .rejects.toThrow("Failed to start");
    expect(listSessions("owner")).toEqual([]);
    expect((await openOrReuseSession("owner", "app", echo, allow)).reused).toBe(false);
  });

  it("reopens an exited or closing key without stale cleanup removing the replacement", async () => {
    const ask = vi.fn(allow);
    const done = await openOrReuseSession("owner", "task", { ...echo, args: ["-e", 'console.log("done")'] }, ask);
    expect((await readSession(done.session, { until: "process exited" })).text).toContain("done");
    const next = await openOrReuseSession("owner", "task", echo, ask);
    expect(next.reused).toBe(false);
    expect(next.session.id).not.toBe(done.session.id);
    expect(getOwned("owner", done.session.id)).toBe(done.session);
    const closing = closeSession("owner", next.session.id);
    const replacement = await openOrReuseSession("owner", "task", echo, ask);
    await closing;
    await closeSession("owner", done.session.id);
    expect((await openOrReuseSession("owner", "task", {}, ask)).session).toBe(replacement.session);
    expect(ask).toHaveBeenCalledTimes(3);
  });

  it("reserves unique IDs and quota for concurrent opens, reclaiming exited records only under pressure", async () => {
    const permission = Promise.withResolvers<void>();
    const settings = { ...echo, requestedId: "term" };
    const starts = Array.from({ length: 8 }, () => openSession("owner", settings, () => permission.promise));
    const ask = vi.fn(allow);
    await expect(openOrReuseSession("owner", "extra", echo, ask)).rejects.toThrow("Session limit");
    expect(ask).not.toHaveBeenCalled();
    permission.resolve();
    const terminals = await Promise.all(starts);
    expect(new Set(terminals.map(s => s.id)).size).toBe(8);
    const finished = terminals[0]!;
    writeSession(finished, "\u0004");
    await readSession(finished, { until: "process exited" });
    expect(getOwned("owner", finished.id)).toBe(finished);
    expect((await openOrReuseSession("owner", "extra", echo, ask)).session.alive).toBe(true);
    expect(listSessions("owner")).toHaveLength(8);
    expect(() => getOwned("owner", finished.id)).toThrow("No terminal session");
  });
});
