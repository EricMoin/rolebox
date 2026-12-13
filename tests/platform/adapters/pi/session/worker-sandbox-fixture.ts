/**
 * Fixtures for the Pi graph-worker spawn-boundary tests.
 *
 * The stand-in pi executable is an executable of THIS system so the fixture
 * exercises the mechanism the adapter's spawn really has: a `#!` script with
 * the executable bit on the POSIX family, a batch file the OS runs through
 * cmd.exe on Windows. Both publish the same record atomically by rename.
 */
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  watch,
  writeFileSync,
} from "node:fs";
import type { FSWatcher } from "node:fs";
import { dirname, join } from "node:path";

import { getSystem } from "../../../../../src/platform/system/index.ts";

export interface WorkerSandboxFixture {
  readonly root: string;
  readonly binary: string;
}

export function createWorkerSandboxFixture(root: string): WorkerSandboxFixture {
  mkdirSync(join(root, ".rolebox", "pi-sessions"), { recursive: true });
  const system = getSystem();
  const binary = join(root, system.id === "win32" ? "fake-pi.cmd" : "fake-pi");
  if (system.id === "win32") {
    writeFileSync(binary, [
      "@echo off",
      'set "ARGV0=%~f0"',
      ":scan",
      'if "%~1"=="" goto record',
      'if "%~1"=="--append-system-prompt" type "%~2" > "%PI_SPAWN_RECORD%.prompt"',
      "shift",
      "goto scan",
      ":record",
      "(",
      "echo argv0=%ARGV0%",
      "set ROLEBOX_GRAPH_WORKER_",
      "echo record-complete",
      ') > "%PI_SPAWN_RECORD%.tmp"',
      'move /y "%PI_SPAWN_RECORD%.tmp" "%PI_SPAWN_RECORD%" >nul',
      "",
    ].join("\r\n"));
  } else {
    writeFileSync(binary, '#!/bin/sh\nwhile [ "$#" -gt 0 ]; do\nif [ "$1" = "--append-system-prompt" ]; then cat "$2" > "$PI_SPAWN_RECORD.prompt"; fi\nshift\ndone\n{ printf "argv0=%s\\n" "$0"; env | grep "^ROLEBOX_GRAPH_WORKER_"; printf "record-complete\\n"; } > "$PI_SPAWN_RECORD.tmp"\nmv "$PI_SPAWN_RECORD.tmp" "$PI_SPAWN_RECORD"\nexit 0\n');
    chmodSync(binary, 0o755);
  }
  return { root, binary };
}

/**
 * Wait for the spawn record published by atomic rename. A directory watcher
 * replaces polling on a timer; the timeout only guards a broken fixture.
 */
export async function waitForSpawnRecord(path: string, timeoutMs = 10_000): Promise<string> {
  if (existsSync(path)) return readFileSync(path, "utf8");
  return await new Promise<string>((resolve, reject) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let watcher: FSWatcher | undefined;
    const finish = (output?: string, error?: Error): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      watcher?.close();
      if (error !== undefined) reject(error);
      else resolve(output ?? "");
    };
    const readIfPresent = (): void => {
      if (settled || !existsSync(path)) return;
      try {
        finish(readFileSync(path, "utf8"));
      } catch (error) {
        finish(undefined, error instanceof Error ? error : new Error(String(error)));
      }
    };
    try {
      watcher = watch(dirname(path), { persistent: false }, readIfPresent);
      watcher.on("error", (error) => {
        finish(undefined, error instanceof Error ? error : new Error(String(error)));
      });
    } catch (error) {
      finish(undefined, error instanceof Error ? error : new Error(String(error)));
      return;
    }
    timer = setTimeout(() => {
      finish(undefined, new Error(`no spawn record was written at ${path}`));
    }, timeoutMs);
    timer.unref?.();
    readIfPresent();
  });
}
