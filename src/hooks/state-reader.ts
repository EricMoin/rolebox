import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { stateDirFor } from "../utils/state-paths.ts";
import { buildSessionScope } from "../utils/session-scope.ts";
import { errorText } from "../utils/error-text.ts";
import { createSubLogger } from "../logger.ts";

const log = createSubLogger("hook:state-reader");

// ── Public Types ────────────────────────────────────────────────────────────

export interface DispatchTaskSummary {
  id: string;
  agent: string;
  status: string;
  startedAt?: string;
}

export interface FunctionStateSummary {
  sessionId: string;
  functions: { name: string; phase: string }[];
}

export interface LoopStateSummary {
  id: string;
  agent: string;
  current: number;
  total: number;
  phase: string;
}

export interface RoleboxRuntimeState {
  dispatchTasks: DispatchTaskSummary[];
  functionSessions: FunctionStateSummary[];
  loops: LoopStateSummary[];
}

export interface RuntimeStateReadOptions {
  /** Restrict the returned state to this session's dispatch subtree. */
  sessionID?: string;
}

// ── Helpers ─────────────────────────────────────────────────────────────────

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errnoCode(error: unknown): string | undefined {
  if (!isRecord(error)) return undefined;
  return typeof error.code === "string" ? error.code : undefined;
}

function stringField(value: unknown, fallback: string): string {
  return typeof value === "string" && value.length > 0 ? value : fallback;
}

function finiteNumberField(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

// ── Reader ──────────────────────────────────────────────────────────────────

// Deliberate exclusion: `activerole-<dirHash>.json` (the dsh adapter's
// per-session active-role sidecar, `src/platform/adapters/dsh/roles/active-role-store.ts`)
// is NOT read here. This reader models platform-agnostic rolebox runtime state
// (dispatch / function / loop) shared by every host; active-role is a
// dsh-specific concern whose observability is already served by the dsh routes
// (`web-rolebox-monitor-route.ts` publishes `switcher.getActive(session)`;
// `web-role-switch-route.ts` serves it). Reading it here would leak a
// platform-specific store shape into the generic hook surface and would need
// its own dsh-shaped branch. Adding it later requires the same deliberate
// decision, not a default.

function matchingFiles(files: readonly string[], prefix: string): string[] {
  return files
    .filter((f) => f.startsWith(prefix) && f.endsWith(".json"))
    .sort();
}

/**
 * Read rolebox runtime state files from the .rolebox/state/ directory.
 *
 * Every matching state file is aggregated (not just the first one). With
 * `options.sessionID`, dispatch tasks, function sessions and loops are
 * restricted to that session's dispatch subtree so compaction never injects
 * another session's state.
 *
 * Each file is read defensively — a missing, corrupt, or unreadable file is
 * skipped (with a warning log) without hiding the other files. Malformed
 * field values are dropped/fallback-normalized instead of leaking objects into
 * the summary types.
 */
export function readRuntimeState(
  dir: string,
  options: RuntimeStateReadOptions = {},
): RoleboxRuntimeState {
  const stateDir = stateDirFor(dir);

  let files: string[];
  try {
    files = readdirSync(stateDir).filter((f) => f.endsWith(".json"));
  } catch (err) {
    // Missing directory is a clean start; other errors (e.g. EACCES/ENOTDIR)
    // still degrade to no state but are surfaced in the log.
    if (errnoCode(err) !== "ENOENT") {
      log.warn("Failed to read runtime state directory", { error: errorText(err) });
    }
    return {
      dispatchTasks: [],
      functionSessions: [],
      loops: [],
    };
  }

  let scope: ReadonlySet<string> | undefined;
  if (options.sessionID !== undefined) {
    const scopeResult = buildSessionScope(stateDir, options.sessionID);
    scope = scopeResult.sessionIds;
    if (!scopeResult.complete) {
      log.warn("Runtime state session scope is incomplete", {
        sessionID: options.sessionID,
        error: scopeResult.problems.map((p) => `${p.code}:${p.path}:${p.message}`).join("; "),
      });
    }
  }

  return {
    dispatchTasks: readDispatchState(stateDir, files, scope),
    functionSessions: readFunctionState(stateDir, files, scope),
    loops: readLoopState(stateDir, files, scope),
  };
}

// ── Per-type readers ────────────────────────────────────────────────────────

function readDispatchState(
  stateDir: string,
  files: string[],
  scope: ReadonlySet<string> | undefined,
): DispatchTaskSummary[] {
  const summaries = new Map<string, DispatchTaskSummary>();
  for (const file of matchingFiles(files, "dispatch-")) {
    try {
      const raw = readFileSync(join(stateDir, file), "utf-8");
      const parsed: unknown = JSON.parse(raw);
      if (!isRecord(parsed) || !Array.isArray(parsed.tasks)) continue;

      for (const value of parsed.tasks) {
        if (!isRecord(value)) continue;
        if (scope) {
          const parent = typeof value.parentSessionId === "string" ? value.parentSessionId : undefined;
          const child = typeof value.sessionId === "string" ? value.sessionId : undefined;
          if (!(parent && scope.has(parent)) && !(child && scope.has(child))) continue;
        }
        const id = typeof value.id === "string" && value.id.length > 0 ? value.id : "unknown";
        const summary: DispatchTaskSummary = {
          id,
          agent: stringField(value.agent, "unknown"),
          status: stringField(value.status, "unknown"),
          startedAt: typeof value.startedAt === "string" ? value.startedAt : undefined,
        };
        summaries.set(id === "unknown" ? `${file}:${summaries.size}` : id, summary);
      }
    } catch (err) {
      log.warn("Failed to read dispatch state file", err);
    }
  }
  return [...summaries.values()];
}

function readFunctionState(
  stateDir: string,
  files: string[],
  scope: ReadonlySet<string> | undefined,
): FunctionStateSummary[] {
  // Session id -> function name -> phase (Map preserves first-seen order while a
  // later file/entry may update the same function's phase).
  const sessions = new Map<string, Map<string, string>>();
  for (const file of matchingFiles(files, "fnstate-")) {
    try {
      const raw = readFileSync(join(stateDir, file), "utf-8");
      const parsed: unknown = JSON.parse(raw);
      if (!isRecord(parsed) || !Array.isArray(parsed.sessions)) continue;

      for (const value of parsed.sessions) {
        if (!isRecord(value) || !Array.isArray(value.fns)) continue;
        const sessionId = typeof value.sessionId === "string" && value.sessionId.length > 0
          ? value.sessionId
          : "unknown";
        if (scope && !scope.has(sessionId)) continue;
        let functions = sessions.get(sessionId);
        if (!functions) {
          functions = new Map();
          sessions.set(sessionId, functions);
        }
        for (const fn of value.fns) {
          if (!isRecord(fn)) continue;
          if (typeof fn.name !== "string" || fn.name.length === 0) continue;
          const phase = isRecord(fn.state) && typeof fn.state.phase === "string"
            ? fn.state.phase
            : "unknown";
          functions.set(fn.name, phase);
        }
      }
    } catch (err) {
      log.warn("Failed to read function state file", err);
    }
  }
  return [...sessions.entries()].map(([sessionId, functions]) => ({
    sessionId,
    functions: [...functions.entries()].map(([name, phase]) => ({ name, phase })),
  }));
}

function readLoopState(
  stateDir: string,
  files: string[],
  scope: ReadonlySet<string> | undefined,
): LoopStateSummary[] {
  const loops = new Map<string, LoopStateSummary>();
  for (const file of matchingFiles(files, "loops-")) {
    try {
      const raw = readFileSync(join(stateDir, file), "utf-8");
      const parsed: unknown = JSON.parse(raw);
      if (!isRecord(parsed) || !Array.isArray(parsed.loops)) continue;

      for (const value of parsed.loops) {
        if (!isRecord(value)) continue;
        const state = value.state;
        if (!isRecord(state)) continue;
        if (scope) {
          const origin = state.originSessionId;
          if (typeof origin !== "string" || !scope.has(origin)) continue;
        }
        const id = typeof value.id === "string" && value.id.length > 0 ? value.id : "unknown";
        loops.set(id, {
          id,
          agent: stringField(state.agent, "unknown"),
          current: finiteNumberField(state.current),
          total: finiteNumberField(state.total),
          phase: stringField(state.phase, "unknown"),
        });
      }
    } catch (err) {
      log.warn("Failed to read loop state file", err);
    }
  }
  return [...loops.values()];
}
