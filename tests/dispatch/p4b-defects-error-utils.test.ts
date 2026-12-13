import { describe, expect, it } from "vitest";
import { extractSessionErrorMessage } from "../../src/dispatch/core/error-utils.ts";

describe("extractSessionErrorMessage — readable fallbacks (P4B defects)", () => {
  it("serializes an anonymous circular object with a circular marker instead of [object Object]", () => {
    const cyclic: Record<string, unknown> = { kind: "loop" };
    cyclic.self = cyclic;

    let message: string | undefined;
    expect(() => {
      message = extractSessionErrorMessage(cyclic);
    }).not.toThrow();
    expect(message).toBe('{"kind":"loop","self":"[Circular]"}');
    expect(message).not.toBe("[object Object]");
  });

  it("marks nested cycles without falsely treating shared sibling references as circular", () => {
    const root: Record<string, unknown> = {};
    const child: Record<string, unknown> = { parent: root };
    root.child = child;
    expect(extractSessionErrorMessage(root)).toBe('{"child":{"parent":"[Circular]"}}');

    const shared = { id: 1 };
    expect(extractSessionErrorMessage({ left: shared, right: shared })).toBe(
      '{"left":{"id":1},"right":{"id":1}}',
    );
  });

  it("serializes BigInt payloads without throwing", () => {
    expect(() => extractSessionErrorMessage({ code: 10n })).not.toThrow();
    expect(extractSessionErrorMessage({ code: 10n })).toBe('{"code":"10"}');
  });

  it("falls back to a readable message when serialization itself throws", () => {
    const poisoned = {
      toJSON() {
        throw new Error("toJSON failed");
      },
    };
    let message: string | undefined;
    expect(() => {
      message = extractSessionErrorMessage(poisoned);
    }).not.toThrow();
    expect(message).toBe("Unknown session error");
  });

  it("preserves already-readable error shapes", () => {
    expect(extractSessionErrorMessage(new Error("session broke"))).toBe("session broke");
    expect(extractSessionErrorMessage("  rate limited  ")).toBe("rate limited");
    expect(
      extractSessionErrorMessage({ name: "ProviderError", data: { message: "upstream 503" } }),
    ).toBe("ProviderError: upstream 503");
    expect(extractSessionErrorMessage({ message: "plain message" })).toBe("plain message");
  });
});
