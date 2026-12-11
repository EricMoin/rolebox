/**
 * Sessions, pages and refs: the stateful middle of the `browse_*` family.
 *
 * One {@link BrowseSessionManager} lives for the process and owns a record per
 * opaque session key (`main` page by default, at most eight named pages, one
 * active page). Browsers launch lazily on the first operation, every operation
 * for a session runs through a single serialized queue, and an idle session is
 * closed after ten minutes by an unref'd timer so a forgotten browser cannot keep
 * the process alive or hold memory forever.
 *
 * Ref lifetime is the contract this layer enforces:
 *
 * - a snapshot replaces the page's ref map with exactly the refs it printed;
 * - any navigation (goto/back/forward/reload) drops the map, because the DOM the
 *   refs named is gone;
 * - a ref that is not in the map is `stale_ref` before any Playwright call is
 *   made, and a ref whose element disappeared after the snapshot is translated
 *   from `element_not_found` into `stale_ref` — both tell the model to call
 *   `browse_snapshot` again.
 *
 * Each page record also holds the page's three capped event buffers
 * (console/pageerror/dialog, network, downloads) together with the reader cursor.
 * The manager creates the buffers and hands them to the page driver, whose event
 * listeners are their only writers, so a read-since-cursor returns exactly what
 * that page recorded.
 *
 * Attach mode (`cdp_url`) is owned by the driver: this manager only calls
 * `driver.close()`, and the driver leaves an externally owned browser running
 * while closing the pages it created.
 */

import { join } from "node:path";
import {
  browseError,
  createBrowsePageBuffers,
  isBrowseError,
  type ActionOptions,
  type BrowseError,
  type ActionResult,
  type BrowseBufferKind,
  type BrowseBufferRead,
  type BrowseDriver,
  type BrowseDriverFactory,
  type BrowseEngine,
  type BrowseLaunchOptions,
  type BrowsePageBuffers,
  type BrowsePageDriver,
  type BrowseSnapshot,
  type BrowseViewport,
  type ConsoleEntry,
  type CookieInput,
  type CookieRecord,
  type DialogState,
  type DownloadEntry,
  type DragOptions,
  type EvaluateOptions,
  type HoverOptions,
  type NavigateOptions,
  type NavigationResult,
  type NetworkEntry,
  type ReadFormat,
  type ReadOptions,
  type ReadResult,
  type ScreenshotOptions,
  type ScreenshotResult,
  type ScrollOptions,
  type ScrollResult,
  type SnapshotOptions,
  type SnapshotRef,
  type TabInfo,
  type TargetPlan,
  type WaitOptions,
} from "./types.ts";
import { playwrightDriverFactory } from "./playwright-driver.ts";
import { formatSnapshotRef, parseSnapshotRefs } from "./snapshot.ts";
import { BrowseSessionPage, asBrowseError, type PageRecord, type SessionRecord } from "./session-page.ts";
export { BrowseSessionPage } from "./session-page.ts";
export type { PageRecord, SessionRecord } from "./session-page.ts";

/** The page a session creates for itself when a caller names none. */
export const DEFAULT_PAGE_NAME = "main";

/** How many named pages one session may hold. */
export const DEFAULT_MAX_PAGES = 8;

/** How long a session may sit unused before its browser is closed. */
export const DEFAULT_IDLE_TTL_MS = 10 * 60 * 1000;

/** Where downloads land, relative to the worktree. */
export const BROWSE_DOWNLOAD_SUBDIRECTORY = join(".rolebox", "browse", "downloads");

/** Construction-time defaults for every session this manager creates. */
export interface BrowseSessionManagerOptions {
  /** Worktree root; downloads are written below `.rolebox/browse/downloads`. */
  worktree: string;
  driverFactory?: BrowseDriverFactory;
  /** Injectable clock, so idle expiry is testable without sleeping. */
  now?: () => number;
  idleTtlMs?: number;
  maxPages?: number;
  engine?: BrowseEngine;
  headless?: boolean;
  viewport?: BrowseViewport;
  cdpUrl?: string;
  allowRemote?: boolean;
  downloadsDirectory?: string;
  timeoutMs?: number;
}

/** Per-call session settings; launch settings only apply before the browser starts. */
export interface BrowseSessionSettings {
  signal?: AbortSignal;
  /** Named page to bind this operation to (default: the session's active page). */
  page?: string;
  engine?: BrowseEngine;
  headless?: boolean;
  viewport?: BrowseViewport;
  cdpUrl?: string;
  allowRemote?: boolean;
  downloadsDirectory?: string;
  timeoutMs?: number;
}

/** What a session currently looks like. */
export interface BrowseSessionInfo {
  session: string;
  active: string | null;
  pages: TabInfo[];
  engine: BrowseEngine | null;
  /** True when the browser was attached over CDP rather than launched. */
  attached: boolean;
}

/**
 * One manager per process; sessions are created on first use and closed when idle,
 * when their host turn ends, or on {@link BrowseSessionManager.dispose}.
 */
export class BrowseSessionManager {
  private readonly worktree: string;
  private readonly factory: BrowseDriverFactory;
  private readonly now: () => number;
  private readonly idleTtlMs: number;
  private readonly maxPages: number;
  private readonly base: BrowseLaunchOptions;
  private readonly sessions = new Map<string, SessionRecord>();
  private disposed = false;

  constructor(options: BrowseSessionManagerOptions) {
    this.worktree = options.worktree;
    this.factory = options.driverFactory ?? playwrightDriverFactory;
    this.now = options.now ?? Date.now;
    this.idleTtlMs = options.idleTtlMs ?? DEFAULT_IDLE_TTL_MS;
    this.maxPages = options.maxPages ?? DEFAULT_MAX_PAGES;
    this.base = {
      engine: options.engine ?? "chromium",
      headless: options.headless ?? true,
      viewport: options.viewport,
      cdpUrl: options.cdpUrl,
      allowRemote: options.allowRemote,
      downloadsDirectory: options.downloadsDirectory ?? join(this.worktree, BROWSE_DOWNLOAD_SUBDIRECTORY),
      timeoutMs: options.timeoutMs,
    };
  }

  /** Whether the driver can start at all, answered without launching. */
  status(): ReturnType<BrowseDriverFactory["status"]> {
    return this.factory.status();
  }

  /** Sampling must never reopen a page or launch a browser after its target closes. */
  async recordingFrame(sessionKey: string, pageName: string, signal: AbortSignal): Promise<ScreenshotResult> {
    this.assertNotDisposed();
    this.assertNotCancelled(signal);
    const record = this.sessions.get(sessionKey.trim());
    if (record === undefined) throw browseError("no_such_page", "the recording session is closed", "Open the page with browse_open before recording.");
    const operation = this.enqueue(record, async () => {
      this.assertOpen(record);
      const page = record.pages.get(pageName);
      if (page === undefined || page.driver.isClosed()) {
        throw browseError("no_such_page", "the recording page is closed", "Open the page with browse_open before recording.");
      }
      return new BrowseSessionPage(record, page, signal).screenshot({ format: "png", timeoutMs: 10_000 });
    }, signal);
    const cancelled = Promise.withResolvers<never>();
    const onAbort = () => cancelled.reject(browseError("cancelled", "recording capture was cancelled", "Start another recording if needed."));
    signal.addEventListener("abort", onAbort, { once: true });
    try { return await Promise.race([operation, cancelled.promise]); }
    finally { signal.removeEventListener("abort", onAbort); }
  }

  /** How many live sessions this manager holds (a test seam). */
  get sessionCount(): number {
    return this.sessions.size;
  }

  /**
   * Run one operation against a session's active page (or `settings.page`).
   *
   * Operations for the same session are serialized. The browser and default page
   * are created on the first call. Do not call another manager method from inside
   * `operation`: it would queue behind the operation it is running in.
   */
  async run<T>(
    sessionKey: string,
    operation: (page: BrowseSessionPage) => Promise<T>,
    settings?: BrowseSessionSettings,
  ): Promise<T> {
    this.assertNotDisposed();
    const record = this.recordFor(sessionKey, settings);
    return this.enqueue(record, async () => {
      this.assertOpen(record);
      this.applySettings(record, settings);
      this.touch(record);
      try {
        const page = await this.ensurePage(record, settings?.page, settings?.signal);
        this.assertNotCancelled(settings?.signal);
        try {
          return await operation(new BrowseSessionPage(record, page, settings?.signal));
        } finally {
          if (page.driver.isClosed()) this.forgetPage(record, page);
        }
      } finally {
        this.touch(record);
      }
    }, settings?.signal);
  }

  /** Launch the browser and ensure the active page exists. */
  async ensure(sessionKey: string, settings?: BrowseSessionSettings): Promise<BrowseSessionInfo> {
    this.assertNotDisposed();
    const record = this.recordFor(sessionKey, settings);
    return this.enqueue(record, async () => {
      this.assertOpen(record);
      this.applySettings(record, settings);
      this.touch(record);
      try {
        await this.ensurePage(record, settings?.page, settings?.signal);
        return this.buildInfo(record);
      } finally {
        this.touch(record);
      }
    }, settings?.signal);
  }

  /** The session's tabs, without launching a browser that is not running. */
  async pages(sessionKey: string, settings?: BrowseSessionSettings): Promise<TabInfo[]> {
    this.assertNotDisposed();
    const record = this.recordFor(sessionKey, settings);
    return this.enqueue(record, async () => {
      this.assertOpen(record);
      this.applySettings(record, settings);
      this.touch(record);
      return this.tabInfos(record);
    }, settings?.signal);
  }

  /** Open a named page and make it active. */
  async newPage(sessionKey: string, name: string, settings?: BrowseSessionSettings): Promise<BrowseSessionInfo> {
    this.assertNotDisposed();
    const record = this.recordFor(sessionKey, settings);
    return this.enqueue(record, async () => {
      this.assertOpen(record);
      this.applySettings(record, settings);
      this.touch(record);
      try {
        await this.ensureDriver(record);
        this.assertNotCancelled(settings?.signal);
        const pageName = normalizePageName(name);
        if (record.pages.has(pageName)) {
          throw browseError(
            "protocol_error",
            `page "${pageName}" already exists in this session`,
            "Choose another name, or select the existing page with browse_tabs action=select.",
          );
        }
        await this.createPage(record, pageName);
        record.active = pageName;
        return this.buildInfo(record);
      } finally {
        this.touch(record);
      }
    }, settings?.signal);
  }

  /** Make an existing page active. */
  async selectPage(sessionKey: string, name: string, settings?: BrowseSessionSettings): Promise<BrowseSessionInfo> {
    this.assertNotDisposed();
    const record = this.recordFor(sessionKey, settings);
    return this.enqueue(record, async () => {
      this.assertOpen(record);
      this.applySettings(record, settings);
      this.touch(record);
      const pageName = normalizePageName(name);
      if (!record.pages.has(pageName)) {
        throw browseError(
          "no_such_page",
          `page "${pageName}" does not exist in this session`,
          `Open it with browse_tabs action=new name="${pageName}", or select one of: ${this.pageNames(record)}.`,
        );
      }
      record.active = pageName;
      return this.buildInfo(record);
    }, settings?.signal);
  }

  /** Close a page (the active one by default) and pick a new active page. */
  async closePage(sessionKey: string, name?: string, settings?: BrowseSessionSettings): Promise<BrowseSessionInfo> {
    this.assertNotDisposed();
    const record = this.recordFor(sessionKey, settings);
    return this.enqueue(record, async () => {
      this.assertOpen(record);
      this.applySettings(record, settings);
      this.touch(record);
      // Closing "the active page" in an empty session is a no-op; closing a
      // *named* page that does not exist is an error even when none are open.
      if (record.pages.size === 0 && name === undefined) return this.buildInfo(record);
      const pageName = name === undefined ? record.active ?? DEFAULT_PAGE_NAME : normalizePageName(name);
      const page = record.pages.get(pageName);
      if (page === undefined) {
        throw browseError(
          "no_such_page",
          `page "${pageName}" does not exist in this session`,
          `Use one of: ${this.pageNames(record)}.`,
        );
      }
      this.forgetPage(record, page);
      await this.closePageDriver(page);
      return this.buildInfo(record);
    }, settings?.signal);
  }

  /** The session's current info, without launching anything. */
  async info(sessionKey: string, signal?: AbortSignal): Promise<BrowseSessionInfo> {
    this.assertNotCancelled(signal);
    const record = this.sessions.get(sessionKey.trim());
    if (record === undefined) {
      return { session: sessionKey, active: null, pages: [], engine: null, attached: false };
    }
    this.assertNotDisposed();
    return this.enqueue(record, async () => {
      this.touch(record);
      return this.buildInfo(record);
    }, signal);
  }

  /** Close one session and its browser. Unknown keys are a no-op. */
  async close(sessionKey: string, signal?: AbortSignal): Promise<void> {
    this.assertNotCancelled(signal);
    const record = this.sessions.get(sessionKey.trim());
    if (record === undefined) return;
    await this.enqueue(record, async () => {
      if (this.sessions.get(record.key) === record) this.sessions.delete(record.key);
      await this.closeRecord(record);
    }, signal);
  }

  /** Close every session; the manager cannot be used afterwards. */
  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    const records = [...this.sessions.values()];
    this.sessions.clear();
    for (const record of records) {
      await this.enqueue(record, async () => {
        await this.closeRecord(record);
      });
    }
  }

  /**
   * Close every session whose idle TTL has expired and return their keys.
   *
   * The idle timer calls this, and tests call it with an injected clock. The
   * expiry decision and the close happen inside the session's queue, so a
   * session that starts working concurrently is not torn down underneath its
   * operation.
   */
  async sweepIdle(): Promise<string[]> {
    const now = this.now();
    const closed: string[] = [];
    for (const record of [...this.sessions.values()]) {
      if (now - record.lastUsed < this.idleTtlMs) continue;
      const expired = await this.enqueue(record, async () => {
        if (this.now() - record.lastUsed < this.idleTtlMs) return false;
        await this.closeRecord(record);
        return true;
      });
      if (!expired) continue;
      if (this.sessions.get(record.key) === record) this.sessions.delete(record.key);
      closed.push(record.key);
    }
    return closed;
  }

  // ── Internals ──

  private assertNotDisposed(): void {
    if (this.disposed) {
      throw browseError(
        "protocol_error",
        "the browse session manager was disposed",
        "Create a new manager for this process before using browse again.",
      );
    }
  }

  private assertOpen(record: SessionRecord): void {
    if (record.closed) {
      throw browseError(
        "no_such_page",
        "the session was closed or expired",
        "Run the operation again to start a new session.",
      );
    }
  }

  private recordFor(sessionKey: string, settings?: BrowseSessionSettings): SessionRecord {
    this.assertNotCancelled(settings?.signal);
    const key = sessionKey.trim();
    if (key === "") {
      throw browseError(
        "protocol_error",
        "the session key is empty",
        "Pass the host session id as the session key.",
      );
    }
    let record = this.sessions.get(key);
    if (record === undefined || record.closed) {
      record = {
        key,
        settings: { ...this.base },
        driver: null,
        pages: new Map(),
        active: null,
        tail: Promise.resolve(),
        lastUsed: this.now(),
        timer: null,
        closed: false,
      };
      this.sessions.set(key, record);
    }
    return record;
  }

  private applySettings(record: SessionRecord, settings?: BrowseSessionSettings): void {
    if (settings === undefined || record.driver !== null) return;
    if (settings.engine !== undefined) record.settings.engine = settings.engine;
    if (settings.headless !== undefined) record.settings.headless = settings.headless;
    if (settings.viewport !== undefined) record.settings.viewport = settings.viewport;
    if (settings.cdpUrl !== undefined) record.settings.cdpUrl = settings.cdpUrl;
    if (settings.allowRemote !== undefined) record.settings.allowRemote = settings.allowRemote;
    if (settings.downloadsDirectory !== undefined) record.settings.downloadsDirectory = settings.downloadsDirectory;
    if (settings.timeoutMs !== undefined) record.settings.timeoutMs = settings.timeoutMs;
  }

  private assertNotCancelled(signal?: AbortSignal): void {
    if (signal?.aborted) {
      throw browseError("cancelled", "the browse call was cancelled before it ran", "Retry once the host turn is active again.");
    }
  }

  private enqueue<T>(record: SessionRecord, task: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const run = record.tail.then(() => {
      this.assertNotCancelled(signal);
      return task();
    });
    record.tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private touch(record: SessionRecord): void {
    record.lastUsed = this.now();
    this.scheduleIdle(record);
  }

  private scheduleIdle(record: SessionRecord): void {
    if (this.idleTtlMs <= 0 || record.closed) return;
    if (record.timer !== null) clearTimeout(record.timer);
    const timer = setTimeout(() => {
      record.timer = null;
      void this.sweepIdle().finally(() => {
        if (!record.closed && record.timer === null) this.scheduleIdle(record);
      }).catch(() => undefined);
    }, this.idleTtlMs);
    timer.unref?.();
    record.timer = timer;
  }

  private async ensureDriver(record: SessionRecord): Promise<BrowseDriver> {
    if (record.driver !== null) return record.driver;
    const status = this.factory.status();
    if (!status.available) {
      throw browseError(
        "driver_unavailable",
        status.reason ?? "the browser driver is unavailable",
        status.guidance,
      );
    }
    try {
      record.driver = await this.factory.launch(record.settings);
    } catch (error) {
      if (isBrowseError(error)) throw error;
      const message = error instanceof Error ? error.message : String(error);
      throw browseError(
        "browser_launch_failed",
        `the browser could not start (${message})`,
        "Check that this process may launch a browser and that the Playwright browser binaries are installed.",
        error,
      );
    }
    return record.driver;
  }

  private async ensurePage(record: SessionRecord, requested?: string, signal?: AbortSignal): Promise<PageRecord> {
    await this.ensureDriver(record);
    this.assertNotCancelled(signal);
    if (requested !== undefined) {
      const pageName = normalizePageName(requested);
      const existing = record.pages.get(pageName);
      if (existing === undefined) {
        throw browseError(
          "no_such_page",
          `page "${pageName}" does not exist in this session`,
          `Open it with browse_tabs action=new name="${pageName}", or use one of: ${this.pageNames(record)}.`,
        );
      }
      record.active = pageName;
      return existing;
    }
    const active = record.active === null ? undefined : record.pages.get(record.active);
    if (active !== undefined) return active;
    const existingMain = record.pages.get(DEFAULT_PAGE_NAME);
    if (existingMain !== undefined) {
      record.active = DEFAULT_PAGE_NAME;
      return existingMain;
    }
    const page = await this.createPage(record, DEFAULT_PAGE_NAME);
    record.active = DEFAULT_PAGE_NAME;
    return page;
  }

  private async createPage(record: SessionRecord, name: string): Promise<PageRecord> {
    if (record.pages.size >= this.maxPages) {
      throw browseError(
        "page_limit",
        `this session already has the maximum of ${this.maxPages} pages`,
        "Close a page with browse_tabs action=close, then open a new one.",
      );
    }
    const driver = await this.ensureDriver(record);
    // The session creates the capped buffers and hands them to the driver, which
    // is their only writer; the page record keeps them so reads, cursors and
    // clears are the session's policy.
    const buffers = createBrowsePageBuffers();
    let pageDriver: BrowsePageDriver;
    try {
      pageDriver = await driver.newPage(buffers);
    } catch (error) {
      throw asBrowseError(error, "open a page");
    }
    const page: PageRecord = {
      name,
      driver: pageDriver,
      refs: new Map(),
      buffers,
      cursors: { console: 0, network: 0, downloads: 0 },
    };
    record.pages.set(name, page);
    return page;
  }

  private async tabInfos(record: SessionRecord): Promise<TabInfo[]> {
    const tabs: TabInfo[] = [];
    for (const page of record.pages.values()) {
      let title = "";
      try {
        title = await page.driver.title();
      } catch {
        title = "";
      }
      let url = "";
      try {
        url = page.driver.url();
      } catch {
        url = "";
      }
      tabs.push({
        name: page.name,
        url,
        title,
        active: record.active === page.name,
        refCount: page.refs.size,
      });
    }
    return tabs;
  }

  private async buildInfo(record: SessionRecord): Promise<BrowseSessionInfo> {
    return {
      session: record.key,
      active: record.active,
      pages: await this.tabInfos(record),
      engine: record.driver?.engine ?? null,
      attached: record.driver !== null && !record.driver.owned,
    };
  }

  private pageNames(record: SessionRecord): string {
    const names = [...record.pages.keys()];
    return names.length === 0 ? "(no pages yet)" : names.join(", ");
  }

  private async closePageDriver(page: PageRecord): Promise<void> {
    try {
      await page.driver.close();
    } catch {
      // A page that is already closed needs no further handling.
    }
  }

  private forgetPage(record: SessionRecord, page: PageRecord): void {
    page.refs.clear();
    record.pages.delete(page.name);
    if (record.active === page.name) {
      record.active = record.pages.has(DEFAULT_PAGE_NAME)
        ? DEFAULT_PAGE_NAME
        : record.pages.keys().next().value ?? null;
    }
  }

  private async closeRecord(record: SessionRecord): Promise<void> {
    if (record.closed) return;
    record.closed = true;
    if (record.timer !== null) {
      clearTimeout(record.timer);
      record.timer = null;
    }
    for (const page of [...record.pages.values()]) {
      await this.closePageDriver(page);
    }
    record.pages.clear();
    record.active = null;
    if (record.driver !== null) {
      try {
        await record.driver.close();
      } catch {
        // Disposal closes as much as the driver can close.
      }
      record.driver = null;
    }
  }
}

/** Validate and normalize a page name. */
export function normalizePageName(name: string): string {
  const trimmed = name.trim();
  if (trimmed === "") {
    throw browseError(
      "invalid_target",
      "the page name is empty",
      `Use a short name such as "${DEFAULT_PAGE_NAME}".`,
    );
  }
  if (!/^[A-Za-z0-9_-]{1,40}$/.test(trimmed)) {
    throw browseError(
      "invalid_target",
      `the page name "${trimmed}" is invalid`,
      "Use 1-40 letters, digits, hyphens or underscores.",
    );
  }
  return trimmed;
}
