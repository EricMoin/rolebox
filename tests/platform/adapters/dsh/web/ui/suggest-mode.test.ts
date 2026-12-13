/**
 * SuggestDock — mode preference and automatic continuation.
 *
 * Split from the former monolithic suggest.test.ts; shared harness/state lives
 * in ./suggest-fixture.ts.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  allNodes,
  click,
  mount,
  rerender,
  textOf,
  unmount,
} from "../../../../../helpers/dsh-web-ui-harness.ts";
import {
  fx,
  suggest,
  locales,
  preferences,
  SUGGESTION,
  mountDock,
  button,
  modeSelect,
  chooseMode,
  root,
  cardNode,
  confirmAutoButton,
  confirmAutoSubmission,
  fillButton,
  dismissButton,
  settingsPanel,
  descriptionNode,
  settle,
  advance,
  propsFor,
  responseForMode,
  resetSuggestFixture,
  cleanupSuggestFixture,
} from "./suggest-fixture.ts";

beforeEach(resetSuggestFixture);
afterEach(cleanupSuggestFixture);

describe("SuggestDock — mode preference", () => {
  it.each([null, "true", "false"])("migrates the legacy preference %s without enabling full automation", (legacy) => {
    fx.storedPreferences.delete(preferences.COPILOT_MODE_STORAGE_KEY);
    if (legacy !== null) fx.storedPreferences.set(preferences.AUTO_SUGGEST_STORAGE_KEY, legacy);
    mountDock();
    expect(modeSelect().props.value).toBe(legacy === "false" ? "manual" : "auto-advise");
    chooseMode("none");
    expect(preferences.getCopilotMode()).toBe("none");
  });

  it("uses automatic suggestions for an invalid stored mode", () => {
    fx.storedPreferences.set(preferences.COPILOT_MODE_STORAGE_KEY, "invalid");
    mountDock();
    expect(modeSelect().props.value).toBe("auto-advise");
    expect(fx.submissions).toEqual([]);
  });

  it("keeps settings reachable while off and blocks every request", async () => {
    mountDock();
    chooseMode("none");
    await advance(1_000);
    click(button());
    expect(fx.calls).toEqual([]);
    expect(button().props.disabled).toBe(true);
    expect(root().props.tabIndex).toBe(0);
    expect(modeSelect().props.value).toBe("none");
    expect(textOf(descriptionNode())).toContain("Copilot is off");
    chooseMode("manual");
    click(button());
    await settle();
    expect(cardNode()).toBeDefined();
    chooseMode("none");
    expect(cardNode()).toBeUndefined();
    expect(fx.drafts).toEqual([]);
    expect(fx.submissions).toEqual([]);
  });

  it("off cancels a manual request and rejects its late response after re-enabling", async () => {
    fx.autoRespond = false;
    mountDock();
    click(button());
    chooseMode("none");
    expect(fx.calls[0]!.signal!.aborted).toBe(true);
    chooseMode("manual");
    fx.responders[0]!(responseForMode());
    await settle();
    expect(cardNode()).toBeUndefined();
    expect(fx.submissions).toEqual([]);
  });

  it("offers four modes and cancels automatic work in manual mode", async () => {
    mountDock();
    expect(modeSelect().props["aria-label"]).toBe("Copilot mode");
    expect(modeSelect().props.value).toBe("auto-advise");
    expect(allNodes().filter((node) => node.type === "option").map((node) => node.props.value))
      .toEqual(["none", "manual", "auto-advise", "auto-mated"]);
    chooseMode("manual");

    await advance(1_000);
    expect(fx.calls).toHaveLength(0);
    expect(modeSelect().props.value).toBe("manual");
    expect(fx.storedPreferences.get(preferences.COPILOT_MODE_STORAGE_KEY)).toBe("manual");
    expect(button().props.disabled).toBe(false);

    click(button());
    await settle();
    expect(fx.calls).toHaveLength(1);
    expect(JSON.parse(fx.calls[0]!.body!).intent).toBe("manual");
    expect(cardNode()).toBeDefined();
    expect(fx.drafts).toEqual([]);
    expect(fx.submissions).toEqual([]);
  });

  it("persists across session switches and remounts", async () => {
    mountDock();
    chooseMode("manual");
    rerender(propsFor("sess-2"));
    await advance(1_000);
    expect(modeSelect().props.value).toBe("manual");
    expect(fx.calls).toHaveLength(0);

    unmount();
    mountDock("sess-3");
    await advance(1_000);
    expect(modeSelect().props.value).toBe("manual");
    expect(fx.calls).toHaveLength(0);
  });

  it("aborts an automatic request immediately and drops its late response without clearing a manual successor", async () => {
    fx.autoRespond = false;
    mountDock();
    await advance(suggest.SUGGEST_DELAY_MS);
    chooseMode("manual");
    expect(fx.calls[0]!.signal!.aborted).toBe(true);
    expect(button().props.disabled).toBe(false);

    click(button());
    expect(fx.calls).toHaveLength(2);
    expect(JSON.parse(fx.calls[1]!.body!).intent).toBe("manual");
    fx.responders[0]!(responseForMode());
    await settle();
    expect(cardNode()).toBeUndefined();
    expect(button().props["data-state"]).toBe("loading");

    fx.responders[1]!(responseForMode());
    await settle();
    expect(cardNode()).toBeDefined();
    expect(modeSelect().props.value).toBe("manual");
  });

  it("preserves a manual request and its card when automatic suggestions are switched off", async () => {
    fx.autoRespond = false;
    mountDock();
    click(button());
    chooseMode("manual");
    expect(fx.calls[0]!.signal!.aborted).toBe(false);

    fx.responders[0]!(responseForMode());
    await settle();
    expect(cardNode()).toBeDefined();
    expect(modeSelect().props.value).toBe("manual");
    await advance(1_000);
    expect(fx.calls).toHaveLength(1);

    chooseMode("auto-mated");
    chooseMode("manual");
    expect(cardNode()).toBeDefined();
    expect(fx.submissions).toEqual([]);
  });

  it("dismisses an automatic card when switched off and resumes on a later turn after re-enabling", async () => {
    mountDock();
    await advance(suggest.SUGGEST_DELAY_MS);
    expect(cardNode()).toBeDefined();
    chooseMode("manual");
    expect(cardNode()).toBeUndefined();
    fx.host.session.running = true;
    rerender(propsFor());
    fx.host.session.running = false;
    rerender(propsFor());
    await advance(suggest.SUGGEST_DELAY_MS);
    expect(fx.calls).toHaveLength(1);

    chooseMode("auto-advise");
    await advance(suggest.SUGGEST_DELAY_MS);
    expect(fx.calls).toHaveLength(2);
    expect(cardNode()).toBeDefined();
    expect(fx.storedPreferences.get(preferences.COPILOT_MODE_STORAGE_KEY)).toBe("auto-advise");
  });

  it("reacts to preferences changed by another control or tab", async () => {
    mountDock();
    preferences.setCopilotMode("manual");
    expect(modeSelect().props.value).toBe("manual");
    fx.storedPreferences.set(preferences.COPILOT_MODE_STORAGE_KEY, "auto-mated");
    fx.browserEvents.dispatchEvent(Object.assign(new Event("storage"), { key: preferences.COPILOT_MODE_STORAGE_KEY }));
    expect(modeSelect().props.value).toBe("auto-mated");
    fx.storedPreferences.set(preferences.COPILOT_MODE_STORAGE_KEY, "none");
    fx.browserEvents.dispatchEvent(Object.assign(new Event("storage"), { key: preferences.COPILOT_MODE_STORAGE_KEY }));
    await advance(1_000);
    expect(modeSelect().props.value).toBe("none");
    expect(fx.calls).toHaveLength(0);
  });

  it("works for the page when persistent storage is blocked", async () => {
    vi.stubGlobal("localStorage", {
      getItem() { throw new Error("blocked"); },
      setItem() { throw new Error("blocked"); },
    });
    mountDock();
    chooseMode("manual");
    expect(modeSelect().props.value).toBe("manual");
    await advance(1_000);
    expect(fx.calls).toHaveLength(0);
    unmount();
    mountDock();
    expect(modeSelect().props.value).toBe("manual");
    click(button());
    await settle();
    expect(fx.calls).toHaveLength(1);
  });

  it("keeps the page preference when storage can be read but writes fail", () => {
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => fx.storedPreferences.get(key) ?? null,
      setItem() { throw new Error("storage quota"); },
    });
    mountDock();
    chooseMode("none");
    unmount();
    mountDock();
    expect(modeSelect().props.value).toBe("none");
    expect(button().props.disabled).toBe(true);
  });

  it("localizes modes and lets Escape dismiss the card and hover panel", async () => {
    mountDock("sess-1", (key) => locales.zh[key] ?? key);
    expect(modeSelect().props["aria-label"]).toBe("Copilot 模式");
    expect(textOf(modeSelect())).toContain("全自动接续");
    await advance(suggest.SUGGEST_DELAY_MS);
    const preventDefault = vi.fn();
    (root().props.onKeyDown as (event: unknown) => void)({ key: "Escape", preventDefault });
    expect(preventDefault).toHaveBeenCalledOnce();
    expect(cardNode()).toBeUndefined();
    expect(root().props["data-popover-dismissed"]).toBe("true");
    (root().props.onMouseEnter as () => void)();
    expect(root().props["data-popover-dismissed"]).toBeUndefined();
  });
});

describe("SuggestDock — automatic continuation", () => {
  it("keeps automatic continuation running when Escape only closes hover settings", async () => {
    preferences.setCopilotMode("auto-mated");
    fx.autoRespond = false;
    mountDock();
    await advance(suggest.SUGGEST_DELAY_MS);
    (root().props.onKeyDown as (event: unknown) => void)({ key: "Escape", preventDefault() {}, currentTarget: { focus() {} } });
    expect(fx.calls[0]!.signal!.aborted).toBe(false);
    expect(root().props["data-popover-dismissed"]).toBe("true");
    fx.responders[0]!(responseForMode());
    await settle();
    expect(fx.submissions).toEqual([]);
    confirmAutoSubmission();
    expect(fx.submissions).toEqual([SUGGESTION]);
  });

  it("requires a first-use confirmation, then submits automatic suggestions on later turns", async () => {
    preferences.setCopilotMode("auto-mated");
    mountDock();
    expect(textOf(button())).toBe("Auto continue");
    expect(textOf(settingsPanel())).toContain("Generates and sends messages");
    await advance(suggest.SUGGEST_DELAY_MS);
    expect(JSON.parse(fx.calls[0]!.body!).intent).toBe("auto");
    // First automatic answer is held for explicit confirmation; nothing sent yet.
    expect(fx.drafts).toEqual([]);
    expect(fx.submissions).toEqual([]);
    expect(cardNode()).toBeDefined();
    expect(confirmAutoButton()).toBeDefined();
    expect(textOf(confirmAutoButton()!)).toBe("Confirm auto-send");

    confirmAutoSubmission();
    expect(fx.drafts).toEqual([SUGGESTION]);
    expect(fx.submissions).toEqual([SUGGESTION]);
    expect(cardNode()).toBeUndefined();
    await advance(3_000);
    expect(fx.submissions).toHaveLength(1);

    fx.host.session.running = true;
    fx.host.input.phase = "plain";
    rerender(propsFor());
    fx.host.session.running = false;
    rerender(propsFor());
    await advance(suggest.SUGGEST_DELAY_MS);
    expect(fx.submissions).toEqual([SUGGESTION, SUGGESTION]);
    expect(cardNode()).toBeUndefined();
  });

  it("keeps manual requests reviewable in full automation mode", async () => {
    preferences.setCopilotMode("auto-mated");
    mountDock();
    click(button());
    await settle();
    await advance(1_000);
    expect(fx.calls).toHaveLength(1);
    expect(JSON.parse(fx.calls[0]!.body!).intent).toBe("manual");
    expect(cardNode()).toBeDefined();
    expect(fx.submissions).toEqual([]);
    click(fillButton());
    expect(fx.drafts).toEqual([SUGGESTION]);
    expect(fx.submissions).toEqual([]);
  });

  it("does not restart automation after dismissing a preserved manual card", async () => {
    preferences.setCopilotMode("manual");
    mountDock();
    click(button());
    await settle();
    chooseMode("auto-mated");
    click(dismissButton());
    fx.host.input.draft = "Wait";
    rerender(propsFor());
    fx.host.input.draft = "";
    rerender(propsFor());
    await advance(1_000);
    expect(fx.calls).toHaveLength(1);
    expect(fx.submissions).toEqual([]);
  });

  it.each(["none", "disabled"] as const)("does not submit or repeat an automatic %s", async (outcome) => {
    fx.mode = outcome;
    preferences.setCopilotMode("auto-mated");
    mountDock();
    await advance(3_000);
    expect(fx.calls).toHaveLength(1);
    expect(fx.drafts).toEqual([]);
    expect(fx.submissions).toEqual([]);
    expect(cardNode()).toBeUndefined();
  });

  it("does not promote an automatic suggestion already shown into a sent message", async () => {
    mountDock();
    await advance(suggest.SUGGEST_DELAY_MS);
    expect(cardNode()).toBeDefined();
    chooseMode("auto-mated");
    expect(cardNode()).toBeUndefined();
    expect(fx.submissions).toEqual([]);
    await advance(suggest.SUGGEST_DELAY_MS);
    expect(fx.calls).toHaveLength(2);
    // The first auto-mated answer still waits for the user's confirmation.
    expect(fx.submissions).toEqual([]);
    expect(confirmAutoButton()).toBeDefined();
    confirmAutoSubmission();
    expect(fx.submissions).toEqual([SUGGESTION]);
  });

  it("cancels and replaces an automatic request when switching between automatic modes", async () => {
    fx.autoRespond = false;
    mountDock();
    await advance(suggest.SUGGEST_DELAY_MS);
    chooseMode("auto-mated");
    expect(fx.calls[0]!.signal!.aborted).toBe(true);
    await advance(suggest.SUGGEST_DELAY_MS);
    expect(fx.calls).toHaveLength(2);
    fx.responders[0]!(responseForMode());
    await settle();
    expect(fx.submissions).toEqual([]);
    expect(button().props["data-state"]).toBe("loading");
    fx.responders[1]!(responseForMode());
    await settle();
    expect(fx.submissions).toEqual([]);
    confirmAutoSubmission();
    expect(fx.submissions).toEqual([SUGGESTION]);
  });

  it.each(["none", "manual", "auto-advise"] as const)("drops full automation's late answer after switching to %s", async (nextMode) => {
    fx.autoRespond = false;
    preferences.setCopilotMode("auto-mated");
    mountDock();
    await advance(suggest.SUGGEST_DELAY_MS);
    chooseMode(nextMode);
    expect(fx.calls[0]!.signal!.aborted).toBe(true);
    fx.responders[0]!(responseForMode());
    await settle();
    expect(fx.submissions).toEqual([]);
    expect(fx.drafts).toEqual([]);
  });

  it("leaves an existing text draft or attachments untouched", async () => {
    preferences.setCopilotMode("auto-mated");
    fx.host.input.draft = "My message";
    mountDock();
    await advance(1_000);
    expect(fx.calls).toEqual([]);
    fx.host.input.draft = "";
    fx.host.input.attachmentIds = ["attachment-1"];
    rerender(propsFor());
    await advance(1_000);
    expect(fx.calls).toEqual([]);
    expect(button().props.disabled).toBe(true);
    expect(textOf(descriptionNode())).toContain("The composer has your attachments");
    expect(fx.host.input.attachmentIds).toEqual(["attachment-1"]);
    expect(fx.drafts).toEqual([]);
    expect(fx.submissions).toEqual([]);
  });

  it.each(["draft", "attachment", "revision", "session", "running", "phase", "unmount"])("drops an automatic answer after %s invalidation", async (change) => {
    fx.autoRespond = false;
    preferences.setCopilotMode("auto-mated");
    mountDock();
    await advance(suggest.SUGGEST_DELAY_MS);
    if (change === "draft") fx.host.input.draft = "Wait";
    if (change === "attachment") fx.host.input.attachmentIds = ["attachment-1"];
    if (change === "revision") fx.host.input.draftRev += 2;
    if (change === "running") fx.host.session.running = true;
    if (change === "phase") fx.host.input.phase = "submitting";
    if (change === "unmount") unmount();
    else rerender(propsFor(change === "session" ? "sess-2" : "sess-1"));
    expect(fx.calls[0]!.signal!.aborted).toBe(true);
    fx.responders[0]!(responseForMode());
    await settle();
    expect(fx.submissions).toEqual([]);
    expect(fx.drafts).toEqual([]);
  });

  it("shows a card when the host does not provide a submit action", async () => {
    preferences.setCopilotMode("auto-mated");
    const props = propsFor() as { inputActions: { submit?: () => void } };
    delete props.inputActions.submit;
    mount(suggest.SuggestDock as unknown as (props: unknown) => unknown, props);
    await advance(suggest.SUGGEST_DELAY_MS);
    expect(cardNode()).toBeDefined();
    expect(fx.drafts).toEqual([]);
    expect(fx.submissions).toEqual([]);
  });

  it("does not retry a failed submission or clear the host's restored draft", async () => {
    preferences.setCopilotMode("auto-mated");
    const props = propsFor() as { inputActions: { submit(): void } };
    props.inputActions.submit = vi.fn(() => { throw new Error("admission failed"); });
    mount(suggest.SuggestDock as unknown as (props: unknown) => unknown, props);
    await advance(3_000);
    expect(confirmAutoButton()).toBeDefined();
    confirmAutoSubmission();
    expect(props.inputActions.submit).toHaveBeenCalledOnce();
    expect(fx.calls).toHaveLength(1);
    expect(fx.host.input.draft).toBe(SUGGESTION);
    expect(fx.drafts).toEqual([SUGGESTION]);
    expect(fx.submissions).toEqual([]);
  });
});
