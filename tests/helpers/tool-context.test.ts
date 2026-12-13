import { describe, expect, it } from "vitest";

import { makeToolContext as makeToolContextViaAsset } from "../asset/helpers.ts";
import { makeToolContext } from "./tool-context.ts";

describe("shared tool-context helper", () => {
  it("keeps the asset helpers path as a re-export", () => {
    expect(makeToolContextViaAsset).toBe(makeToolContext);
  });

  it("supplies the canonical defaults and applies overrides", async () => {
    const context = makeToolContext();
    expect(context).toMatchObject({
      sessionID: "test-session",
      messageID: "test-message",
      agent: "",
      directory: process.cwd(),
      worktree: process.cwd(),
    });
    expect(context.abort).toBeInstanceOf(AbortSignal);
    expect(context.abort.aborted).toBe(false);
    expect(() => context.metadata({ title: "x" })).not.toThrow();
    await expect(
      context.ask({ permission: "read", patterns: [], always: [], metadata: {} }),
    ).resolves.toBeUndefined();

    const signal = new AbortController().signal;
    const override = makeToolContext({
      agent: "engineer",
      directory: "/work",
      worktree: "/work-tree",
      abort: signal,
    });
    expect(override.agent).toBe("engineer");
    expect(override.directory).toBe("/work");
    expect(override.worktree).toBe("/work-tree");
    expect(override.abort).toBe(signal);
  });
});
