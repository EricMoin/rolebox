/**
 * Optional host-service probes (src/platform/adapters/dsh/entry/service-probes.ts).
 *
 * The fs probe is deliberately structural: the harness mounts the filesystem
 * service as a sibling plugin, so it may surface as a direct `ctx.fs` property
 * or through the named-service resolver `ctx.get("fs")`; a missing, throwing or
 * non-conforming service degrades to `undefined` and the observation bridge is
 * simply not installed rather than failing plugin activation.
 */
import { describe, expect, it } from "vitest";
import { probeFileSystem } from "../../../../../src/platform/adapters/dsh/entry/service-probes.ts";
import type { DshServiceContext } from "../../../../../src/platform/adapters/dsh/entry/probe-helpers.ts";

const service = {
  resolve: async (_path: string) => ({ targetKey: "/workspace/a.ts" }),
  stat: async () => ({ type: "file", version: "v1" }),
};

describe("dsh optional fs service probe", () => {
  it("resolves a mounted filesystem service from the ctx property", () => {
    expect(probeFileSystem({ fs: service } as DshServiceContext)).toBe(service);
  });

  it("falls back to the named-service resolver when the property is absent, throwing or non-conforming", () => {
    const named = (candidate: unknown): DshServiceContext => ({
      get: (name: string) => (name === "fs" ? candidate : undefined),
    });
    expect(probeFileSystem(named(service))).toBe(service);

    const throwingProperty = {
      get: (name: string) => (name === "fs" ? service : undefined),
      get fs(): never {
        throw new Error("sibling plugin fiber");
      },
    } as unknown as DshServiceContext;
    expect(probeFileSystem(throwingProperty)).toBe(service);

    const nonConformingProperty = {
      get: (name: string) => (name === "fs" ? service : undefined),
      fs: { resolve: "nope" },
    } as unknown as DshServiceContext;
    expect(probeFileSystem(nonConformingProperty)).toBe(service);
  });

  it("answers absent for a missing, non-conforming or throwing service without throwing", () => {
    expect(probeFileSystem({} as DshServiceContext)).toBeUndefined();
    expect(probeFileSystem({ get: () => undefined } as unknown as DshServiceContext)).toBeUndefined();
    // Only one of resolve/stat is not the filesystem service.
    expect(probeFileSystem({ fs: {} } as unknown as DshServiceContext)).toBeUndefined();
    expect(probeFileSystem({ fs: { resolve: service.resolve } } as unknown as DshServiceContext)).toBeUndefined();
    expect(probeFileSystem({ fs: { stat: service.stat } } as unknown as DshServiceContext)).toBeUndefined();
    expect(probeFileSystem({
      fs: { resolve: "nope", stat: "nope" },
    } as unknown as DshServiceContext)).toBeUndefined();

    const throwingGet = {
      get() {
        throw new Error("cannot get property without inject");
      },
    } as unknown as DshServiceContext;
    expect(probeFileSystem(throwingGet)).toBeUndefined();
    expect(probeFileSystem({
      get: () => ({ resolve: service.resolve }),
    } as unknown as DshServiceContext)).toBeUndefined();
  });
});
