/**
 * Shared harness and state fixture for the split SuggestDock test files.
 *
 * Install order is load-bearing: {@link installReactHarness} runs before the
 * dynamic component imports below. Each Vitest test file gets its own isolated
 * module instance, so the mutable {@link fx} state never leaks across files.
 *
 * @module
 */

import { expect, vi } from "vitest";
import {
  allNodes,
  byClass,
  click,
  installReactHarness,
  mount,
  rerender,
  textOf,
  unmount,
  type VNode,
} from "../../../../../helpers/dsh-web-ui-harness.ts";
import type { CopilotMode } from "../../../../../../src/platform/adapters/dsh/web/ui/suggest-preferences.ts";

// ── Module mocks + module under test (dynamic import: mocks must precede) ─

installReactHarness();

export const suggest = await import("../../../../../../src/platform/adapters/dsh/web/ui/suggest-dock.tsx");
export const css = await import("../../../../../../src/platform/adapters/dsh/web/ui/suggest-dock.css.ts");
export const loadingCss = await import("../../../../../../src/platform/adapters/dsh/web/ui/loading-indicator.css.ts");
export const locales = await import("../../../../../../src/platform/adapters/dsh/web/ui/suggest-locales.ts");
export const preferences = await import("../../../../../../src/platform/adapters/dsh/web/ui/suggest-preferences.ts");

// ── Host snapshot + props ──────────────────────────────────────────────────

export interface HostSession {
  running: boolean;
  blank: boolean;
  subagent: unknown;
}

export interface HostInput {
  draft: string;
  phase: string;
  attachmentIds: string[];
  draftRev: number;
}

/** A locale-seat fake; the component falls back to English when absent. */
export type TSeat = (key: string, params?: Record<string, unknown>) => string;

export interface Call {
  url: string;
  method: string;
  body: string | null;
  credentials: RequestCredentials | undefined;
  signal: AbortSignal | undefined;
}

type ResponseMode = "suggested" | "none" | "disabled";

export const SUGGESTION = "Ship it and verify the result.";

interface SuggestState {
  storedPreferences: Map<string, string>;
  browserEvents: EventTarget;
  host: { session: HostSession; input: HostInput };
  /** Every composer write and submit, in order. */
  drafts: string[];
  submissions: string[];
  mode: ResponseMode;
  autoRespond: boolean;
  calls: Call[];
  responders: Array<(res: Response) => void>;
}

export const fx: SuggestState = {
  storedPreferences: new Map<string, string>(),
  browserEvents: new EventTarget(),
  host: {
    session: { running: false, blank: false, subagent: null },
    input: { draft: "", phase: "plain", attachmentIds: [], draftRev: 0 },
  },
  drafts: [],
  submissions: [],
  mode: "suggested",
  autoRespond: true,
  calls: [],
  responders: [],
};

/**
 * Compose the props the renderer hands a session-scope slot entry. The two
 * selector seats close over the mutable `fx.host` snapshot; `setDraft` writes
 * it and re-renders, exactly like the composer's own input store.
 */
export function propsFor(sessionId = "sess-1", t?: TSeat): unknown {
  return {
    sessionId,
    useSession: (selector: (state: HostSession) => unknown) => selector(fx.host.session),
    useInput: (selector: (state: HostInput) => unknown) => selector(fx.host.input),
    ...(t === undefined ? {} : { t }),
    inputActions: {
      setDraft(text: string) {
        fx.drafts.push(text);
        fx.host.input.draft = text;
        fx.host.input.draftRev += 1;
        rerender(propsFor(sessionId, t));
      },
      submit() {
        fx.submissions.push(fx.host.input.draft);
        fx.host.input.draft = "";
        fx.host.input.phase = "submitting";
        rerender(propsFor(sessionId, t));
      },
    },
  };
}

export function mountDock(sessionId = "sess-1", t?: TSeat): void {
  mount(suggest.SuggestDock as unknown as (props: unknown) => unknown, propsFor(sessionId, t));
}

// ── fetch double ───────────────────────────────────────────────────────────

export function fakeResponse(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as Response;
}

export function responseForMode(): Response {
  if (fx.mode === "disabled") {
    return fakeResponse(200, { ok: true, status: "disabled", reason: "not-enabled" });
  }
  if (fx.mode === "none") return fakeResponse(200, { ok: true, status: "none" });
  return fakeResponse(200, {
    ok: true,
    status: "suggested",
    text: SUGGESTION,
    model: "example-provider/example-model",
    ms: 12,
  });
}

globalThis.fetch = ((input: unknown, init?: RequestInit) => {
  const signal = init?.signal ?? undefined;
  fx.calls.push({
    url: String(input),
    method: (init?.method ?? "GET").toUpperCase(),
    body: typeof init?.body === "string" ? init.body : null,
    credentials: init?.credentials,
    signal,
  });
  if (fx.autoRespond) return Promise.resolve(responseForMode());
  // Gated mode: the request stays pending until the test resolves it. The
  // component still observes `signal.aborted`, so a late resolution is a
  // faithful "provider ignored the abort" case.
  return new Promise<Response>((resolve) => {
    fx.responders.push((res) => resolve(res));
  });
}) as typeof fetch;

// ── Fixtures and helpers ───────────────────────────────────────────────────

export function button(): VNode {
  return byClass(css.suggestClass.button)[0]!;
}

export function modeSelect(): VNode {
  return allNodes().find((node) => node.type === "select")!;
}

export function chooseMode(value: CopilotMode): void {
  (modeSelect().props.onChange as (event: unknown) => void)({ currentTarget: { value } });
}

/** The mounted root (its `data-has-suggestion` / `data-notice` attributes drive the CSS). */
export function root(): VNode {
  return byClass(css.suggestClass.root)[0]!;
}

/** The open hint card, or `undefined` when none is rendered. */
export function cardNode(): VNode | undefined {
  return byClass(css.suggestClass.card)[0];
}

/** The card's first-use auto-send confirmation action (auto-mated only). */
export function confirmAutoButton(): VNode | undefined {
  return byClass(css.suggestClass.cardFill).find(
    (node) => node.props["data-action"] === "auto-confirm",
  );
}

/** Confirm first-use auto-send and let the component submit the held draft. */
export function confirmAutoSubmission(): void {
  const node = confirmAutoButton();
  expect(node).toBeDefined();
  click(node!);
}

/** The card's Fill action (never the auto-confirm action). */
export function fillButton(): VNode {
  return byClass(css.suggestClass.cardFill).find(
    (node) => node.props["data-action"] !== "auto-confirm",
  )!;
}

/** The card's Dismiss action. */
export function dismissButton(): VNode {
  return byClass(css.suggestClass.cardDismiss)[0]!;
}

export function settingsPanel(): VNode {
  return byClass(css.suggestClass.tip)[0]!;
}

export function descriptionNode(): VNode {
  return allNodes().find((node) => node.props.id === button().props["aria-describedby"])!;
}

export function noticeNode(): VNode | undefined {
  return byClass(css.suggestClass.notice)[0];
}

/** Flush the microtask chain (fetch → json → setState). */
export async function settle(): Promise<void> {
  for (let i = 0; i < 40; i++) await Promise.resolve();
}

/** Advance the fake clock, flushing the microtasks the timer callback starts. */
export async function advance(ms: number): Promise<void> {
  await vi.advanceTimersByTimeAsync(ms);
  await settle();
}

export function resetSuggestFixture(): void {
  vi.useFakeTimers();
  fx.storedPreferences.clear();
  fx.browserEvents = new EventTarget();
  vi.stubGlobal("window", fx.browserEvents);
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => fx.storedPreferences.get(key) ?? null,
    setItem: (key: string, value: string) => fx.storedPreferences.set(key, value),
  });
  preferences.setCopilotMode("auto-advise");
  fx.host = {
    session: { running: false, blank: false, subagent: null },
    input: { draft: "", phase: "plain", attachmentIds: [], draftRev: 0 },
  };
  fx.mode = "suggested";
  fx.autoRespond = true;
  fx.calls.length = 0;
  fx.drafts.length = 0;
  fx.submissions.length = 0;
  fx.responders = [];
}

export function cleanupSuggestFixture(): void {
  unmount();
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
}
