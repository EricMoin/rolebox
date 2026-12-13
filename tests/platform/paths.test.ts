
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { homedir, tmpdir } from "node:os";
import {
  dshPlatformPaths,
  defaultPlatformPaths,
  piPlatformPaths,
} from "../../src/platform/paths.ts";
import { resolveRoleboxDirectories } from "../../src/platform/factory.ts";
import {
  forbiddenImports,
  importReferences,
  parseSourceText,
  readSource,
} from "../helpers/ast-inspect.ts";

const ORIGINAL_HOME = process.env.HOME;
const ORIGINAL_DSH_HOME = process.env.DSH_HOME;
const ORIGINAL_PI_DIR = process.env.PI_CODING_AGENT_DIR;

let tempDshHome: string;

beforeAll(() => {
  tempDshHome = mkdtempSync(join(tmpdir(), "rolebox-dsh-"));
});

afterAll(() => {
  rmSync(tempDshHome, { recursive: true, force: true });
});

beforeEach(() => {
  process.env.DSH_HOME = tempDshHome;
});

afterEach(() => {
  if (ORIGINAL_DSH_HOME === undefined) {
    delete process.env.DSH_HOME;
  } else {
    process.env.DSH_HOME = ORIGINAL_DSH_HOME;
  }
  if (ORIGINAL_PI_DIR === undefined) {
    delete process.env.PI_CODING_AGENT_DIR;
  } else {
    process.env.PI_CODING_AGENT_DIR = ORIGINAL_PI_DIR;
  }
  if (ORIGINAL_HOME === undefined) {
    delete process.env.HOME;
  } else {
    process.env.HOME = ORIGINAL_HOME;
  }
});

describe("dshPlatformPaths", () => {
  it("resolves every path under DSH_HOME when it is set", () => {
    const paths = dshPlatformPaths();

    expect(paths.platformId).toBe("dsh");
    expect(paths.configDir).toBe(tempDshHome);
    expect(paths.agentsDir).toBe(join(tempDshHome, "skills"));
    expect(paths.skillsDir).toBe(join(tempDshHome, "skills"));
    expect(paths.sessionsDir).toBe(join(tempDshHome, "sessions"));
  });

  it("falls back to ~/.dsh when DSH_HOME is unset", () => {
    delete process.env.DSH_HOME;

    const paths = dshPlatformPaths();

    expect(paths.platformId).toBe("dsh");
    expect(paths.configDir).toBe(join(homedir(), ".dsh"));
    expect(paths.agentsDir).toBe(join(homedir(), ".dsh", "skills"));
    expect(paths.skillsDir).toBe(join(homedir(), ".dsh", "skills"));
  });

  it("treats a blank DSH_HOME as unset and falls back to ~/.dsh", () => {
    const fallback = join(homedir(), ".dsh");

    process.env.DSH_HOME = "";
    expect(dshPlatformPaths().configDir).toBe(fallback);

    process.env.DSH_HOME = "   ";
    expect(dshPlatformPaths().configDir).toBe(fallback);
  });
});

describe("resolveRoleboxDirectories with platformId 'dsh'", () => {
  it("routes to dshPlatformPaths so directories resolve under DSH_HOME", () => {
    const dirs = resolveRoleboxDirectories({
      platformId: "dsh",
      workingDir: tempDshHome,
    });

    // {workingDir}/rolebox does not exist, so roleboxDir falls back under configDir.
    expect(dirs.roleboxDir).toBe(join(tempDshHome, "rolebox"));
    expect(dirs.configDir).toBe(tempDshHome);
    expect(dirs.globalSkillsDir).toBe(join(tempDshHome, "skills"));
  });

  it("defaults to opencode paths when platformId is omitted", () => {
    const dirs = resolveRoleboxDirectories({ workingDir: tempDshHome });

    expect(dirs.configDir).toBe(defaultPlatformPaths().configDir);
    expect(dirs.globalSkillsDir).toBe(defaultPlatformPaths().skillsDir);
  });
});

describe("piPlatformPaths", () => {
  it("resolves every path under PI_CODING_AGENT_DIR when it is set", () => {
    process.env.PI_CODING_AGENT_DIR = tempDshHome;

    const paths = piPlatformPaths();

    expect(paths.platformId).toBe("pi");
    expect(paths.configDir).toBe(tempDshHome);
    expect(paths.agentsDir).toBe(join(tempDshHome, "skills"));
    expect(paths.skillsDir).toBe(join(tempDshHome, "skills"));
    expect(paths.sessionsDir).toBe(join(tempDshHome, "sessions"));
    expect(paths.extensionsDir).toBe(join(tempDshHome, "extensions"));
  });

  it("falls back to ~/.pi/agent when PI_CODING_AGENT_DIR is unset or blank", () => {
    const fallback = join(homedir(), ".pi", "agent");

    delete process.env.PI_CODING_AGENT_DIR;
    expect(piPlatformPaths().configDir).toBe(fallback);

    process.env.PI_CODING_AGENT_DIR = "   ";
    expect(piPlatformPaths().configDir).toBe(fallback);
  });

  it("trims a whitespace-padded PI_CODING_AGENT_DIR instead of preserving the raw value (M-14)", () => {
    process.env.PI_CODING_AGENT_DIR = `  ${tempDshHome}  `;
    const paths = piPlatformPaths();
    expect(paths.configDir).toBe(tempDshHome);
    expect(paths.sessionsDir).toBe(join(tempDshHome, "sessions"));
  });
});

describe("resolveRoleboxDirectories with platformId 'pi'", () => {
  it("routes to piPlatformPaths so directories resolve under the pi agent dir", () => {
    process.env.PI_CODING_AGENT_DIR = tempDshHome;

    const dirs = resolveRoleboxDirectories({
      platformId: "pi",
      workingDir: tempDshHome,
    });

    // {workingDir}/rolebox does not exist, so roleboxDir falls back under configDir.
    expect(dirs.roleboxDir).toBe(join(tempDshHome, "rolebox"));
    expect(dirs.configDir).toBe(tempDshHome);
    expect(dirs.globalSkillsDir).toBe(join(tempDshHome, "skills"));
  });
});

describe("existing platform path helpers", () => {
  it("still resolve for opencode and pi", () => {
    const home = homedir();

    // These are the homedir fallbacks; clear ambient platform overrides so the
    // assertions describe the fallback rather than the developer's environment.
    const savedXdg = process.env.XDG_CONFIG_HOME;
    const savedPiDir = process.env.PI_CODING_AGENT_DIR;
    delete process.env.XDG_CONFIG_HOME;
    delete process.env.PI_CODING_AGENT_DIR;

    try {
      const opencode = defaultPlatformPaths();
      expect(opencode.platformId).toBe("opencode");
      expect(opencode.configDir).toBe(join(home, ".config", "opencode"));
      expect(opencode.skillsDir).toBe(join(opencode.configDir, "skills"));

      const pi = piPlatformPaths();
      expect(pi.platformId).toBe("pi");
      expect(pi.configDir).toBe(join(home, ".pi", "agent"));
    } finally {
      if (savedXdg !== undefined) process.env.XDG_CONFIG_HOME = savedXdg;
      if (savedPiDir !== undefined) process.env.PI_CODING_AGENT_DIR = savedPiDir;
    }
  });
});

describe("platform path modules stay free of platform SDK imports", () => {
  const FILES = [
    resolve(import.meta.dirname, "../../src/platform/paths.ts"),
    resolve(import.meta.dirname, "../../src/platform/factory.ts"),
  ];
  const importsPlatformSdk = (specifier: string) =>
    specifier.includes("@deepseek-ai/") || specifier.includes("@opencode-ai/");

  it("contains no @deepseek-ai/* or @opencode-ai/* imports", () => {
    for (const file of FILES) {
      const source = readSource(file);
      expect(importReferences(source).length, `${file} has imports to inspect`).toBeGreaterThan(0);
      const forbidden = forbiddenImports(source, importsPlatformSdk).map(
        (reference) => reference.specifier,
      );
      expect(forbidden, `${file} imports platform SDK packages`).toEqual([]);
    }
  });

  it("flags platform SDK imports in fixtures via AST and ignores comments and strings", () => {
    const violating = parseSourceText([
      'import type { Plugin } from "@deepseek-ai/dsh-plugin";',
      'import { tool } from "@opencode-ai/plugin";',
    ].join("\n"));
    const benign = parseSourceText([
      '// import { tool } from "@opencode-ai/plugin";',
      'const note = "@deepseek-ai/dsh-plugin";',
      'import { join } from "node:path";',
    ].join("\n"));
    expect(forbiddenImports(violating, importsPlatformSdk).map((reference) => reference.specifier))
      .toEqual(["@deepseek-ai/dsh-plugin", "@opencode-ai/plugin"]);
    expect(forbiddenImports(benign, importsPlatformSdk)).toEqual([]);
  });
});
