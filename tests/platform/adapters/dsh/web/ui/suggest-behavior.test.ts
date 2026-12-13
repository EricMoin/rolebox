/**
 * SuggestDock — hint-card behavior, lifecycle and CSS contract.
 *
 * Split from the former monolithic suggest.test.ts; shared harness/state lives
 * in ./suggest-fixture.ts.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  allNodes,
  byClass,
  childNodes,
  click,
  currentTree,
  rerender,
  textOf,
  unmount,
  walk,
  type VNode,
} from "../../../../../helpers/dsh-web-ui-harness.ts";
import {
  expectCssContains,
  expectCssExcludes,
  expectReducedMotionMedia,
} from "../../../../../helpers/dsh-web-css-posture.ts";
import {
  fx,
  type TSeat,
  suggest,
  css,
  loadingCss,
  locales,
  SUGGESTION,
  mountDock,
  button,
  root,
  cardNode,
  fillButton,
  dismissButton,
  settingsPanel,
  descriptionNode,
  noticeNode,
  settle,
  advance,
  propsFor,
  fakeResponse,
  responseForMode,
  resetSuggestFixture,
  cleanupSuggestFixture,
} from "./suggest-fixture.ts";

beforeEach(resetSuggestFixture);
afterEach(cleanupSuggestFixture);

describe("SuggestDock", () => {
  it("preserves the visible suggestion while requesting its replacement", async () => {
    mountDock();
    await advance(suggest.SUGGEST_DELAY_MS);
    fx.autoRespond = false;
    click(button());
    expect(cardNode()).toBeDefined();
    expect(textOf(cardNode())).toContain(SUGGESTION);
    expect(cardNode()!.props["aria-busy"]).toBe(true);
    expect(settingsPanel().props["data-hidden"]).toBe("true");
    fx.responders[0]!(fakeResponse(200, { ok: true, status: "suggested", text: "Try the updated flow." }));
    await settle();
    expect(textOf(cardNode())).toContain("Try the updated flow.");
    expect(textOf(cardNode())).not.toContain(SUGGESTION);
    expect(cardNode()!.props["aria-busy"]).toBeUndefined();
  });

  it.each(["fill", "dismiss", "escape"])("cancels a pending replacement on %s and keeps settings closed", async (action) => {
    mountDock();
    await advance(suggest.SUGGEST_DELAY_MS);
    fx.autoRespond = false;
    click(button());
    if (action === "fill") click(fillButton());
    if (action === "dismiss") click(dismissButton());
    if (action === "escape") {
      (root().props.onKeyDown as (event: unknown) => void)({ key: "Escape", preventDefault() {}, currentTarget: { focus() {} } });
    }
    expect(fx.calls[1]!.signal!.aborted).toBe(true);
    expect(cardNode()).toBeUndefined();
    expect(root().props["data-popover-dismissed"]).toBe("true");
    fx.responders[0]!(responseForMode());
    await settle();
    expect(cardNode()).toBeUndefined();
    expect(fx.drafts).toEqual(action === "fill" ? [SUGGESTION] : []);
  });

  it("replaces a refreshed card with a manual miss notice without revealing settings", async () => {
    mountDock();
    await advance(suggest.SUGGEST_DELAY_MS);
    fx.mode = "none";
    click(button());
    await settle();
    expect(cardNode()).toBeUndefined();
    expect(textOf(noticeNode())).toContain("No suggestion right now");
    expect(settingsPanel().props["data-hidden"]).toBe("true");
  });

  it("requests a suggestion with the same-origin POST contract without writing the composer", async () => {
    mountDock();
    await advance(suggest.SUGGEST_DELAY_MS);

    expect(fx.calls).toHaveLength(1);
    expect(fx.calls[0]!.url).toBe("/rolebox/copilot/suggest");
    expect(fx.calls[0]!.method).toBe("POST");
    expect(fx.calls[0]!.credentials).toBe("same-origin");
    expect(JSON.parse(fx.calls[0]!.body!)).toEqual({
      session: "sess-1",
      intent: "auto",
    });

    // The response is held as a suggestion: the composer is untouched.
    expect(fx.drafts).toHaveLength(0);
    expect(fx.host.input.draft).toBe("");
  });

  it("renders a suggested response as an accessible hint card with Fill and Dismiss actions", async () => {
    mountDock();
    await advance(suggest.SUGGEST_DELAY_MS);

    const card = cardNode()!;
    expect(card).toBeDefined();
    expect(card.props.role).toBe("group");
    expect(card.props["aria-label"]).toBe("Suggestion");
    expect(card.props["aria-live"]).toBe("polite");
    expect(textOf(card)).toContain(SUGGESTION);
    expect(textOf(card)).not.toContain("Copilot mode");
    const cardControls: VNode[] = [];
    walk(card, (node) => {
      if (node.type === "select") cardControls.push(node);
    });
    expect(cardControls).toEqual([]);

    // Two real buttons, not a synthetic click target.
    expect(fillButton().type).toBe("button");
    expect(dismissButton().type).toBe("button");
    expect(textOf(fillButton())).toBe("Fill");
    expect(textOf(dismissButton())).toBe("Dismiss");
  });

  it("keeps the idle pill and hides settings while the suggestion card is open", async () => {
    mountDock();
    await advance(suggest.SUGGEST_DELAY_MS);

    // The pill keeps its idle label/click while the card is open and gains the
    // accent attribute.
    expect(root().props["data-has-suggestion"]).toBe("true");
    expect(button().props["data-state"]).toBe("idle");
    expect(textOf(button())).toBe("Suggest");
    expect(button().props.disabled).toBe(false);

    expect(settingsPanel().props["data-hidden"]).toBe("true");
    expect(button().props["aria-describedby"]).toBeUndefined();
  });

  it("renders only mode settings in the hover panel", () => {
    mountDock();

    expect(textOf(button())).toBe("Suggest");
    expect(button().props.title).toBeUndefined();
    expect(button().props["aria-label"]).toBe("Suggest the next message");
    expect(button().props.disabled).toBe(false);
    expect(cardNode()).toBeUndefined();
    expect(root().props["data-has-suggestion"]).toBeUndefined();

    const tip = settingsPanel();
    expect(tip).toBeDefined();
    expect(tip.props.role).toBe("group");
    expect(tip.props["data-hidden"]).toBeUndefined();
    expect(button().props["aria-describedby"]).toBeUndefined();
    expect(textOf(tip)).toContain("Copilot mode");
    expect(textOf(tip)).not.toContain("Suggest the next message");
    expect(allNodes().some((node) => node.props.role === "tooltip")).toBe(false);
  });

  it("shows the shared loader, keeps the loading label and marks the pill busy", async () => {
    fx.autoRespond = false;
    mountDock();
    click(button());

    expect(button().props["data-state"]).toBe("loading");
    // Loading keeps the button natively enabled (with aria-disabled) so focus
    // is not dropped to <body> and Escape keeps reaching the root.
    expect(button().props.disabled).toBe(false);
    expect(button().props["aria-disabled"]).toBe(true);
    expect(button().props["aria-busy"]).toBe(true);
    expect(textOf(button())).toContain("Suggesting");
    expect(button().props["aria-label"]).toBe("Generating a suggestion");
    const loaders = byClass(loadingCss.loadingIndicatorClass.spinner);
    expect(loaders).toHaveLength(1);
    expect(loaders[0]!.type).toBe("svg");
    expect(loaders[0]!.props["data-state"]).toBe("ongoing");
    expect(loaders[0]!.props["aria-hidden"]).toBe("true");
    expect(loaders[0]!.props.width).toBe(14);
    // The sparkle is replaced while loading: the glyph seat now holds the
    // actual shared-loader svg vnode.
    const glyphSeat = byClass(css.suggestClass.glyph)[0]!;
    const glyphChild = childNodes(glyphSeat)[0] as VNode;
    expect(glyphChild.type).toBe("svg");
    expect(glyphChild.props["data-state"]).toBe("ongoing");

    fx.responders[0]!(responseForMode());
    await settle();
    expect(button().props["aria-busy"]).toBeUndefined();
    expect(button().props.disabled).toBe(false);
    expect(button().props["aria-disabled"]).toBeUndefined();
    expect(byClass(loadingCss.loadingIndicatorClass.spinner)).toHaveLength(0);
    const restoredGlyph = childNodes(byClass(css.suggestClass.glyph)[0]!)[0] as VNode;
    expect((restoredGlyph.type as { name?: string }).name).toBe("SuggestGlyph");
    // The localized loading label stays in the copy table.
    expect(locales.zh["label.loading"]).toBe("生成中");
  });

  it("does not request or fill while the user already has draft text", async () => {
    fx.host.input.draft = "I already typed this";
    mountDock();
    await advance(suggest.SUGGEST_DELAY_MS * 4);

    expect(fx.calls).toHaveLength(0);
    expect(fx.drafts).toHaveLength(0);
    expect(fx.host.input.draft).toBe("I already typed this");
    expect(cardNode()).toBeUndefined();
    // The user owns the draft: the button cannot overwrite it.
    expect(button().props["aria-label"]).toBe("Suggestion unavailable");
    expect(textOf(button())).toBe("Suggest");
    expect(textOf(descriptionNode())).toContain(
      "The composer already has your text - it is never overwritten.",
    );
    expect(button().props.disabled).toBe(true);
    click(button());
    await advance(suggest.SUGGEST_DELAY_MS);
    expect(fx.calls).toHaveLength(0);
  });

  it("aborts the request when the user types before the response and drops the stale answer", async () => {
    fx.autoRespond = false;
    mountDock();
    await advance(suggest.SUGGEST_DELAY_MS);
    expect(fx.calls).toHaveLength(1);
    // Loading is conveyed by the pill without replacing the settings content.
    expect(textOf(button())).toBe("Suggesting");
    expect(button().props["aria-label"]).toBe("Generating a suggestion");
    expect(textOf(settingsPanel())).toContain("Copilot mode");
    const signal = fx.calls[0]!.signal!;
    expect(signal.aborted).toBe(false);

    // The user starts typing: the effect cleanup must abort in-flight work.
    fx.host.input.draft = "Wait, instead";
    rerender(propsFor());
    expect(signal.aborted).toBe(true);

    // A provider that ignored the abort and answered late must not be applied.
    fx.responders[0]!(responseForMode());
    await settle();
    expect(fx.drafts).toHaveLength(0);
    expect(fx.host.input.draft).toBe("Wait, instead");
    expect(cardNode()).toBeUndefined();
    expect(button().props.disabled).toBe(true);
  });

  it("asks at most once per idle, even after a none result and a draft keystroke", async () => {
    fx.mode = "none";
    mountDock();
    await advance(suggest.SUGGEST_DELAY_MS);
    expect(fx.calls).toHaveLength(1);

    // Long after the miss, and after the user typed then erased, the SAME idle
    // must not ask again.
    await advance(3_000);
    fx.host.input.draft = "h";
    rerender(propsFor());
    fx.host.input.draft = "";
    rerender(propsFor());
    await advance(3_000);

    expect(fx.calls).toHaveLength(1);
    expect(fx.drafts).toHaveLength(0);
    expect(cardNode()).toBeUndefined();

    // The button is the explicit re-ask path: an idle click asks once more.
    click(button());
    await advance(suggest.SUGGEST_DELAY_MS);
    expect(fx.calls).toHaveLength(2);
  });

  it("stops requesting the session after a disabled response", async () => {
    fx.mode = "disabled";
    mountDock();
    await advance(suggest.SUGGEST_DELAY_MS);
    expect(fx.calls).toHaveLength(1);
    expect(fx.drafts).toHaveLength(0);
    expect(cardNode()).toBeUndefined();

    // The feature is off for this role/profile: neither the button nor another
    // idle/keystroke round trip may reach the route again.
    click(button());
    await advance(1_000);
    fx.host.input.draft = "x";
    rerender(propsFor());
    fx.host.input.draft = "";
    rerender(propsFor());
    await advance(1_000);

    expect(fx.calls).toHaveLength(1);
    expect(button().props.disabled).toBe(true);
  });

  it("Fill writes the draft once and closes the card", async () => {
    mountDock();
    await advance(suggest.SUGGEST_DELAY_MS);
    expect(cardNode()).toBeDefined();

    click(fillButton());

    expect(fx.drafts).toEqual([SUGGESTION]);
    expect(fx.host.input.draft).toBe(SUGGESTION);
    expect(cardNode()).toBeUndefined();
    expect(root().props["data-has-suggestion"]).toBeUndefined();
    // Filled draft is the user's now: the pill is inert and never clears it.
    expect(button().props["aria-label"]).toBe("Suggestion unavailable");
    expect(textOf(descriptionNode())).toContain(
      "The composer already has your text - it is never overwritten.",
    );

    // Filling is not a new idle: no automatic request follows.
    await advance(3_000);
    expect(fx.calls).toHaveLength(1);
  });

  it("Dismiss closes the card without writing the draft and never re-offers it that idle", async () => {
    mountDock();
    await advance(suggest.SUGGEST_DELAY_MS);
    expect(cardNode()).toBeDefined();

    click(dismissButton());

    expect(fx.drafts).toHaveLength(0);
    expect(fx.host.input.draft).toBe("");
    expect(cardNode()).toBeUndefined();
    expect(root().props["data-has-suggestion"]).toBeUndefined();
    expect(button().props["aria-label"]).toBe("Suggest the next message");
    expect(button().props.disabled).toBe(false);

    await advance(3_000);
    expect(cardNode()).toBeUndefined();
    expect(fx.calls).toHaveLength(1);
  });

  it("hides the card the moment the user types and keeps it gone for that idle", async () => {
    mountDock();
    await advance(suggest.SUGGEST_DELAY_MS);
    expect(cardNode()).toBeDefined();

    fx.host.input.draft = "let me write";
    rerender(propsFor());

    expect(cardNode()).toBeUndefined();
    expect(root().props["data-has-suggestion"]).toBeUndefined();
    expect(fx.drafts).toHaveLength(0);

    // Erasing the text does not bring the dismissed suggestion back.
    fx.host.input.draft = "";
    rerender(propsFor());
    await advance(3_000);
    expect(cardNode()).toBeUndefined();
    expect(fx.calls).toHaveLength(1);
  });

  it("clears the card when a new turn starts", async () => {
    mountDock();
    await advance(suggest.SUGGEST_DELAY_MS);
    expect(cardNode()).toBeDefined();

    fx.host.session.running = true;
    rerender(propsFor());
    expect(cardNode()).toBeUndefined();
    expect(root().props["data-has-suggestion"]).toBeUndefined();

    // The next idle is a new opportunity: the automatic path may ask again.
    fx.host.session.running = false;
    rerender(propsFor());
    await advance(suggest.SUGGEST_DELAY_MS);
    expect(fx.calls).toHaveLength(2);
    expect(cardNode()).toBeDefined();
  });

  it("clears the card when the session changes", async () => {
    mountDock();
    await advance(suggest.SUGGEST_DELAY_MS);
    expect(cardNode()).toBeDefined();

    rerender(propsFor("sess-2"));

    expect(cardNode()).toBeUndefined();
    expect(root().props["data-has-suggestion"]).toBeUndefined();
    expect(fx.calls).toHaveLength(1);
  });

  it("clears the card and its timers on unmount", async () => {
    mountDock();
    await advance(suggest.SUGGEST_DELAY_MS);
    expect(cardNode()).toBeDefined();

    unmount();
    expect(currentTree()).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
    await advance(3_000);
    expect(fx.drafts).toHaveLength(0);
  });

  it("skips blank and subagent sessions", async () => {
    fx.host.session.blank = true;
    mountDock();
    await advance(suggest.SUGGEST_DELAY_MS);
    click(button());
    await advance(suggest.SUGGEST_DELAY_MS);
    expect(fx.calls).toHaveLength(0);
    expect(cardNode()).toBeUndefined();
    expect(button().props.disabled).toBe(true);

    fx.host.session = { running: false, blank: false, subagent: { address: { mode: "continuable" } } };
    mountDock();
    await advance(suggest.SUGGEST_DELAY_MS);
    click(button());
    await advance(suggest.SUGGEST_DELAY_MS);
    expect(fx.calls).toHaveLength(0);
    expect(button().props.disabled).toBe(true);
  });

  it("aborts in flight work and writes nothing after unmount", async () => {
    fx.autoRespond = false;
    mountDock();
    await advance(suggest.SUGGEST_DELAY_MS);
    expect(fx.calls).toHaveLength(1);
    const signal = fx.calls[0]!.signal!;

    unmount();
    expect(signal.aborted).toBe(true);

    fx.responders[0]!(responseForMode());
    await settle();
    expect(fx.drafts).toHaveLength(0);
    expect(fx.host.input.draft).toBe("");
  });

  it("preserves disabled reasons for screen readers", async () => {
    // 1. blank session (no transcript yet)
    fx.host.session.blank = true;
    mountDock();
    expect(button().props.disabled).toBe(true);
    expect(button().props["aria-label"]).toBe("Suggestion unavailable");
    expect(textOf(descriptionNode())).toContain("This session has no conversation yet.");

    // 2. subagent conversation
    fx.host.session = { running: false, blank: false, subagent: { address: { mode: "continuable" } } };
    mountDock();
    expect(textOf(descriptionNode())).toContain("Subagent conversations do not offer suggestions.");

    // 3. feature disabled by config: the host answered `disabled`.
    fx.host.session = { running: false, blank: false, subagent: null };
    fx.mode = "disabled";
    mountDock();
    await advance(suggest.SUGGEST_DELAY_MS);
    expect(cardNode()).toBeUndefined();
    expect(textOf(descriptionNode())).toContain(
      "Copilot draft suggestions are disabled for this role or host.",
    );

    // 4. user-typed draft (never overwritten)
    fx.mode = "suggested";
    fx.host.input.draft = "my own words";
    mountDock();
    expect(textOf(descriptionNode())).toContain(
      "The composer already has your text - it is never overwritten.",
    );
  });

  it("renders the Chinese pill and hint-card copy through the locale seat", async () => {
    const t: TSeat = (key) => locales.zh[key] ?? key;
    mountDock("sess-1", t);

    expect(textOf(button())).toBe("建议");
    expect(button().props["aria-label"]).toBe("建议下一条消息");
    expect(textOf(settingsPanel())).toContain("Copilot 模式");
    expect(textOf(settingsPanel())).not.toContain("让配置的快模型");
    expect(cardNode()).toBeUndefined();

    await advance(suggest.SUGGEST_DELAY_MS);
    // The pill keeps its idle label while the card is open.
    expect(textOf(button())).toBe("建议");
    expect(button().props["aria-label"]).toBe("建议已就绪");
    const card = cardNode()!;
    expect(card.props["aria-label"]).toBe("建议");
    expect(textOf(fillButton())).toBe("填入");
    expect(textOf(dismissButton())).toBe("忽略");
    expect(textOf(card)).toContain(SUGGESTION);
    expect(fx.drafts).toHaveLength(0);

    click(fillButton());
    expect(fx.drafts).toEqual([SUGGESTION]);
    expect(cardNode()).toBeUndefined();
  });

  it("self-mounts namespaced CSS, ships a 28px pill and styles the hint card", () => {
    const cssText = css.suggestCss;
    expectCssContains(cssText, [
      ".rolebox-suggest-button",
      "height: 28px",
      "padding: 0 8px",
      "gap: 6px",
      "font-size: 12px",
      "bottom: calc(100% + 8px)",
      "max-width: 260px",
      ".rolebox-suggest:hover .rolebox-suggest-tip",
      ".rolebox-suggest:focus-within .rolebox-suggest-tip",
      // The hint card: wrapped text at ~300px, two real actions, and no
      // card-only overlay or focus trap (the actions are ordinary <button>
      // elements).
      ".rolebox-suggest-card",
      "max-width: 300px",
      "overflow-wrap: anywhere",
      ".rolebox-suggest-card-fill",
      '.rolebox-suggest[data-has-suggestion="true"] .rolebox-suggest-button',
      // Result cards suppress the separate settings panel.
      '.rolebox-suggest[data-has-result="true"] .rolebox-suggest-tip',
    ]);
    expect(css.suggestClass.cardAction).toBe("rolebox-suggest-card-action");
    expect(css.suggestClass.cardDismiss).toBe("rolebox-suggest-card-dismiss");
    // The old injected/clear state is gone.
    // The old glyph pulse is gone; loading is the shared SVG loader.
    expectCssExcludes(cssText, [
      '[data-state="injected"]',
      "Clear",
      "rolebox-suggest-pulse",
      "@keyframes",
      "animation:",
      "900ms",
    ]);
    expectReducedMotionMedia(cssText);
    expect(css.suggestClass.button).toBe("rolebox-suggest-button");
    expect(css.suggestClass.tip).toBe("rolebox-suggest-tip");
    expect(css.suggestClass.card).toBe("rolebox-suggest-card");
  });
});
