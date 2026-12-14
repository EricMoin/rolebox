/** Internal state and record helpers for the Codex session adapter. */

import { codexRecord } from "../app-server/app-server.ts";
import type { CodexRecord, CodexRpc } from "../app-server/app-server.ts";

export const DEFAULT_MAX_TRACKED_THREADS = 500;
export const DEFAULT_MAX_CONNECTIONS = 16;
export const DEFAULT_CONNECTION_IDLE_MS = 60_000;

export const RESOURCE_TOOLS = new Set([
  "load_role_skill", "load_reference", "reference_search", "asset_search", "asset_inspect", "asset_validate",
]);
export const WORKER_TOOLS = new Set(["graph_submit_outcome", ...RESOURCE_TOOLS]);

export interface ManagedThread {
  rpc: CodexRpc;
  role: string;
  parentID?: string;
  thread: CodexRecord;
  turnId?: string;
  starting?: boolean;
  interruptRequested?: boolean;
  interrupts?: Map<string, Promise<void>>;
  connectionLost?: boolean;
  outcome?: "completed" | "failed" | "interrupted";
  failureReason?: string;
  abort: AbortController;
  waiters: Set<() => void>;
  /** True after an idle or lost connection was released; history falls back to the reader. */
  rpcClosed?: boolean;
}

export interface ExecutionConnection {
  readonly key: string;
  readonly rpc: CodexRpc;
  pendingOperations: number;
  idleTimer?: ReturnType<typeof setTimeout>;
  released?: boolean;
}

/** Lightweight terminal/connection state retained after close (bounded). */
export interface ClosedThreadState {
  outcome?: "completed" | "failed" | "interrupted";
  failureReason?: string;
  connectionLost?: boolean;
  turnId?: string;
}

export function positiveInteger(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

export function records(value: unknown): CodexRecord[] {
  return Array.isArray(value)
    ? value.map(entry => codexRecord(entry)).filter((entry): entry is CodexRecord => entry !== undefined)
    : [];
}

export function text(value: unknown): string { return typeof value === "string" ? value : ""; }
export function seconds(value: unknown): number { return typeof value === "number" ? value * 1000 : 0; }
