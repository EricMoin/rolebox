/**
 * DSH asset-load descriptor plumbing — src/platform/adapters/dsh/tools/asset-load-observation.ts.
 *
 * The descriptor is the ONLY structured asset-load shape that may ride a DSH
 * tool result into `meta` and durable session logs. These tests attack the
 * normalization/whitelist boundaries: near-miss loader names, malformed
 * descriptors, path-shaped names, prototype keys, throwing getters and
 * model-visible text preservation.
 */

import { describe, expect, it } from "vitest";
import {
  ROLEBOX_ASSET_LOAD_KEY,
  assetLoadErrorFromToolCode,
  assetLoaderKindOf,
  attachAssetLoadDescriptor,
  extractAssetLoadMeta,
  inferredAssetLoad,
  normalizeAssetLoadName,
  normalizeAssetLoadError,
  normalizeReportedAssetLoad,
  parseAssetLoadDescriptor,
  parseAssetLoadMeta,
  parseAssetLoadValueDescriptor,
} from "../../../../../src/platform/adapters/dsh/tools/asset-load-observation.ts";

describe("asset loader identity", () => {
  it("recognizes only the four exact published rolebox loader names", () => {
    expect(assetLoaderKindOf("load_role_skill")).toEqual({ loader: "role-skill", kind: "skill" });
    expect(assetLoaderKindOf("rb_load_role_skill")).toEqual({ loader: "role-skill", kind: "skill" });
    expect(assetLoaderKindOf("load_reference")).toEqual({ loader: "role-reference", kind: "reference" });
    expect(assetLoaderKindOf("rb_load_reference")).toEqual({ loader: "role-reference", kind: "reference" });
    for (const name of [
      "skill", "load_skill", "role_skill", "load_role_skill_extra", "LOAD_REFERENCE",
      "rb_load_role_skill_", "reference_search", "asset_search", "", " load_reference",
    ]) {
      expect(assetLoaderKindOf(name), name).toBeUndefined();
    }
  });
});

describe("asset name normalization", () => {
  it("strips control/format characters, trims, caps at 200 and never returns an empty name", () => {
    expect(normalizeAssetLoadName("guide")).toBe("guide");
    expect(normalizeAssetLoadName("  nested/guide  ")).toBe("nested/guide");
    expect(normalizeAssetLoadName("a\u0000b\nc\u200bd")).toBe("abcd");
    expect(normalizeAssetLoadName("\u202e\u0000")).toBe("unknown");
    expect(normalizeAssetLoadName("   ")).toBe("unknown");
    expect(normalizeAssetLoadName("")).toBe("unknown");
    const long = normalizeAssetLoadName(`x${"a".repeat(300)}`);
    expect(long).toHaveLength(200);
    expect(long.startsWith("x")).toBe(true);
  });

  it("hashes absolute-path-shaped names deterministically without leaking the path", () => {
    const pathShaped = [
      "/Users/private/role/skills/guide.md",
      "\\\\server\\share\\guide.md",
      "C:\\private\\guide.md",
      "file:///private/guide.md",
    ];
    for (const value of pathShaped) {
      const normalized = normalizeAssetLoadName(value);
      expect(normalized, value).toMatch(/^~name\/[a-f0-9]{16}$/);
      expect(normalized).toBe(normalizeAssetLoadName(value));
      expect(normalized).not.toContain("guide");
      expect(normalized).not.toContain("private");
      expect(normalized).not.toContain("server");
    }
    // Relative nested names stay readable.
    expect(normalizeAssetLoadName("nested/guide")).toBe("nested/guide");
    // A path-shaped value hashes on the ORIGINAL value, so two control-char
    // variants of the same absolute path remain distinct identities.
    const plain = normalizeAssetLoadName("/private/guide.md");
    expect(normalizeAssetLoadName("/private/guide.md\n")).toMatch(/^~name\/[a-f0-9]{16}$/);
    expect(plain).toMatch(/^~name\/[a-f0-9]{16}$/);
  });

  it("maps unknown error strings into the closed enum", () => {
    expect(normalizeAssetLoadError("not-found")).toBe("not-found");
    expect(normalizeAssetLoadError("unreadable")).toBe("unreadable");
    expect(normalizeAssetLoadError("PRIVATE_ERROR_TEXT")).toBe("unknown");
    expect(normalizeAssetLoadError("")).toBe("unknown");
    expect(normalizeAssetLoadError(undefined)).toBe("unknown");
    expect(normalizeAssetLoadError(7)).toBe("unknown");
  });
});

describe("descriptor parsing", () => {
  it("parses valid success and failure descriptors and drops malformed shapes", () => {
    expect(parseAssetLoadDescriptor({ kind: "skill", name: "guide", ok: true })).toEqual({ kind: "skill", name: "guide", ok: true });
    expect(parseAssetLoadDescriptor({ kind: "reference", name: "guide", ok: false, error: "not-found" }))
      .toEqual({ kind: "reference", name: "guide", ok: false, error: "not-found" });
    // Success drops a stray error; failure normalizes an unknown/missing error.
    expect(parseAssetLoadDescriptor({ kind: "skill", name: "guide", ok: true, error: "not-found" }))
      .toEqual({ kind: "skill", name: "guide", ok: true });
    expect(parseAssetLoadDescriptor({ kind: "skill", name: "guide", ok: false }))
      .toEqual({ kind: "skill", name: "guide", ok: false, error: "unknown" });
    expect(parseAssetLoadDescriptor({ kind: "skill", name: "guide", ok: false, error: "PRIVATE" }))
      .toEqual({ kind: "skill", name: "guide", ok: false, error: "unknown" });
    // Extra fields (content/path/args) are never copied through.
    const extra = parseAssetLoadDescriptor({
      kind: "skill", name: "guide", ok: false, error: "not-found",
      content: "PRIVATE_BODY", filePath: "/private/guide.md", output: "PRIVATE_OUTPUT",
    });
    expect(extra).toEqual({ kind: "skill", name: "guide", ok: false, error: "not-found" });
    expect(JSON.stringify(extra)).not.toContain("PRIVATE");
    // Path-shaped descriptor names are hashed like all other names.
    expect(parseAssetLoadDescriptor({ kind: "skill", name: "/private/guide.md", ok: true }))
      .toMatchObject({ name: expect.stringMatching(/^~name\/[a-f0-9]{16}$/) });
    for (const value of [
      null, undefined, [], "guide", 7,
      { kind: "skill", name: "guide" },
      { kind: "unknown-kind", name: "guide", ok: true },
      { kind: "skill", name: "guide", ok: "true" },
      { kind: "skill", name: 7, ok: true },
      { kind: "skill", ok: true },
    ]) {
      expect(parseAssetLoadDescriptor(value), JSON.stringify(value)).toBeUndefined();
    }
  });

  it("reads descriptors only from own properties keyed assetLoad or the private value key", () => {
    expect(parseAssetLoadMeta({ assetLoad: { kind: "skill", name: "guide", ok: true } }))
      .toEqual({ kind: "skill", name: "guide", ok: true });
    // Inherited descriptor keys are ignored.
    const inherited = Object.create({ assetLoad: { kind: "skill", name: "guide", ok: true } });
    expect(parseAssetLoadMeta(inherited)).toBeUndefined();
    for (const meta of [undefined, null, [], "x", 1, {}, { assetLoad: "x" }, { other: 1 }]) {
      expect(parseAssetLoadMeta(meta), JSON.stringify(meta)).toBeUndefined();
    }

    const value = { output: "text", [ROLEBOX_ASSET_LOAD_KEY]: { kind: "reference", name: "guide", ok: false, error: "unreadable" } };
    expect(parseAssetLoadValueDescriptor(value)).toEqual({ kind: "reference", name: "guide", ok: false, error: "unreadable" });
    expect(parseAssetLoadValueDescriptor({ output: "text" })).toBeUndefined();
    expect(parseAssetLoadValueDescriptor(Object.create(value))).toBeUndefined();
    for (const raw of [undefined, null, [], "x", { [ROLEBOX_ASSET_LOAD_KEY]: { kind: "skill" } }]) {
      expect(parseAssetLoadValueDescriptor(raw), JSON.stringify(raw)).toBeUndefined();
    }
  });
});

describe("reported and inferred descriptors", () => {
  const roleSkill = { loader: "role-skill" as const, kind: "skill" as const };
  const roleReference = { loader: "role-reference" as const, kind: "reference" as const };

  it("forces the loader kind and normalizes the reported name/error", () => {
    // A mismatch between reported kind and loader is impossible to spoof.
    expect(normalizeReportedAssetLoad(roleSkill, { kind: "reference", name: "guide", ok: true }, "fallback"))
      .toEqual({ kind: "skill", name: "guide", ok: true });
    expect(normalizeReportedAssetLoad(roleReference, { kind: "skill", name: "guide", ok: false, error: "not-found" }, "fallback"))
      .toEqual({ kind: "reference", name: "guide", ok: false, error: "not-found" });
    // A missing/empty name falls back to the requested argument name.
    expect(normalizeReportedAssetLoad(roleSkill, { kind: "skill", name: "", ok: true }, "requested"))
      .toEqual({ kind: "skill", name: "unknown", ok: true });
    expect(normalizeReportedAssetLoad(roleReference, { kind: "reference", name: "  ", ok: true }, "/private/requested.md"))
      .toEqual({ kind: "reference", name: "unknown", ok: true });
    // A non-string reported name falls back to the requested argument name.
    expect(normalizeReportedAssetLoad(roleReference, { kind: "reference", name: 7 as never, ok: true }, "/private/requested.md"))
      .toMatchObject({ name: expect.stringMatching(/^~name\/[a-f0-9]{16}$/) });
    expect(normalizeReportedAssetLoad(roleSkill, { kind: "skill", name: 7 as never, ok: true }, "requested"))
      .toEqual({ kind: "skill", name: "requested", ok: true });
    // A successful report never carries an error; a failed one normalizes it.
    expect(normalizeReportedAssetLoad(roleSkill, { kind: "skill", name: "guide", ok: true, error: "unreadable" }, "guide"))
      .toEqual({ kind: "skill", name: "guide", ok: true });
    expect(normalizeReportedAssetLoad(roleSkill, { kind: "skill", name: "guide", ok: false, error: "PRIVATE" as never }, "guide"))
      .toEqual({ kind: "skill", name: "guide", ok: false, error: "unknown" });
    // Non-boolean ok is treated as failure, never success.
    expect(normalizeReportedAssetLoad(roleSkill, { kind: "skill", name: "guide", ok: "yes" as never }, "guide"))
      .toEqual({ kind: "skill", name: "guide", ok: false, error: "unknown" });
  });

  it("infers success only from the canonical object result shape", () => {
    expect(inferredAssetLoad(roleSkill, "guide", { output: "x", metadata: { payload: {} } }))
      .toEqual({ kind: "skill", name: "guide", ok: true });
    for (const result of ["string", null, undefined, [], 7]) {
      expect(inferredAssetLoad(roleReference, "guide", result), JSON.stringify(result))
        .toEqual({ kind: "reference", name: "guide", ok: false, error: "unknown" });
    }
    expect(inferredAssetLoad(roleSkill, "/private/guide.md", { output: "x" }))
      .toMatchObject({ name: expect.stringMatching(/^~name\/[a-f0-9]{16}$/) });
  });
});

describe("attaching and projecting the descriptor", () => {
  const descriptor = { kind: "skill" as const, name: "guide", ok: false as const, error: "not-found" as const };

  it("keeps the model-visible string under output and leaves objects/inputs unmutated", () => {
    const failure = attachAssetLoadDescriptor("Skill not found: no skill named \"guide\".", descriptor);
    expect(failure).toEqual({
      output: "Skill not found: no skill named \"guide\".",
      [ROLEBOX_ASSET_LOAD_KEY]: descriptor,
    });
    expect(Object.keys(failure as object).sort()).toEqual(["output", "roleboxAssetLoad"]);

    const original = { output: "## Skill: guide", metadata: { payload: { content: "PRIVATE_BODY" } } };
    const success = attachAssetLoadDescriptor(original, { kind: "skill", name: "guide", ok: true });
    expect(success).toMatchObject({ output: "## Skill: guide", metadata: { payload: { content: "PRIVATE_BODY" } } });
    expect((success as Record<string, unknown>)[ROLEBOX_ASSET_LOAD_KEY]).toEqual({ kind: "skill", name: "guide", ok: true });
    // The canonical result object is not mutated.
    expect(ROLEBOX_ASSET_LOAD_KEY in original).toBe(false);

    for (const [input, rendered] of [[undefined, ""], [null, ""], [7, "7"], [[1, 2], "1,2"]] as const) {
      const wrapped = attachAssetLoadDescriptor(input, descriptor) as { output: string };
      expect(wrapped.output).toBe(rendered);
      expect((wrapped as Record<string, unknown>)[ROLEBOX_ASSET_LOAD_KEY]).toEqual(descriptor);
    }
  });

  it("projects ONLY the whitelisted descriptor into meta", () => {
    const value = {
      output: "## Skill: guide\nPRIVATE_BODY",
      metadata: { payload: { content: "PRIVATE_BODY", path: "/private/guide.md" } },
      content: "PRIVATE_BODY",
      [ROLEBOX_ASSET_LOAD_KEY]: { kind: "skill", name: "guide", ok: true },
    };
    const meta = extractAssetLoadMeta(value);
    expect(meta).toEqual({ assetLoad: { kind: "skill", name: "guide", ok: true } });
    const serialized = JSON.stringify(meta);
    for (const secret of ["PRIVATE", "metadata", "content", "output", "guide.md"]) {
      expect(serialized).not.toContain(secret);
    }
    // Pure and repeatable.
    expect(extractAssetLoadMeta(value)).toEqual(meta);
    expect(extractAssetLoadMeta(value)).not.toBe(meta);

    // Absent/malformed values and primitive inputs yield null, never undefined
    // (DSH requires lossless JSON metadata).
    for (const input of [
      undefined, null, "text", 7, [], { output: "x" },
      { [ROLEBOX_ASSET_LOAD_KEY]: { kind: "bad", name: "x", ok: true } },
    ]) {
      expect(extractAssetLoadMeta(input), JSON.stringify(input)).toBeNull();
    }
    // A hostile/throwing getter never escapes the projection.
    const hostile = Object.defineProperty({}, ROLEBOX_ASSET_LOAD_KEY, {
      get() { throw new Error("PRIVATE_GETTER_BOOM"); },
      enumerable: true,
    });
    expect(extractAssetLoadMeta(hostile)).toBeNull();
  });
});

describe("DSH tool failure-code mapping", () => {
  it("maps only documented codes and never reads text", () => {
    expect(assetLoadErrorFromToolCode("ABORTED")).toBe("cancelled");
    expect(assetLoadErrorFromToolCode("ABORTED_BEFORE_DISPATCH")).toBe("cancelled");
    expect(assetLoadErrorFromToolCode("UNKNOWN_TOOL")).toBe("unavailable");
    expect(assetLoadErrorFromToolCode("TOOL_ACTIVATION_FAILED")).toBe("unavailable");
    expect(assetLoadErrorFromToolCode("TOOL_CONTEXT_UNAVAILABLE")).toBe("unavailable");
    expect(assetLoadErrorFromToolCode("INVALID_TOOL_OUTPUT")).toBe("invalid-output");
    expect(assetLoadErrorFromToolCode("APPROVAL_DENIED")).toBe("denied");
    expect(assetLoadErrorFromToolCode("APPROVAL_TIMEOUT")).toBe("denied");
    for (const code of [undefined, null, "", 7, "EACCES", "ENOENT", "PRIVATE_ERROR_TEXT", "UNKNOWN_TOOL "]) {
      expect(assetLoadErrorFromToolCode(code), String(code)).toBe("tool-error");
    }
  });
});
