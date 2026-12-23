/**
 * Pi settings.json detection and extension registration.
 *
 * Every path is redirected to a mkdtemp directory; the developer's real
 * `~/.pi/agent/settings.json` is never read or written.
 */

import { afterEach, describe, expect, it } from "vitest";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import {
  detectPiIntegration,
  findRoleboxPiRegistration,
  piSettingsPath,
  readPiSettings,
  registerPiExtension,
  unregisterPiExtension,
} from "../../../../../src/platform/adapters/pi/installation/settings.ts";

const PACKAGE_ROOT = resolve(import.meta.dirname, "../../../../..");
const ENTRY_PATH = join(PACKAGE_ROOT, "dist", "entries", "pi.js");

const roots: string[] = [];

function temporaryConfig(): string {
  const dir = mkdtempSync(join(tmpdir(), "rolebox-pi-settings-"));
  roots.push(dir);
  return dir;
}

function writeSettings(configDir: string, value: unknown): string {
  const path = piSettingsPath(configDir);
  mkdirSync(configDir, { recursive: true });
  writeFileSync(path, typeof value === "string" ? value : JSON.stringify(value, null, 2), "utf-8");
  return path;
}

function fakeRoleboxPackage(
  parent: string,
  packageName = "rolebox",
  dirName = packageName,
): string {
  return fakeRoleboxPackageWithPi(
    parent,
    packageName,
    dirName,
    { extensions: ["./dist/entries/pi.js"] },
  );
}

function fakeRoleboxPackageWithPi(
  parent: string,
  packageName: string,
  dirName: string,
  pi: Record<string, unknown>,
): string {
  const root = join(parent, dirName);
  mkdirSync(join(root, "dist", "entries"), { recursive: true });
  writeFileSync(
    join(root, "package.json"),
    JSON.stringify({ name: packageName, pi }),
    "utf-8",
  );
  writeFileSync(join(root, "dist", "entries", "pi.js"), "export default 1;\n", "utf-8");
  return root;
}

function fakeConventionRoleboxPackage(
  parent: string,
  packageName: string,
  dirName: string,
  pi: Record<string, unknown>,
): string {
  const root = join(parent, dirName);
  mkdirSync(join(root, "extensions"), { recursive: true });
  writeFileSync(
    join(root, "package.json"),
    JSON.stringify({ name: packageName, pi }),
    "utf-8",
  );
  writeFileSync(join(root, "extensions", "pi.js"), "export default 1;\n", "utf-8");
  return root;
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("detectPiIntegration", () => {
  it("reports missing settings as unregistered without throwing", () => {
    const configDir = temporaryConfig();
    const detection = detectPiIntegration(configDir);
    expect(detection.registered).toBe(false);
    expect(detection.invalid).toBe(false);
    expect(detection.settingsPath).toBe(join(configDir, "settings.json"));
  });

  it("reports malformed or non-object settings as invalid and unregistered", () => {
    const malformedDir = temporaryConfig();
    writeSettings(malformedDir, "{ not json");
    const malformed = detectPiIntegration(malformedDir);
    expect(malformed.registered).toBe(false);
    expect(malformed.invalid).toBe(true);

    const arrayDir = temporaryConfig();
    writeSettings(arrayDir, "[]");
    const array = detectPiIntegration(arrayDir);
    expect(array.registered).toBe(false);
    expect(array.invalid).toBe(true);
  });

  it("treats zero-byte settings as valid empty settings and whitespace-only as invalid", () => {
    const emptyDir = temporaryConfig();
    writeSettings(emptyDir, "");
    expect(readPiSettings(emptyDir)).toMatchObject({ status: "ok", settings: {} });
    expect(detectPiIntegration(emptyDir)).toMatchObject({
      registered: false,
      invalid: false,
    });

    const whitespaceDir = temporaryConfig();
    writeSettings(whitespaceDir, " \n\t");
    expect(readPiSettings(whitespaceDir)).toMatchObject({ status: "invalid" });
    expect(detectPiIntegration(whitespaceDir)).toMatchObject({
      registered: false,
      invalid: true,
    });
  });

  it("detects npm, git and local rolebox package declarations", () => {
    const npmDir = temporaryConfig();
    writeSettings(npmDir, { packages: ["npm:other", "npm:rolebox@2.8.0"] });
    expect(detectPiIntegration(npmDir)).toMatchObject({ registered: true, via: "package" });

    const objectDir = temporaryConfig();
    writeSettings(objectDir, { packages: [{ source: "npm:rolebox" }] });
    expect(detectPiIntegration(objectDir).registered).toBe(true);

    const gitDir = temporaryConfig();
    writeSettings(gitDir, { packages: ["git:github.com/example/rolebox@v1"] });
    expect(detectPiIntegration(gitDir).registered).toBe(true);

    const localDir = temporaryConfig();
    fakeRoleboxPackage(localDir, "rolebox", "rolebox-checkout");
    // The package directory name is irrelevant; its package.json names rolebox.
    writeSettings(localDir, { packages: ["./rolebox-checkout"] });
    expect(detectPiIntegration(localDir).registered).toBe(true);

    const unrelatedDir = temporaryConfig();
    writeSettings(unrelatedDir, { packages: ["npm:other", "./not-rolebox"] });
    expect(detectPiIntegration(unrelatedDir).registered).toBe(false);
  });

  it("detects extension entries pointing at rolebox's Pi entry (absolute and relative)", () => {
    const absoluteDir = temporaryConfig();
    writeSettings(absoluteDir, { extensions: [ENTRY_PATH] });
    expect(detectPiIntegration(absoluteDir)).toMatchObject({ registered: true, via: "extension" });

    const relativeDir = temporaryConfig();
    const relativeEntry = relative(relativeDir, ENTRY_PATH);
    writeSettings(relativeDir, { extensions: [relativeEntry] });
    expect(detectPiIntegration(relativeDir).registered).toBe(true);

    const packageDir = temporaryConfig();
    writeSettings(packageDir, { extensions: [PACKAGE_ROOT] });
    expect(detectPiIntegration(packageDir).registered).toBe(true);

    const otherDir = temporaryConfig();
    writeSettings(otherDir, { extensions: ["./not-rolebox.ts"] });
    expect(detectPiIntegration(otherDir).registered).toBe(false);
  });

  it("rejects removed legacy entry paths while keeping canonical entries", () => {
    for (const legacy of ["dist/pi-extension.js", "src/pi-extension.ts"]) {
      const configDir = temporaryConfig();
      writeSettings(configDir, { extensions: [join(PACKAGE_ROOT, legacy)] });
      expect(detectPiIntegration(configDir)).toMatchObject({
        registered: false,
        invalid: false,
      });
      expect(detectPiIntegration(configDir)).not.toHaveProperty("via");
    }

    const relativeDir = temporaryConfig();
    writeSettings(relativeDir, {
      extensions: [relative(relativeDir, join(PACKAGE_ROOT, "dist", "pi-extension.js"))],
    });
    expect(detectPiIntegration(relativeDir).registered).toBe(false);

    const canonicalSourceDir = temporaryConfig();
    writeSettings(canonicalSourceDir, {
      extensions: [join(PACKAGE_ROOT, "src", "entries", "pi.ts")],
    });
    expect(detectPiIntegration(canonicalSourceDir)).toMatchObject({
      registered: true,
      via: "extension",
    });
  });

  it("rejects existing legacy alias files in a rolebox package checkout", () => {
    const configDir = temporaryConfig();
    const checkout = fakeRoleboxPackage(configDir, "rolebox", "legacy-checkout");
    mkdirSync(join(checkout, "src"), { recursive: true });
    writeFileSync(join(checkout, "dist", "pi-extension.js"), "export default 1;\n", "utf-8");
    writeFileSync(join(checkout, "src", "pi-extension.ts"), "export default 1;\n", "utf-8");

    for (const legacy of ["dist/pi-extension.js", "src/pi-extension.ts"]) {
      writeSettings(configDir, { extensions: [join(checkout, legacy)] });
      expect(detectPiIntegration(configDir).registered).toBe(false);
    }

    writeSettings(configDir, {
      extensions: [join(checkout, "dist", "entries", "pi.js")],
    });
    expect(detectPiIntegration(configDir)).toMatchObject({
      registered: true,
      via: "extension",
    });
  });

  it("does not fall back to a legacy alias when top-level filters exclude the canonical entry", () => {
    const configDir = temporaryConfig();
    writeSettings(configDir, {
      extensions: [
        join(PACKAGE_ROOT, "dist", "pi-extension.js"),
        ENTRY_PATH,
        "!**/pi.js",
      ],
    });
    expect(detectPiIntegration(configDir).registered).toBe(false);
    expect(() => registerPiExtension(configDir, ENTRY_PATH)).toThrow("!**/pi.js");
  });

  it("detects a separate rolebox package checkout and uses plain entries for overrides", () => {
    const configDir = temporaryConfig();
    const checkout = fakeRoleboxPackage(configDir, "rolebox");
    const checkoutEntry = join(checkout, "dist", "entries", "pi.js");
    // Pi collects top-level extension files only from plain entries, so a
    // standalone force-include loads nothing.
    writeSettings(configDir, { extensions: [`+${relative(configDir, checkoutEntry)}`] });
    expect(detectPiIntegration(configDir).registered).toBe(false);

    writeSettings(configDir, {
      extensions: [
        relative(configDir, checkoutEntry),
        "!**/pi.js",
        `+${relative(configDir, checkoutEntry)}`,
      ],
    });
    expect(detectPiIntegration(configDir).registered).toBe(true);

    writeSettings(configDir, {
      extensions: [checkoutEntry, `-${checkoutEntry}`],
    });
    expect(detectPiIntegration(configDir).registered).toBe(false);
  });

  it("does not treat manifest-disabled npm or local rolebox packages as registered", () => {
    const npmDir = temporaryConfig();
    const installedRoot = join(npmDir, "npm", "node_modules", "rolebox");
    mkdirSync(join(installedRoot, "dist", "entries"), { recursive: true });
    writeFileSync(join(installedRoot, "dist", "entries", "pi.js"), "export default 1;\n");
    writeSettings(npmDir, { packages: ["npm:rolebox"] });
    writeFileSync(
      join(installedRoot, "package.json"),
      JSON.stringify({ name: "rolebox", pi: { extensions: [] } }),
      "utf-8",
    );
    expect(detectPiIntegration(npmDir).registered).toBe(false);

    writeFileSync(
      join(installedRoot, "package.json"),
      JSON.stringify({
        name: "rolebox",
        pi: { extensions: ["./dist/entries/pi.js", "-./dist/entries/pi.js"] },
      }),
      "utf-8",
    );
    expect(detectPiIntegration(npmDir).registered).toBe(false);

    writeSettings(npmDir, {
      packages: [{ source: "npm:rolebox", extensions: ["+dist/entries/pi.js"] }],
    });
    expect(detectPiIntegration(npmDir).registered).toBe(false);

    writeFileSync(
      join(installedRoot, "package.json"),
      JSON.stringify({ name: "rolebox", pi: { extensions: ["./dist/entries/pi.js"] } }),
      "utf-8",
    );
    writeSettings(npmDir, { packages: ["npm:rolebox"] });
    expect(detectPiIntegration(npmDir).registered).toBe(true);

    const localDir = temporaryConfig();
    const localRoot = fakeRoleboxPackageWithPi(localDir, "rolebox", "local-rolebox", {
      extensions: [],
    });
    writeSettings(localDir, { packages: ["./local-rolebox"] });
    expect(detectPiIntegration(localDir).registered).toBe(false);

    writeSettings(localDir, { extensions: [localRoot] });
    expect(detectPiIntegration(localDir).registered).toBe(false);

    writeFileSync(
      join(localRoot, "package.json"),
      JSON.stringify({
        name: "rolebox",
        pi: { extensions: ["./dist/entries/pi.js", "-./dist/entries/pi.js"] },
      }),
      "utf-8",
    );
    writeSettings(localDir, { packages: ["./local-rolebox"] });
    expect(detectPiIntegration(localDir).registered).toBe(false);

    writeFileSync(
      join(localRoot, "package.json"),
      JSON.stringify({ name: "rolebox", pi: { skills: [] } }),
      "utf-8",
    );
    expect(detectPiIntegration(localDir).registered).toBe(false);
  });

  it("honors package object filters that disable or allow rolebox's extension", () => {
    const filteredDir = temporaryConfig();
    writeSettings(filteredDir, {
      packages: [{ source: "npm:rolebox", extensions: [] }],
    });
    expect(detectPiIntegration(filteredDir).registered).toBe(false);

    const autoloadDir = temporaryConfig();
    writeSettings(autoloadDir, {
      packages: [{ source: "npm:rolebox", autoload: false }],
    });
    expect(detectPiIntegration(autoloadDir).registered).toBe(false);

    const negativeDir = temporaryConfig();
    writeSettings(negativeDir, {
      packages: [{ source: "npm:rolebox", extensions: ["!dist/entries/pi.js"] }],
    });
    expect(detectPiIntegration(negativeDir).registered).toBe(false);

    const globDir = temporaryConfig();
    writeSettings(globDir, {
      packages: [{ source: "npm:rolebox", extensions: ["!**/pi.js"] }],
    });
    expect(detectPiIntegration(globDir).registered).toBe(false);

    const forceExcludedDir = temporaryConfig();
    writeSettings(forceExcludedDir, {
      packages: [{ source: "npm:rolebox", extensions: ["-dist/entries/pi.js"] }],
    });
    expect(detectPiIntegration(forceExcludedDir).registered).toBe(false);

    const unmatchedDir = temporaryConfig();
    writeSettings(unmatchedDir, {
      packages: [{ source: "npm:rolebox", extensions: ["other/*.js"] }],
    });
    expect(detectPiIntegration(unmatchedDir).registered).toBe(false);

    const includeDir = temporaryConfig();
    writeSettings(includeDir, {
      packages: [{ source: "npm:rolebox", extensions: ["dist/entries/pi.js"] }],
    });
    expect(detectPiIntegration(includeDir).registered).toBe(true);

    const forcedDir = temporaryConfig();
    writeSettings(forcedDir, {
      packages: [
        { source: "npm:rolebox", autoload: false, extensions: ["+dist/entries/pi.js"] },
      ],
    });
    expect(detectPiIntegration(forcedDir).registered).toBe(true);

    const localDir = temporaryConfig();
    fakeRoleboxPackage(localDir, "rolebox");
    writeSettings(localDir, {
      packages: [{ source: "./rolebox", extensions: [] }],
    });
    expect(detectPiIntegration(localDir).registered).toBe(false);
    writeSettings(localDir, {
      packages: [
        { source: "./rolebox", autoload: false, extensions: ["dist/entries/pi.js"] },
      ],
    });
    expect(detectPiIntegration(localDir).registered).toBe(true);
  });

  it("uses Pi's convention fallback for filtered packages with empty or skills-only manifests", () => {
    for (const pi of [{ extensions: [] }, { skills: [] }]) {
      const hasPiExtensions = "extensions" in pi;

      const localDir = temporaryConfig();
      fakeConventionRoleboxPackage(localDir, "rolebox", "rolebox", pi);

      writeSettings(localDir, { packages: ["./rolebox"] });
      expect(detectPiIntegration(localDir).registered).toBe(false);

      writeSettings(localDir, { packages: [{ source: "./rolebox" }] });
      expect(detectPiIntegration(localDir).registered).toBe(!hasPiExtensions);

      writeSettings(localDir, {
        packages: [{ source: "./rolebox", extensions: ["+extensions/pi.js"] }],
      });
      expect(detectPiIntegration(localDir).registered).toBe(true);

      writeSettings(localDir, {
        packages: [{ source: "./rolebox", extensions: ["extensions/pi.js"] }],
      });
      expect(detectPiIntegration(localDir).registered).toBe(true);

      writeSettings(localDir, {
        packages: [
          { source: "./rolebox", autoload: false, extensions: ["+extensions/pi.js"] },
        ],
      });
      expect(detectPiIntegration(localDir).registered).toBe(true);

      writeSettings(localDir, { packages: [{ source: "./rolebox", extensions: [] }] });
      expect(detectPiIntegration(localDir).registered).toBe(false);

      writeSettings(localDir, {
        packages: [{ source: "./rolebox", autoload: false }],
      });
      expect(detectPiIntegration(localDir).registered).toBe(false);

      const npmDir = temporaryConfig();
      const installedRoot = join(npmDir, "npm", "node_modules", "rolebox");
      mkdirSync(join(installedRoot, "extensions"), { recursive: true });
      writeFileSync(
        join(installedRoot, "package.json"),
        JSON.stringify({ name: "rolebox", pi }),
        "utf-8",
      );
      writeFileSync(
        join(installedRoot, "extensions", "pi.js"),
        "export default 1;\n",
        "utf-8",
      );

      writeSettings(npmDir, { packages: ["npm:rolebox"] });
      expect(detectPiIntegration(npmDir).registered).toBe(false);
      writeSettings(npmDir, { packages: [{ source: "npm:rolebox" }] });
      expect(detectPiIntegration(npmDir).registered).toBe(!hasPiExtensions);
      writeSettings(npmDir, {
        packages: [{ source: "npm:rolebox", extensions: ["+extensions/pi.js"] }],
      });
      expect(detectPiIntegration(npmDir).registered).toBe(true);
    }
  });

  it("honors glob, basename and absolute extension exclusions and force overrides", () => {
    const configDir = temporaryConfig();
    writeSettings(configDir, { extensions: [ENTRY_PATH, "!**/pi.js"] });
    expect(detectPiIntegration(configDir).registered).toBe(false);

    writeSettings(configDir, { extensions: [ENTRY_PATH, "!pi.js"] });
    expect(detectPiIntegration(configDir).registered).toBe(false);

    writeSettings(configDir, { extensions: [ENTRY_PATH, `!${ENTRY_PATH}`] });
    expect(detectPiIntegration(configDir).registered).toBe(false);

    writeSettings(configDir, { extensions: [ENTRY_PATH, "!**/other.js"] });
    expect(detectPiIntegration(configDir).registered).toBe(true);

    writeSettings(configDir, { extensions: [ENTRY_PATH, "!**/pi.js", `+${ENTRY_PATH}`] });
    expect(detectPiIntegration(configDir).registered).toBe(true);

    writeSettings(configDir, {
      extensions: [ENTRY_PATH, "!**/pi.js", `+${ENTRY_PATH}`, `-${ENTRY_PATH}`],
    });
    expect(detectPiIntegration(configDir).registered).toBe(false);
  });

  it("detects a rolebox entry discovered inside a directory extension entry", () => {
    const configDir = temporaryConfig();
    const extensionDir = join(configDir, "extensions", "custom");
    mkdirSync(extensionDir, { recursive: true });
    symlinkSync(ENTRY_PATH, join(extensionDir, "pi.js"));
    writeSettings(configDir, { extensions: [extensionDir] });
    expect(detectPiIntegration(configDir)).toMatchObject({
      registered: true,
      via: "extension",
    });

    writeSettings(configDir, { extensions: [extensionDir, "!**/pi.js"] });
    expect(detectPiIntegration(configDir).registered).toBe(false);

    const manifestDir = join(configDir, "manifest-dir");
    mkdirSync(manifestDir, { recursive: true });
    writeFileSync(
      join(manifestDir, "package.json"),
      JSON.stringify({ pi: { extensions: [ENTRY_PATH] } }),
      "utf-8",
    );
    writeSettings(configDir, { extensions: [manifestDir] });
    expect(detectPiIntegration(configDir).registered).toBe(true);

    // Auto-discovered <configDir>/extensions/ outside settings.json stays out of scope.
    const autoDir = temporaryConfig();
    mkdirSync(join(autoDir, "extensions"), { recursive: true });
    symlinkSync(ENTRY_PATH, join(autoDir, "extensions", "rolebox.js"));
    expect(detectPiIntegration(autoDir).registered).toBe(false);
  });
});

describe("registerPiExtension", () => {
  it("creates settings.json on a missing file and round-trips through detection", () => {
    const configDir = temporaryConfig();
    const result = registerPiExtension(configDir, ENTRY_PATH);
    expect(result.changed).toBe(true);
    expect(result.alreadyRegistered).toBe(false);
    const path = piSettingsPath(configDir);
    expect(JSON.parse(readFileSync(path, "utf-8"))).toEqual({ extensions: [ENTRY_PATH] });
    if (process.platform !== "win32") {
      expect(statSync(path).mode & 0o777).toBe(0o600);
    }
    expect(detectPiIntegration(configDir)).toMatchObject({
      registered: true,
      via: "extension",
    });
  });

  it("preserves other keys and entries, is idempotent, and keeps the file mode", () => {
    const configDir = temporaryConfig();
    const settingsPath = writeSettings(configDir, {
      $schema: "https://pi.dev/schemas/settings.schema.json",
      theme: "dark",
      packages: ["npm:other"],
      extensions: ["./existing.ts"],
      custom: { nested: true },
    });
    if (process.platform !== "win32") chmodSync(settingsPath, 0o640);

    const first = registerPiExtension(configDir, ENTRY_PATH);
    expect(first.changed).toBe(true);
    const afterFirst = readFileSync(settingsPath, "utf-8");
    const parsed = JSON.parse(afterFirst) as Record<string, any>;
    expect(parsed.$schema).toBe("https://pi.dev/schemas/settings.schema.json");
    expect(parsed.theme).toBe("dark");
    expect(parsed.packages).toEqual(["npm:other"]);
    expect(parsed.extensions).toEqual(["./existing.ts", ENTRY_PATH]);
    expect(parsed.custom).toEqual({ nested: true });
    if (process.platform !== "win32") {
      expect(statSync(settingsPath).mode & 0o777).toBe(0o640);
    }

    const second = registerPiExtension(configDir, ENTRY_PATH);
    expect(second).toMatchObject({
      changed: false,
      alreadyRegistered: true,
      via: "extension",
    });
    expect(readFileSync(settingsPath, "utf-8")).toBe(afterFirst);
  });

  it("appends the canonical entry when settings only name a removed legacy path", () => {
    for (const legacy of ["dist/pi-extension.js", "src/pi-extension.ts"]) {
      const configDir = temporaryConfig();
      const legacyPath = join(PACKAGE_ROOT, legacy);
      const settings = { theme: "dark", extensions: [legacyPath] };
      writeSettings(configDir, settings);
      expect(findRoleboxPiRegistration(settings, configDir)).toEqual({ registered: false });
      expect(detectPiIntegration(configDir)).toMatchObject({
        registered: false,
        invalid: false,
      });

      const result = registerPiExtension(configDir, ENTRY_PATH);
      expect(result).toMatchObject({
        changed: true,
        alreadyRegistered: false,
        settingsPath: piSettingsPath(configDir),
        entryPath: ENTRY_PATH,
      });
      const afterFirst = readFileSync(piSettingsPath(configDir), "utf-8");
      expect(JSON.parse(afterFirst)).toEqual({
        theme: "dark",
        extensions: [legacyPath, ENTRY_PATH],
      });
      expect(detectPiIntegration(configDir)).toMatchObject({
        registered: true,
        via: "extension",
      });

      const second = registerPiExtension(configDir, ENTRY_PATH);
      expect(second).toMatchObject({
        changed: false,
        alreadyRegistered: true,
        via: "extension",
      });
      expect(readFileSync(piSettingsPath(configDir), "utf-8")).toBe(afterFirst);
    }
  });

  it("registers into zero-byte settings while preserving the file mode and rejecting whitespace", () => {
    const configDir = temporaryConfig();
    mkdirSync(configDir, { recursive: true });
    const settingsPath = piSettingsPath(configDir);
    writeFileSync(settingsPath, "", "utf-8");
    if (process.platform !== "win32") chmodSync(settingsPath, 0o640);

    const result = registerPiExtension(configDir, ENTRY_PATH);
    expect(result).toMatchObject({ changed: true, alreadyRegistered: false });
    expect(JSON.parse(readFileSync(settingsPath, "utf-8"))).toEqual({
      extensions: [ENTRY_PATH],
    });
    if (process.platform !== "win32") {
      expect(statSync(settingsPath).mode & 0o777).toBe(0o640);
    }
    expect(detectPiIntegration(configDir)).toMatchObject({
      registered: true,
      invalid: false,
    });

    const whitespaceDir = temporaryConfig();
    const whitespacePath = writeSettings(whitespaceDir, " \n\t");
    expect(() => registerPiExtension(whitespaceDir, ENTRY_PATH)).toThrow(
      /Cannot register rolebox/,
    );
    expect(readFileSync(whitespacePath, "utf-8")).toBe(" \n\t");
  });

  it("is a no-op when rolebox is already registered through a package", () => {
    const configDir = temporaryConfig();
    const settingsPath = writeSettings(configDir, {
      packages: ["npm:rolebox"],
      extensions: ["./existing.ts"],
    });
    const original = readFileSync(settingsPath, "utf-8");
    const result = registerPiExtension(configDir, ENTRY_PATH);
    expect(result).toMatchObject({
      changed: false,
      alreadyRegistered: true,
      via: "package",
    });
    expect(readFileSync(settingsPath, "utf-8")).toBe(original);
  });

  it("appends the extension when a filtered package object disables rolebox", () => {
    const configDir = temporaryConfig();
    const filteredPackage = { source: "npm:rolebox", extensions: [] };
    const settingsPath = writeSettings(configDir, {
      packages: [filteredPackage],
      extensions: ["./existing.ts"],
    });
    const result = registerPiExtension(configDir, ENTRY_PATH);
    expect(result).toMatchObject({
      changed: true,
      alreadyRegistered: false,
    });
    const parsed = JSON.parse(readFileSync(settingsPath, "utf-8")) as Record<string, unknown>;
    expect(parsed.packages).toEqual([filteredPackage]);
    expect(parsed.extensions).toEqual(["./existing.ts", ENTRY_PATH]);
    expect(detectPiIntegration(configDir)).toMatchObject({
      registered: true,
      via: "extension",
    });

    const second = registerPiExtension(configDir, ENTRY_PATH);
    expect(second).toMatchObject({
      changed: false,
      alreadyRegistered: true,
      via: "extension",
    });
  });

  it("refuses to append an entry and reports the concrete top-level exclusions", () => {
    const configDir = temporaryConfig();
    const settingsPath = writeSettings(configDir, {
      extensions: [ENTRY_PATH, "!**/pi.js"],
    });
    const original = readFileSync(settingsPath, "utf-8");
    expect(detectPiIntegration(configDir).registered).toBe(false);
    expect(() => registerPiExtension(configDir, ENTRY_PATH)).toThrow(/exclusion pattern/);
    expect(() => registerPiExtension(configDir, ENTRY_PATH)).toThrow("!**/pi.js");
    expect(readFileSync(settingsPath, "utf-8")).toBe(original);
    expect(() => registerPiExtension(configDir, ENTRY_PATH)).toThrow("!**/pi.js");
    expect(readFileSync(settingsPath, "utf-8")).toBe(original);

    const forceDir = temporaryConfig();
    const forcePath = writeSettings(forceDir, {
      extensions: [`-${ENTRY_PATH}`],
    });
    const forceOriginal = readFileSync(forcePath, "utf-8");
    expect(() => registerPiExtension(forceDir, ENTRY_PATH)).toThrow(/force-exclude pattern/);
    expect(() => registerPiExtension(forceDir, ENTRY_PATH)).toThrow(JSON.stringify(`-${ENTRY_PATH}`));
    expect(readFileSync(forcePath, "utf-8")).toBe(forceOriginal);
  });

  it("refuses to append an entry and reports restrictive top-level include globs", () => {
    const configDir = temporaryConfig();
    const settingsPath = writeSettings(configDir, {
      extensions: ["**/other.js"],
    });
    const original = readFileSync(settingsPath, "utf-8");
    expect(detectPiIntegration(configDir).registered).toBe(false);
    expect(() => registerPiExtension(configDir, ENTRY_PATH)).toThrow(/include pattern/);
    expect(() => registerPiExtension(configDir, ENTRY_PATH)).toThrow("**/other.js");
    expect(readFileSync(settingsPath, "utf-8")).toBe(original);
  });

  it("refuses malformed JSON or a non-array extensions field without touching the file", () => {
    const malformedDir = temporaryConfig();
    const malformedPath = writeSettings(malformedDir, "{ broken json");
    expect(() => registerPiExtension(malformedDir, ENTRY_PATH)).toThrow(/Cannot register rolebox/);
    expect(readFileSync(malformedPath, "utf-8")).toBe("{ broken json");

    const nonArrayDir = temporaryConfig();
    const nonArrayPath = writeSettings(nonArrayDir, { extensions: "./not-an-array.ts" });
    const original = readFileSync(nonArrayPath, "utf-8");
    expect(() => registerPiExtension(nonArrayDir, ENTRY_PATH)).toThrow(/not an array/);
    expect(readFileSync(nonArrayPath, "utf-8")).toBe(original);
  });
});

describe("findRoleboxPiRegistration", () => {
  it("ignores non-matching shapes and glob/exclusion entries", () => {
    const configDir = temporaryConfig();
    expect(
      findRoleboxPiRegistration(
        {
          packages: [42, { source: 7 }],
          extensions: [123, "builtin:mcp", "./*.ts", `!${ENTRY_PATH}`],
        },
        configDir,
      ),
    ).toEqual({ registered: false });
  });

  it("returns a typed read result through readPiSettings paths", () => {
    const configDir = temporaryConfig();
    writeSettings(configDir, { extensions: [ENTRY_PATH] });
    // Sanity check that the exported detection shape remains JSON-serializable.
    const detection = detectPiIntegration(configDir);
    const roundTrip = JSON.parse(JSON.stringify(detection)) as typeof detection;
    expect(roundTrip.registered).toBe(true);
    expect(roundTrip.invalid).toBe(false);
  });
});

describe("unregisterPiExtension", () => {
  it("removes canonical and relative rolebox extension entries while preserving packages, other entries and mode", () => {
    const configDir = temporaryConfig();
    const settingsPath = writeSettings(configDir, {
      theme: "dark",
      packages: ["npm:rolebox", "npm:other-package"],
      extensions: [
        ENTRY_PATH,
        `./${relative(configDir, ENTRY_PATH)}`,
        "/opt/user-extension.ts",
        "builtin:mcp",
        "!./excluded/*.ts",
      ],
      nested: { keep: true },
    });
    if (process.platform !== "win32") chmodSync(settingsPath, 0o640);

    const result = unregisterPiExtension(configDir, ENTRY_PATH);

    expect(result).toEqual({
      changed: true,
      removed: 2,
      settingsPath,
      invalid: false,
    });
    const parsed = JSON.parse(readFileSync(settingsPath, "utf-8")) as Record<string, unknown>;
    expect(parsed).toEqual({
      theme: "dark",
      packages: ["npm:rolebox", "npm:other-package"],
      extensions: ["/opt/user-extension.ts", "builtin:mcp", "!./excluded/*.ts"],
      nested: { keep: true },
    });
    if (process.platform !== "win32") {
      expect(statSync(settingsPath).mode & 0o777).toBe(0o640);
    }

    const beforeSecond = readFileSync(settingsPath, "utf-8");
    expect(unregisterPiExtension(configDir, ENTRY_PATH)).toEqual({
      changed: false,
      removed: 0,
      settingsPath,
      invalid: false,
    });
    expect(readFileSync(settingsPath, "utf-8")).toBe(beforeSecond);
  });

  it("deletes the extensions key when rolebox was its only entry", () => {
    const configDir = temporaryConfig();
    const settingsPath = writeSettings(configDir, {
      theme: "dark",
      extensions: [ENTRY_PATH],
    });

    const result = unregisterPiExtension(configDir, ENTRY_PATH);

    expect(result.changed).toBe(true);
    expect(result.removed).toBe(1);
    expect(JSON.parse(readFileSync(settingsPath, "utf-8"))).toEqual({ theme: "dark" });
  });

  it("leaves missing, invalid or non-array settings untouched", () => {
    const missingDir = temporaryConfig();
    const missingPath = piSettingsPath(missingDir);
    expect(unregisterPiExtension(missingDir, ENTRY_PATH)).toEqual({
      changed: false,
      removed: 0,
      settingsPath: missingPath,
      invalid: false,
    });
    expect(existsSync(missingPath)).toBe(false);

    const invalidDir = temporaryConfig();
    const invalidPath = writeSettings(invalidDir, "{ broken json");
    expect(unregisterPiExtension(invalidDir, ENTRY_PATH)).toEqual({
      changed: false,
      removed: 0,
      settingsPath: invalidPath,
      invalid: true,
    });
    expect(readFileSync(invalidPath, "utf-8")).toBe("{ broken json");

    const nonArrayDir = temporaryConfig();
    const nonArrayPath = writeSettings(nonArrayDir, { extensions: "./not-an-array.ts" });
    const original = readFileSync(nonArrayPath, "utf-8");
    expect(unregisterPiExtension(nonArrayDir, ENTRY_PATH)).toEqual({
      changed: false,
      removed: 0,
      settingsPath: nonArrayPath,
      invalid: false,
    });
    expect(readFileSync(nonArrayPath, "utf-8")).toBe(original);
  });
});
