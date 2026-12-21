/**
 * `rolebox sync pi` — CLI postSync integration for Pi settings.json.
 *
 * All paths (Pi config, XDG config/data) are redirected into temp directories;
 * the developer's real Pi home is never read or written.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  chmodSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { getPlatformDescriptor } from "../../src/platform/registry.ts";

const PACKAGE_ROOT = resolve(import.meta.dirname, "../..");
const ENTRY_PATH = join(PACKAGE_ROOT, "dist", "entries", "pi.js");

const ENV_KEYS = [
  "PI_CODING_AGENT_DIR",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "HOME",
] as const;

let savedEnv: Record<string, string | undefined>;
let piDir: string;
let xdgConfig: string;
let xdgData: string;

function restoreEnv(key: string, value: string | undefined): void {
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

async function runSyncPi(): Promise<{ logs: string[]; error: unknown }> {
  const logs: string[] = [];
  const originalLog = console.log;
  const originalWarn = console.warn;
  const originalError = console.error;
  console.log = (...args: unknown[]) => logs.push(args.join(" "));
  console.warn = (...args: unknown[]) => logs.push(args.join(" "));
  console.error = (...args: unknown[]) => logs.push(args.join(" "));
  let error: unknown;
  try {
    const { sync } = await import("../../src/cli/commands/sync.ts");
    await sync("pi");
  } catch (caught) {
    error = caught;
  } finally {
    console.log = originalLog;
    console.warn = originalWarn;
    console.error = originalError;
  }
  return { logs, error };
}

beforeEach(() => {
  piDir = mkdtempSync(join(tmpdir(), "rolebox-pi-sync-"));
  xdgConfig = mkdtempSync(join(tmpdir(), "rolebox-pi-sync-cfg-"));
  xdgData = mkdtempSync(join(tmpdir(), "rolebox-pi-sync-data-"));
  savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  process.env.PI_CODING_AGENT_DIR = piDir;
  process.env.XDG_CONFIG_HOME = xdgConfig;
  process.env.XDG_DATA_HOME = xdgData;
  process.env.HOME = join(xdgConfig, "home");
});

afterEach(() => {
  for (const key of ENV_KEYS) restoreEnv(key, savedEnv[key]);
  rmSync(piDir, { recursive: true, force: true });
  rmSync(xdgConfig, { recursive: true, force: true });
  rmSync(xdgData, { recursive: true, force: true });
});

describe("rolebox sync pi", () => {
  it("registers the extension entry in settings.json and round-trips detection", async () => {
    const { logs, error } = await runSyncPi();
    expect(error).toBeUndefined();
    const output = logs.join("\n");
    expect(output).toContain("Synced 0 roles to pi");
    expect(output).toContain("Pi extension: registered");
    expect(output).toContain("restart Pi or run /reload");

    const settingsPath = join(piDir, "settings.json");
    const settings = JSON.parse(readFileSync(settingsPath, "utf-8")) as Record<string, unknown>;
    expect(settings.extensions).toEqual([ENTRY_PATH]);
    expect(getPlatformDescriptor("pi").detectIntegration()).toMatchObject({
      registered: true,
      detail: "registered",
    });

    const second = await runSyncPi();
    expect(second.error).toBeUndefined();
    expect(second.logs.join("\n")).toContain("already registered");
  });

  it.each(["dist/pi-extension.js", "src/pi-extension.ts"])(
    "treats legacy settings entry %s as unregistered and appends the canonical entry",
    async (legacyRelative) => {
      mkdirSync(piDir, { recursive: true });
      const settingsPath = join(piDir, "settings.json");
      const legacyPath = join(PACKAGE_ROOT, legacyRelative);
      writeFileSync(
        settingsPath,
        JSON.stringify({ theme: "dark", extensions: [legacyPath] }),
        "utf-8",
      );
      expect(getPlatformDescriptor("pi").detectIntegration()).toMatchObject({
        registered: false,
        detail: "not found in pi settings",
      });

      const first = await runSyncPi();
      expect(first.error).toBeUndefined();
      expect(first.logs.join("\n")).toContain("Pi extension: registered");
      const parsed = JSON.parse(readFileSync(settingsPath, "utf-8")) as Record<string, unknown>;
      expect(parsed.theme).toBe("dark");
      expect(parsed.extensions).toEqual([legacyPath, ENTRY_PATH]);
      expect(getPlatformDescriptor("pi").detectIntegration()).toMatchObject({
        registered: true,
        detail: "registered",
      });

      const second = await runSyncPi();
      expect(second.error).toBeUndefined();
      expect(second.logs.join("\n")).toContain("already registered");
      expect(JSON.parse(readFileSync(settingsPath, "utf-8"))).toEqual(parsed);
    },
  );

  it("preserves other settings keys and refuses malformed settings", async () => {
    mkdirSync(piDir, { recursive: true });
    const settingsPath = join(piDir, "settings.json");
    writeFileSync(
      settingsPath,
      JSON.stringify({ theme: "dark", extensions: ["./other.ts"] }),
      "utf-8",
    );
    if (process.platform !== "win32") chmodSync(settingsPath, 0o640);
    const first = await runSyncPi();
    expect(first.error).toBeUndefined();
    const parsed = JSON.parse(readFileSync(settingsPath, "utf-8")) as Record<string, unknown>;
    expect(parsed.theme).toBe("dark");
    expect(parsed.extensions).toEqual(["./other.ts", ENTRY_PATH]);
    if (process.platform !== "win32") {
      expect(statSync(settingsPath).mode & 0o777).toBe(0o640);
    }

    writeFileSync(settingsPath, "{ malformed", "utf-8");
    const broken = await runSyncPi();
    expect(broken.error).toBeInstanceOf(Error);
    expect(broken.logs.join("\n")).toContain("failed to register rolebox");
    expect(readFileSync(settingsPath, "utf-8")).toBe("{ malformed");
  });

  it("registers into zero-byte settings and preserves the file mode", async () => {
    mkdirSync(piDir, { recursive: true });
    const settingsPath = join(piDir, "settings.json");
    writeFileSync(settingsPath, "", "utf-8");
    if (process.platform !== "win32") chmodSync(settingsPath, 0o640);

    const detection = getPlatformDescriptor("pi").detectIntegration();
    expect(detection?.registered).toBe(false);
    expect(detection?.detail).toBe("not found in pi settings");

    const { error } = await runSyncPi();
    expect(error).toBeUndefined();
    const parsed = JSON.parse(readFileSync(settingsPath, "utf-8")) as Record<string, unknown>;
    expect(parsed.extensions).toEqual([ENTRY_PATH]);
    if (process.platform !== "win32") {
      expect(statSync(settingsPath).mode & 0o777).toBe(0o640);
    }
    expect(getPlatformDescriptor("pi").detectIntegration()).toMatchObject({
      registered: true,
      detail: "registered",
    });
  });

  it("refuses to duplicate the extension when top-level exclusions keep it disabled", async () => {
    mkdirSync(piDir, { recursive: true });
    const settingsPath = join(piDir, "settings.json");
    writeFileSync(
      settingsPath,
      JSON.stringify({ extensions: [ENTRY_PATH, "!**/pi.js"] }),
      "utf-8",
    );
    const original = readFileSync(settingsPath, "utf-8");

    const first = await runSyncPi();
    expect(first.error).toBeInstanceOf(Error);
    expect(first.logs.join("\n")).toContain("failed to register rolebox");
    expect(first.logs.join("\n")).toContain("exclusion pattern");
    expect(first.logs.join("\n")).toContain("!**/pi.js");
    expect(readFileSync(settingsPath, "utf-8")).toBe(original);

    const second = await runSyncPi();
    expect(second.error).toBeInstanceOf(Error);
    expect(readFileSync(settingsPath, "utf-8")).toBe(original);
  });

  it("refuses to append the extension when a top-level include glob excludes it", async () => {
    mkdirSync(piDir, { recursive: true });
    const settingsPath = join(piDir, "settings.json");
    writeFileSync(settingsPath, JSON.stringify({ extensions: ["**/other.js"] }), "utf-8");
    const original = readFileSync(settingsPath, "utf-8");

    const result = await runSyncPi();
    expect(result.error).toBeInstanceOf(Error);
    expect(result.logs.join("\n")).toContain("include pattern");
    expect(result.logs.join("\n")).toContain("**/other.js");
    expect(readFileSync(settingsPath, "utf-8")).toBe(original);
  });

  it("registers the extension when a filtered package object disables rolebox", async () => {
    mkdirSync(piDir, { recursive: true });
    const settingsPath = join(piDir, "settings.json");
    const filteredPackage = {
      source: "npm:rolebox",
      autoload: false,
      extensions: ["!**/pi.js"],
    };
    writeFileSync(
      settingsPath,
      JSON.stringify({ packages: [filteredPackage], extensions: ["./other.ts"] }),
      "utf-8",
    );
    expect(getPlatformDescriptor("pi").detectIntegration()?.registered).toBe(false);

    const first = await runSyncPi();
    expect(first.error).toBeUndefined();
    expect(first.logs.join("\n")).toContain("Pi extension: registered");
    const parsed = JSON.parse(readFileSync(settingsPath, "utf-8")) as Record<string, unknown>;
    expect(parsed.packages).toEqual([filteredPackage]);
    expect(parsed.extensions).toEqual(["./other.ts", ENTRY_PATH]);
    expect(getPlatformDescriptor("pi").detectIntegration()).toMatchObject({
      registered: true,
      detail: "registered",
    });

    const second = await runSyncPi();
    expect(second.error).toBeUndefined();
    expect(second.logs.join("\n")).toContain("already registered");
  });
});
