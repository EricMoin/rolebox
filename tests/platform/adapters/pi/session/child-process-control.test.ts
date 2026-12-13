/**
 * PI-P2-1: process termination checks real exit state, not ChildProcess.killed,
 * and always escalates to SIGKILL after the grace period.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChildProcess } from "node:child_process";
import {
  cancelChildProcessTermination,
  isChildProcessAlive,
  terminateChildProcess,
} from "../../../../../src/platform/adapters/pi/session/child-process-control.ts";

interface FakeProcess {
  exitCode: number | null;
  signalCode: NodeJS.Signals | null;
  killed: boolean;
  signals: string[];
  killResult: boolean | "throw";
  kill(signal?: string): boolean;
}

function fakeProcess(overrides: Partial<FakeProcess> = {}): FakeProcess {
  const proc: FakeProcess = {
    exitCode: null,
    signalCode: null,
    killed: false,
    signals: [],
    killResult: true,
    kill(signal?: string) {
      if (signal) this.signals.push(signal);
      if (this.killResult === "throw") throw new Error("kill failed");
      if (this.killResult === false) return false;
      this.killed = true;
      return true;
    },
    ...overrides,
  };
  return proc;
}

afterEach(() => {
  vi.useRealTimers();
});

describe("child process termination (PI-P2-1)", () => {
  it("treats killed=true as still alive until exitCode/signalCode is set", () => {
    expect(isChildProcessAlive(fakeProcess({ killed: true }) as unknown as ChildProcess)).toBe(true);
    expect(isChildProcessAlive(fakeProcess({ exitCode: 0 }) as unknown as ChildProcess)).toBe(false);
    expect(isChildProcessAlive(fakeProcess({ signalCode: "SIGTERM" }) as unknown as ChildProcess)).toBe(false);
    expect(isChildProcessAlive(null)).toBe(false);
  });

  it("sends SIGTERM then an unconditional SIGKILL after the grace period even when killed is already true", () => {
    vi.useFakeTimers();
    const proc = fakeProcess({ killed: true });
    const onEscalation = vi.fn();
    const requested = terminateChildProcess(proc as unknown as ChildProcess, {
      graceMs: 5_000,
      onEscalation,
    });

    expect(requested).toBe(true);
    expect(proc.signals).toEqual(["SIGTERM"]);

    vi.advanceTimersByTime(4_999);
    expect(proc.signals).toEqual(["SIGTERM"]);
    expect(onEscalation).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    expect(proc.signals).toEqual(["SIGTERM", "SIGKILL"]);
    expect(onEscalation).toHaveBeenCalledTimes(1);
  });

  it("does not escalate after the process exits or termination is cancelled", () => {
    vi.useFakeTimers();
    const exited = fakeProcess();
    terminateChildProcess(exited as unknown as ChildProcess, { graceMs: 50 });
    exited.exitCode = 0;
    vi.advanceTimersByTime(50);
    expect(exited.signals).toEqual(["SIGTERM"]);

    const cancelled = fakeProcess();
    terminateChildProcess(cancelled as unknown as ChildProcess, { graceMs: 50 });
    cancelChildProcessTermination(cancelled as unknown as ChildProcess);
    vi.advanceTimersByTime(50);
    expect(cancelled.signals).toEqual(["SIGTERM"]);
  });

  it("reports kill errors/false returns and does not report delivery success", () => {
    const onKillError = vi.fn();
    const failed = fakeProcess({ killResult: false });
    expect(terminateChildProcess(failed as unknown as ChildProcess, { onKillError })).toBe(false);
    expect(onKillError).toHaveBeenCalledTimes(1);
    expect(failed.signals).toEqual(["SIGTERM"]);

    const thrown = fakeProcess({ killResult: "throw" });
    expect(terminateChildProcess(thrown as unknown as ChildProcess, { onKillError })).toBe(false);
    expect(onKillError).toHaveBeenCalledTimes(2);

    const exited = fakeProcess({ exitCode: 0 });
    expect(terminateChildProcess(exited as unknown as ChildProcess, { onKillError })).toBe(false);
    expect(exited.signals).toEqual([]);
    expect(onKillError).toHaveBeenCalledTimes(2);
  });
});
