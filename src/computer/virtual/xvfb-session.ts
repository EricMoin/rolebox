/**
 * Managed Linux Xvfb off-screen virtual display session.
 *
 * Uses Xvfb's native `-displayfd 3` pipe to atomically allocate a free display
 * number and receive instant readiness notification without polling or TOCTOU
 * races. All spawned child processes attach `'error'` listeners and `.unref()`
 * so they can neither crash the host process nor prevent clean exit teardown.
 */

import { spawn, type ChildProcess } from "node:child_process";
import type { Readable } from "node:stream";
import { helperAvailable } from "../exec.ts";

export interface XvfbStartOptions {
  readonly width: number;
  readonly height: number;
  readonly depth: 16 | 24;
  readonly startWm: boolean;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly env?: NodeJS.ProcessEnv;
  readonly xvfbBinary?: string;
}

const LIGHTWEIGHT_WMS = ["openbox", "fluxbox", "metacity"] as const;

function killProcessTree(child: ChildProcess): void {
  try {
    if (child.pid !== undefined) process.kill(-child.pid, "SIGTERM");
    else child.kill("SIGTERM");
  } catch {
    try { child.kill("SIGTERM"); } catch { /* already gone */ }
  }
}

export class XvfbSession {
  readonly display: string;
  readonly width: number;
  readonly height: number;
  readonly depth: 16 | 24;
  private _wm: string | null;
  private readonly xvfb: ChildProcess;
  private wmProcess: ChildProcess | null;
  private readonly launched = new Set<ChildProcess>();
  private closed = false;

  private constructor(
    display: string,
    width: number,
    height: number,
    depth: 16 | 24,
    xvfb: ChildProcess,
    wm: string | null,
    wmProcess: ChildProcess | null,
  ) {
    this.display = display;
    this.width = width;
    this.height = height;
    this.depth = depth;
    this.xvfb = xvfb;
    this._wm = wm;
    this.wmProcess = wmProcess;
    xvfb.once("exit", () => { this.closed = true; });
    xvfb.unref();
  }

  get wm(): string | null {
    return this._wm;
  }

  static async start(options: XvfbStartOptions): Promise<XvfbSession> {
    const env = options.env ?? process.env;
    const binary = options.xvfbBinary ?? "Xvfb";
    if (!helperAvailable(binary, env)) {
      throw new Error(`Xvfb is not available on PATH; install xvfb (e.g. apt-get install xvfb) or use kind="vnc".`);
    }
    const args = ["-displayfd", "3", "-screen", "0", `${options.width}x${options.height}x${options.depth}`, "-nolisten", "tcp"];
    const xvfb = spawn(binary, args, {
      env,
      stdio: ["ignore", "ignore", "pipe", "pipe"],
      detached: true,
    });
    const stderrChunks: Buffer[] = [];
    xvfb.stderr?.on("data", (chunk: Buffer) => {
      if (stderrChunks.length < 32) stderrChunks.push(chunk);
    });
    const displayPipe = xvfb.stdio[3] as Readable | null;
    if (displayPipe === null) {
      killProcessTree(xvfb);
      throw new Error("Could not open -displayfd pipe for Xvfb");
    }

    const timeoutMs = options.timeoutMs ?? 10_000;
    const displayNum = await new Promise<number>((resolve, reject) => {
      let settled = false;
      let fdBuffer = "";
      const done = (err: Error | null, num?: number) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        options.signal?.removeEventListener("abort", onAbort);
        displayPipe.destroy();
        if (err !== null) {
          killProcessTree(xvfb);
          reject(err);
        } else {
          resolve(num!);
        }
      };
      const onAbort = () => done(new Error("Xvfb startup was cancelled"));
      options.signal?.addEventListener("abort", onAbort, { once: true });
      xvfb.once("error", err => done(new Error(`Could not start Xvfb: ${err.message}`)));
      xvfb.once("exit", code => {
        const detail = Buffer.concat(stderrChunks).toString("utf8").trim();
        done(new Error(`Xvfb exited immediately with status ${code ?? "unknown"}${detail ? `: ${detail}` : ""}`));
      });
      displayPipe.on("data", (chunk: Buffer) => {
        fdBuffer += chunk.toString("ascii");
        const newline = fdBuffer.indexOf("\n");
        if (newline !== -1) {
          const parsed = Number(fdBuffer.slice(0, newline).trim());
          if (!Number.isInteger(parsed) || parsed < 0) {
            done(new Error(`Xvfb returned invalid display number "${fdBuffer.trim()}"`));
          } else {
            done(null, parsed);
          }
        }
      });
      displayPipe.on("error", err => done(new Error(`Xvfb displayfd pipe error: ${err.message}`)));
      const timer = setTimeout(() => {
        done(new Error(`Xvfb did not report a display number within ${timeoutMs}ms`));
      }, timeoutMs);
    });

    // Keep an inert error listener attached for the remainder of the process's life.
    xvfb.on("error", () => {});

    const display = `:${displayNum}`;
    const displayEnv: NodeJS.ProcessEnv = {
      ...env,
      DISPLAY: display,
      XDG_SESSION_TYPE: "x11",
    };
    delete displayEnv.WAYLAND_DISPLAY;

    let wmName: string | null = null;
    let wmProcess: ChildProcess | null = null;
    if (options.startWm) {
      const found = LIGHTWEIGHT_WMS.find(name => helperAvailable(name, displayEnv));
      if (found !== undefined) {
        wmName = found;
        wmProcess = spawn(found, [], { env: displayEnv, stdio: "ignore", detached: true });
        wmProcess.unref();
      }
    }

    const session = new XvfbSession(display, options.width, options.height, options.depth, xvfb, wmName, wmProcess);
    if (wmProcess !== null) {
      wmProcess.on("error", () => {
        session._wm = null;
        session.wmProcess = null;
      });
    }
    return session;
  }

  get isOpen(): boolean {
    return !this.closed && this.xvfb.exitCode === null;
  }

  env(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
    const merged: NodeJS.ProcessEnv = {
      ...baseEnv,
      DISPLAY: this.display,
      XDG_SESSION_TYPE: "x11",
    };
    delete merged.WAYLAND_DISPLAY;
    return merged;
  }

  async launch(
    command: string,
    args: readonly string[],
    cwd: string,
    baseEnv: NodeJS.ProcessEnv = process.env,
  ): Promise<{ pid: number }> {
    if (!this.isOpen) throw new Error("Xvfb session is no longer running");
    let child: ChildProcess;
    try {
      child = spawn(command, [...args], {
        cwd,
        env: this.env(baseEnv),
        stdio: "ignore",
        detached: true,
      });
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(`Could not launch "${command}" in virtual display ${this.display}: ${detail}`);
    }
    const pid = await new Promise<number>((resolve, reject) => {
      child.once("error", err => {
        reject(new Error(`Could not launch "${command}" in virtual display ${this.display}: ${err.message}`));
      });
      child.once("spawn", () => {
        if (child.pid === undefined) {
          reject(new Error(`Could not determine PID for "${command}" in virtual display ${this.display}`));
          return;
        }
        resolve(child.pid);
      });
    });
    // Retain a no-op error listener so late errors can never crash the host process.
    child.on("error", () => {});
    this.launched.add(child);
    child.once("exit", () => this.launched.delete(child));
    child.unref();
    return { pid };
  }

  get launchedCount(): number {
    return this.launched.size;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const child of this.launched) killProcessTree(child);
    this.launched.clear();
    if (this.wmProcess !== null) killProcessTree(this.wmProcess);
    killProcessTree(this.xvfb);
  }
}
