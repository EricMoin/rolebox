import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { join } from "node:path";
import os from "node:os";
import {
  antigravityPlatformPaths,
  codexPlatformPaths,
  defaultPlatformPaths,
  dshPlatformPaths,
  piPlatformPaths,
  resolvePlatformPaths,
} from "../../src/utils/platform-paths.ts";
import { PLATFORM_REGISTRY } from "../../src/platform/registry.ts";

const ENV_KEYS = [
  "XDG_CONFIG_HOME",
  "PI_CODING_AGENT_DIR",
  "DSH_HOME",
  "CODEX_HOME",
  "ANTIGRAVITY_CONFIG_DIR",
] as const;

const original: Record<string, string | undefined> = {};
let homedirSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  for (const key of ENV_KEYS) {
    original[key] = process.env[key];
    delete process.env[key];
  }
  homedirSpy = vi.spyOn(os, "homedir").mockReturnValue("/home/example");
});

afterEach(() => {
  homedirSpy.mockRestore();
  for (const key of ENV_KEYS) {
    if (original[key] === undefined) delete process.env[key];
    else process.env[key] = original[key];
  }
});

describe("platform path builders", () => {
  it("resolves default opencode paths from home and XDG_CONFIG_HOME", () => {
    expect(defaultPlatformPaths()).toEqual({
      platformId: "opencode",
      configDir: join("/home/example", ".config", "opencode"),
      agentsDir: join("/home/example", ".claude", "agents"),
      skillsDir: join("/home/example", ".config", "opencode", "skills"),
    });
    process.env.XDG_CONFIG_HOME = "/xdg";
    expect(defaultPlatformPaths().configDir).toBe(join("/xdg", "opencode"));
    process.env.XDG_CONFIG_HOME = "  ";
    expect(defaultPlatformPaths().configDir).toBe(join("/home/example", ".config", "opencode"));
  });

  it("resolves pi, dsh, codex and antigravity env overrides with blank values ignored", () => {
    expect(piPlatformPaths().configDir).toBe(join("/home/example", ".pi", "agent"));
    expect(dshPlatformPaths().configDir).toBe(join("/home/example", ".dsh"));
    expect(codexPlatformPaths().configDir).toBe(join("/home/example", ".codex"));
    expect(antigravityPlatformPaths().configDir).toBe(join("/home/example", ".gemini", "config"));

    process.env.PI_CODING_AGENT_DIR = "/pi";
    process.env.DSH_HOME = "/dsh";
    process.env.CODEX_HOME = "/codex";
    process.env.ANTIGRAVITY_CONFIG_DIR = "/antigravity";
    expect(piPlatformPaths()).toEqual({
      platformId: "pi",
      configDir: "/pi",
      agentsDir: join("/pi", "skills"),
      skillsDir: join("/pi", "skills"),
      sessionsDir: join("/pi", "sessions"),
      extensionsDir: join("/pi", "extensions"),
    });
    expect(dshPlatformPaths().agentsDir).toBe(join("/dsh", "skills"));
    expect(codexPlatformPaths().agentsDir).toBe(join("/codex", "agents"));
    expect(antigravityPlatformPaths().extensionsDir).toBe(join("/antigravity", "plugins"));

    process.env.PI_CODING_AGENT_DIR = " ";
    process.env.DSH_HOME = "";
    process.env.CODEX_HOME = "  ";
    process.env.ANTIGRAVITY_CONFIG_DIR = "";
    expect(piPlatformPaths().configDir).toBe(join("/home/example", ".pi", "agent"));
    expect(dshPlatformPaths().configDir).toBe(join("/home/example", ".dsh"));
    expect(codexPlatformPaths().configDir).toBe(join("/home/example", ".codex"));
    expect(antigravityPlatformPaths().configDir).toBe(join("/home/example", ".gemini", "config"));
  });

  it("resolves known platform ids and falls back to opencode for unknown or missing ids", () => {
    expect(resolvePlatformPaths()).toEqual(defaultPlatformPaths());
    expect(resolvePlatformPaths("opencode")).toEqual(defaultPlatformPaths());
    expect(resolvePlatformPaths("pi")).toEqual(piPlatformPaths());
    expect(resolvePlatformPaths("dsh")).toEqual(dshPlatformPaths());
    expect(resolvePlatformPaths("codex")).toEqual(codexPlatformPaths());
    expect(resolvePlatformPaths("antigravity")).toEqual(antigravityPlatformPaths());
    expect(resolvePlatformPaths("unknown")).toEqual(defaultPlatformPaths());
    expect(resolvePlatformPaths("__proto__")).toEqual(defaultPlatformPaths());
  });

  it("agrees with every registered platform descriptor's path layout", () => {
    for (const descriptor of PLATFORM_REGISTRY) {
      expect(resolvePlatformPaths(descriptor.id), descriptor.id).toEqual(descriptor.paths());
    }
  });
});
