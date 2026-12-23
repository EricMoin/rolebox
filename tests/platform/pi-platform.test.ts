/**
 * Pi platform registry descriptor — integration detection and sync registration.
 *
 * All Pi settings live under a temporary `PI_CODING_AGENT_DIR`; the
 * developer's real `~/.pi/agent` is never touched.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { piPlatformPaths } from "../../src/platform/paths.ts";
import { PLATFORM_REGISTRY, getPlatformDescriptor } from "../../src/platform/registry.ts";
import { shortenPath } from "../../src/cli/format.ts";

const PACKAGE_ROOT = resolve(import.meta.dirname, "../..");
const ENTRY_PATH = join(PACKAGE_ROOT, "dist", "entries", "pi.js");
const ORIGINAL_PI_DIR = process.env.PI_CODING_AGENT_DIR;

let piDir: string;

function settingsPath(): string {
  return join(piDir, "settings.json");
}

function writeSettings(value: unknown): void {
  mkdirSync(piDir, { recursive: true });
  writeFileSync(settingsPath(), JSON.stringify(value, null, 2), "utf-8");
}

beforeEach(() => {
  piDir = mkdtempSync(join(tmpdir(), "rolebox-pi-platform-"));
  process.env.PI_CODING_AGENT_DIR = piDir;
});

afterEach(() => {
  if (ORIGINAL_PI_DIR === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = ORIGINAL_PI_DIR;
  rmSync(piDir, { recursive: true, force: true });
});

describe("pi registry descriptor", () => {
  it("keeps the Pi descriptor position, paths and capabilities", () => {
    expect(PLATFORM_REGISTRY.map((platform) => platform.id)).toEqual([
      "opencode",
      "pi",
      "dsh",
      "codex",
      "antigravity",
    ]);
    const descriptor = getPlatformDescriptor("pi");
    expect(descriptor.label).toBe("pi");
    expect(descriptor.paths).toBe(piPlatformPaths);
    expect(descriptor.paths().configDir).toBe(piDir);
  });

  it("reports missing settings with a sync hint", () => {
    const integration = getPlatformDescriptor("pi").detectIntegration();
    expect(integration?.mechanism).toBe("Extension");
    expect(integration?.registered).toBe(false);
    expect(integration?.detail).toBe("not found in pi settings");
    expect(integration?.hint).toContain("rolebox sync pi");
    expect(integration?.hint).toContain(shortenPath(settingsPath()));
  });

  it("reports invalid JSON as unregistered with a fix hint without throwing", () => {
    mkdirSync(piDir, { recursive: true });
    writeFileSync(settingsPath(), "{ broken", "utf-8");
    const integration = getPlatformDescriptor("pi").detectIntegration();
    expect(integration?.registered).toBe(false);
    expect(integration?.detail).toBe("invalid pi settings");
    expect(integration?.hint).toContain("Fix the JSON");
    expect(integration?.hint).toContain("rolebox sync pi");
  });

  it("treats zero-byte settings as unregistered without an invalid hint", async () => {
    mkdirSync(piDir, { recursive: true });
    writeFileSync(settingsPath(), "", "utf-8");
    if (process.platform !== "win32") chmodSync(settingsPath(), 0o640);
    const before = getPlatformDescriptor("pi").detectIntegration();
    expect(before?.registered).toBe(false);
    expect(before?.detail).toBe("not found in pi settings");
    expect(before?.hint).toContain("rolebox sync pi");

    const logs: string[] = [];
    await getPlatformDescriptor("pi").postSync!({
      syncTarget: join(piDir, "rolebox"),
      report: (line) => logs.push(line),
    });
    const parsed = JSON.parse(readFileSync(settingsPath(), "utf-8")) as Record<string, unknown>;
    expect(parsed.extensions).toEqual([ENTRY_PATH]);
    if (process.platform !== "win32") {
      expect(statSync(settingsPath()).mode & 0o777).toBe(0o640);
    }
    expect(getPlatformDescriptor("pi").detectIntegration()?.registered).toBe(true);
  });

  it("detects package, local package and extension registrations", () => {
    writeSettings({ packages: ["npm:rolebox"] });
    expect(getPlatformDescriptor("pi").detectIntegration()?.registered).toBe(true);
    expect(getPlatformDescriptor("pi").detectIntegration()?.hint).toBeUndefined();

    writeSettings({ packages: ["./local-rolebox"] });
    const localPackage = join(piDir, "local-rolebox");
    mkdirSync(localPackage, { recursive: true });
    writeFileSync(
      join(localPackage, "package.json"),
      JSON.stringify({ name: "rolebox" }),
      "utf-8",
    );
    expect(getPlatformDescriptor("pi").detectIntegration()?.registered).toBe(true);

    writeSettings({ extensions: [relative(piDir, ENTRY_PATH)] });
    expect(getPlatformDescriptor("pi").detectIntegration()?.registered).toBe(true);
  });

  it("rejects removed legacy entry aliases while recognizing the canonical entry", () => {
    for (const legacy of ["dist/pi-extension.js", "src/pi-extension.ts"]) {
      writeSettings({ extensions: [join(PACKAGE_ROOT, legacy)] });
      const integration = getPlatformDescriptor("pi").detectIntegration();
      expect(integration?.registered).toBe(false);
      expect(integration?.detail).toBe("not found in pi settings");
    }

    writeSettings({ extensions: [ENTRY_PATH] });
    expect(getPlatformDescriptor("pi").detectIntegration()).toMatchObject({
      registered: true,
      detail: "registered",
    });
  });

  it("registers through postSync and round-trips detection idempotently", async () => {
    const descriptor = getPlatformDescriptor("pi");
    const log: Array<{ line: string; level?: string }> = [];
    const report = (line: string, level?: "info" | "warn"): void => {
      log.push({ line, level });
    };

    await descriptor.postSync!({ syncTarget: join(piDir, "rolebox"), report });
    expect(existsSync(settingsPath())).toBe(true);
    const parsed = JSON.parse(readFileSync(settingsPath(), "utf-8")) as Record<string, unknown>;
    expect(parsed.extensions).toEqual([ENTRY_PATH]);
    expect(log.some((entry) => entry.line.includes("Pi extension: registered"))).toBe(true);
    expect(log.some((entry) => entry.line.includes("restart Pi or run /reload"))).toBe(true);

    const integration = descriptor.detectIntegration();
    expect(integration?.registered).toBe(true);
    expect(integration?.detail).toBe("registered");

    const firstBytes = readFileSync(settingsPath(), "utf-8");
    log.length = 0;
    await descriptor.postSync!({ syncTarget: join(piDir, "rolebox"), report });
    expect(readFileSync(settingsPath(), "utf-8")).toBe(firstBytes);
    expect(log.some((entry) => entry.line.includes("already registered"))).toBe(true);
  });

  it("preserves existing settings and refuses malformed settings during postSync", async () => {
    const descriptor = getPlatformDescriptor("pi");
    writeSettings({ theme: "dark", extensions: ["./other.ts"], packages: ["npm:other"] });
    const logs: string[] = [];
    await descriptor.postSync!({
      syncTarget: join(piDir, "rolebox"),
      report: (line) => logs.push(line),
    });
    const parsed = JSON.parse(readFileSync(settingsPath(), "utf-8")) as Record<string, any>;
    expect(parsed.theme).toBe("dark");
    expect(parsed.packages).toEqual(["npm:other"]);
    expect(parsed.extensions).toEqual(["./other.ts", ENTRY_PATH]);

    writeFileSync(settingsPath(), "{ broken", "utf-8");
    const warnings: string[] = [];
    await expect(
      descriptor.postSync!({
        syncTarget: join(piDir, "rolebox"),
        report: (line, level) => {
          if (level === "warn") warnings.push(line);
        },
      }),
    ).rejects.toThrow(/Cannot register rolebox/);
    expect(readFileSync(settingsPath(), "utf-8")).toBe("{ broken");
    expect(warnings.some((line) => line.includes("failed to register rolebox"))).toBe(true);
  });
});
