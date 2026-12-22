/**
 * One Playwright page implementing the {@link BrowsePageDriver} port.
 */

import { existsSync, mkdirSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { convertHtmlToMarkdown } from "../web/html-to-markdown.ts";
import {
  browseSnapshotWalker,
  formatTruncationMarker,
  isSnapshotPayload,
  serializeSnapshotOptions,
  snapshotResultFromPayload,
  SNAPSHOT_MAX_CHARS,
} from "./snapshot.ts";
import { BROWSE_REF_PATTERN, describeTarget } from "./target.ts";
import {
  BrowseError,
  browseError,
  createBrowsePageBuffers,
  type ActionOptions,
  type ActionResult,
  type BrowseBufferKind,
  type BrowseDriver,
  type BrowseDriverFactory,
  type BrowseEngine,
  type BrowseLaunchOptions,
  type BrowsePageBuffers,
  type BrowsePageDriver,
  type BrowsePoint,
  type BrowseSnapshot,
  type BrowseViewport,
  type CookieInput,
  type CookieRecord,
  type DialogState,
  type DragOptions,
  type DriverStatus,
  type EvaluateOptions,
  type HoverOptions,
  type LoadState,
  type NavigateOptions,
  type NavigationResult,
  type ReadFormat,
  type ReadOptions,
  type ReadResult,
  type ScreenshotOptions,
  type ScreenshotResult,
  type ScrollOptions,
  type ScrollResult,
  type SnapshotOptions,
  type TargetPlan,
  type WaitOptions,
} from "./types.ts";
import type {
  PlaywrightContextLike,
  PlaywrightDialogLike,
  PlaywrightDownloadLike,
  PlaywrightLocatorLike,
  PlaywrightPageLike,
} from "./playwright-types.ts";
import { closeQuietly, errorMessage, mapEvaluationError, mapPlaywrightError } from "./playwright-errors.ts";
import { readDialogInfo } from "./dialog-info.ts";
import { BROWSE_MAX_WAIT_MS } from "./playwright-config.ts";
import { clampReadMaxChars, truncateReadContent } from "./read.ts";

let nextSnapshotRefOffset = 0;

interface PageDriverOptions {
  downloadsDirectory?: string;
  timeoutMs: number;
  buffers?: BrowsePageBuffers;
}

/** One Playwright page, exposed only through {@link BrowsePageDriver}. */
export class PlaywrightPageDriver implements BrowsePageDriver {
  readonly buffers: BrowsePageBuffers;
  private readonly page: PlaywrightPageLike;
  private readonly context: PlaywrightContextLike;
  private readonly downloadsDirectory?: string;
  private readonly timeoutMs: number;
  private pendingDialog: PlaywrightDialogLike | null = null;
  /** Actions waiting to be told that a dialog has just blocked the page. */
  private readonly dialogWaiters = new Set<(dialog: PlaywrightDialogLike) => void>();
  private closed = false;
  private downloadSequence = 0;

  constructor(page: PlaywrightPageLike, context: PlaywrightContextLike, options: PageDriverOptions) {
    this.page = page;
    this.context = context;
    this.downloadsDirectory = options.downloadsDirectory;
    this.timeoutMs = options.timeoutMs;
    this.buffers = options.buffers ?? createBrowsePageBuffers();
    this.attachListeners();
  }

  // ── Event capture ──

  private attachListeners(): void {
    this.page.on("console", message => {
      this.buffers.console.push({
        kind: "console",
        level: message.type(),
        text: message.text(),
        url: message.location()?.url ?? this.safeUrl(),
        timestamp: Date.now(),
      });
    });
    this.page.on("pageerror", error => {
      this.buffers.console.push({
        kind: "pageerror",
        level: "error",
        text: `${error.name}: ${error.message}`,
        url: this.safeUrl(),
        timestamp: Date.now(),
      });
    });
    this.page.on("dialog", dialog => {
      // Record only: accepting here would make a confirm() unanswerable and hide
      // the decision from the model. Every other action now refuses until the
      // session resolves it.
      this.pendingDialog = dialog;
      const info = readDialogInfo(dialog);
      this.buffers.console.push({
        kind: "dialog",
        level: info.type,
        text: info.message,
        url: this.safeUrl(),
        timestamp: Date.now(),
      });
      // The Playwright call that triggered the dialog is now blocked until it is
      // handled. Tell the waiting action immediately instead of letting it sit
      // until its timeout.
      for (const waiter of [...this.dialogWaiters]) waiter(dialog);
    });
    this.page.on("request", request => {
      this.buffers.network.push({
        event: "request",
        method: request.method(),
        url: request.url(),
        resourceType: request.resourceType(),
        timestamp: Date.now(),
      });
    });
    this.page.on("response", response => {
      this.buffers.network.push({
        event: "response",
        method: response.request().method(),
        url: response.url(),
        resourceType: response.request().resourceType(),
        status: response.status(),
        ok: response.status() < 400,
        timestamp: Date.now(),
      });
    });
    this.page.on("requestfailed", request => {
      this.buffers.network.push({
        event: "failed",
        method: request.method(),
        url: request.url(),
        resourceType: request.resourceType(),
        error: request.failure()?.errorText ?? "request failed",
        timestamp: Date.now(),
      });
    });
    this.page.on("download", download => {
      void this.saveDownload(download);
    });
    this.page.on("close", () => {
      this.closed = true;
      this.pendingDialog = null;
      this.dialogWaiters.clear();
    });
  }

  private async saveDownload(download: PlaywrightDownloadLike): Promise<void> {
    const filename = download.suggestedFilename() || "download";
    const url = download.url();
    const timestamp = Date.now();
    let savedPath: string | undefined;
    let bytes: number | undefined;
    let status: "completed" | "failed" = "failed";
    let errorText: string | undefined;
    try {
      if (this.downloadsDirectory !== undefined) {
        mkdirSync(this.downloadsDirectory, { recursive: true, mode: 0o700 });
        savedPath = join(this.downloadsDirectory, this.downloadFileName(filename));
        await download.saveAs(savedPath);
      } else {
        savedPath = (await download.path()) ?? undefined;
      }
      const failure = await download.failure();
      if (failure !== null) {
        errorText = failure;
      } else {
        status = "completed";
      }
      if (savedPath !== undefined && existsSync(savedPath)) bytes = statSync(savedPath).size;
    } catch (error) {
      errorText = errorMessage(error);
    }
    this.buffers.downloads.push({ filename, url, path: savedPath, bytes, status, error: errorText, timestamp });
  }

  private downloadFileName(suggested: string): string {
    this.downloadSequence += 1;
    const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(".", "");
    const safe = basename(suggested).replace(/[^A-Za-z0-9._-]+/g, "_").slice(-120) || "download";
    return `${stamp}-${String(this.downloadSequence).padStart(3, "0")}-${safe}`;
  }

  // ── Guards ──

  private safeUrl(): string {
    try {
      return this.page.url();
    } catch {
      return "";
    }
  }

  private async safeTitle(): Promise<string> {
    // A blocking dialog also blocks title evaluation; report no title rather
    // than making a tab listing wait out the page timeout.
    if (this.pendingDialog !== null) return "";
    try {
      return await this.page.title();
    } catch {
      return "";
    }
  }

  /** Refuse to act on a closed page or while a dialog blocks it. */
  private assertReady(action: string): void {
    if (this.isClosed()) {
      throw browseError(
        "no_such_page",
        `cannot ${action}: the page is closed`,
        "Open a page with browse_tabs action=new, then retry.",
      );
    }
    if (this.pendingDialog !== null) {
      const info = readDialogInfo(this.pendingDialog);
      throw browseError(
        "dialog_open",
        `cannot ${action} while a ${info.type} dialog is open${info.message === "" ? "" : ` ("${info.message.slice(0, 200)}")`}`,
        "Handle it first with browse_dialog accept=true or accept=false (dismiss).",
      );
    }
  }

  /**
   * Run one page operation, translating its failure.
   *
   * The operation races the page's dialog signal: a `confirm()`/`alert()`/
   * `prompt()` opened by this very action leaves the Playwright call blocked
   * until someone handles it, so the action reports `dialog_open` at once rather
   * than waiting out its timeout. The blocked call is left to finish after the
   * dialog is handled; its late outcome is not this call's to report.
   */
  private async run<T>(action: string, operation: () => Promise<T>): Promise<T> {
    const signal = this.dialogSignal(action);
    try {
      const work = operation();
      work.catch(() => undefined);
      return await Promise.race([work, signal.promise]);
    } catch (error) {
      throw mapPlaywrightError(error, action);
    } finally {
      signal.cancel();
    }
  }

  /** A promise that rejects with `dialog_open` when the next dialog appears. */
  private dialogSignal(action: string): { promise: Promise<never>; cancel: () => void } {
    let waiter: ((dialog: PlaywrightDialogLike) => void) | undefined;
    const promise = new Promise<never>((_resolve, reject) => {
      waiter = dialog => {
        const info = readDialogInfo(dialog);
        reject(browseError(
          "dialog_open",
          `${action} opened a ${info.type} dialog${info.message === "" ? "" : ` ("${info.message.slice(0, 200)}")`}`,
          "Handle it with browse_dialog accept=true or accept=false (dismiss); the page stays blocked until then.",
        ));
      };
      this.dialogWaiters.add(waiter);
    });
    return {
      promise,
      cancel: () => {
        if (waiter !== undefined) this.dialogWaiters.delete(waiter);
      },
    };
  }

  // ── Navigation ──

  async emulate({ viewport, ...media }: import("./types.ts").BrowseEmulation): Promise<void> {
    await this.run("update page emulation", async () => {
      if (viewport) await this.page.setViewportSize(viewport);
      if (media.colorScheme || media.reducedMotion) await this.page.emulateMedia(media);
    });
  }

  async goto(url: string, options?: NavigateOptions): Promise<NavigationResult> {
    this.assertReady("navigate");
    if (url.trim() === "") {
      throw browseError("navigation_failed", "the URL to navigate to is empty", "Pass an absolute URL such as https://example.com.");
    }
    const response = await this.run(`navigate to ${url}`, () => this.page.goto(url, {
      waitUntil: options?.waitUntil ?? "domcontentloaded",
      timeout: options?.timeoutMs ?? this.timeoutMs,
    }));
    return { url: this.safeUrl(), title: await this.safeTitle(), status: response?.status() ?? null };
  }

  async back(options?: NavigateOptions): Promise<NavigationResult> {
    this.assertReady("go back");
    await this.run("go back", () => this.page.goBack({
      waitUntil: options?.waitUntil ?? "domcontentloaded",
      timeout: options?.timeoutMs ?? this.timeoutMs,
    }));
    return { url: this.safeUrl(), title: await this.safeTitle(), status: null };
  }

  async forward(options?: NavigateOptions): Promise<NavigationResult> {
    this.assertReady("go forward");
    await this.run("go forward", () => this.page.goForward({
      waitUntil: options?.waitUntil ?? "domcontentloaded",
      timeout: options?.timeoutMs ?? this.timeoutMs,
    }));
    return { url: this.safeUrl(), title: await this.safeTitle(), status: null };
  }

  async reload(options?: NavigateOptions): Promise<NavigationResult> {
    this.assertReady("reload");
    const response = await this.run("reload", () => this.page.reload({
      waitUntil: options?.waitUntil ?? "domcontentloaded",
      timeout: options?.timeoutMs ?? this.timeoutMs,
    }));
    return { url: this.safeUrl(), title: await this.safeTitle(), status: response?.status() ?? null };
  }

  url(): string {
    return this.safeUrl();
  }

  async title(): Promise<string> {
    return this.safeTitle();
  }

  async waitForLoadState(state: LoadState = "load", options?: { timeoutMs?: number }): Promise<void> {
    this.assertReady("wait for the page");
    await this.run("wait for the page", () => this.page.waitForLoadState(state, {
      timeout: options?.timeoutMs ?? this.timeoutMs,
    }));
  }

  // ── Snapshot and read ──

  async snapshot(options?: SnapshotOptions): Promise<BrowseSnapshot> {
    this.assertReady("snapshot");
    // A capped snapshot cannot print more refs than characters; reserve before awaiting concurrent pages.
    const serialized = { ...serializeSnapshotOptions(options), refOffset: nextSnapshotRefOffset };
    nextSnapshotRefOffset += SNAPSHOT_MAX_CHARS;
    const payload = await this.run("snapshot the page", () => this.page.evaluate(
      browseSnapshotWalker,
      serialized,
    ) as Promise<unknown>);
    if (!isSnapshotPayload(payload)) {
      throw browseError(
        "protocol_error",
        "the page returned a malformed snapshot payload",
        "Reload the page and call browse_snapshot again.",
      );
    }
    if (payload.error === "invalid_selector") {
      throw browseError(
        "invalid_target",
        `the snapshot selector "${serialized.selector ?? ""}" is not valid CSS`,
        "Pass a plain CSS selector such as css=#main, or omit the selector to snapshot the whole page.",
      );
    }
    if (!payload.matched) {
      throw browseError(
        "element_not_found",
        `no element matches the snapshot selector "${serialized.selector ?? ""}"`,
        "Call browse_snapshot without a selector to see the page, then choose a selector that exists.",
      );
    }
    let text = payload.text;
    if (payload.truncated && !text.includes("[... truncated:")) {
      text = `${text === "" ? "" : `${text}\n`}${formatTruncationMarker(payload.truncatedNodes)}`;
    }
    return {
      ...snapshotResultFromPayload(payload, this.safeUrl(), await this.safeTitle()),
      refs: payload.refs,
    };
  }

  async read(format: ReadFormat, options?: ReadOptions): Promise<ReadResult> {
    this.assertReady("read the page");
    const selector = options?.selector?.trim() === "" ? null : options?.selector ?? null;
    const maxChars = clampReadMaxChars(options?.maxChars);
    let raw: string;
    switch (format) {
      case "html":
        raw = await this.readHtml(selector);
        break;
      case "text":
        raw = await this.readText(selector);
        break;
      case "markdown":
        raw = convertHtmlToMarkdown(await this.readHtml(selector), this.safeUrl());
        break;
      case "links":
        raw = await this.readLinks(selector);
        break;
      case "table":
        raw = await this.readTables(selector);
        break;
      default:
        throw browseError(
          "invalid_target",
          `unknown read format "${String(format)}"`,
          "Use markdown, text, html, links or table.",
        );
    }
    const { content, truncated } = truncateReadContent(raw, maxChars);
    return { format, content, url: this.safeUrl(), title: await this.safeTitle(), truncated };
  }

  private async readHtml(selector: string | null): Promise<string> {
    const html = await this.run("read the page as HTML", () => this.page.evaluate((scope: string | null) => {
      if (scope === null) return document.documentElement?.outerHTML ?? "";
      const element = document.querySelector(scope);
      return element === null ? null : element.outerHTML;
    }, selector) as Promise<string | null>);
    if (html === null) {
      throw browseError(
        "element_not_found",
        `no element matches the read selector "${selector ?? ""}"`,
        "Call browse_read without a selector, or use a selector that exists.",
      );
    }
    return html;
  }

  private async readText(selector: string | null): Promise<string> {
    const text = await this.run("read the page as text", () => this.page.evaluate((scope: string | null) => {
      const element = scope === null ? document.body : document.querySelector(scope);
      if (element === null) return null;
      const html = element as HTMLElement;
      return typeof html.innerText === "string" ? html.innerText : element.textContent ?? "";
    }, selector) as Promise<string | null>);
    if (text === null) {
      throw browseError(
        "element_not_found",
        `no element matches the read selector "${selector ?? ""}"`,
        "Call browse_read without a selector, or use a selector that exists.",
      );
    }
    return text;
  }

  private async readLinks(selector: string | null): Promise<string> {
    const links = await this.run("read the page links", () => this.page.evaluate((scope: string | null) => {
      const root = scope === null ? document.body : document.querySelector(scope);
      if (root === null) return null;
      const anchors = root.querySelectorAll("a[href]");
      const out: Array<{ text: string; href: string }> = [];
      for (let index = 0; index < anchors.length; index += 1) {
        const anchor = anchors[index] as HTMLAnchorElement;
        const label = (anchor.innerText || anchor.textContent || "").replace(/\s+/g, " ").trim();
        out.push({ text: label.slice(0, 200), href: anchor.href });
      }
      return out;
    }, selector) as Promise<Array<{ text: string; href: string }> | null>);
    if (links === null) {
      throw browseError(
        "element_not_found",
        `no element matches the read selector "${selector ?? ""}"`,
        "Call browse_read without a selector, or use a selector that exists.",
      );
    }
    if (links.length === 0) return "(no links found)";
    return links.map(link => `- [${link.text === "" ? link.href : link.text}](${link.href})`).join("\n");
  }

  private async readTables(selector: string | null): Promise<string> {
    const tables = await this.run("read the page tables", () => this.page.evaluate((scope: string | null) => {
      const root = scope === null ? document.body : document.querySelector(scope);
      if (root === null) return null;
      const nodes = root.querySelectorAll("table");
      const out: string[] = [];
      for (let index = 0; index < nodes.length; index += 1) out.push(nodes[index].outerHTML);
      return out;
    }, selector) as Promise<string[] | null>);
    if (tables === null) {
      throw browseError(
        "element_not_found",
        `no element matches the read selector "${selector ?? ""}"`,
        "Call browse_read without a selector, or use a selector that exists.",
      );
    }
    if (tables.length === 0) return "(no tables found)";
    return tables.map(table => convertHtmlToMarkdown(table)).join("\n\n");
  }

  // ── Actions ──

  private locatorFor(target: TargetPlan): PlaywrightLocatorLike {
    switch (target.kind) {
      case "ref":
        if (!BROWSE_REF_PATTERN.test(target.ref)) {
          throw browseError(
            "invalid_target",
            `"${target.ref}" is not a snapshot ref`,
            "Use a ref exactly as browse_snapshot printed it, for example e12.",
          );
        }
        return this.page.locator(`[data-rolebox-ref="${target.ref}"]`);
      case "css":
        if (target.selector.trim() === "") {
          throw browseError("invalid_target", "the CSS selector is empty", "Pass a selector such as css=#submit.");
        }
        return this.page.locator(target.selector);
      case "text":
        return this.page.getByText(target.text, { exact: false });
      case "role":
        return this.page.getByRole(target.role, target.name === undefined
          ? undefined
          : { name: target.name, exact: false });
      case "label":
        return this.page.getByLabel(target.text, { exact: false });
      case "placeholder":
        return this.page.getByPlaceholder(target.text, { exact: false });
      case "alt":
        return this.page.getByAltText(target.text, { exact: false });
      case "title":
        return this.page.getByTitle(target.text, { exact: false });
      case "testid":
        return this.page.getByTestId(target.testId);
    }
  }

  private async actionResult(
    action: string,
    target: TargetPlan,
    extra: Pick<ActionResult, "value" | "values"> = {},
  ): Promise<ActionResult> {
    return {
      action,
      target: describeTarget(target),
      url: this.safeUrl(),
      title: await this.safeTitle(),
      ...extra,
    };
  }

  async click(target: TargetPlan, options?: ActionOptions): Promise<ActionResult> {
    this.assertReady("click");
    const locator = this.locatorFor(target);
    const repeat = Math.max(1, options?.repeat ?? 1);
    const intervalMs = Math.max(0, options?.intervalMs ?? 0);
    for (let index = 0; index < repeat; index += 1) {
      await this.run(`click ${describeTarget(target)}`, () => locator.click({
        timeout: options?.timeoutMs ?? this.timeoutMs,
        force: options?.force === true,
        ...(options?.button === undefined ? {} : { button: options.button }),
        ...(options?.clickCount === undefined ? {} : { clickCount: options.clickCount }),
        ...(options?.modifiers === undefined ? {} : { modifiers: [...options.modifiers] }),
        ...(options?.position === undefined ? {} : { position: options.position }),
        ...(options?.delayMs === undefined ? {} : { delay: options.delayMs }),
      }));
      if (index + 1 < repeat && intervalMs > 0) {
        await this.run("wait between clicks", () => this.page.waitForTimeout(intervalMs));
      }
    }
    return this.actionResult("click", target);
  }

  async fill(target: TargetPlan, value: string, options?: ActionOptions): Promise<ActionResult> {
    this.assertReady("fill");
    const locator = this.locatorFor(target);
    await this.run(`fill ${describeTarget(target)}`, () => locator.fill(value, {
      timeout: options?.timeoutMs ?? this.timeoutMs,
    }));
    return this.actionResult("fill", target, { value });
  }

  async type(target: TargetPlan, text: string, options?: ActionOptions): Promise<ActionResult> {
    this.assertReady("type");
    const locator = this.locatorFor(target);
    await this.run(`type into ${describeTarget(target)}`, () => locator.pressSequentially(text, {
      timeout: options?.timeoutMs ?? this.timeoutMs,
    }));
    return this.actionResult("type", target, { value: text });
  }

  async press(key: string, target?: TargetPlan, options?: ActionOptions): Promise<ActionResult> {
    this.assertReady("press");
    if (key.trim() === "") {
      throw browseError("invalid_target", "the key to press is empty", "Pass a key such as Enter or Control+A.");
    }
    if (target === undefined) {
      await this.run(`press ${key}`, () => this.page.keyboard.press(key));
      return {
        action: "press",
        target: `key=${key}`,
        url: this.safeUrl(),
        title: await this.safeTitle(),
        value: key,
      };
    }
    const locator = this.locatorFor(target);
    await this.run(`press ${key} on ${describeTarget(target)}`, () => locator.press(key, {
      timeout: options?.timeoutMs ?? this.timeoutMs,
    }));
    return this.actionResult("press", target, { value: key });
  }

  async select(target: TargetPlan, values: readonly string[], options?: ActionOptions): Promise<ActionResult> {
    this.assertReady("select");
    if (values.length === 0) {
      throw browseError("invalid_target", "no option value was given to select", "Pass at least one option value.");
    }
    const locator = this.locatorFor(target);
    const selected = await this.run(`select ${describeTarget(target)}`, () => locator.selectOption([...values], {
      timeout: options?.timeoutMs ?? this.timeoutMs,
    }));
    return this.actionResult("select", target, { values: selected });
  }

  async hover(target: TargetPlan, options?: HoverOptions): Promise<ActionResult> {
    this.assertReady("hover");
    const locator = this.locatorFor(target);
    await this.run(`hover ${describeTarget(target)}`, () => locator.hover({
      timeout: options?.timeoutMs ?? this.timeoutMs,
      force: options?.force === true,
      ...(options?.modifiers === undefined ? {} : { modifiers: [...options.modifiers] }),
      ...(options?.position === undefined ? {} : { position: options.position }),
    }));
    const holdMs = Math.max(0, options?.holdMs ?? 0);
    if (holdMs > 0) await this.run("hold the pointer", () => this.page.waitForTimeout(holdMs));
    return this.actionResult("hover", target);
  }

  async drag(source: TargetPlan, target: TargetPlan, options?: DragOptions): Promise<ActionResult> {
    this.assertReady("drag");
    const sourceLocator = this.locatorFor(source);
    const targetLocator = this.locatorFor(target);
    await this.run(
      `drag ${describeTarget(source)} to ${describeTarget(target)}`,
      () => sourceLocator.dragTo(targetLocator, {
        timeout: options?.timeoutMs ?? this.timeoutMs,
        force: options?.force === true,
        ...(options?.sourcePosition === undefined ? {} : { sourcePosition: options.sourcePosition }),
        ...(options?.targetPosition === undefined ? {} : { targetPosition: options.targetPosition }),
        ...(options?.steps === undefined ? {} : { steps: options.steps }),
      }),
    );
    return {
      action: "drag",
      target: `${describeTarget(source)} -> ${describeTarget(target)}`,
      url: this.safeUrl(),
      title: await this.safeTitle(),
    };
  }

  async scroll(options?: ScrollOptions): Promise<ScrollResult> {
    this.assertReady("scroll");
    const timeout = options?.timeoutMs ?? this.timeoutMs;
    if (options?.target !== undefined) {
      const locator = this.locatorFor(options.target);
      await this.run(`scroll to ${describeTarget(options.target)}`, () => locator.scrollIntoViewIfNeeded({ timeout }));
      return { url: this.safeUrl(), title: await this.safeTitle() };
    }
    if (options?.to === "top" || options?.to === "bottom") {
      await this.run(`scroll to the ${options.to}`, () => this.page.evaluate((where: string) => {
        window.scrollTo(0, where === "bottom" ? document.body.scrollHeight : 0);
      }, options.to));
      return { url: this.safeUrl(), title: await this.safeTitle() };
    }
    const deltaX = options?.deltaX ?? 0;
    const deltaY = options?.deltaY ?? 0;
    if (options?.at !== undefined) {
      const at = this.locatorFor(options.at);
      await this.run(`move the pointer to ${describeTarget(options.at)}`, () => at.hover({
        timeout,
        ...(options.atPosition === undefined ? {} : { position: options.atPosition }),
      }));
    }
    await this.run("wheel the page", async () => {
      const pressed: string[] = [];
      try {
        for (const modifier of options?.modifiers ?? []) {
          await this.page.keyboard.down(modifier);
          pressed.push(modifier);
        }
        await this.page.mouse.wheel(deltaX, deltaY);
      } finally {
        for (const modifier of [...pressed].reverse()) {
          try {
            await this.page.keyboard.up(modifier);
          } catch {
            // The page may have closed while the wheel was in flight.
          }
        }
      }
    });
    return { url: this.safeUrl(), title: await this.safeTitle() };
  }

  async wait(options?: WaitOptions): Promise<void> {
    this.assertReady("wait");
    if (options?.target !== undefined) {
      const locator = this.locatorFor(options.target);
      await this.run(`wait for ${describeTarget(options.target)}`, () => locator.waitFor({
        state: "visible",
        timeout: options.timeoutMs ?? this.timeoutMs,
      }));
      return;
    }
    const expectedUrl = options?.url?.trim();
    if (expectedUrl !== undefined && expectedUrl !== "") {
      await this.run(`wait for the URL ${expectedUrl}`, () => this.page.waitForURL(
        candidate => candidate.toString().includes(expectedUrl),
        { timeout: options?.timeoutMs ?? this.timeoutMs },
      ));
      return;
    }
    const milliseconds = Math.min(Math.max(options?.milliseconds ?? 1000, 0), BROWSE_MAX_WAIT_MS);
    await this.run("wait", () => this.page.waitForTimeout(milliseconds));
  }

  async evaluate<T = unknown>(expression: string, arg?: unknown, options?: EvaluateOptions): Promise<T> {
    this.assertReady("evaluate");
    if (expression.trim() === "") {
      throw browseError("invalid_target", "the expression to evaluate is empty", "Pass a JavaScript expression such as document.title.");
    }
    const signal = options?.signal;
    if (signal?.aborted) {
      throw browseError("cancelled", "the evaluation was cancelled before it ran", "Retry once the host turn is active again.");
    }
    const timeoutMs = options?.timeoutMs ?? this.timeoutMs;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    const interrupted = new Promise<never>((_resolve, reject) => {
      const stop = (code: "timeout" | "cancelled", message: string) => {
        reject(browseError(code, message, "The page was closed to stop evaluation; reopen it with browse_open."));
        void this.close();
      };
      timer = setTimeout(() => stop("timeout", `the evaluation exceeded ${timeoutMs}ms`), timeoutMs);
      onAbort = () => stop("cancelled", "the evaluation was cancelled by the host turn");
      signal?.addEventListener("abort", onAbort, { once: true });
    });
    try {
      return await this.run("evaluate the expression", () => Promise.race([
        this.page.evaluate(expression, arg).catch(error => { throw mapEvaluationError(error); }) as Promise<T>, interrupted,
      ]));
    } finally {
      clearTimeout(timer);
      if (onAbort !== undefined) signal?.removeEventListener("abort", onAbort);
    }
  }

  async screenshot(options?: ScreenshotOptions): Promise<ScreenshotResult> {
    this.assertReady("screenshot");
    const mime: ScreenshotResult["mime"] = options?.format === "jpeg" ? "image/jpeg" : "image/png";
    const settings: { type: "png" | "jpeg"; quality?: number; timeout: number } = {
      type: mime === "image/jpeg" ? "jpeg" : "png",
      timeout: options?.timeoutMs ?? this.timeoutMs,
      ...(mime === "image/jpeg" && options?.quality !== undefined ? { quality: options.quality } : {}),
    };
    const selector = options?.selector?.trim();
    const bytes = selector === undefined || selector === ""
      ? await this.run("take a screenshot", () => this.page.screenshot({
        ...settings,
        fullPage: options?.fullPage === true,
      }))
      : await this.run(`take a screenshot of ${selector}`, () => this.page.locator(selector).screenshot(settings));
    return { bytes: new Uint8Array(bytes), mime };
  }

  async upload(target: TargetPlan, files: readonly string[], options?: ActionOptions): Promise<ActionResult> {
    this.assertReady("upload");
    if (files.length === 0) {
      throw browseError("invalid_target", "no file was given to upload", "Pass at least one absolute path to an existing file.");
    }
    for (const file of files) {
      if (!existsSync(file)) {
        throw browseError(
          "file_not_found",
          `the upload file "${file}" does not exist`,
          "Pass an absolute path to a file that exists on this machine.",
        );
      }
      if (!statSync(file).isFile()) {
        throw browseError(
          "file_not_found",
          `the upload path "${file}" is not a file`,
          "Pass an absolute path to a regular file.",
        );
      }
    }
    const locator = this.locatorFor(target);
    await this.run(`upload to ${describeTarget(target)}`, () => locator.setInputFiles([...files], {
      timeout: options?.timeoutMs ?? this.timeoutMs,
    }));
    return this.actionResult("upload", target, { values: [...files] });
  }

  // ── Cookies ──

  async cookies(): Promise<CookieRecord[]> {
    this.assertReady("read cookies");
    const cookies = await this.run("read cookies", () => this.context.cookies());
    return cookies.map(cookie => ({
      name: cookie.name,
      value: cookie.value,
      domain: cookie.domain,
      path: cookie.path,
      expires: cookie.expires,
      httpOnly: cookie.httpOnly,
      secure: cookie.secure,
      ...(cookie.sameSite === undefined ? {} : { sameSite: cookie.sameSite }),
    }));
  }

  async setCookies(cookies: readonly CookieInput[]): Promise<void> {
    this.assertReady("set cookies");
    for (const cookie of cookies) {
      if (cookie.url === undefined && cookie.domain === undefined) {
        throw browseError(
          "invalid_target",
          `cookie "${cookie.name}" has neither a url nor a domain`,
          "Give each cookie a url, or a domain together with a path.",
        );
      }
    }
    await this.run("set cookies", () => this.context.addCookies(cookies));
  }

  async clearCookies(): Promise<void> {
    this.assertReady("clear cookies");
    await this.run("clear cookies", () => this.context.clearCookies());
  }

  // ── Buffers and dialogs ──

  clearBuffers(kind?: BrowseBufferKind): void {
    if (kind === undefined) {
      this.buffers.console.clear();
      this.buffers.network.clear();
      this.buffers.downloads.clear();
      return;
    }
    this.buffers[kind].clear();
  }

  async dialog(): Promise<DialogState | null> {
    const dialog = this.pendingDialog;
    if (dialog === null) return null;
    const info = readDialogInfo(dialog);
    return { ...info, open: true };
  }

  async acceptDialog(promptText?: string): Promise<void> {
    const dialog = this.requireDialog("accept");
    try {
      await this.run("accept the dialog", () => promptText === undefined ? dialog.accept() : dialog.accept(promptText));
    } finally {
      this.pendingDialog = null;
    }
  }

  async dismissDialog(): Promise<void> {
    const dialog = this.requireDialog("dismiss");
    try {
      await this.run("dismiss the dialog", () => dialog.dismiss());
    } finally {
      this.pendingDialog = null;
    }
  }

  private requireDialog(action: string): PlaywrightDialogLike {
    if (this.pendingDialog === null) {
      throw browseError(
        "dialog_missing",
        `cannot ${action} a dialog because none is open`,
        "Call browse_dialog to inspect the page; the dialog may already have been handled.",
      );
    }
    return this.pendingDialog;
  }

  isClosed(): boolean {
    return this.closed || this.page.isClosed();
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.pendingDialog = null;
    await closeQuietly(() => this.page.close());
  }
}

