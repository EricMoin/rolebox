import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { stateDirFor } from "../utils/state-paths.ts";
import { buildSessionScope } from "../utils/session-scope.ts";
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
 * skipped (with a warning log) without hiding the other files.
 */
export function readRuntimeState(
  dir: string,
  options: RuntimeStateReadOptions = {},
): RoleboxRuntimeState {
  const stateDir = stateDirFor(dir);

  let files: string[];
  try {
    files = readdirSync(stateDir).filter((f) => f.endsWith(".json"));
  } catch {
    // Directory doesn't exist yet — clean start, no state to report
    return {
      dispatchTasks: [],
      functionSessions: [],
      loops: [],
    };
  }

  const scope = options.sessionID !== undefined
    ? buildSessionScope(stateDir, options.sessionID).sessionIds
    : undefined;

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
      const parsed = JSON.parse(raw) as {
        tasks?: Array<{
          id?: string;
          agent?: string;
          status?: string;
          startedAt?: string;
          parentSessionId?: string;
          sessionId?: string;
        }>;
      };
      if (!Array.isArray(parsed.tasks)) continue;

      for (const t of parsed.tasks) {
        if (scope) {
          const parent = typeof t.parentSessionId === "string" ? t.parentSessionId : undefined;
          const child = typeof t.sessionId === "string" ? t.sessionId : undefined;
          if (!(parent && scope.has(parent)) && !(child && scope.has(child))) continue;
        }
        const summary: DispatchTaskSummary = {
          id: t.id ?? "unknown",
          agent: t.agent ?? "unknown",
          status: t.status ?? "unknown",
          startedAt: t.startedAt,
        };
        summaries.set(summary.id === "unknown" ? `${file}:${summaries.size}` : summary.id, summary);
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
  const sessions = new Map<string, FunctionStateSummary>();
  for (const file of matchingFiles(files, "fnstate-")) {
    try {
      const raw = readFileSync(join(stateDir, file), "utf-8");
      const parsed = JSON.parse(raw) as {
        sessions?: Array<{
          sessionId?: string;
          fns?: Array<{ name?: string; state?: { phase?: string } }>;
        }>;
      };
      if (!Array.isArray(parsed.sessions)) continue;

      for (const s of parsed.sessions) {
        if (!Array.isArray(s.fns)) continue;
        const functions: FunctionStateSummary["functions"] = [];
        for (const f of s.fns) {
          if (typeof f.name !== "string" || f.name.length === 0) continue;
          functions.push({ name: f.name, phase: f.state?.phase ?? "unknown" });
        }
        const sessionId = typeof s.sessionId === "string" ? s.sessionId : "unknown";
        if (scope && !scope.has(sessionId)) continue;
        sessions.set(sessionId, { sessionId, functions });
      }
    } catch (err) {
      log.warn("Failed to read function state file", err);
    }
  }
  return [...sessions.values()];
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
      const parsed = JSON.parse(raw) as {
        loops?: Array<{
          id?: string;
          state?: {
            agent?: string;
            current?: number;
            total?: number;
            phase?: string;
            originSessionId?: string;
          };
        }>;
      };
      if (!Array.isArray(parsed.loops)) continue;

      for (const l of parsed.loops) {
        if (l.state == null) continue;
        if (scope) {
          const origin = l.state.originSessionId;
          if (typeof origin !== "string" || !scope.has(origin)) continue;
        }
        const id = l.id ?? "unknown";
        loops.set(id, {
          id,
          agent: l.state.agent ?? "unknown",
          current: l.state.current ?? 0,
          total: l.state.total ?? 0,
          phase: l.state.phase ?? "unknown",
        });
      }
    } catch (err) {
      log.warn("Failed to read loop state file", err);
    }
  }
  return [...loops.values()];
}
