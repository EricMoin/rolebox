/**
 * `reportAssetLoad` — src/asset/observe.ts.
 *
 * The port is the single evidence path between canonical asset loaders and the
 * DSH adapter. It must forward ONLY the whitelisted descriptor, freeze it, and
 * never let a host observation failure change a tool result.
 */

import { describe, expect, it } from "vitest";
import { reportAssetLoad } from "../../src/asset/observe.ts";
import type { CanonicalAssetLoadObservation } from "../../src/platform/types.ts";

describe("asset load observation port", () => {
  it("forwards a frozen whitelist copy and drops any extra fields", async () => {
    const seen: CanonicalAssetLoadObservation[] = [];
    const extra = {
      kind: "skill",
      name: "guide",
      ok: false,
      error: "not-found",
      content: "PRIVATE_SKILL_BODY",
      filePath: "/private/path/SKILL.md",
      arguments: { raw: true },
    } as unknown as CanonicalAssetLoadObservation;
    await reportAssetLoad({
      observeAssetLoad(event) {
        seen.push(event);
        // A caller cannot mutate what the host sees.
        expect(Object.isFrozen(event)).toBe(true);
      },
    }, extra);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toEqual({ kind: "skill", name: "guide", ok: false, error: "not-found" });
    expect(Object.keys(seen[0]!)).toEqual(["kind", "name", "ok", "error"]);
    // Content/path/argument fields never cross the port.
    const serialized = JSON.stringify(seen[0]);
    expect(serialized).not.toContain("PRIVATE");
    expect(serialized).not.toContain("SKILL.md");
    expect(serialized).not.toContain("arguments");
  });

  it("omits the error key on a successful load", async () => {
    const seen: CanonicalAssetLoadObservation[] = [];
    await reportAssetLoad({
      observeAssetLoad: event => { seen.push(event); },
    }, { kind: "reference", name: "guide", ok: true });
    expect(seen).toEqual([{ kind: "reference", name: "guide", ok: true }]);
    expect("error" in seen[0]!).toBe(false);
  });

  it("awaits an async port before returning", async () => {
    const order: string[] = [];
    await reportAssetLoad({
      async observeAssetLoad() {
        await Promise.resolve();
        order.push("port");
      },
    }, { kind: "skill", name: "guide", ok: true });
    order.push("after");
    expect(order).toEqual(["port", "after"]);
  });

  it("swallows synchronous throws, async rejections and missing ports", async () => {
    const success = { kind: "skill", name: "guide", ok: true } as const;
    await expect(reportAssetLoad(undefined, success)).resolves.toBeUndefined();
    await expect(reportAssetLoad(null, success)).resolves.toBeUndefined();
    await expect(reportAssetLoad({}, success)).resolves.toBeUndefined();
    await expect(reportAssetLoad({
      observeAssetLoad() { throw new Error("PRIVATE_SYNC_BOOM"); },
    }, success)).resolves.toBeUndefined();
    await expect(reportAssetLoad({
      observeAssetLoad: () => Promise.reject(new Error("PRIVATE_ASYNC_BOOM")),
    }, success)).resolves.toBeUndefined();
  });
});
