/**
 * `computer_virtual` — isolated off-screen virtual display session management.
 */

import { z } from "zod";
import { resolve } from "node:path";
import { getSystem } from "../platform/system/index.ts";
import { DEFAULT_COMPUTER_TIMEOUT_MS, helperAvailable } from "./exec.ts";
import { DRY_RUN_ARG, TIMEOUT_ARG } from "./tool-args.ts";
import { defineComputerTool, metadataFor, type ToolOptions } from "./tool-runtime.ts";
import {
  ComputerVirtualSessionManager,
  computerVirtualSessions,
  DEFAULT_VIRTUAL_IDLE_TIMEOUT_MS,
  MAX_VIRTUAL_SESSIONS,
  type StartVirtualSessionOptions,
} from "./virtual/manager.ts";

const VIRTUAL_ALLOWED_ARGS: Readonly<Record<string, ReadonlySet<string>>> = {
  list: new Set(["action", "dry_run", "timeout_ms"]),
  status: new Set(["action", "session_id", "dry_run", "timeout_ms"]),
  stop: new Set(["action", "session_id", "dry_run", "timeout_ms"]),
  launch: new Set(["action", "session_id", "command", "args", "cwd", "dry_run", "timeout_ms"]),
  "start:xvfb": new Set(["action", "kind", "name", "width", "height", "depth", "wm", "idle_timeout_ms", "dry_run", "timeout_ms"]),
  "start:vnc": new Set(["action", "kind", "name", "host", "port", "password_env", "allow_remote", "idle_timeout_ms", "dry_run", "timeout_ms"]),
};

function findDisallowedVirtualArgs(values: object, allowed: ReadonlySet<string>): string[] {
  return Object.entries(values)
    .filter(([key, value]) => value !== undefined && !allowed.has(key))
    .map(([key]) => key);
}

/** `computer_virtual` — manage isolated off-screen virtual display sessions (Xvfb / VNC). */
export function createComputerVirtualTool(options: ToolOptions = {}) {
  const virtualSessions = options.virtualSessions ?? computerVirtualSessions;
  return defineComputerTool("virtual", {
    useHostQueue: false,
    description:
      "Manage isolated off-screen virtual display sessions so computer_* tools operate completely off-screen without touching the host mouse, keyboard, or foreground windows. " +
      'Use action="start" with kind="xvfb" (Linux managed Xvfb display) or kind="vnc" (cross-platform RFB/VNC client; pass password_env for auth — plaintext passwords are not accepted in tool args), ' +
      'then pass the returned session_id to computer_screenshot, computer_click, computer_move, computer_drag, computer_scroll, computer_type, computer_key, computer_displays, or computer_record. ' +
      'Use action="launch" to start apps inside an Xvfb display, action="list"/"status" to inspect sessions, and action="stop" when done.',
    args: {
      action: z.enum(["start", "list", "status", "launch", "stop"]).describe("Manage off-screen virtual desktop sessions: start, list, status, launch (Xvfb apps), or stop"),
      kind: z.enum(["xvfb", "vnc"]).optional().describe('Backend for action="start": "xvfb" (Linux) or "vnc" (macOS, Windows, Linux)'),
      session_id: z.string().min(1).optional().describe("Virtual session ID for status, launch, or stop"),
      name: z.string().min(1).max(120).optional().describe('Optional human-readable label for action="start"'),
      width: z.number().int().min(320).max(7680).optional().describe('Virtual screen width in pixels for kind="xvfb" (default 1280)'),
      height: z.number().int().min(240).max(4320).optional().describe('Virtual screen height in pixels for kind="xvfb" (default 800)'),
      depth: z.union([z.literal(16), z.literal(24)]).optional().describe('Color depth in bits for kind="xvfb" (default 24)'),
      wm: z.boolean().optional().describe('Start an available lightweight window manager inside kind="xvfb" (default true)'),
      host: z.string().min(1).optional().describe('VNC host for kind="vnc" (default "127.0.0.1")'),
      port: z.number().int().min(1).max(65535).optional().describe('VNC TCP port for kind="vnc" (default 5900)'),
      password_env: z.string().min(1).optional().describe('Environment variable name holding the VNC password for kind="vnc" (plaintext passwords are not accepted in tool arguments)'),
      allow_remote: z.boolean().optional().describe('Allow connecting to non-loopback VNC hosts for kind="vnc" (default false — loopback only)'),
      idle_timeout_ms: z.number().int().min(30_000).max(7_200_000).optional().describe('Idle auto-cleanup timeout in ms for action="start" (default 1800000 = 30m)'),
      command: z.string().min(1).optional().describe('Executable to launch inside an Xvfb session for action="launch"'),
      args: z.array(z.string()).optional().describe('Arguments for action="launch"'),
      cwd: z.string().min(1).optional().describe('Working directory for action="launch" (defaults to worktree)'),
      dry_run: DRY_RUN_ARG,
      timeout_ms: TIMEOUT_ARG,
    },
    async execute(values, context) {
      const platform = getSystem().id;
      const owner = { sessionID: context.sessionID, worktree: context.worktree };
      const timeoutMs = values.timeout_ms ?? DEFAULT_COMPUTER_TIMEOUT_MS;
      const effectiveKind = values.action === "start" ? (values.kind ?? (platform === "linux" ? "xvfb" : "vnc")) : undefined;
      const schemaKey = values.action === "start" ? `start:${effectiveKind}` : values.action;
      const disallowed = findDisallowedVirtualArgs(values, VIRTUAL_ALLOWED_ARGS[schemaKey]!);
      if (disallowed.length > 0) {
        return {
          title: "virtual refused",
          output: `Error: unsupported argument(s) for computer_virtual action="${values.action}"${effectiveKind ? ` kind="${effectiveKind}"` : ""}: ${disallowed.join(", ")}.`,
          metadata: { ...metadataFor("virtual", "virtual"), error: true },
        };
      }

      switch (values.action) {
        case "list": {
          if (values.dry_run === true) {
            return {
              title: "virtual (dry run)",
              output: JSON.stringify({ action: "list" }),
              metadata: { ...metadataFor("virtual", "virtual"), dry_run: true },
            };
          }
          const sessions = virtualSessions.list(owner);
          return {
            title: "virtual sessions",
            output: JSON.stringify({ sessions, count: sessions.length }),
            metadata: { ...metadataFor("virtual", "virtual"), virtual_action: "list", sessions, count: sessions.length },
          };
        }
        case "status": {
          if (values.session_id === undefined) {
            return {
              title: "virtual refused",
              output: 'Error: computer_virtual action="status" requires session_id (or use action="list").',
              metadata: { ...metadataFor("virtual", "virtual"), error: true },
            };
          }
          const session = virtualSessions.get(values.session_id, owner);
          if (values.dry_run === true) {
            return {
              title: "virtual (dry run)",
              output: JSON.stringify({ action: "status", session_id: session.id, kind: session.kind }),
              metadata: { ...metadataFor("virtual", session.kind), session_id: session.id, dry_run: true },
            };
          }
          const summary = session.summary();
          return {
            title: "virtual status",
            output: JSON.stringify(summary),
            metadata: { ...metadataFor("virtual", summary.kind), virtual_action: "status", ...summary },
          };
        }
        case "stop": {
          if (values.session_id === undefined) {
            return {
              title: "virtual refused",
              output: 'Error: computer_virtual action="stop" requires session_id.',
              metadata: { ...metadataFor("virtual", "virtual"), error: true },
            };
          }
          const session = virtualSessions.get(values.session_id, owner);
          if (values.dry_run === true) {
            return {
              title: "virtual (dry run)",
              output: JSON.stringify({ action: "stop", session_id: session.id, kind: session.kind }),
              metadata: { ...metadataFor("virtual", session.kind), session_id: session.id, dry_run: true },
            };
          }
          const summary = virtualSessions.stop(session.id, owner);
          return {
            title: "virtual stopped",
            output: JSON.stringify(summary),
            metadata: { ...metadataFor("virtual", summary.kind), virtual_action: "stop", ...summary },
          };
        }
        case "launch": {
          if (values.session_id === undefined || values.command === undefined) {
            return {
              title: "virtual refused",
              output: 'Error: computer_virtual action="launch" requires session_id and command.',
              metadata: { ...metadataFor("virtual", "virtual"), error: true },
            };
          }
          const session = virtualSessions.get(values.session_id, owner);
          if (session.backend.launch === undefined) {
            return {
              title: "virtual refused",
              output: `Error: action="launch" is not supported for kind="${session.kind}" sessions; launch apps inside the remote desktop or container instead.`,
              metadata: { ...metadataFor("virtual", session.kind), session_id: session.id, error: true },
            };
          }
          const cwd = values.cwd === undefined ? context.worktree : resolve(context.worktree, values.cwd);
          return await session.backend.launch(session.id, {
            command: values.command,
            args: values.args ?? [],
            cwd,
            dryRun: values.dry_run,
          });
        }
        case "start": {
          const kind = effectiveKind!;
          if (kind === "xvfb" && platform !== "linux") {
            return {
              title: "virtual refused",
              output: `Error: kind="xvfb" requires Linux; on ${platform}, use kind="vnc" to connect to an off-screen VNC/RFB desktop (such as a Docker desktop container, macOS secondary user Screen Sharing, or VM).`,
              metadata: { ...metadataFor("virtual", "xvfb"), error: true },
            };
          }
          const startOpts: StartVirtualSessionOptions = kind === "xvfb"
            ? {
                kind: "xvfb",
                name: values.name,
                width: values.width,
                height: values.height,
                depth: values.depth,
                wm: values.wm,
                idleTimeoutMs: values.idle_timeout_ms ?? DEFAULT_VIRTUAL_IDLE_TIMEOUT_MS,
                timeoutMs,
                signal: context.abort,
              }
            : {
                kind: "vnc",
                name: values.name,
                host: values.host,
                port: values.port,
                passwordEnv: values.password_env,
                allowRemote: values.allow_remote,
                idleTimeoutMs: values.idle_timeout_ms ?? DEFAULT_VIRTUAL_IDLE_TIMEOUT_MS,
                timeoutMs,
                signal: context.abort,
              };
          if (values.dry_run === true) {
            return {
              title: "virtual (dry run)",
              output: JSON.stringify({ action: "start", ...virtualSessions.describeStartPlan(startOpts) }),
              metadata: { ...metadataFor("virtual", kind), dry_run: true },
            };
          }
          const summary = await virtualSessions.start(owner, startOpts);
          return {
            title: "virtual started",
            output: JSON.stringify(summary),
            metadata: { ...metadataFor("virtual", summary.kind), virtual_action: "start", ...summary },
          };
        }
      }
    },
  }, virtualSessions);
}

