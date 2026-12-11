import { afterEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  MAX_RETAINED_SESSIONS,
  __resetForTests,
  closeSession,
  disposeTerminalSessions,
  getOwned,
  listSessions,
  openOrReuseSession,
  openSession,
  readSession,
  resizeSession,
  writeSession,
  type OpenOptions,
} from "../../src/terminal/session-registry.ts";
import {
  MAX_SCREEN_CELLS,
  MAX_TERMINAL_COLS,
  MAX_TERMINAL_ROWS,
} from "../../src/terminal/screen-buffer.ts";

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

  it("rejects shell mode arguments instead of silently dropping them", async () => {
    await expect(openSession("owner", { command: "printf hi", shell: true, args: ["ignored"], backend: "pipe" }))
      .rejects.toThrow(/cannot be combined with shell/);
    expect(listSessions("owner")).toEqual([]);
  });

  it("rejects catastrophic until patterns without sending input", async () => {
    const session = await openSession("owner", echo);
    await expect(readSession(session, { until: "(a+)+$" })).rejects.toThrow(/Invalid `until` regex/);
    await expect(readSession(session, { until: "a".repeat(600) })).rejects.toThrow(/longer than/);
    // Non-capturing grouped repetition is accepted and still matches.
    writeSession(session, "ready\n");
    const read = await readSession(session, { until: "(?:read)+", timeoutMs: 2_000 });
    expect(read.matched).toBe(true);
  });

  it("disposes all sessions and prevents an in-flight open from registering afterwards", async () => {
    const running = await openSession("owner", {
      command: process.execPath, args: ["-e", "console.log('ready'); setInterval(() => {}, 1000)"], backend: "pipe",
    });
    expect(running.alive).toBe(true);
    await disposeTerminalSessions();
    expect(running.alive).toBe(false);
    expect(listSessions("owner")).toEqual([]);
    const permission = Promise.withResolvers<void>();
    const pending = openSession("next", echo, () => permission.promise);
    await disposeTerminalSessions();
    permission.resolve();
    await expect(pending).rejects.toThrow(/disposed/);
    expect(listSessions("next")).toEqual([]);
  });

  it("marks an idle session exited after its timer kills the process", async () => {
    const session = await openSession("owner", {
      ...echo, args: ["-e", "console.log('ready'); setInterval(() => {}, 1000)"], idleTimeoutMs: 100,
    });
    const deadline = Date.now() + 3_000;
    while (session.alive && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
    expect(session.alive).toBe(false);
    expect(session.idleTimer).toBeNull();
  });

  it("bounds exited-session retention across owners", async () => {
    const finished = await openSession("old-owner", { ...echo, args: ["-e", ""] });
    for (let index = 0; index < MAX_RETAINED_SESSIONS; index++) {
      await openSession(`owner-${index}`, { ...echo, args: ["-e", ""] });
    }
    expect(() => getOwned("old-owner", finished.id)).toThrow("No terminal session");
  });

  it("rejects an open started while disposal is in progress", async () => {
    await openSession("owner", echo);
    const disposal = disposeTerminalSessions();
    await expect(openSession("other", echo)).rejects.toThrow(/disposed/);
    await disposal;
    expect(listSessions("owner")).toEqual([]);
  });

  it("terminates a session that was already spawning when dispose began", async () => {
    const dir = mkdtempSync(join(tmpdir(), "robot-terminal-dispose-"));
    const marker = join(dir, "pid");
    try {
      const opening = openSession("owner", {
        command: process.execPath,
        args: ["-e", `require("node:fs").writeFileSync(process.argv[1], String(process.pid)); setTimeout(() => console.log("late"), 100)`, marker],
        backend: "pipe",
      });
      const deadline = Date.now() + 5_000;
      while (!existsSync(marker) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
      expect(existsSync(marker)).toBe(true);
      const pid = Number(readFileSync(marker, "utf8"));
      const disposal = disposeTerminalSessions();
      await expect(opening).rejects.toThrow(/disposed/);
      await disposal;
      expect(listSessions("owner")).toEqual([]);
      const processAlive = () => {
        try { process.kill(pid, 0); return true; } catch { return false; }
      };
      expect(processAlive()).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does not let a disposed open delete a newer named entry", async () => {
    const permission = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    const stale = openOrReuseSession("owner", "repl", echo, async () => {
      entered.resolve();
      await permission.promise;
    });
    await entered.promise;
    await disposeTerminalSessions();
    const fresh = await openOrReuseSession("owner", "repl", echo, allow);
    expect(fresh.reused).toBe(false);
    const rejection = expect(stale).rejects.toThrow(/disposed/);
    permission.resolve();
    await rejection;
    const again = await openOrReuseSession("owner", "repl", echo, allow);
    expect(again.reused).toBe(true);
    expect(again.session).toBe(fresh.session);
    expect(listSessions("owner")).toHaveLength(1);
  });

  it("keeps a newer generation's ID reservation when a disposed open rejects", async () => {
    const oldGate = Promise.withResolvers<void>();
    const oldEntered = Promise.withResolvers<void>();
    const old = openSession("owner", { ...echo, requestedId: "x" }, async () => {
      oldEntered.resolve();
      await oldGate.promise;
    });
    await oldEntered.promise;
    await disposeTerminalSessions();
    const newGate = Promise.withResolvers<void>();
    const fresh = openSession("owner", { ...echo, requestedId: "x" }, async () => {
      newGate.resolve();
      await newGate.promise;
    });
    await newGate.promise;
    const rejection = expect(old).rejects.toThrow(/disposed/);
    oldGate.resolve();
    await rejection;
    // The fresh generation's reservation survived the stale call's cleanup.
    const extraGate = Promise.withResolvers<void>();
    const extra = openSession("owner", { ...echo, requestedId: "x" }, async () => {
      extraGate.resolve();
      await extraGate.promise;
    });
    await extraGate.promise;
    newGate.resolve();
    extraGate.resolve();
    const [first, second] = await Promise.all([fresh, extra]);
    expect(first.id).not.toBe(second.id);
    expect(new Set([first.id, second.id]).size).toBe(2);
    expect(listSessions("owner").map((session) => session.id).sort()).toEqual([first.id, second.id].sort());
  });
});


describe("until regex safety and terminal geometry limits", () => {
  afterEach(() => __resetForTests());

  it("rejects top-level repeated quantifiers and nested repetition before matching", async () => {
    const session = await openSession("owner", {
      command: process.execPath,
      args: ["-e", 'process.stdout.write("a".repeat(120) + "done\\n"); process.stdin.pipe(process.stdout)'],
      backend: "pipe",
    });
    const ready = await readSession(session, { until: "done", timeoutMs: 2_000 });
    expect(ready.matched).toBe(true);
    for (const until of ["a*a*a*b", "a+a+b", ".*foo.*bar", "a{1,2}b+", "(a+)+b", "(a|b)+c"]) {
      await expect(readSession(session, { until, timeoutMs: 50 })).rejects.toThrow(/Invalid `until` regex/);
    }
  });

  it("keeps a single quantifier usable", async () => {
    const session = await openSession("owner", echo);
    await readSession(session, { until: "ready", timeoutMs: 2_000 });
    writeSession(session, "ready\n");
    const read = await readSession(session, { until: "(?:ready)+", timeoutMs: 2_000 });
    expect(read.matched).toBe(true);
    const lazyOptional = await readSession(session, { until: "ready??", fromStart: true, timeoutMs: 2_000 });
    expect(lazyOptional.matched).toBe(true);
  });

  it("matches until patterns only against the bounded tail window", async () => {
    const session = await openSession("owner", {
      command: process.execPath,
      args: ["-e", 'process.stdout.write("NEAR" + "x".repeat(8500) + "TAIL\\n"); process.stdin.pipe(process.stdin)'],
      backend: "pipe",
    });
    const tail = await readSession(session, { until: "TAIL", fromStart: true, timeoutMs: 2_000 });
    expect(tail.matched).toBe(true);
    const outside = await readSession(session, { until: "NEAR", fromStart: true, timeoutMs: 10 });
    expect(outside).toMatchObject({ matched: false, timedOut: true });
  });

  it("clamps requested terminal sizes to the dimension and cell budgets", async () => {
    const created = await openSession("owner", { ...echo, cols: 1_200, rows: 600 });
    expect(created.cols).toBeLessThanOrEqual(MAX_TERMINAL_COLS);
    expect(created.rows).toBeLessThanOrEqual(MAX_TERMINAL_ROWS);
    expect(created.cols * created.rows).toBeLessThanOrEqual(MAX_SCREEN_CELLS);

    resizeSession(created, 1_500, 600);
    expect(created.cols).toBe(MAX_TERMINAL_COLS);
    expect(created.rows).toBeLessThanOrEqual(MAX_TERMINAL_ROWS);
    expect(created.cols * created.rows).toBeLessThanOrEqual(MAX_SCREEN_CELLS);
  });
});
