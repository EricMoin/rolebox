/**
 * SuggestDock — intent, manual notices, transport failures and focus retention.
 *
 * Split from the former monolithic suggest.test.ts; shared harness/state lives
 * in ./suggest-fixture.ts.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  click,
  currentTree,
  rerender,
  textOf,
  unmount,
} from "../../../../../helpers/dsh-web-ui-harness.ts";
import {
  fx,
  suggest,
  preferences,
  SUGGESTION,
  mountDock,
  button,
  root,
  cardNode,
  confirmAutoButton,
  dismissButton,
  noticeNode,
  settle,
  advance,
  propsFor,
  fakeResponse,
  resetSuggestFixture,
  cleanupSuggestFixture,
} from "./suggest-fixture.ts";

beforeEach(resetSuggestFixture);
afterEach(cleanupSuggestFixture);

describe("SuggestDock — intent and manual notice", () => {
  it("sends intent auto from the idle timer", async () => {
    mountDock();
    await advance(299);
    expect(fx.calls).toHaveLength(0);
    await advance(1);
    expect(fx.calls).toHaveLength(1);
    expect(JSON.parse(fx.calls[0]!.body!)).toEqual({
      session: "sess-1",
      intent: "auto",
    });
    expect(fx.drafts).toHaveLength(0);
    expect(cardNode()).toBeDefined();
  });

  it("sends intent manual from a click", async () => {
    mountDock();
    // The click is an explicit request even before the idle timer fires.
    click(button());
    await settle();

    expect(fx.calls).toHaveLength(1);
    expect(JSON.parse(fx.calls[0]!.body!)).toEqual({
      session: "sess-1",
      intent: "manual",
    });
    // Manual asks show the card too; only Fill writes the draft.
    expect(fx.drafts).toHaveLength(0);
    expect(cardNode()).toBeDefined();
    expect(textOf(cardNode()!)).toContain(SUGGESTION);
  });

  it("keeps an automatic none silent", async () => {
    fx.mode = "none";
    mountDock();
    await advance(suggest.SUGGEST_DELAY_MS);

    expect(fx.calls).toHaveLength(1);
    expect(JSON.parse(fx.calls[0]!.body!)).toEqual({
      session: "sess-1",
      intent: "auto",
    });
    expect(cardNode()).toBeUndefined();
    expect(root().props["data-notice"]).toBeUndefined();
    expect(noticeNode()).toBeUndefined();
  });

  it("shows a notice for a manual none and clears it after the window", async () => {
    expect(suggest.SUGGEST_NOTICE_MS).toBe(4_000);
    fx.mode = "none";
    mountDock();
    // Spend the idle's one automatic request first, so the only pending request
    // timer left afterwards is the notice's own.
    await advance(suggest.SUGGEST_DELAY_MS);
    expect(root().props["data-notice"]).toBeUndefined();

    click(button());
    await settle();

    expect(fx.calls).toHaveLength(2);
    expect(JSON.parse(fx.calls[1]!.body!)).toEqual({
      session: "sess-1",
      intent: "manual",
    });
    expect(cardNode()).toBeUndefined();
    expect(root().props["data-notice"]).toBe("none");
    expect(noticeNode()!.props.role).toBe("status");
    expect(textOf(noticeNode())).toContain("No suggestion right now");
    expect(textOf(noticeNode())).toContain(
      "Try again after the next turn, or type your own message.",
    );

    (root().props.onMouseEnter as () => void)();

    await advance(suggest.SUGGEST_NOTICE_MS + 50);

    expect(root().props["data-notice"]).toBeUndefined();
    expect(noticeNode()).toBeUndefined();
    expect(root().props["data-popover-dismissed"]).toBe("true");
  });

  it("shows the disabled title and reason for a manual disabled", async () => {
    fx.mode = "disabled";
    mountDock();
    click(button());
    await settle();

    expect(fx.calls).toHaveLength(1);
    expect(JSON.parse(fx.calls[0]!.body!)).toEqual({
      session: "sess-1",
      intent: "manual",
    });
    expect(root().props["data-notice"]).toBe("disabled");
    expect(cardNode()).toBeUndefined();
    expect(button().props["aria-label"]).toBe("Suggestion unavailable");
    expect(textOf(noticeNode())).toContain("Suggestion unavailable");
    expect(textOf(noticeNode())).toContain(
      "Copilot draft suggestions are disabled for this role or host.",
    );

    await advance(suggest.SUGGEST_NOTICE_MS + 50);
    expect(root().props["data-notice"]).toBeUndefined();
  });

  it("clears a manual notice when the user types", async () => {
    fx.mode = "none";
    mountDock();
    click(button());
    await settle();
    expect(root().props["data-notice"]).toBe("none");

    fx.host.input.draft = "let me type instead";
    rerender(propsFor());

    expect(root().props["data-notice"]).toBeUndefined();
    expect(noticeNode()).toBeUndefined();
  });

  it("clears a manual notice when a new turn starts", async () => {
    fx.mode = "none";
    mountDock();
    click(button());
    await settle();
    expect(root().props["data-notice"]).toBe("none");

    fx.host.session.running = true;
    rerender(propsFor());

    expect(root().props["data-notice"]).toBeUndefined();
  });

  it("clears a manual notice when the session changes", async () => {
    fx.mode = "none";
    mountDock();
    click(button());
    await settle();
    expect(root().props["data-notice"]).toBe("none");

    rerender(propsFor("sess-2"));

    expect(root().props["data-notice"]).toBeUndefined();
  });

  it("clears the notice timer on unmount", async () => {
    fx.mode = "none";
    mountDock();
    click(button());
    await settle();
    expect(root().props["data-notice"]).toBe("none");

    unmount();
    // Both the idle timer and the notice timer are cleared on unmount.
    expect(vi.getTimerCount()).toBe(0);
    await advance(suggest.SUGGEST_NOTICE_MS + 50);
    expect(currentTree()).toBeNull();
  });
});

describe("SuggestDock — error notices, deadline and focus retention", () => {
  it("shows a retryable error notice for a manual HTTP failure", async () => {
    const originalFetch = globalThis.fetch;
    let requests = 0;
    globalThis.fetch = ((_input: unknown, _init?: RequestInit) => {
      requests += 1;
      return Promise.resolve(fakeResponse(503, { ok: false, error: "down" }));
    }) as typeof fetch;
    try {
      mountDock();
      click(button());
      await settle();

      expect(root().props["data-notice"]).toBe("error");
      expect(noticeNode()!.props.role).toBe("status");
      expect(textOf(noticeNode())).toContain("HTTP 503");
      expect(textOf(noticeNode())).toContain("Click Suggest to try again");
      // The pill returns to idle and remains re-clickable for retry.
      expect(button().props["data-state"]).toBe("idle");
      expect(button().props.disabled).toBe(false);
      expect(button().props["aria-disabled"]).toBeUndefined();
      click(button());
      await settle();
      expect(requests).toBe(2);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("keeps automatic HTTP failures silent", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => fakeResponse(500, { ok: false, error: "down" })) as typeof fetch;
    try {
      mountDock();
      await advance(suggest.SUGGEST_DELAY_MS);
      expect(root().props["data-notice"]).toBeUndefined();
      expect(noticeNode()).toBeUndefined();
      expect(cardNode()).toBeUndefined();
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("shows a network notice for a manual transport error and stays silent for a true abort", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (() => Promise.reject(new TypeError("Failed to fetch"))) as typeof fetch;
    try {
      mountDock();
      click(button());
      await settle();
      expect(root().props["data-notice"]).toBe("error");
      expect(textOf(noticeNode())).toContain("Network unavailable");
    } finally {
      globalThis.fetch = originalFetch;
    }

    // A component abort (user typed / session changed) stays silent.
    globalThis.fetch = ((_input: unknown, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
        }, { once: true });
      })) as typeof fetch;
    try {
      mountDock();
      click(button());
      fx.host.input.draft = "typing";
      rerender(propsFor());
      await settle();
      expect(root().props["data-notice"]).toBeUndefined();
      expect(noticeNode()).toBeUndefined();
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("bounds a hung manual request with a deadline and reports a timeout notice", async () => {
    const originalFetch = globalThis.fetch;
    let receivedSignal: AbortSignal | undefined;
    globalThis.fetch = ((_input: unknown, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        receivedSignal = init?.signal ?? undefined;
        const abort = () => reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
        if (receivedSignal?.aborted) abort();
        else receivedSignal?.addEventListener("abort", abort, { once: true });
      })) as typeof fetch;
    try {
      mountDock();
      click(button());
      expect(receivedSignal).toBeDefined();
      expect(button().props["data-state"]).toBe("loading");
      await advance(suggest.SUGGEST_TIMEOUT_MS);
      await settle();

      expect(receivedSignal!.aborted).toBe(true);
      expect(root().props["data-notice"]).toBe("error");
      expect(textOf(noticeNode())).toContain("timed out");
      expect(button().props["data-state"]).toBe("idle");
      expect(button().props.disabled).toBe(false);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("keeps an automatic timeout silent and returns the pill to idle", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = ((_input: unknown, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal;
        const abort = () => reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
        if (signal?.aborted) abort();
        else signal?.addEventListener("abort", abort, { once: true });
      })) as typeof fetch;
    try {
      mountDock();
      await advance(suggest.SUGGEST_DELAY_MS);
      expect(button().props["data-state"]).toBe("loading");
      await advance(suggest.SUGGEST_TIMEOUT_MS);
      await settle();
      expect(root().props["data-notice"]).toBeUndefined();
      expect(noticeNode()).toBeUndefined();
      expect(button().props["data-state"]).toBe("idle");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("keeps the pill focusable during loading, ignores re-clicks, and lets Escape cancel", async () => {
    fx.autoRespond = false;
    mountDock();
    click(button());

    expect(button().props.disabled).toBe(false);
    expect(button().props["aria-disabled"]).toBe(true);
    expect(root().props.tabIndex).toBe(0);
    click(button());
    expect(fx.calls).toHaveLength(1);

    const preventDefault = vi.fn();
    (root().props.onKeyDown as (event: unknown) => void)({
      key: "Escape",
      preventDefault,
      currentTarget: { focus() {} },
    });
    expect(preventDefault).toHaveBeenCalledOnce();
    expect(fx.calls[0]!.signal!.aborted).toBe(true);
    await settle();
    expect(button().props["data-state"]).toBe("idle");
    expect(button().props["aria-disabled"]).toBeUndefined();
    expect(noticeNode()).toBeUndefined();
  });

  it("does not confirm auto-send when the held card is dismissed", async () => {
    preferences.setCopilotMode("auto-mated");
    mountDock();
    await advance(suggest.SUGGEST_DELAY_MS);
    expect(confirmAutoButton()).toBeDefined();
    click(dismissButton());
    expect(cardNode()).toBeUndefined();
    expect(fx.submissions).toEqual([]);

    // Next idle asks again and still requires confirmation.
    fx.host.session.running = true;
    rerender(propsFor());
    fx.host.session.running = false;
    rerender(propsFor());
    await advance(suggest.SUGGEST_DELAY_MS);
    expect(confirmAutoButton()).toBeDefined();
    expect(fx.submissions).toEqual([]);
  });
});
