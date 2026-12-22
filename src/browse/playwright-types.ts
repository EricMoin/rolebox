/**
 * Structural views of the Playwright objects the driver consumes.
 *
 * These are internal (not re-exported by the browse barrel) and reference only
 * plain rolebox types, so no Playwright type leaks into the tool layer.
 */

import type { BrowsePoint } from "./types.ts";
import type { BrowseViewport, CookieInput } from "./types.ts";

export interface PlaywrightLocatorLike {
  click(options?: {
    timeout?: number;
    force?: boolean;
    button?: "left" | "right" | "middle";
    clickCount?: number;
    modifiers?: readonly string[];
    position?: BrowsePoint;
    delay?: number;
  }): Promise<void>;
  fill(value: string, options?: { timeout?: number }): Promise<void>;
  pressSequentially(text: string, options?: { timeout?: number; delay?: number }): Promise<void>;
  press(key: string, options?: { timeout?: number }): Promise<void>;
  hover(options?: {
    timeout?: number;
    force?: boolean;
    modifiers?: readonly string[];
    position?: BrowsePoint;
  }): Promise<void>;
  dragTo(target: PlaywrightLocatorLike, options?: {
    timeout?: number;
    force?: boolean;
    sourcePosition?: BrowsePoint;
    targetPosition?: BrowsePoint;
    steps?: number;
  }): Promise<void>;
  selectOption(values: readonly string[], options?: { timeout?: number }): Promise<string[]>;
  setInputFiles(files: readonly string[], options?: { timeout?: number }): Promise<void>;
  scrollIntoViewIfNeeded(options?: { timeout?: number }): Promise<void>;
  waitFor(options?: { state?: string; timeout?: number }): Promise<void>;
  screenshot(options?: { type?: "png" | "jpeg"; quality?: number; timeout?: number }): Promise<Uint8Array>;
}

export interface PlaywrightConsoleMessageLike {
  type(): string;
  text(): string;
  location(): { url?: string } | undefined;
}

export interface PlaywrightDialogLike {
  type(): string;
  message(): string;
  defaultValue(): string;
  accept(promptText?: string): Promise<void>;
  dismiss(): Promise<void>;
}

export interface PlaywrightRequestLike {
  url(): string;
  method(): string;
  resourceType(): string;
  failure(): { errorText?: string } | null;
}

export interface PlaywrightResponseLike {
  url(): string;
  status(): number;
  request(): PlaywrightRequestLike;
}

export interface PlaywrightDownloadLike {
  suggestedFilename(): string;
  url(): string;
  saveAs(path: string): Promise<void>;
  failure(): Promise<string | null>;
  path(): Promise<string | null>;
}

export interface PlaywrightCookieLike {
  name: string;
  value: string;
  domain: string;
  path: string;
  expires: number;
  httpOnly: boolean;
  secure: boolean;
  sameSite?: "Strict" | "Lax" | "None";
}

export interface PlaywrightContextLike {
  newPage(): Promise<PlaywrightPageLike>;
  pages(): PlaywrightPageLike[];
  cookies(): Promise<PlaywrightCookieLike[]>;
  addCookies(cookies: readonly CookieInput[]): Promise<void>;
  clearCookies(): Promise<void>;
  close(): Promise<void>;
}

export interface PlaywrightPageLike {
  setViewportSize(viewport: BrowseViewport): Promise<void>;
  emulateMedia(options: { colorScheme?: "light" | "dark"; reducedMotion?: "reduce" | "no-preference" }): Promise<void>;
  goto(url: string, options?: { waitUntil?: string; timeout?: number }): Promise<PlaywrightResponseLike | null>;
  goBack(options?: { waitUntil?: string; timeout?: number }): Promise<PlaywrightResponseLike | null>;
  goForward(options?: { waitUntil?: string; timeout?: number }): Promise<PlaywrightResponseLike | null>;
  reload(options?: { waitUntil?: string; timeout?: number }): Promise<PlaywrightResponseLike | null>;
  waitForLoadState(state?: string, options?: { timeout?: number }): Promise<void>;
  waitForTimeout(milliseconds: number): Promise<void>;
  url(): string;
  title(): Promise<string>;
  content(): Promise<string>;
  evaluate<T = unknown>(pageFunction: unknown, arg?: unknown): Promise<T>;
  locator(selector: string): PlaywrightLocatorLike;
  getByRole(role: string, options?: { name?: string; exact?: boolean }): PlaywrightLocatorLike;
  getByText(text: string, options?: { exact?: boolean }): PlaywrightLocatorLike;
  getByLabel(text: string, options?: { exact?: boolean }): PlaywrightLocatorLike;
  getByPlaceholder(text: string, options?: { exact?: boolean }): PlaywrightLocatorLike;
  getByAltText(text: string, options?: { exact?: boolean }): PlaywrightLocatorLike;
  getByTitle(text: string, options?: { exact?: boolean }): PlaywrightLocatorLike;
  getByTestId(testId: string): PlaywrightLocatorLike;
  screenshot(options?: {
    fullPage?: boolean;
    type?: "png" | "jpeg";
    quality?: number;
    timeout?: number;
  }): Promise<Uint8Array>;
  waitForURL(
    url: string | RegExp | ((url: URL) => boolean),
    options?: { timeout?: number },
  ): Promise<void>;
  keyboard: {
    press(key: string): Promise<void>;
    down(key: string): Promise<void>;
    up(key: string): Promise<void>;
  };
  mouse: { wheel(deltaX: number, deltaY: number): Promise<void> };
  on(event: "console", handler: (message: PlaywrightConsoleMessageLike) => void): void;
  on(event: "pageerror", handler: (error: Error) => void): void;
  on(event: "dialog", handler: (dialog: PlaywrightDialogLike) => void): void;
  on(event: "request", handler: (request: PlaywrightRequestLike) => void): void;
  on(event: "response", handler: (response: PlaywrightResponseLike) => void): void;
  on(event: "requestfailed", handler: (request: PlaywrightRequestLike) => void): void;
  on(event: "download", handler: (download: PlaywrightDownloadLike) => void): void;
  on(event: "close", handler: () => void): void;
  isClosed(): boolean;
  close(options?: { runBeforeUnload?: boolean }): Promise<void>;
}

export interface PlaywrightBrowserLike {
  newContext(options?: { viewport?: BrowseViewport }): Promise<PlaywrightContextLike>;
  contexts(): PlaywrightContextLike[];
  close(): Promise<void>;
  isConnected(): boolean;
}

export interface PlaywrightBrowserTypeLike {
  launch(options?: {
    headless?: boolean;
    args?: string[];
    timeout?: number;
    chromiumSandbox?: boolean;
    viewport?: BrowseViewport;
  }): Promise<PlaywrightBrowserLike>;
  connectOverCDP(endpointURL: string, options?: { timeout?: number }): Promise<PlaywrightBrowserLike>;
}

export interface PlaywrightModuleLike {
  chromium?: PlaywrightBrowserTypeLike;
  firefox?: PlaywrightBrowserTypeLike;
  webkit?: PlaywrightBrowserTypeLike;
}

