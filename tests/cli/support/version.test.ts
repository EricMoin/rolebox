import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import {
  compareVersions,
  readPackageVersion,
  readRoleboxPackage,
  resolveVersion,
} from "../../../src/cli/support/version.ts";
import type { RegistryManifest } from "../../../src/cli/types.ts";

const shippedPackage = JSON.parse(
  readFileSync(new URL("../../../package.json", import.meta.url), "utf-8"),
) as { version: string; repository: { url: string } };

describe("compareVersions", () => {
  it("orders numeric segments, prereleases, leading v and build metadata", () => {
    expect(compareVersions("1.0.5", "1.0.10")).toBeLessThan(0);
    expect(compareVersions("1.2.0", "1.2.0-beta.1")).toBeGreaterThan(0);
    expect(compareVersions("1.0.0-alpha.1", "1.0.0-alpha.beta")).toBeLessThan(0);
    expect(compareVersions("1.0.0-rc.10", "1.0.0-rc.2")).toBeGreaterThan(0);
    expect(compareVersions("v1.0.0", "1.0.0")).toBe(0);
    expect(compareVersions("1.0.0+build.1", "1.0.0+build.2")).toBe(0);
    expect(compareVersions("1.0", "1.0.0")).toBe(0);
  });
});

describe("resolveVersion", () => {
  it("returns the published version for a known role", () => {
    const manifest: RegistryManifest = {
      name: "community",
      description: "",
      url: "https://example.com/registry.yaml",
      roles: {
        reviewer: { version: "2.1.0", description: "", tags: [] },
      },
    };
    expect(resolveVersion(manifest, "reviewer")).toBe("2.1.0");
  });

  it("escapes hostile role and registry names in the not-found error", () => {
    const manifest: RegistryManifest = {
      name: "reg\u001b[2J",
      description: "",
      url: "https://example.com/registry.yaml",
      roles: {},
    };
    expect(() => resolveVersion(manifest, "bad\u001b[2Jrole")).toThrow(
      'role "bad\\x1B[2Jrole" not found in registry "reg\\x1B[2J"',
    );
  });
});

describe("shipped package metadata", () => {
  it("reads the version and repository URL from package.json", () => {
    expect(readPackageVersion()).toBe(shippedPackage.version);
    expect(readPackageVersion("9.9.9")).toBe(shippedPackage.version);
    expect(readRoleboxPackage()).toEqual({
      version: shippedPackage.version,
      repositoryUrl: shippedPackage.repository.url,
    });
  });
});

describe("shared version resolution exports", () => {
  it("update and registry-client expose the shared functions by identity", async () => {
    const { compareVersions: updateCompareVersions } = await import(
      "../../../src/cli/commands/update.ts"
    );
    const { resolveVersion: clientResolveVersion } = await import(
      "../../../src/cli/registry-client.ts"
    );

    expect(updateCompareVersions).toBe(compareVersions);
    expect(clientResolveVersion).toBe(resolveVersion);
  });
});
