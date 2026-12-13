
/**
 * model-ref tests — the shared, platform-neutral `splitModel` helper extracted
 * from the Pi role switcher (src/platform/adapters/pi/roles/role-switcher.ts).
 *
 * Verifies first-slash semantics: the provider is the segment before the first
 * slash and the model id is everything after it, so multi-segment ids survive
 * intact. Malformed / non-provider-prefixed inputs return null.
 *
 * @module
 */

import { describe, it, expect } from "vitest";
import { resolve } from "node:path";
import { splitModel } from "../../src/platform/model-ref.ts";
import {
  functionDeclarations,
  hasExport,
  hasImportResolvingTo,
  importedBindings,
  parseSourceText,
  readSource,
  resolveRelativeImport,
} from "../helpers/ast-inspect.ts";

describe("splitModel", () => {
  it("splits a single-segment provider/model pair", () => {
    expect(splitModel("anthropic/claude-opus-4.8")).toEqual({
      provider: "anthropic",
      id: "claude-opus-4.8",
    });
  });

  it("uses first-slash semantics so multi-segment model ids stay intact", () => {
    expect(splitModel("openrouter-anthropic/anthropic/claude-opus-4.8")).toEqual({
      provider: "openrouter-anthropic",
      id: "anthropic/claude-opus-4.8",
    });
  });

  it("returns null for a bare model name with no slash", () => {
    expect(splitModel("gpt-4")).toBeNull();
  });

  it("returns null for an empty string", () => {
    expect(splitModel("")).toBeNull();
  });

  it("returns null for undefined", () => {
    expect(splitModel(undefined)).toBeNull();
  });

  it('returns null for the "default" sentinel', () => {
    expect(splitModel("default")).toBeNull();
  });

  it("returns null for a leading-slash (empty provider) input", () => {
    expect(splitModel("/claude-opus-4.8")).toBeNull();
  });

  it("returns null for a trailing-slash (empty model id) input", () => {
    expect(splitModel("anthropic/")).toBeNull();
  });
});

describe("pi role-switcher uses the shared helper", () => {
  const modelRefPath = resolve(import.meta.dirname, "../../src/platform/model-ref.ts");
  const switcherPath = resolve(
    import.meta.dirname,
    "../../src/platform/adapters/pi/roles/role-switcher.ts",
  );
  const switcher = readSource(switcherPath);
  const modelRef = readSource(modelRefPath);

  it("imports splitModel from the shared helper and declares no local copy", () => {
    expect(hasImportResolvingTo(switcher, modelRefPath)).toBe(true);
    const binding = importedBindings(switcher).find((candidate) =>
      candidate.localName === "splitModel" &&
      resolveRelativeImport(candidate.specifier, switcherPath) === modelRefPath
    );
    expect(binding).toMatchObject({ kind: "named", importedName: "splitModel" });
    expect(functionDeclarations(switcher, { name: "splitModel" })).toEqual([]);
  });

  it("keeps splitModel exported as a function from the shared module", () => {
    expect(hasExport(modelRef, "splitModel", { kind: "function" })).toBe(true);
  });

  it("flags a local splitModel declaration in a violating fixture but ignores comments and strings", () => {
    const violating = parseSourceText(
      "function splitModel(model: string): string { return model; }",
    );
    const benign = parseSourceText(
      '// function splitModel() {}\nconst note = "function splitModel() {}";',
    );
    expect(functionDeclarations(violating, { name: "splitModel" })).toHaveLength(1);
    expect(functionDeclarations(benign, { name: "splitModel" })).toEqual([]);
  });
});
