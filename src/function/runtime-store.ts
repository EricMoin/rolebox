import { readFileSync, rmSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { atomicWriteSync, renameWithReplacementSync, uniqueTmpPath } from "./fs-util.ts";
import { shortHash } from "../utils/state-paths.ts";
import type { FnState } from "./runtime-state.ts";
import { createSubLogger } from "../logger.ts";

const log = createSubLogger("runtime-store");

interface FileShape {
  version: 1;
  sessions: { sessionId: string; fns: { name: string; state: FnState }[] }[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isFnState(value: unknown): value is FnState {
  if (!isRecord(value)) return false;
  if (value.phase !== "active" && value.phase !== "gated" && value.phase !== "complete") return false;
  if (
    !isFiniteNumber(value.activatedAtTurn)
    || !isFiniteNumber(value.currentTurn)
    || !isFiniteNumber(value.continuationCount)
    || !isFiniteNumber(value.cooldownUntilTurn)
    || !isFiniteNumber(value.schemaVersion)
  ) return false;
  if (typeof value.gateSatisfied !== "boolean") return false;
  if (
    !isRecord(value.evidenceObserved)
    || !Object.values(value.evidenceObserved).every(flag => typeof flag === "boolean")
  ) return false;
  if (
    !Array.isArray(value.toolsObserved)
    || !value.toolsObserved.every(tool => typeof tool === "string")
  ) return false;
  if (!isRecord(value.kv)) return false;
  if (value.blockedAt !== undefined && !isFiniteNumber(value.blockedAt)) return false;
  if (value.blockedTimeoutMs !== undefined && !isFiniteNumber(value.blockedTimeoutMs)) return false;
  return true;
}

export class FunctionRuntimeStore {
  private directory: string;
  private dirHash: string;
  /** Serializes async writes; each task always resolves with its own result. */
  private _lock: Promise<void> = Promise.resolve();
  /** Monotonic write-intent generation across async save and saveSync. */
  private _generation = 0;
  /** Highest generation whose content is known committed to disk. */
  private _committedGeneration = 0;

  constructor(directory: string) {
    this.directory = directory;
    this.dirHash = shortHash(directory);
  }

  private statePath(): string {
    return join(this.directory, ".rolebox", "state", `fnstate-${this.dirHash}.json`);
  }

  private toFile(states: Map<string, Map<string, FnState>>): string {
    const sessions = [...states].map(([sessionId, fns]) => ({
      sessionId,
      fns: [...fns].map(([name, state]) => ({ name, state })),
    }));
    return JSON.stringify({ version: 1, sessions } satisfies FileShape, null, 2);
  }

  async save(states: Map<string, Map<string, FnState>>): Promise<boolean> {
    let content: string;
    try {
      content = this.toFile(states);
    } catch (err) {
      log.warn("FunctionRuntimeStore.save failed to serialize state", err);
      return false;
    }
    const generation = ++this._generation;
    const task = this._lock.then(() => this._doSave(content, generation));
    this._lock = task.then(() => undefined, () => undefined);
    return task;
  }

  private async _doSave(content: string, generation: number): Promise<boolean> {
    const target = this.statePath();
    const tmp = uniqueTmpPath(target);
    let tmpCreated = false;
    try {
      await mkdir(dirname(target), { recursive: true });
      await writeFile(tmp, content, { encoding: "utf-8", flag: "wx" });
      tmpCreated = true;
      // A sync write (or a newer save intent) may have landed while the async
      // write was staged. Abort stale snapshots, and perform the version check
      // plus rename synchronously so no future sync write can interleave.
      if (generation < this._generation) {
        rmSync(tmp, { force: true });
        tmpCreated = false;
        // Superseded by an already-committed newer write: no retry needed.
        return this._committedGeneration >= this._generation;
      }
      renameWithReplacementSync(tmp, target);
      tmpCreated = false;
      this._committedGeneration = Math.max(this._committedGeneration, generation);
      return true;
    } catch (err) {
      if (tmpCreated) {
        try { rmSync(tmp, { force: true }); } catch { /* cleanup is best effort */ }
      }
      log.warn("FunctionRuntimeStore._doSave failed", err);
      return false;
    }
  }

  saveSync(states: Map<string, Map<string, FnState>>): boolean {
    let content: string;
    try {
      content = this.toFile(states);
    } catch (err) {
      log.warn("FunctionRuntimeStore.saveSync failed to serialize state", err);
      return false;
    }
    const generation = ++this._generation;
    try {
      atomicWriteSync(this.statePath(), content);
      this._committedGeneration = Math.max(this._committedGeneration, generation);
      return true;
    } catch (err) {
      log.warn("FunctionRuntimeStore.saveSync failed", err);
      return false;
    }
  }

  load(): Map<string, Map<string, FnState>> | null {
    let raw: string;
    try {
      raw = readFileSync(this.statePath(), "utf-8");
    } catch {
      return null;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      log.warn("FunctionRuntimeStore.load failed to parse state", err);
      return null;
    }
    if (!isRecord(parsed) || parsed.version !== 1 || !Array.isArray(parsed.sessions)) {
      return null;
    }
    const out = new Map<string, Map<string, FnState>>();
    let skipped = 0;
    for (const session of parsed.sessions) {
      if (
        !isRecord(session)
        || typeof session.sessionId !== "string"
        || session.sessionId.length === 0
        || !Array.isArray(session.fns)
      ) {
        skipped++;
        continue;
      }
      const fns = new Map<string, FnState>();
      for (const entry of session.fns) {
        if (
          !isRecord(entry)
          || typeof entry.name !== "string"
          || entry.name.length === 0
          || !isFnState(entry.state)
        ) {
          skipped++;
          continue;
        }
        fns.set(entry.name, entry.state);
      }
      out.set(session.sessionId, fns);
    }
    if (skipped > 0) {
      log.warn("Skipped malformed function runtime entries during load", { skipped });
    }
    return out;
  }
}
