import { describe, expect, it } from "vitest";
import { canonicalJson, compositeRoleDigest, sha256Hex } from "../../src/benchmark/digest.ts";

describe("canonical JSON", () => {
  it("sorts object keys recursively and drops undefined members", () => {
    expect(canonicalJson({ b: 1, a: { d: 2, c: undefined } })).toBe('{"a":{"d":2},"b":1}');
    expect(canonicalJson({ a: [3, { z: 1, y: undefined }] })).toBe('{"a":[3,{"z":1}]}');
    expect(canonicalJson({ a: "text", b: null, c: true })).toBe('{"a":"text","b":null,"c":true}');
  });

  it("encodes arrays positionally and normalizes undefined entries to null", () => {
    expect(canonicalJson([1, undefined, "x"])).toBe('[1,null,"x"]');
    expect(canonicalJson([])).toBe("[]");
  });

  it("rejects values that cannot be hashed deterministically", () => {
    expect(() => canonicalJson(undefined)).toThrow("undefined");
    expect(() => canonicalJson({ a: Number.NaN })).toThrow("non-finite");
    expect(() => canonicalJson({ a: Number.POSITIVE_INFINITY })).toThrow("non-finite");
    expect(() => canonicalJson(1n)).toThrow("cannot encode");
    expect(() => canonicalJson({ fn: () => 1 })).toThrow("cannot encode");
  });
});

describe("sha256 digests", () => {
  it("hashes UTF-8 text and bytes deterministically", () => {
    expect(sha256Hex("a")).toBe("ca978112ca1bbdcafac231b39a23dc4da786eff8147c4e72b9807785afee48bb");
    expect(sha256Hex(Buffer.from("a"))).toBe(sha256Hex("a"));
    expect(sha256Hex("世界")).toMatch(/^[a-f0-9]{64}$/);
    expect(sha256Hex("世界")).not.toBe(sha256Hex("世界 "));
  });
});

describe("composite role digests", () => {
  it("is independent of role order and normalizes only id+digest", () => {
    const a = { id: "alpha", digest: "1".repeat(64) };
    const b = { id: "beta", digest: "2".repeat(64) };
    expect(compositeRoleDigest([a, b])).toBe(compositeRoleDigest([b, a]));
    expect(compositeRoleDigest([a, b])).toBe(compositeRoleDigest([{ id: b.id, digest: b.digest }, { id: a.id, digest: a.digest }]));
    expect(compositeRoleDigest([])).toBe(sha256Hex("[]"));
  });

  it("changes when any role id or content digest changes", () => {
    const role = { id: "alpha", digest: "1".repeat(64) };
    expect(compositeRoleDigest([role])).not.toBe(compositeRoleDigest([{ ...role, digest: "2".repeat(64) }]));
    expect(compositeRoleDigest([role])).not.toBe(compositeRoleDigest([{ ...role, id: "beta" }]));
    expect(compositeRoleDigest([role, { id: "beta", digest: "2".repeat(64) }]))
      .not.toBe(compositeRoleDigest([role]));
  });

  it("produces a stable lowercase sha256 hex digest", () => {
    expect(compositeRoleDigest([{ id: "alpha", digest: "1".repeat(64) }])).toMatch(/^[a-f0-9]{64}$/);
  });
});
