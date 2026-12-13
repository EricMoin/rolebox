/**
 * Phase 3C — execution-protocol registry boundary validation.
 *
 * A handler is frozen at registration so its capability cannot move afterwards;
 * freezing only pins own data properties, so an accessor or inherited field (or
 * a non-object value) is refused with a descriptive error BEFORE any handler is
 * frozen.
 */
import { describe, expect, it } from "vitest";
import {
  classifyExecutionProtocol,
  createExecutionProtocolRegistry,
  type ExecutionProtocolHandler,
  type OutcomeProtocolHandler,
} from "../../../src/graph/protocol/execution-protocol.ts";

function registryOf(handlers: readonly unknown[]) {
  return createExecutionProtocolRegistry({
    handlers: handlers as readonly ExecutionProtocolHandler[],
  });
}

describe("createExecutionProtocolRegistry — handler shape validation", () => {
  it.each([
    ["null", null, /not an object/],
    ["undefined", undefined, /not an object/],
    ["a primitive", 2, /not an object/],
    ["an array", [], /not an object/],
  ])("refuses %s with a descriptive Error instead of a TypeError", (_name, handler, message) => {
    let caught: unknown;
    try {
      registryOf([handler]);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).name).toBe("Error");
    expect((caught as Error).message).toMatch(message);
  });

  it("refuses an accessor version and leaves every accepted handler unfrozen", () => {
    const good: ExecutionProtocolHandler = { version: 1 };
    const accessorVersion = Object.defineProperty({}, "version", {
      enumerable: true,
      get: () => 2,
    });
    expect(() => registryOf([good, accessorVersion])).toThrow(/own data property/);
    expect(Object.isFrozen(good)).toBe(false);
  });

  it("refuses an inherited version", () => {
    const inherited = Object.create({ version: 2 });
    expect(() => registryOf([inherited])).toThrow(/own data property/);
  });

  it("refuses accessor or inherited capability fields", () => {
    const accessorCompletion = Object.defineProperty({ version: 2 }, "completion", {
      enumerable: true,
      get: () => "accepted-outcome-submission",
    });
    expect(() => registryOf([accessorCompletion])).toThrow(/completion is an accessor/);

    const inheritedCompletion = Object.create({
      completion: "accepted-outcome-submission",
    });
    inheritedCompletion.version = 2;
    expect(() => registryOf([inheritedCompletion])).toThrow(/completion is inherited/);
  });

  it("accepts marker-only and full own-data handlers and freezes them", () => {
    const marker: ExecutionProtocolHandler = { version: 1 };
    const full: OutcomeProtocolHandler = {
      version: 2,
      completion: "accepted-outcome-submission",
      submissionIngress: "graph-scoped-outcome-submission",
      legacyCompletion: "unreachable",
    };
    const registry = registryOf([marker, full]);
    expect(registry.handlers).toEqual([marker, full]);
    expect(Object.isFrozen(marker)).toBe(true);
    expect(Object.isFrozen(full)).toBe(true);
    expect(Object.isFrozen(registry)).toBe(true);
    const verdict = classifyExecutionProtocol(2, registry);
    expect(verdict.kind).toBe("bound");
    if (verdict.kind === "bound") expect(verdict.handler).toBe(full);
  });

  it("refuses a non-object registry input and missing handlers array descriptively", () => {
    expect(() =>
      createExecutionProtocolRegistry(null as unknown as never),
    ).toThrow(/handlers array/);
    expect(() =>
      createExecutionProtocolRegistry({ handlers: undefined as unknown as never }),
    ).toThrow(/handlers array/);
  });
});
