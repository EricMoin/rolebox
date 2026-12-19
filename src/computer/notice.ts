/**
 * Computer-use user awareness: notice configuration resolver and the
 * process-wide activity manager used by the computer tool family.
 *
 * Configuration precedence:
 *   1. Explicit `override` (API/test seam)
 *   2. `ROLEBOX_COMPUTER_NOTICE` environment variable
 *   3. `<workspace>/.rolebox/config.json` (`computerNotice`)
 *   4. `<rolebox-config-home>/config.yaml` (`computerNotice`)
 *   5. Default `"both"`
 *
 * Invalid values and malformed files return `{ ok: false, error }`. The activity
 * manager logs a warning and skips notices for that activity instead of failing
 * or delaying a computer-use tool result.
 */

import { roleboxConfigPath } from "../platform/paths.ts";
import {
  configErrorCode,
  createConfigDocumentCache,
  isConfigRecord,
  projectConfigPath,
  readCachedConfigFile,
  type ConfigFormat,
} from "../loader/config-file.ts";
import { createSubLogger } from "../logger.ts";
import type { CanonicalToolDef } from "../platform/types.ts";
import {
  CUA_NOTICE_END_BODY,
  CUA_NOTICE_START_BODY,
  CUA_NOTICE_TOAST_TITLE,
  createPlatformCuaNoticeDriver,
  type CuaNoticeDriver,
  type CuaNoticeHandle,
} from "./indicator.ts";

export const COMPUTER_NOTICE_CONFIG_KEY = "computerNotice";
export const COMPUTER_NOTICE_ENV_KEY = "ROLEBOX_COMPUTER_NOTICE";

export type ComputerNoticeMode = "both" | "toast" | "indicator" | "off";
export type ComputerNoticeSource = "override" | "env" | "project" | "global" | "default";

export type ComputerNoticeResolution =
  | { readonly ok: true; readonly mode: ComputerNoticeMode; readonly source: ComputerNoticeSource }
  | { readonly ok: false; readonly error: string };

export interface ComputerNoticeSources {
  readonly override?: ComputerNoticeMode | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly globalConfigPath?: string | undefined;
  readonly projectConfigPath?: string | undefined;
  readonly workspaceDir?: string | undefined;
}

type FileReadResult =
  | { readonly kind: "absent" }
  | { readonly kind: "value"; readonly mode: ComputerNoticeMode }
  | { readonly kind: "invalid"; readonly error: string };

const configCache = createConfigDocumentCache();
const logger = createSubLogger("computer-notice");

/** Clear the mtime-indexed config cache (primarily for tests). */
export function clearComputerNoticeCache(): void {
  configCache.clear();
}

export function parseComputerNoticeMode(value: unknown): ComputerNoticeMode | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.trim().toLowerCase();
  if (normalized === "both" || normalized === "toast" || normalized === "indicator" || normalized === "off") {
    return normalized;
  }
  return undefined;
}

function readConfigNotice(
  path: string,
  format: ConfigFormat,
  allowInaccessibleDefault: boolean,
): FileReadResult {
  const read = readCachedConfigFile(path, format, configCache, { allowInaccessibleDefault });

  if (read.kind === "absent") return { kind: "absent" };
  if (read.kind === "stat-error") {
    const code = configErrorCode(read.error);
    return {
      kind: "invalid",
      error: `could not read ${COMPUTER_NOTICE_CONFIG_KEY} from ${path}: ${code || "stat failed"}`,
    };
  }
  if (read.kind === "invalid") {
    const detail = read.error instanceof Error ? read.error.message : String(read.error);
    return {
      kind: "invalid",
      error: `could not parse ${path} while checking ${COMPUTER_NOTICE_CONFIG_KEY} (${detail}); skipping computer-use notices.`,
    };
  }

  const parsed = read.value;
  if (parsed === undefined || parsed === null) {
    return { kind: "absent" };
  }
  if (!isConfigRecord(parsed)) {
    return {
      kind: "invalid",
      error: `${path} is not a valid config object; skipping ${COMPUTER_NOTICE_CONFIG_KEY}.`,
    };
  }
  if (!Object.hasOwn(parsed, COMPUTER_NOTICE_CONFIG_KEY)) {
    return { kind: "absent" };
  }
  const raw = parsed[COMPUTER_NOTICE_CONFIG_KEY];
  const mode = parseComputerNoticeMode(raw);
  if (mode !== undefined) return { kind: "value", mode };
  return {
    kind: "invalid",
    error: `invalid ${COMPUTER_NOTICE_CONFIG_KEY} value ${JSON.stringify(raw)} in ${path}; expected "both", "toast", "indicator", or "off" (skipping computer-use notices).`,
  };
}

export function resolveComputerNotice(sources: ComputerNoticeSources = {}): ComputerNoticeResolution {
  if (sources.override !== undefined) {
    return { ok: true, mode: sources.override, source: "override" };
  }

  const env = sources.env ?? process.env;
  const rawEnv = env[COMPUTER_NOTICE_ENV_KEY];
  if (rawEnv !== undefined && rawEnv.trim().length > 0) {
    const parsedEnv = parseComputerNoticeMode(rawEnv);
    if (parsedEnv === undefined) {
      return {
        ok: false,
        error: `invalid ${COMPUTER_NOTICE_ENV_KEY}=${JSON.stringify(rawEnv)}; expected "both", "toast", "indicator", or "off" (skipping computer-use notices).`,
      };
    }
    return { ok: true, mode: parsedEnv, source: "env" };
  }

  const workspaceDir = sources.workspaceDir ?? process.cwd();
  const projectConfigFile = sources.projectConfigPath ?? projectConfigPath(workspaceDir);
  const project = readConfigNotice(projectConfigFile, "json", false);
  if (project.kind === "invalid") return { ok: false, error: project.error };
  if (project.kind === "value") return { ok: true, mode: project.mode, source: "project" };

  const globalConfigFile = sources.globalConfigPath ?? roleboxConfigPath();
  const global = readConfigNotice(
    globalConfigFile,
    "yaml",
    sources.globalConfigPath === undefined,
  );
  if (global.kind === "invalid") return { ok: false, error: global.error };
  if (global.kind === "value") return { ok: true, mode: global.mode, source: "global" };

  return { ok: true, mode: "both", source: "default" };
}

export const DEFAULT_CUA_NOTICE_IDLE_GRACE_MS = 5000;

export type CuaActivityFinish = () => void;

export interface CuaActivityTracker {
  beginActivity(worktree?: string): CuaActivityFinish;
}

export interface NoticeLogger {
  warn(message: unknown, ...args: unknown[]): void;
  debug?(message: unknown, ...args: unknown[]): void;
}

export interface ComputerNoticeManagerOptions {
  readonly driver?: CuaNoticeDriver;
  readonly idleGraceMs?: number;
  readonly resolveNotice?: (worktree: string | undefined) => ComputerNoticeResolution;
  readonly logger?: NoticeLogger;
}

interface IndicatorSlot {
  stopped: boolean;
  handle?: CuaNoticeHandle;
}

function isPromiseLike<T>(value: T | PromiseLike<T>): value is PromiseLike<T> {
  return (typeof value === "object" || typeof value === "function") && value !== null
    && "then" in value && typeof (value as { then?: unknown }).then === "function";
}

export class ComputerNoticeManager implements CuaActivityTracker {
  private noticeDriver: CuaNoticeDriver | undefined;
  private readonly driverFactory: () => CuaNoticeDriver;
  private readonly idleGraceMs: number;
  private readonly resolveNotice: (worktree: string | undefined) => ComputerNoticeResolution;
  private readonly logger: NoticeLogger;
  private activeCount = 0;
  private phase: "idle" | "active" | "grace" = "idle";
  private mode: ComputerNoticeMode = "off";
  private idleTimer: ReturnType<typeof setTimeout> | undefined;
  private indicator: IndicatorSlot | undefined;
  private disposed = false;

  constructor(options: ComputerNoticeManagerOptions = {}) {
    this.noticeDriver = options.driver;
    this.driverFactory = () => createPlatformCuaNoticeDriver();
    const grace = options.idleGraceMs;
    this.idleGraceMs = typeof grace === "number" && Number.isFinite(grace) && grace >= 0
      ? grace
      : DEFAULT_CUA_NOTICE_IDLE_GRACE_MS;
    this.resolveNotice = options.resolveNotice
      ?? ((worktree) => resolveComputerNotice({ workspaceDir: worktree }));
    this.logger = options.logger ?? logger;
  }

  private warn(message: string, error?: unknown): void {
    try {
      if (error === undefined) this.logger.warn(message);
      else this.logger.warn(message, error);
    } catch {
      // Diagnostics must never affect computer-use tool execution.
    }
  }

  private driver(): CuaNoticeDriver | undefined {
    if (this.noticeDriver !== undefined) return this.noticeDriver;
    try {
      this.noticeDriver = this.driverFactory();
      return this.noticeDriver;
    } catch (error) {
      this.warn("could not create computer-use notice driver", error);
      return undefined;
    }
  }

  beginActivity(worktree?: string): CuaActivityFinish {
    if (this.disposed) return () => {};
    let finished = false;
    const finish: CuaActivityFinish = () => {
      if (finished) return;
      finished = true;
      try {
        this.finishActivity();
      } catch (error) {
        this.warn("computer-use notice lifecycle failed", error);
      }
    };
    try {
      if (this.phase === "grace") {
        this.clearIdleTimer();
        this.phase = "active";
        this.activeCount += 1;
        return finish;
      }
      if (this.phase === "active") {
        this.activeCount += 1;
        return finish;
      }
      this.activeCount = 1;
      this.phase = "active";
      this.mode = "off";
      let resolution: ComputerNoticeResolution;
      try {
        resolution = this.resolveNotice(worktree);
      } catch (error) {
        resolution = { ok: false, error: error instanceof Error ? error.message : String(error) };
      }
      if (!resolution.ok) {
        this.warn("computer-use notices are disabled for this activity because the configuration is invalid", resolution.error);
        return finish;
      }
      this.mode = resolution.mode;
      if (resolution.mode === "off") return finish;
      const driver = this.driver();
      if (driver === undefined) return finish;
      if (resolution.mode === "both" || resolution.mode === "toast") {
        this.showToast(driver, CUA_NOTICE_TOAST_TITLE, CUA_NOTICE_START_BODY);
      }
      if (resolution.mode === "both" || resolution.mode === "indicator") {
        this.startIndicator(driver);
      }
    } catch (error) {
      this.warn("could not start computer-use notice activity", error);
    }
    return finish;
  }

  private finishActivity(): void {
    if (this.disposed) return;
    if (this.phase !== "active" && this.phase !== "grace") return;
    if (this.activeCount <= 0) return;
    this.activeCount -= 1;
    if (this.activeCount > 0) return;
    this.phase = "grace";
    this.armIdleTimer();
  }

  private armIdleTimer(): void {
    this.clearIdleTimer();
    const timer = setTimeout(() => {
      this.idleTimer = undefined;
      if (this.disposed) return;
      if (this.phase !== "grace" || this.activeCount !== 0) return;
      try {
        this.endIdle();
      } catch (error) {
        this.warn("computer-use notice idle cleanup failed", error);
      }
    }, this.idleGraceMs);
    timer.unref?.();
    this.idleTimer = timer;
  }

  private clearIdleTimer(): void {
    if (this.idleTimer === undefined) return;
    clearTimeout(this.idleTimer);
    this.idleTimer = undefined;
  }

  private endIdle(): void {
    const mode = this.mode;
    this.phase = "idle";
    this.activeCount = 0;
    this.mode = "off";
    const slot = this.indicator;
    this.indicator = undefined;
    if (slot !== undefined) this.stopIndicatorSlot(slot);
    if (mode === "both" || mode === "toast") {
      const driver = this.driver();
      if (driver !== undefined) this.showToast(driver, CUA_NOTICE_TOAST_TITLE, CUA_NOTICE_END_BODY);
    }
  }

  private startIndicator(driver: CuaNoticeDriver): void {
    const slot: IndicatorSlot = { stopped: false };
    this.indicator = slot;
    let result: CuaNoticeHandle | Promise<CuaNoticeHandle>;
    try {
      result = driver.showIndicator();
    } catch (error) {
      this.warn("computer-use indicator could not start", error);
      if (this.indicator === slot) this.indicator = undefined;
      return;
    }
    if (isPromiseLike(result)) {
      Promise.resolve(result).then(
        (handle) => {
          if (this.disposed || slot.stopped || this.indicator !== slot) {
            this.stopHandle(handle);
            return;
          }
          slot.handle = handle;
        },
        (error) => {
          this.warn("computer-use indicator could not start", error);
          if (this.indicator === slot) this.indicator = undefined;
        },
      );
      return;
    }
    if (this.disposed || slot.stopped) {
      this.stopHandle(result);
      return;
    }
    slot.handle = result;
  }

  private stopIndicatorSlot(slot: IndicatorSlot): void {
    slot.stopped = true;
    const handle = slot.handle;
    slot.handle = undefined;
    if (handle !== undefined) this.stopHandle(handle);
    if (this.indicator === slot) this.indicator = undefined;
  }

  private stopHandle(handle: CuaNoticeHandle): void {
    try {
      const result = handle.stop();
      if (isPromiseLike(result)) {
        Promise.resolve(result).catch((error) => {
          this.warn("computer-use indicator could not stop", error);
        });
      }
    } catch (error) {
      this.warn("computer-use indicator could not stop", error);
    }
  }

  private showToast(driver: CuaNoticeDriver, title: string, body: string): void {
    try {
      const result = driver.toast(title, body);
      if (isPromiseLike(result)) {
        Promise.resolve(result).catch((error) => {
          this.warn("computer-use toast failed", error);
        });
      }
    } catch (error) {
      this.warn("computer-use toast failed", error);
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.clearIdleTimer();
    this.phase = "idle";
    this.activeCount = 0;
    this.mode = "off";
    const slot = this.indicator;
    this.indicator = undefined;
    if (slot !== undefined) this.stopIndicatorSlot(slot);
  }
}

export const computerNoticeManager = new ComputerNoticeManager();

export const CUA_NOTICE_ACTIVE_TOOLS: ReadonlySet<string> = new Set([
  "computer_screenshot",
  "computer_windows",
  "computer_click",
  "computer_move",
  "computer_type",
  "computer_key",
  "computer_scroll",
  "computer_drag",
  "computer_focus",
  "computer_record",
]);

export function computerNoticeApplies(toolName: string, args: unknown): boolean {
  if (!CUA_NOTICE_ACTIVE_TOOLS.has(toolName)) return false;
  if (typeof args === "object" && args !== null) {
    const record = args as Record<string, unknown>;
    if (record.dry_run === true) return false;
    if (toolName === "computer_record" && record.action === "status") return false;
  }
  return true;
}

/** Wrap the computer tool map so non-dry-run active calls track notice activity. */
export function withComputerNotice(
  tracker: CuaActivityTracker,
  tools: Record<string, CanonicalToolDef>,
): Record<string, CanonicalToolDef> {
  return Object.fromEntries(Object.entries(tools).map(([name, tool]) => {
    if (!CUA_NOTICE_ACTIVE_TOOLS.has(name)) return [name, tool];
    return [name, {
      ...tool,
      async execute(args, context) {
        if (!computerNoticeApplies(name, args)) return await tool.execute(args, context);
        let finish: CuaActivityFinish | undefined;
        try {
          finish = tracker.beginActivity(context.worktree);
        } catch (error) {
          logger.warn("computer-use notice activity could not start", error);
        }
        try {
          return await tool.execute(args, context);
        } finally {
          try {
            finish?.();
          } catch (error) {
            logger.warn("computer-use notice activity could not finish", error);
          }
        }
      },
    } satisfies CanonicalToolDef];
  }));
}
