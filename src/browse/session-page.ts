/**
 * The page handle one browse operation receives: refs, target translation and
 * buffer reads over the driver port.
 */

import { formatSnapshotRef, parseSnapshotRefs } from "./snapshot.ts";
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

export interface PageRecord {
  name: string;
  driver: BrowsePageDriver;
  /** The refs the latest snapshot of this page printed. */
  refs: Map<string, SnapshotRef>;
  /** The buffers the page driver writes into, held per page for read/clear. */
  buffers: BrowsePageBuffers;
  /** How far each buffer has been read by this session. */
  cursors: { console: number; network: number; downloads: number };
}

export interface SessionRecord {
  key: string;
  settings: BrowseLaunchOptions;
  driver: BrowseDriver | null;
  pages: Map<string, PageRecord>;
  active: string | null;
  /** Tail of the per-session operation queue; never rejects. */
  tail: Promise<void>;
  lastUsed: number;
  timer: ReturnType<typeof setTimeout> | null;
  closed: boolean;
}

/**
 * The page handle an operation receives.
 *
 * Every method wraps the driver with the two things the driver itself does not
 * know: which refs exist for this page right now, and how a target failure should
 * be phrased for the next model turn. Navigation methods clear the ref map.
 */
export class BrowseSessionPage {
  constructor(
    private readonly record: SessionRecord,
    private readonly page: PageRecord,
    private readonly signal?: AbortSignal,
  ) {}

  /** The page's name inside its session. */
  get name(): string {
    return this.page.name;
  }

  /** The refs the latest snapshot of this page assigned. */
  get refs(): ReadonlyMap<string, SnapshotRef> {
    return this.page.refs;
  }

  /** How many refs the latest snapshot assigned. */
  get refCount(): number {
    return this.page.refs.size;
  }

  /** The underlying driver port, for diagnostics only. */
  get driver(): BrowsePageDriver {
    return this.page.driver;
  }

  // ── Snapshot and navigation ──

  /** Snapshot the page and replace the ref map with what it printed. */
  async snapshot(options?: SnapshotOptions): Promise<BrowseSnapshot> {
    const snapshot = await this.perform("snapshot the page", () => this.page.driver.snapshot(options));
    this.replaceRefs(snapshot);
    return snapshot;
  }

  async emulate(settings: import("./types.ts").BrowseEmulation): Promise<void> {
    const driver = this.page.driver;
    if (!driver.emulate) throw browseError("driver_unavailable", "This driver cannot update page emulation.");
    try {
      await this.perform("update page emulation", () => driver.emulate!(settings));
    } finally {
      this.page.refs.clear();
    }
  }

  async goto(url: string, options?: NavigateOptions): Promise<NavigationResult> {
    try {
      return await this.perform("navigate", () => this.page.driver.goto(url, options));
    } finally {
      this.page.refs.clear();
    }
  }

  async back(options?: NavigateOptions): Promise<NavigationResult> {
    try {
      return await this.perform("go back", () => this.page.driver.back(options));
    } finally {
      this.page.refs.clear();
    }
  }

  async forward(options?: NavigateOptions): Promise<NavigationResult> {
    try {
      return await this.perform("go forward", () => this.page.driver.forward(options));
    } finally {
      this.page.refs.clear();
    }
  }

  async reload(options?: NavigateOptions): Promise<NavigationResult> {
    try {
      return await this.perform("reload", () => this.page.driver.reload(options));
    } finally {
      this.page.refs.clear();
    }
  }

  async waitForLoadState(
    state?: Parameters<BrowsePageDriver["waitForLoadState"]>[0],
    options?: { timeoutMs?: number },
  ): Promise<void> {
    await this.perform("wait for the page", () => this.page.driver.waitForLoadState(state, options));
  }

  async read(format: ReadFormat, options?: ReadOptions): Promise<ReadResult> {
    return this.perform("read the page", () => this.page.driver.read(format, options));
  }

  // ── Element actions ──

  async click(target: TargetPlan, options?: ActionOptions): Promise<ActionResult> {
    return this.targetAction(target, "click", plan => this.page.driver.click(plan, options));
  }

  async fill(target: TargetPlan, value: string, options?: ActionOptions): Promise<ActionResult> {
    return this.targetAction(target, "fill", plan => this.page.driver.fill(plan, value, options));
  }

  async type(target: TargetPlan, text: string, options?: ActionOptions): Promise<ActionResult> {
    return this.targetAction(target, "type", plan => this.page.driver.type(plan, text, options));
  }

  async press(key: string, target?: TargetPlan, options?: ActionOptions): Promise<ActionResult> {
    if (target === undefined) {
      return this.perform("press", () => this.page.driver.press(key, undefined, options));
    }
    return this.targetAction(target, "press", plan => this.page.driver.press(key, plan, options));
  }

  async select(target: TargetPlan, values: readonly string[], options?: ActionOptions): Promise<ActionResult> {
    return this.targetAction(target, "select", plan => this.page.driver.select(plan, values, options));
  }

  async hover(target: TargetPlan, options?: HoverOptions): Promise<ActionResult> {
    return this.targetAction(target, "hover", plan => this.page.driver.hover(plan, options));
  }

  async drag(source: TargetPlan, target: TargetPlan, options?: DragOptions): Promise<ActionResult> {
    this.assertNotCancelled();
    const from = this.resolveTarget(source);
    const to = this.resolveTarget(target);
    try {
      return await this.perform("drag", () => this.page.driver.drag(from, to, options));
    } catch (error) {
      throw this.translateDragFailure(from, to, error);
    }
  }

  async scroll(options?: ScrollOptions): Promise<ScrollResult> {
    if (options?.target === undefined && options?.at === undefined) {
      return this.perform("scroll", () => this.page.driver.scroll(options));
    }
    const target = options.target === undefined ? undefined : this.resolveTarget(options.target);
    const at = options.at === undefined ? undefined : this.resolveTarget(options.at);
    try {
      return await this.perform("scroll", () => this.page.driver.scroll({
        ...options,
        ...(target === undefined ? {} : { target }),
        ...(at === undefined ? {} : { at }),
      }));
    } catch (error) {
      const failed = target ?? at;
      if (failed === undefined) throw asBrowseError(error, "scroll");
      throw this.translateTargetFailure(failed, error, "scroll");
    }
  }

  async wait(options?: WaitOptions): Promise<void> {
    if (options?.target === undefined) {
      await this.perform("wait", () => this.page.driver.wait(options));
      return;
    }
    const target = this.resolveTarget(options.target);
    try {
      await this.perform("wait", () => this.page.driver.wait({ ...options, target }));
    } catch (error) {
      throw this.translateTargetFailure(target, error, "wait");
    }
  }

  async evaluate<T = unknown>(expression: string, arg?: unknown, options?: EvaluateOptions): Promise<T> {
    return this.perform("evaluate", () => this.page.driver.evaluate<T>(expression, arg, {
      ...options, signal: options?.signal ?? this.signal,
    }));
  }

  async screenshot(options?: ScreenshotOptions): Promise<ScreenshotResult> {
    return this.perform("screenshot", () => this.page.driver.screenshot(options));
  }

  async upload(target: TargetPlan, files: readonly string[], options?: ActionOptions): Promise<ActionResult> {
    return this.targetAction(target, "upload", plan => this.page.driver.upload(plan, files, options));
  }

  // ── Page state ──

  /** The current URL, read locally from the page. */
  get url(): string {
    return this.page.driver.url();
  }

  /** The document title. */
  async title(): Promise<string> {
    try {
      return await this.page.driver.title();
    } catch {
      return "";
    }
  }

  /** The page's row in `browse_tabs`. */
  async tab(): Promise<TabInfo> {
    return {
      name: this.page.name,
      url: this.page.driver.url(),
      title: await this.title(),
      active: this.record.active === this.page.name,
      refCount: this.page.refs.size,
    };
  }

  /** Page cookies (context-level). */
  async cookies(): Promise<CookieRecord[]> {
    return this.perform("read cookies", () => this.page.driver.cookies());
  }

  async setCookies(cookies: readonly CookieInput[]): Promise<void> {
    await this.perform("set cookies", () => this.page.driver.setCookies(cookies));
  }

  async clearCookies(): Promise<void> {
    await this.perform("clear cookies", () => this.page.driver.clearCookies());
  }

  // ── Buffers and dialogs ──

  /** Console messages, page errors and dialogs recorded since `since` (or the last read). */
  console(since?: number): BrowseBufferRead<ConsoleEntry> {
    return this.readBuffer("console", since);
  }

  /** Network lifecycle events recorded since `since` (or the last read). */
  network(since?: number): BrowseBufferRead<NetworkEntry> {
    return this.readBuffer("network", since);
  }

  /** Downloads recorded since `since` (or the last read). */
  downloads(since?: number): BrowseBufferRead<DownloadEntry> {
    return this.readBuffer("downloads", since);
  }

  /** Clear one buffer, or all three when no kind is given. */
  clearBuffers(kind?: BrowseBufferKind): void {
    if (kind !== undefined) {
      this.page.buffers[kind].clear();
      this.page.cursors[kind] = this.page.buffers[kind].cursor;
      return;
    }
    for (const name of ["console", "network", "downloads"] as const) {
      this.page.buffers[name].clear();
      this.page.cursors[name] = this.page.buffers[name].cursor;
    }
  }

  /** The dialog currently blocking the page, or null. */
  async dialog(): Promise<DialogState | null> {
    return this.perform("read the dialog", () => this.page.driver.dialog());
  }

  async acceptDialog(promptText?: string): Promise<void> {
    await this.perform("accept the dialog", () => this.page.driver.acceptDialog(promptText));
  }

  async dismissDialog(): Promise<void> {
    await this.perform("dismiss the dialog", () => this.page.driver.dismissDialog());
  }

  // ── Internals ──

  private async perform<T>(action: string, operation: () => Promise<T>): Promise<T> {
    this.assertNotCancelled();
    try {
      return await operation();
    } catch (error) {
      throw asBrowseError(error, action);
    }
  }

  /** Resolve a ref against the page's current map, before touching the browser. */
  private resolveTarget(target: TargetPlan): TargetPlan {
    if (target.kind !== "ref") return target;
    const known = this.page.refs.get(target.ref);
    if (known === undefined) {
      throw browseError(
        "stale_ref",
        `ref ${target.ref} is stale: it is not in the current snapshot of page "${this.page.name}"`,
        "Call browse_snapshot again to refresh element refs, then retry.",
      );
    }
    return target;
  }

  /** Run a target action, translating a vanished ref into `stale_ref`. */
  private async targetAction(
    target: TargetPlan,
    action: string,
    operation: (plan: TargetPlan) => Promise<ActionResult>,
  ): Promise<ActionResult> {
    this.assertNotCancelled();
    const plan = this.resolveTarget(target);
    try {
      return await operation(plan);
    } catch (error) {
      throw this.translateTargetFailure(plan, error, action);
    }
  }

  private assertNotCancelled(): void {
    if (this.signal?.aborted) {
      throw browseError("cancelled", "the browse call was cancelled before the next action", "Retry once the host turn is active again.");
    }
  }

  private translateTargetFailure(target: TargetPlan, error: unknown, action: string): BrowseError {
    const browse = asBrowseError(error, action);
    if (target.kind === "ref" && (browse.code === "element_not_found" || browse.code === "stale_ref")) {
      const known = this.page.refs.get(target.ref);
      this.page.refs.delete(target.ref);
      return browseError(
        "stale_ref",
        known === undefined
          ? `ref ${target.ref} no longer names an element on page "${this.page.name}"`
          : `${formatSnapshotRef(known)} is stale on page "${this.page.name}"`,
        "Call browse_snapshot again to get current refs, then retry the action.",
        browse,
      );
    }
    return browse;
  }

  /**
   * Translate a drag endpoint that vanished into `stale_ref`.
   *
   * Playwright reports which selector failed, but not which endpoint of the
   * drag it was; when neither endpoint is named, both refs are dropped so the
   * next model turn starts from a fresh snapshot instead of guessing.
   */
  private translateDragFailure(source: TargetPlan, target: TargetPlan, error: unknown): BrowseError {
    const browse = asBrowseError(error, "drag");
    if (browse.code !== "element_not_found" && browse.code !== "stale_ref") return browse;
    const refs = [source, target].filter(
      (endpoint): endpoint is { kind: "ref"; ref: string } => endpoint.kind === "ref",
    );
    if (refs.length === 0) return browse;
    const named = refs.filter(ref => browse.message.includes(`data-rolebox-ref="${ref.ref}"`));
    const stale = named.length === 0 ? refs : named;
    for (const ref of stale) this.page.refs.delete(ref.ref);
    const labels = stale.map(ref => `ref ${ref.ref}`).join(" and ");
    return browseError(
      "stale_ref",
      `${labels} ${stale.length === 1 ? "is" : "are"} stale on page "${this.page.name}"`,
      "Call browse_snapshot again to get current refs, then retry the drag.",
      browse,
    );
  }

  /** Replace the ref map from a snapshot, with a text fallback for driver stand-ins. */
  private replaceRefs(snapshot: BrowseSnapshot): void {
    let refs = snapshot.refs;
    if (refs.length === 0 && snapshot.text !== "") {
      refs = parseSnapshotRefs(snapshot.text);
    }
    this.page.refs = new Map(refs.map(ref => [ref.ref, ref]));
  }

  private readBuffer<K extends BrowseBufferKind>(kind: K, since?: number): BrowseBufferRead<BufferEntry<K>> {
    const buffer = this.page.buffers[kind];
    const cursor = since ?? this.page.cursors[kind];
    const read = buffer.read(cursor);
    this.page.cursors[kind] = Math.max(this.page.cursors[kind], read.cursor);
    return read as BrowseBufferRead<BufferEntry<K>>;
  }
}

/** The entry type of each buffer kind, for the typed read above. */
type BufferEntry<K extends BrowseBufferKind> = K extends "console"
  ? ConsoleEntry
  : K extends "network"
    ? NetworkEntry
    : DownloadEntry;

/** Translate any thrown value into a {@link BrowseError}. */
export function asBrowseError(error: unknown, action: string): BrowseError {
  if (isBrowseError(error)) return error;
  const message = error instanceof Error ? error.message : String(error);
  return browseError(
    "protocol_error",
    `${action} failed (${message})`,
    "Retry; if it persists, check browse_status for the driver and the page.",
    error,
  );
}

