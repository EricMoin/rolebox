/**
 * session-registry.ts — live interactive-terminal session management.
 *
 * Backs the `interactive_terminal` tool. Keeps child processes alive across
 * multiple tool calls so the model can drive REPLs, interactive prompts, and
 * (when a real PTY is available) full-screen TUI apps.
 *
 * Backend selection is a HYBRID:
 *   1. Prefer `node-pty` (a real pseudo-terminal → correct isatty, resize,
 *      full-screen TUIs). It is an OPTIONAL dependency — absent on platforms
 *      where it cannot be built.
 *   2. Fall back to `node:child_process` pipes. Works for line-oriented
 *      interactive programs; does NOT satisfy programs that require a TTY.
 *
 * PTY sessions additionally feed a VT100 screen emulator (screen-buffer.ts)
 * so reads can return the CURRENT RENDERED SCREEN (like `tmux capture-pane`)
 * instead of the raw repaint stream — essential for full-screen TUIs that
 * redraw in place. The emulator also auto-answers terminal queries (cursor
 * position, device attributes, window size) that TUIs block on.
 *
 * This module MUST NOT import any platform SDK.
 */

import { spawn as cpSpawn } from "node:child_process";
import { resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { createSubLogger } from "../logger.ts";
import { TerminalScreen, clampTerminalSize } from "./screen-buffer.ts";
import { stripAnsi as canonicalStripAnsi } from "../utils/text-format.ts";

const log = createSubLogger("interactive-terminal");

// ── Tunables ─────────────────────────────────────────────────────────────────

/** Cap on retained output per session (chars). Oldest output is dropped. */
const MAX_BUFFER_CHARS = 500_000;
/** Cap on a single read's returned text (chars). Keeps tool output sane. */
const MAX_READ_CHARS = 64_000;
/** Default idle timeout before a session is auto-killed (ms). */
const DEFAULT_IDLE_MS = 10 * 60_000;
/** Default overall wait budget for a read that blocks (ms). */
const DEFAULT_READ_TIMEOUT_MS = 10_000;
/** Hard ceiling on any read wait budget (ms). */
const MAX_READ_TIMEOUT_MS = 10 * 60_000;
/** Default settle window when a plain read is issued with no wait spec (ms). */
const DEFAULT_SETTLE_MS = 200;
/** Poll interval for blocking reads (ms). */
const POLL_MS = 25;
/** How long open() waits for the program's first output (ms). */
const OPEN_FIRST_OUTPUT_MS = 1_500;
/** Upper bound on the asynchronous spawn/error event settling (ms). */
const OPEN_SPAWN_ERROR_MS = 250;
/** Longest model-supplied `until` pattern accepted. */
const MAX_UNTIL_PATTERN_LENGTH = 512;
/** Largest tail of the output buffer tested by an `until` regex. */
const MAX_UNTIL_MATCH_CHARS = 8_000;
/** Grace period between SIGTERM and SIGKILL on close (ms). */
const CLOSE_GRACE_MS = 1_500;
/** Max concurrent sessions per owner. */
const MAX_SESSIONS_PER_OWNER = 8;
/** Screen paint operations before a pty session is considered a full-screen TUI. */
const TUI_PAINT_OPS_THRESHOLD = 16;

// ── Backend abstraction ───────────────────────────────────────────────────────

export type TerminalBackendKind = "pty" | "pipe";
/** Backend selection: auto prefers a real PTY, falling back to pipes. */
export type TerminalBackendPref = "auto" | "pty" | "pipe";

interface Backend {
  readonly kind: TerminalBackendKind;
  write(data: string): void;
  resize(cols: number, rows: number): void;
  kill(signal?: string): void;
}

// Optional native module. Imported via a variable instead of a string literal
// so tsc does not statically resolve "node-pty": it is an optionalDependency
// whose native build can fail on some CI runners, which would make its type
// declarations absent and turn `import("node-pty")` into a TS2307 build break
// even though the runtime import is guarded by try/catch. Same module at runtime.
const NODE_PTY_MODULE = "node-pty";

// Lazy, cached node-pty module resolution. `undefined` = not yet attempted.
let ptyModule: unknown | null | undefined = undefined;
async function loadPty(): Promise<Record<string, unknown> | null> {
  if (ptyModule !== undefined) return ptyModule as Record<string, unknown> | null;
  try {
    // Optional dependency — may be absent.
    ptyModule = (await import(NODE_PTY_MODULE)) as unknown as Record<string, unknown>;
    log.debug("node-pty loaded — PTY backend available");
  } catch {
    ptyModule = null;
    log.debug("node-pty unavailable — falling back to pipe backend");
  }
  return ptyModule as Record<string, unknown> | null;
}

// ── Session model ──────────────────────────────────────────────────────────────

export interface OpenOptions {
  /** One-shot pipe commands have closed stdin and separately capped output. */
  capture?: (stream: "stdout" | "stderr", text: string) => void;
  command?: string;
  args?: string[];
  shell?: boolean;
  cwd?: string;
  env?: Record<string, string>;
  cols?: number;
  rows?: number;
  idleTimeoutMs?: number;
  /** Caller-requested session id (sanitized; suffixed on collision). */
  requestedId?: string;
  /**
   * Backend preference. Default "auto" (prefer node-pty, fall back to pipes).
   * Env `ROLEBOX_TERMINAL_BACKEND` overrides the default when this is unset.
   */
  backend?: TerminalBackendPref;
}

export type ReadMode = "auto" | "stream" | "screen";

export interface ReadOptions {
  waitMs?: number;
  until?: string;
  timeoutMs?: number;
  fromStart?: boolean;
  stripAnsi?: boolean;
  /**
   * What to read:
   *  - "stream": raw output stream since the last read (append-only view).
   *  - "screen": the current rendered screen snapshot (pty only) — the right
   *    view for full-screen TUIs that repaint in place.
   *  - "auto" (default): "screen" when the pty session behaves like a
   *    full-screen TUI (alt-screen or heavy cursor addressing), else "stream".
   */
  mode?: ReadMode;
  abort?: AbortSignal;
}

export interface ReadResult {
  text: string;
  /** Which view produced `text`. */
  mode: "stream" | "screen";
  /** For `until` reads: whether the pattern matched. null when no `until`. */
  matched: boolean | null;
  /** True when the wait budget expired before the wait condition was met. */
  timedOut: boolean;
  /** True when the read was cancelled via the abort signal. */
  aborted: boolean;
  /** True when the read text was truncated to the last MAX_READ_CHARS chars. */
  truncated: boolean;
  /** For screen reads: whether the snapshot differs from the previous one. */
  screenChanged: boolean | null;
}

export interface TerminalSession {
  id: string;
  owner: string;
  reuseKey?: string;
  backend: TerminalBackendKind;
  command: string;
  cols: number;
  rows: number;
  createdAt: number;
  lastActivityAt: number;
  lastDataAt: number;
  alive: boolean;
  exitCode: number | null;
  exitSignal: string | null;
  /** Spawn-time failure message (e.g. ENOENT), if any. */
  spawnError: string | null;
  /** Retained output chunks (rolling, capped). */
  chunks: string[];
  /** Read cursor: index into the logical concatenation of `chunks`. */
  readCursor: number;
  /** Total chars currently retained across `chunks`. */
  retained: number;
  /** Total chars ever produced (for cursor math after trimming). */
  produced: number;
  /** VT100 screen emulator (pty backend only). */
  screen: TerminalScreen | null;
  /** Last screen snapshot returned to a reader (for change detection). */
  lastScreenSnapshot: string | null;
  handle: Backend;
  idleTimer: ReturnType<typeof setTimeout> | null;
  idleTimeoutMs: number;
}

const sessions = new Map<string, TerminalSession>();
let supervisedGroup = false;

/** Dedicated workers must leave children in the group their supervisor can reap on hard timeout. */
export function keepTerminalProcessGroup(): void {
  supervisedGroup = true;
}
interface OpeningReservation {
  cancelled?: boolean;
  startup?: Promise<TerminalSession>;
  readonly owner: string;
}
// Reserve an ID and quota slot while a backend is starting, before it can be listed or used.
// The reservation object identity lets a disposed generation clean up only its own slot.
const openingIds = new Map<string, OpeningReservation>();
interface NamedTerminal {
  options: OpenOptions;
  opening: Promise<TerminalSession>;
  session?: TerminalSession;
}
const namedTerminals = new Map<string, NamedTerminal>();
let counter = 0;
let generation = 0;
let disposing: Promise<void> | undefined;
/** Sessions being started, so disposal can await their cleanup. */
const startups = new Set<Promise<unknown>>();
/** Identity-termination tasks deduplicated per session. */
const terminationTasks = new WeakMap<TerminalSession, Promise<void>>();
/** Retained exited sessions across all owners; live sessions have their own quota. */
export const MAX_RETAINED_SESSIONS = MAX_SESSIONS_PER_OWNER * 2;
const outputWaiters = new WeakMap<TerminalSession, Set<() => void>>();

// ── Helpers ─────────────────────────────────────────────────────────────────

/**
 * Remove ANSI escape sequences (CSI, OSC and two-character escapes).
 *
 * One-line delegation to the canonical `stripAnsi` in `src/utils/text-format.ts`;
 * that module adopted this module's proven `ANSI_RE` verbatim, so PTY snapshot
 * behaviour is unchanged.
 */
export function stripAnsi(s: string): string {
  return canonicalStripAnsi(s);
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function nowShellDefault(): string {
  if (process.platform === "win32") return process.env.COMSPEC ?? "powershell.exe";
  return process.env.SHELL ?? "/bin/bash";
}

function notifyOutputWaiters(sess: TerminalSession): void {
  const waiters = outputWaiters.get(sess);
  if (!waiters) return;
  outputWaiters.delete(sess);
  for (const wake of waiters) wake();
}

function waitForSessionUpdate(sess: TerminalSession, milliseconds: number): Promise<void> {
  if (sess.produced > 0 || !sess.alive) return Promise.resolve();
  return new Promise((resolve) => {
    let finished = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const waiters = outputWaiters.get(sess) ?? new Set<() => void>();
    const finish = (): void => {
      if (finished) return;
      finished = true;
      if (timer) clearTimeout(timer);
      waiters.delete(finish);
      if (waiters.size === 0 && outputWaiters.get(sess) === waiters) outputWaiters.delete(sess);
      resolve();
    };
    waiters.add(finish);
    outputWaiters.set(sess, waiters);
    timer = setTimeout(finish, Math.max(0, milliseconds));
    (timer as unknown as { unref?: () => void }).unref?.();
  });
}

/**
 * Reject patterns that can backtrack catastrophically before they are compiled.
 * The terminal accepts a model-written regular expression and tests it against
 * an ever-growing output buffer, so nested repetition, quantified alternation,
 * backreferences, multiple quantifiers (e.g. `a*a*a*b` or `.*foo.*bar`) are
 * refused rather than risking a blocked event loop (ReDoS). A single quantifier
 * is permitted and matching is additionally bounded to a tail window.
 */
function assertSafeUntilPattern(pattern: string): void {
  if (pattern.length > MAX_UNTIL_PATTERN_LENGTH) {
    throw new Error(`Invalid \`until\` regex: pattern is longer than ${MAX_UNTIL_PATTERN_LENGTH} characters`);
  }
  type Group = { quantified: boolean; alternated: boolean };
  const stack: Group[] = [];
  let inClass = false;
  let quantifiers = 0;
  const registerQuantifier = (): void => {
    quantifiers++;
    if (quantifiers > 1) {
      throw new Error("Invalid `until` regex: multiple repetition quantifiers may backtrack catastrophically");
    }
  };
  for (let index = 0; index < pattern.length; index++) {
    const char = pattern[index]!;
    if (char === "\\") {
      const next = pattern[index + 1] ?? "";
      if (/[1-9]/.test(next) || next === "k") {
        throw new Error("Invalid `until` regex: backreferences are not supported");
      }
      index++;
      continue;
    }
    if (inClass) {
      if (char === "]") inClass = false;
      continue;
    }
    if (char === "[") {
      inClass = true;
      continue;
    }
    if (char === "(") {
      if (pattern[index + 1] === "?") {
        const kind = pattern[index + 2] ?? "";
        if (kind === "=" || kind === "!" || kind === "<") {
          throw new Error("Invalid `until` regex: lookaround and named groups are not supported");
        }
        if (kind === ":") index += 2;
      }
      stack.push({ quantified: false, alternated: false });
      continue;
    }
    if (char === "|") {
      if (stack.length > 0) stack[stack.length - 1]!.alternated = true;
      continue;
    }
    if (char === ")") {
      const group = stack.pop();
      if (!group) throw new Error("Invalid `until` regex: unbalanced grouping");
      // A quantifier immediately after the group is handled below.
      const next = pattern[index + 1];
      if (next === "*" || next === "+" || next === "?" || next === "{") {
        if (group.quantified || group.alternated) {
          throw new Error("Invalid `until` regex: nested repetition or quantified alternation may backtrack catastrophically");
        }
      }
      if (stack.length > 0 && group.quantified) stack[stack.length - 1]!.quantified = true;
      continue;
    }
    if (char === "*" || char === "+" || char === "?" || char === "{") {
      registerQuantifier();
      if (stack.length > 0) stack[stack.length - 1]!.quantified = true;
      if (char === "{") {
        const close = pattern.indexOf("}", index + 1);
        if (close < 0) throw new Error("Invalid `until` regex: unterminated repetition");
        const bounds = pattern.slice(index + 1, close).split(",").map((part) => Number.parseInt(part, 10));
        if (bounds.some((bound) => Number.isFinite(bound) && bound > 1_000)) {
          throw new Error("Invalid `until` regex: repetition count is too large");
        }
        index = close;
      }
      // A lazy modifier (`*?`, `+?`, `??`, `{m,n}?`) belongs to this quantifier.
      if (pattern[index + 1] === "?") index++;
    }
  }
  if (stack.length > 0) throw new Error("Invalid `until` regex: unbalanced grouping");
}

function compileUntilPattern(pattern: string): RegExp {
  assertSafeUntilPattern(pattern);
  try {
    return new RegExp(pattern);
  } catch (err) {
    throw new Error(`Invalid \`until\` regex: ${(err as Error).message}`);
  }
}

function pruneRetainedSessions(): void {
  if (sessions.size < MAX_RETAINED_SESSIONS) return;
  const exited = [...sessions.values()]
    .filter((session) => !session.alive)
    .sort((left, right) => left.lastActivityAt - right.lastActivityAt || left.createdAt - right.createdAt);
  for (const session of exited) {
    if (sessions.size < MAX_RETAINED_SESSIONS) break;
    sessions.delete(session.id);
    forgetNamedSession(session);
  }
}

function terminateSession(session: TerminalSession, signal = "SIGTERM"): Promise<void> {
  if (!session.alive) return Promise.resolve();
  const existing = terminationTasks.get(session);
  if (existing) return existing;
  const task = (async () => {
    try {
      session.handle.kill(signal);
    } catch {
      /* Confirmation below determines whether shutdown succeeded. */
    }
    if (await waitForExit(session, CLOSE_GRACE_MS)) return;
    try {
      session.handle.kill("SIGKILL");
    } catch {
      /* Confirmation below determines whether shutdown succeeded. */
    }
    if (await waitForExit(session, CLOSE_GRACE_MS)) return;
    // A backend that never emits exit must not remain advertised as live forever.
    log.debug("terminal did not report exit after forced termination", { id: session.id });
    onExit(session, -1, "SIGKILL");
  })();
  terminationTasks.set(session, task);
  return task;
}

async function waitForExit(session: TerminalSession, milliseconds: number): Promise<boolean> {
  const deadline = Date.now() + milliseconds;
  while (session.alive && Date.now() < deadline) await sleep(POLL_MS);
  return !session.alive;
}

/**
 * Dispose every live terminal session and clear the process-wide registry.
 * Hosts call this from their plugin/service shutdown path; no child process or
 * idle timer from the disposed generation can survive it.
 */
export function disposeTerminalSessions(): Promise<void> {
  if (disposing) return disposing;
  generation++;
  const lifecycle = (async () => {
    const sessionsToStop = [...sessions.values()];
    for (const session of sessionsToStop) {
      if (session.idleTimer) {
        clearTimeout(session.idleTimer);
        session.idleTimer = null;
      }
      forgetNamedSession(session);
    }
    await Promise.all(sessionsToStop.map((session) => terminateSession(session)));
    // A start that passed its generation check may still be inside an await.
    // It terminates its own session when it observes the generation change;
    // disposal waits for that cleanup before returning.
    await Promise.allSettled([...startups]);
    sessions.clear();
    openingIds.clear();
    namedTerminals.clear();
  })();
  disposing = lifecycle.finally(() => {
    disposing = undefined;
  });
  return disposing;
}

function touch(sess: TerminalSession): void {
  sess.lastActivityAt = Date.now();
  armIdleTimer(sess);
}

function armIdleTimer(sess: TerminalSession): void {
  if (sess.idleTimer) clearTimeout(sess.idleTimer);
  if (!sess.alive) return;
  sess.idleTimer = setTimeout(() => {
    sess.idleTimer = null;
    forgetNamedSession(sess);
    log.debug("idle timeout — killing session", { id: sess.id });
    appendOutput(sess, `\n[interactive_terminal] session "${sess.id}" killed after ${sess.idleTimeoutMs}ms idle\n`);
    void terminateSession(sess);
  }, sess.idleTimeoutMs);
  // Do not keep the event loop alive solely for the idle timer.
  (sess.idleTimer as unknown as { unref?: () => void }).unref?.();
}

function appendOutput(sess: TerminalSession, data: string): void {
  if (!data) return;
  sess.chunks.push(data);
  sess.retained += data.length;
  sess.produced += data.length;
  sess.lastDataAt = Date.now();
  notifyOutputWaiters(sess);
  // Trim from the front when over the cap.
  while (sess.retained > MAX_BUFFER_CHARS && sess.chunks.length > 1) {
    const dropped = sess.chunks.shift()!;
    sess.retained -= dropped.length;
    // Shift the logical baseline; clamp the read cursor if it fell behind.
    const baseline = sess.produced - sess.retained;
    if (sess.readCursor < baseline) sess.readCursor = baseline;
  }
}

/** Return currently-buffered text from `readCursor` (or from start). */
function peek(sess: TerminalSession, fromStart: boolean, cursor = sess.readCursor): string {
  const all = sess.chunks.join("");
  if (fromStart) return all;
  const baseline = sess.produced - all.length;
  const offset = Math.max(0, cursor - baseline);
  return all.slice(offset);
}

/** Advance the read cursor to consume everything currently buffered. */
function consume(sess: TerminalSession): void {
  sess.readCursor = sess.produced;
}

/** Whether the pty session looks like a full-screen TUI. */
export function isTuiSession(sess: TerminalSession): boolean {
  return !!sess.screen && (sess.screen.altActive || sess.screen.paintOps >= TUI_PAINT_OPS_THRESHOLD);
}

// ── Backend construction ────────────────────────────────────────────────────

interface SpawnResolved {
  file: string;
  args: string[];
  command: string;
}

function resolveSpawn(opts: OpenOptions): SpawnResolved {
  const command = opts.command?.trim() || nowShellDefault();
  if (opts.shell) {
    if (opts.args !== undefined && opts.args.length > 0) {
      throw new Error("`args` cannot be combined with shell: true; include the arguments in `command` instead.");
    }
    if (process.platform === "win32") {
      return { file: nowShellDefault(), args: ["/c", command], command };
    }
    return { file: "/bin/sh", args: ["-c", command], command };
  }
  return { file: command, args: opts.args ?? [], command };
}

async function makeBackend(sess: TerminalSession, opts: OpenOptions): Promise<Promise<void> | undefined> {
  const { file, args } = resolveSpawn(opts);
  const cols = sess.cols;
  const rows = sess.rows;
  const env = { ...process.env, TERM: process.env.TERM ?? "xterm-256color", ...(opts.env ?? {}) };
  const cwd = opts.cwd || process.cwd();

  const pref: TerminalBackendPref =
    opts.backend ??
    ((process.env.ROLEBOX_TERMINAL_BACKEND as TerminalBackendPref | undefined) || "auto");

  const pty = pref === "pipe" ? null : await loadPty();
  if (pty && typeof (pty as { spawn?: unknown }).spawn === "function") {
    const spawnFn = (pty as { spawn: (...a: unknown[]) => unknown }).spawn;
    let proc: {
      write(d: string): void;
      resize(c: number, r: number): void;
      kill(s?: string): void;
      onData(cb: (d: string) => void): void;
      onExit(cb: (e: { exitCode: number; signal?: number }) => void): void;
    };
    try {
      proc = spawnFn(file, args, { name: "xterm-256color", cols, rows, cwd, env }) as typeof proc;
    } catch (err) {
      if (pref === "pty") {
        throw new Error(`Failed to spawn "${file}" on the pty backend: ${(err as Error).message}`);
      }
      // auto — fall through to pipes below.
      log.debug("pty spawn failed — falling back to pipe backend", { error: String(err) });
      proc = null as unknown as typeof proc;
    }
    if (proc) {
      sess.backend = "pty";
      // Screen emulator: mirrors the byte stream into a rendered cols×rows
      // grid and auto-answers terminal queries the TUI would block on.
      sess.screen = new TerminalScreen({
        cols,
        rows,
        respond: (d) => {
          try {
            if (sess.alive) proc.write(d);
          } catch {
            /* ignore */
          }
        },
      });
      proc.onData((d) => {
        appendOutput(sess, d);
        try {
          sess.screen?.feed(d);
        } catch (err) {
          // The emulator must never take the session down.
          log.debug("screen emulator feed error", { id: sess.id, error: String(err) });
        }
      });
      proc.onExit((e) => onExit(sess, e.exitCode ?? 0, e.signal != null ? String(e.signal) : null));
      sess.handle = {
        kind: "pty",
        write: (d) => proc.write(d),
        resize: (c, r) => proc.resize(c, r),
        kill: (s) => proc.kill(s),
      };
      return undefined;
    }
  }
  if (pref === "pty") {
    throw new Error(
      "PTY backend requested but node-pty is not available. Install the optional " +
        "`node-pty` dependency, or use backend \"auto\"/\"pipe\".",
    );
  }

  // Pipe fallback.
  const grouped = !supervisedGroup && process.platform !== "win32";
  const cp = cpSpawn(file, args, { cwd, env, detached: grouped, stdio: ["pipe", "pipe", "pipe"] });
  const spawnReady = new Promise<void>((resolve) => {
    cp.once("spawn", () => resolve());
    cp.once("error", () => resolve());
  });
  sess.backend = "pipe";
  cp.stdout?.setEncoding("utf8");
  cp.stderr?.setEncoding("utf8");
  if (opts.capture) cp.stdin?.end();
  for (const stream of ["stdout", "stderr"] as const) {
    cp[stream]?.on("data", (data: string) => {
      opts.capture?.(stream, data);
      appendOutput(sess, data);
    });
  }
  // Drain both pipes before reporting completion. A shell may have left
  // descendants holding a pipe open even though the leader has exited.
  cp.on("exit", () => {
    if (grouped && cp.pid) {
      try { process.kill(-cp.pid, "SIGKILL"); } catch { /* group already empty */ }
    }
  });
  cp.on("close", (code, signal) => onExit(sess, code ?? -1, signal ?? null));
  cp.on("error", (err) => {
    sess.spawnError = (err as Error).message;
    appendOutput(sess, `\n[interactive_terminal] spawn error: ${(err as Error).message}\n`);
    onExit(sess, -1, null);
  });
  cp.stdin?.on("error", (err) => {
    // EPIPE etc. — surface in the output stream instead of crashing the host.
    appendOutput(sess, `\n[interactive_terminal] stdin error: ${(err as Error).message}\n`);
  });
  sess.handle = {
    kind: "pipe",
    write: (d) => {
      if (!cp.stdin || cp.stdin.destroyed || cp.stdin.writableEnded) {
        throw new Error(`stdin of session "${sess.id}" is closed`);
      }
      // Pipe line-discipline emulation: a real TTY turns Ctrl-D (VEOF, 0x04)
      // into end-of-input; a raw pipe would just forward the byte and the
      // program would hang waiting for more input. Emulate: write everything
      // before the first 0x04, then end stdin.
      const eof = d.indexOf("\u0004");
      if (eof >= 0) {
        const before = d.slice(0, eof);
        if (before) cp.stdin.write(before);
        cp.stdin.end();
        appendOutput(sess, `\n[interactive_terminal] stdin closed (EOF)\n`);
        return;
      }
      cp.stdin.write(d);
    },
    resize: () => {
      /* pipe backend has no TTY to resize — no-op */
    },
    kill: (s) => {
      const signal = (s as NodeJS.Signals) ?? "SIGTERM";
      if (grouped && cp.pid) process.kill(-cp.pid, signal);
      else cp.kill(signal);
    },
  };
  return spawnReady;
}

function onExit(sess: TerminalSession, code: number, signal: string | null): void {
  if (!sess.alive) return;
  sess.alive = false;
  forgetNamedSession(sess);
  sess.exitCode = code;
  sess.exitSignal = signal;
  if (sess.idleTimer) {
    clearTimeout(sess.idleTimer);
    sess.idleTimer = null;
  }
  appendOutput(
    sess,
    `\n[interactive_terminal] process exited (code=${code}${signal ? `, signal=${signal}` : ""})\n`,
  );
  notifyOutputWaiters(sess);
  log.debug("session exited", { id: sess.id, code, signal });
}

// ── Public registry API ─────────────────────────────────────────────────────

function reserveId(owner: string, requested?: string): { id: string; reservation: OpeningReservation } {
  const live = listSessions(owner).filter(s => s.alive);
  const starting = [...openingIds].filter(([id, reservation]) => reservation.owner === owner && !sessions.has(id)).length;
  if (live.length + starting >= MAX_SESSIONS_PER_OWNER) {
    throw new Error(`Session limit reached (${MAX_SESSIONS_PER_OWNER} live or starting terminals). ` +
      `Close a terminal before opening another. Live terminals: ${live.map(s => s.id).join(", ")}`);
  }
  const base = requested?.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64);
  let id = base || `term_${++counter}_${Math.random().toString(36).slice(2, 8)}`;
  while (sessions.has(id) || openingIds.has(id)) id = `${base || "term"}_${++counter}`;
  const reservation: OpeningReservation = { owner };
  openingIds.set(id, reservation);
  return { id, reservation };
}

export async function openSession(owner: string, opts: OpenOptions, beforeOpen?: () => Promise<void>): Promise<TerminalSession> {
  if (disposing) throw new Error("The terminal registry is being disposed.");
  const currentGeneration = generation;
  const { id, reservation } = reserveId(owner, opts.requestedId);
  try {
    if (beforeOpen) await beforeOpen();
    if (reservation.cancelled || disposing || currentGeneration !== generation) throw new Error("The terminal registry has been disposed.");
    const startup = startSession(id, owner, opts, currentGeneration);
    reservation.startup = startup;
    startups.add(startup);
    try {
      const session = await startup;
      if (reservation.cancelled) {
        await terminateSession(session);
        if (sessions.get(id) === session) sessions.delete(id);
        throw new Error("Terminal owner was disposed.");
      }
      return session;
    } finally {
      startups.delete(startup);
    }
  } finally {
    if (openingIds.get(id) === reservation) openingIds.delete(id);
  }
}

async function startSession(id: string, owner: string, opts: OpenOptions, currentGeneration: number): Promise<TerminalSession> {
  const { command } = resolveSpawn(opts);
  const size = clampTerminalSize(opts.cols ?? 80, opts.rows ?? 24);
  const sess: TerminalSession = {
    id,
    owner,
    backend: "pipe",
    command,
    cols: size.cols,
    rows: size.rows,
    createdAt: Date.now(),
    lastActivityAt: Date.now(),
    lastDataAt: 0,
    alive: true,
    exitCode: null,
    exitSignal: null,
    spawnError: null,
    chunks: [],
    readCursor: 0,
    retained: 0,
    produced: 0,
    screen: null,
    lastScreenSnapshot: null,
    handle: { kind: "pipe", write: () => {}, resize: () => {}, kill: () => {} },
    idleTimer: null,
    idleTimeoutMs: opts.idleTimeoutMs ?? DEFAULT_IDLE_MS,
  };
  const spawnReady = await makeBackend(sess, opts);

  // Catch immediate spawn failures (ENOENT etc.) before registering without a
  // fixed 250 ms sleep on every successful open.
  if (spawnReady) {
    await Promise.race([spawnReady, sleep(OPEN_SPAWN_ERROR_MS)]);
  }
  if (!sess.alive && sess.spawnError) {
    throw new Error(`Failed to start "${command}": ${sess.spawnError}`);
  }
  if (currentGeneration !== generation) {
    await terminateSession(sess);
    throw new Error("The terminal registry has been disposed.");
  }

  // Give the program a moment to print its first prompt/banner so open()
  // can return meaningful initial output. Output/exit wakes this immediately.
  if (!opts.capture) await waitForSessionUpdate(sess, OPEN_FIRST_OUTPUT_MS);
  if (currentGeneration !== generation) {
    await terminateSession(sess);
    throw new Error("The terminal registry has been disposed.");
  }
  // Keep final output readable by ID until another terminal actually needs its slot.
  const owned = listSessions(owner);
  if (owned.length >= MAX_SESSIONS_PER_OWNER) {
    const exited = owned.find(s => !s.alive);
    if (exited) sessions.delete(exited.id);
  }
  pruneRetainedSessions();
  sessions.set(id, sess);
  armIdleTimer(sess);
  return sess;
}

function namedIndex(owner: string, key: string): string {
  return JSON.stringify([owner, key]);
}

function forgetNamedSession(sess: TerminalSession): void {
  if (sess.reuseKey === undefined) return;
  const index = namedIndex(sess.owner, sess.reuseKey);
  if (namedTerminals.get(index)?.session === sess) namedTerminals.delete(index);
}

function namedOpenOptions(opts: OpenOptions, defaultCwd?: string): OpenOptions {
  const size = clampTerminalSize(opts.cols ?? 80, opts.rows ?? 24);
  return {
    command: opts.command?.trim() || nowShellDefault(),
    args: [...(opts.args ?? [])],
    shell: opts.shell ?? false,
    cwd: resolve(opts.cwd || defaultCwd || process.cwd()),
    env: { ...opts.env },
    cols: size.cols,
    rows: size.rows,
    backend: opts.backend ?? ((process.env.ROLEBOX_TERMINAL_BACKEND as TerminalBackendPref) || "auto"),
    idleTimeoutMs: opts.idleTimeoutMs ?? DEFAULT_IDLE_MS,
    requestedId: opts.requestedId,
  };
}

/** Reconnect by owner and key. Only the call creating the process requests permission. */
export async function openOrReuseSession(
  owner: string,
  key: string,
  opts: OpenOptions,
  beforeOpen: () => Promise<void>,
  defaultCwd?: string,
): Promise<{ session: TerminalSession; reused: boolean }> {
  if (disposing) throw new Error("The terminal registry is being disposed.");
  if (!owner.trim() || !key.trim()) throw new Error("A named terminal needs a session owner and a non-empty reuse_key.");
  const currentGeneration = generation;
  const index = namedIndex(owner, key);
  const options = namedOpenOptions(opts, defaultCwd);
  const current = namedTerminals.get(index);
  if (current) {
    for (const field of Object.keys(opts) as (keyof OpenOptions)[]) {
      if (opts[field] !== undefined && !isDeepStrictEqual(options[field], current.options[field])) {
        throw new Error(`Terminal reuse_key "${key}" has a different ${field}. Use its original settings or another reuse_key.`);
      }
    }
    const session = current.session ?? await current.opening;
    if (currentGeneration !== generation) throw new Error("The terminal registry has been disposed.");
    if (session.alive) touch(session);
    return { session, reused: true };
  }

  // Publish the pending open before permission or spawn yields to another call.
  const opening = Promise.resolve().then(() => openSession(owner, options, beforeOpen));
  const entry: NamedTerminal = { options, opening };
  namedTerminals.set(index, entry);
  try {
    const session = await opening;
    if (currentGeneration !== generation) throw new Error("The terminal registry has been disposed.");
    session.reuseKey = key;
    entry.session = session;
    if (!session.alive) forgetNamedSession(session);
    return { session, reused: false };
  } catch (error) {
    // Only the entry this call published may be removed: a newer generation may
    // already own the same owner/key after a disposal cleared the table.
    if (namedTerminals.get(index) === entry) namedTerminals.delete(index);
    throw error;
  }
}

/** Resolve a session for an owner. Throws if missing or owned by another session. */
export function getOwned(owner: string, id: string): TerminalSession {
  const sess = sessions.get(id);
  if (!sess) {
    const mine = listSessions(owner).map(s => s.alive ? s.id : `${s.id} (exited)`);
    const hint = mine.length ? ` Your terminals: ${mine.join(", ")}` : " Use action \"open\" to start a terminal.";
    throw new Error(`No terminal session with id "${id}".${hint}`);
  }
  if (sess.owner !== owner) throw new Error(`Terminal session "${id}" is not owned by this session`);
  return sess;
}

export function writeSession(sess: TerminalSession, data: string): void {
  if (!sess.alive) {
    throw new Error(
      `Terminal session "${sess.id}" has exited (code ${sess.exitCode}` +
        `${sess.exitSignal ? `, signal ${sess.exitSignal}` : ""}). Open a new session.`,
    );
  }
  sess.handle.write(data);
  touch(sess);
}

export function resizeSession(sess: TerminalSession, cols: number, rows: number): void {
  const size = clampTerminalSize(cols, rows);
  sess.cols = size.cols;
  sess.rows = size.rows;
  try {
    sess.handle.resize(sess.cols, sess.rows);
  } catch (err) {
    throw new Error(`Failed to resize session "${sess.id}": ${(err as Error).message}`);
  }
  sess.screen?.resize(sess.cols, sess.rows);
  touch(sess);
}

/** Revocation also covers a pending approval or a backend still starting up. */
export async function releaseTerminalOwner(owner: string): Promise<void> {
  const pending = [];
  for (const reservation of openingIds.values()) {
    if (reservation.owner !== owner) continue;
    reservation.cancelled = true;
    if (reservation.startup) pending.push(reservation.startup.then(session => terminateSession(session)));
  }
  await Promise.allSettled([...pending, ...listSessions(owner).map(session => closeSession(owner, session.id))]);
}

export async function runCommand(
  owner: string, options: OpenOptions, authorize: () => Promise<void>, abort: AbortSignal, timeoutMs = 30_000,
) {
  const output = { stdout: "", stderr: "", truncated: false };
  let start = 0;
  const session = await openSession(owner, {
    ...options, backend: "pipe", idleTimeoutMs: MAX_READ_TIMEOUT_MS + CLOSE_GRACE_MS,
    capture(stream, data) {
      const text = output[stream] + data;
      if (text.length > MAX_READ_CHARS) output.truncated = true;
      output[stream] = text.slice(-MAX_READ_CHARS);
    },
  }, async () => {
    abort.throwIfAborted();
    await authorize();
    abort.throwIfAborted();
    start = Date.now();
  });
  const deadline = start + Math.min(timeoutMs, MAX_READ_TIMEOUT_MS);
  const cancel = () => { void terminateSession(session); };
  abort.addEventListener("abort", cancel, { once: true });
  let timedOut = false;
  try {
    abort.throwIfAborted();
    timedOut = !await waitForExit(session, Math.max(0, deadline - Date.now()));
  } finally {
    abort.removeEventListener("abort", cancel);
    await terminateSession(session);
    if (sessions.get(session.id) === session) sessions.delete(session.id);
  }
  abort.throwIfAborted();
  return { ...output, exitCode: session.exitCode, signal: session.exitSignal, timedOut, durationMs: Date.now() - start };
}

export async function closeSession(
  owner: string,
  id: string,
  signal?: string,
): Promise<TerminalSession> {
  const sess = getOwned(owner, id);
  forgetNamedSession(sess);
  if (sess.idleTimer) {
    clearTimeout(sess.idleTimer);
    sess.idleTimer = null;
  }
  if (sess.alive) await terminateSession(sess, signal ?? "SIGTERM");
  if (sessions.get(id) === sess) sessions.delete(id);
  return sess;
}

export function listSessions(owner: string): TerminalSession[] {
  return [...sessions.values()].filter((s) => s.owner === owner);
}

function tailTruncate(text: string): { text: string; truncated: boolean } {
  if (text.length <= MAX_READ_CHARS) return { text, truncated: false };
  return { text: text.slice(text.length - MAX_READ_CHARS), truncated: true };
}

/**
 * Read output from a session.
 *
 * Views (see ReadOptions.mode): raw output stream, or (pty) the rendered
 * screen snapshot. "auto" picks the screen view for full-screen TUIs.
 *
 * Wait behaviour:
 *  - `until` (regex): block until the pattern appears (stream: in new output,
 *    ANSI-stripped; screen: in the snapshot), the process exits, the read
 *    aborts, or the wait budget expires.
 *  - `waitMs` (quiet period): block until no new output for waitMs (i.e. the
 *    output has settled), exit, abort, or budget expiry. If the session is
 *    already quiet, this returns after ~waitMs.
 *  - neither: settle briefly, then return.
 *
 * The stream read-cursor is always consumed (unless `fromStart`), regardless
 * of view, so consecutive reads never replay old output.
 */
export function readSession(sess: TerminalSession, opts: ReadOptions): Promise<ReadResult> {
  return readOutput(sess, opts);
}

/** Send input after the wait options validate, then observe the terminal's response. */
export function writeAndReadSession(sess: TerminalSession, data: string, opts: ReadOptions): Promise<ReadResult> {
  return readOutput(sess, opts, data);
}

async function readOutput(sess: TerminalSession, opts: ReadOptions, input?: string): Promise<ReadResult> {
  const fromStart = opts.fromStart ?? false;
  const settleMs = opts.waitMs ?? 0;
  const requestedTimeout = opts.timeoutMs ?? DEFAULT_READ_TIMEOUT_MS;
  // The budget must always exceed the quiet window or it can never be satisfied.
  const timeout = Math.min(Math.max(requestedTimeout, settleMs + 1_000), MAX_READ_TIMEOUT_MS);

  let untilRe: RegExp | null = null;
  if (opts.until) untilRe = compileUntilPattern(opts.until);

  const mode: "stream" | "screen" = (() => {
    const want = opts.mode ?? "auto";
    if (want === "screen") {
      if (!sess.screen) {
        throw new Error(
          `Session "${sess.id}" runs on the pipe backend — there is no rendered screen. ` +
            "Use mode \"stream\" (or open with a pty backend).",
        );
      }
      return "screen";
    }
    if (want === "stream") return "stream";
    return isTuiSession(sess) ? "screen" : "stream";
  })();

  const beforeWrite = sess.produced;
  if (input !== undefined) {
    opts.abort?.throwIfAborted();
    writeSession(sess, input);
  }

  const matchText = (): string => {
    if (mode === "screen") {
      const snapshot = sess.screen!.snapshot();
      return snapshot.length > MAX_UNTIL_MATCH_CHARS ? snapshot.slice(-MAX_UNTIL_MATCH_CHARS) : snapshot;
    }
    const raw = input === undefined ? peek(sess, fromStart) : peek(sess, false, beforeWrite);
    const windowed = raw.length > MAX_UNTIL_MATCH_CHARS ? raw.slice(-MAX_UNTIL_MATCH_CHARS) : raw;
    return stripAnsi(windowed);
  };

  const readStart = Date.now();
  const deadline = readStart + timeout;
  let matched: boolean | null = untilRe ? false : null;
  let timedOut = false;
  let aborted = false;

  if (untilRe || settleMs > 0) {
    let lastTestedText: string | null = null;
    for (;;) {
      if (opts.abort?.aborted) {
        aborted = true;
        break;
      }
      if (Date.now() >= deadline) {
        timedOut = true;
        break;
      }
      if (untilRe) {
        if (input === undefined || sess.produced > beforeWrite) {
          const candidate = matchText();
          if (candidate !== lastTestedText) {
            lastTestedText = candidate;
            if (untilRe.test(candidate)) {
              matched = true;
              break;
            }
          }
        }
      } else {
        // Quiet-period wait: silence measured from the later of the last data
        // arrival and the start of this read.
        const last = Math.max(sess.lastDataAt, readStart);
        if (Date.now() - last >= settleMs) break;
      }
      if (!sess.alive) break;
      await sleep(POLL_MS);
    }
  } else {
    // Plain read: give output a brief moment to arrive, then return.
    await sleep(DEFAULT_SETTLE_MS);
  }

  let text: string;
  let screenChanged: boolean | null = null;
  if (mode === "screen") {
    text = sess.screen!.snapshot();
    screenChanged = text !== sess.lastScreenSnapshot;
    sess.lastScreenSnapshot = text;
    // Screen reads still consume the stream cursor so a later stream read
    // does not replay the whole repaint history.
    if (!fromStart) consume(sess);
  } else {
    const raw = peek(sess, fromStart);
    if (!fromStart) consume(sess);
    text = opts.stripAnsi ? stripAnsi(raw) : raw;
  }
  touch(sess);
  const { text: bounded, truncated } = tailTruncate(text);
  return { text: bounded, mode, matched, timedOut, aborted, truncated, screenChanged };
}

/** Test-only: reset all sessions. */
export function __resetForTests(): void {
  generation++;
  for (const s of sessions.values()) {
    try {
      s.handle.kill();
    } catch {
      /* ignore */
    }
    if (s.idleTimer) clearTimeout(s.idleTimer);
    s.alive = false;
    notifyOutputWaiters(s);
  }
  sessions.clear();
  openingIds.clear();
  namedTerminals.clear();
  counter = 0;
}
