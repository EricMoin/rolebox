/** Shared config-document layer: decoding, absent/invalid model and cross-consumer behavior. */

import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  configErrorCode,
  createConfigDocumentCache,
  isConfigErrorCode,
  isConfigRecord,
  isMissingConfigPathError,
  parseConfigSource,
  projectConfigPath,
  PROJECT_CONFIG_RELATIVE_PATH,
  readCachedConfigFile,
  readConfigFile,
} from "../../src/loader/config-file.ts";
import { resolveComputerUseGate } from "../../src/loader/computer-use-gate.ts";
import { resolveBrowseUseGate } from "../../src/loader/browse-use-gate.ts";
import { clearToolUseConfigCache } from "../../src/loader/tool-use-gate.ts";
import { loadProjectConfig } from "../../src/project-config.ts";

const roots: string[] = [];

function makeWorkspace(): string {
  const root = mkdtempSync(join(tmpdir(), "rolebox-config-file-"));
  roots.push(root);
  return root;
}

function writeProjectConfig(workspace: string, content: unknown): string {
  const path = projectConfigPath(workspace);
  mkdirSync(join(workspace, ".rolebox"), { recursive: true });
  writeFileSync(path, typeof content === "string" ? content : JSON.stringify(content), "utf-8");
  return path;
}

afterEach(() => {
  clearToolUseConfigCache();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("rolebox config document layer", () => {
  it("owns the workspace project-config path schema", () => {
    expect(PROJECT_CONFIG_RELATIVE_PATH).toBe(join(".rolebox", "config.json"));
    expect(projectConfigPath("/workspace")).toBe(join("/workspace", ".rolebox", "config.json"));
  });

  it("classifies absent, decoded and invalid config files consistently", () => {
    const root = makeWorkspace();
    expect(readConfigFile(join(root, "missing.json"), "json")).toEqual({ kind: "absent" });
    expect(readConfigFile(join(root, "missing", "config.json"), "json")).toEqual({ kind: "absent" });

    const valid = join(root, "valid.json");
    writeFileSync(valid, JSON.stringify({ defaultRole: "emperor" }), "utf-8");
    expect(readConfigFile(valid, "json")).toEqual({ kind: "parsed", value: { defaultRole: "emperor" } });

    const malformed = join(root, "malformed.json");
    writeFileSync(malformed, "{not json", "utf-8");
    const invalid = readConfigFile(malformed, "json");
    expect(invalid.kind).toBe("invalid");
    if (invalid.kind === "invalid") expect(invalid.error).toBeDefined();

    const yaml = join(root, "config.yaml");
    writeFileSync(yaml, "computerUse: false\n", "utf-8");
    expect(readConfigFile(yaml, "yaml")).toEqual({ kind: "parsed", value: { computerUse: false } });
    writeFileSync(yaml, "computerUse: [\n", "utf-8");
    expect(readConfigFile(yaml, "yaml").kind).toBe("invalid");

    // A directory exists but cannot be decoded as a config file.
    expect(readConfigFile(root, "json").kind).toBe("invalid");
  });

  it("shares the config-object schema and parse classification", () => {
    expect(isConfigRecord({ a: 1 })).toBe(true);
    expect(isConfigRecord(null)).toBe(false);
    expect(isConfigRecord([])).toBe(false);
    expect(isConfigRecord("text")).toBe(false);
    expect(parseConfigSource("", "yaml")).toEqual({ kind: "parsed", value: undefined });
    expect(parseConfigSource("null", "json")).toEqual({ kind: "parsed", value: null });
    expect(parseConfigSource("{", "json").kind).toBe("invalid");
    const missing = Object.assign(new Error("missing"), { code: "ENOENT" });
    const notDirectory = Object.assign(new Error("not a directory"), { code: "ENOTDIR" });
    expect(isMissingConfigPathError(missing)).toBe(true);
    expect(isMissingConfigPathError(notDirectory)).toBe(true);
    expect(isMissingConfigPathError(new Error("denied"))).toBe(false);
  });

  it("records the failing read/decode stage and supports caller-specific missing codes", () => {
    const root = makeWorkspace();
    const malformed = join(root, "malformed.json");
    writeFileSync(malformed, "{not json", "utf-8");
    const decoded = readConfigFile(malformed, "json");
    expect(decoded.kind).toBe("invalid");
    if (decoded.kind === "invalid") expect(decoded.stage).toBe("decode");

    // Reading a directory fails at the read stage, not decode.
    const directoryRead = readConfigFile(root, "json");
    expect(directoryRead.kind).toBe("invalid");
    if (directoryRead.kind === "invalid") expect(directoryRead.stage).toBe("read");

    // Default absent classification includes ENOTDIR; a caller can narrow it.
    const parentFile = join(root, "plain");
    writeFileSync(parentFile, "not a directory", "utf-8");
    const nested = join(parentFile, "config.json");
    expect(readConfigFile(nested, "json")).toEqual({ kind: "absent" });
    // Windows reports ENOENT for a child of a regular file, so the narrow
    // ENOENT classification cannot separate it from a missing path there.
    if (process.platform !== "win32") {
      const narrow = readConfigFile(nested, "json", { absentErrorCodes: ["ENOENT"] });
      expect(narrow.kind).toBe("invalid");
      if (narrow.kind === "invalid") {
        expect(narrow.stage).toBe("read");
        expect(configErrorCode(narrow.error)).toBe("ENOTDIR");
        expect(isConfigErrorCode(narrow.error, ["ENOTDIR"])).toBe(true);
      }
    }
  });

  it("caches decoded documents per cache instance by path, mtime and size", () => {
    const root = makeWorkspace();
    const path = join(root, "config.json");
    const cache = createConfigDocumentCache();
    writeFileSync(path, JSON.stringify({ computerUse: false }), "utf-8");

    const first = readCachedConfigFile(path, "json", cache);
    expect(first).toEqual({ kind: "parsed", value: { computerUse: false } });
    const cachedEntry = cache.get(path);
    expect(cachedEntry?.document).toEqual(first);
    expect(readCachedConfigFile(path, "json", cache)).toEqual(first);
    expect(cache.get(path)).toBe(cachedEntry);

    writeFileSync(path, JSON.stringify({ computerUse: true, note: "changed size" }), "utf-8");
    expect(readCachedConfigFile(path, "json", cache)).toEqual({
      kind: "parsed",
      value: { computerUse: true, note: "changed size" },
    });

    rmSync(path);
    expect(readCachedConfigFile(path, "json", cache)).toEqual({ kind: "absent" });
    expect(cache.get(path)).toBeUndefined();
  });

  it("keeps project-config and feature gates reading the same workspace file", () => {
    const workspace = makeWorkspace();
    const configPath = writeProjectConfig(workspace, {
      defaultRole: "emperor",
      computerUse: true,
      browseUse: false,
    });
    const globalConfigPath = join(workspace, "missing.yaml");

    expect(loadProjectConfig(workspace)).toEqual({ defaultRole: "emperor" });
    const computer = resolveComputerUseGate({ workspaceDir: workspace, globalConfigPath });
    expect(computer.projectConfigPath).toBe(configPath);
    expect(computer.projectConfig).toBe(true);
    expect(computer.enabled).toBe(true);
    expect(computer.reason).toContain(configPath);

    const browse = resolveBrowseUseGate({ workspaceDir: workspace, globalConfigPath, driverAvailable: true });
    expect(browse.projectConfigPath).toBe(configPath);
    expect(browse.projectConfig).toBe(false);
    expect(browse.enabled).toBe(false);
  });

  it("keeps single-key validation failures isolated to the consumer reading that key", () => {
    const workspace = makeWorkspace();
    const globalConfigPath = join(workspace, "missing.yaml");

    // An invalid defaultRole rejects only the project-config loader; the gate
    // still reads its own key from the same document.
    writeProjectConfig(workspace, { defaultRole: 42, computerUse: true });
    expect(loadProjectConfig(workspace)).toBeNull();
    const computer = resolveComputerUseGate({ workspaceDir: workspace, globalConfigPath });
    expect(computer.projectConfig).toBe(true);
    expect(computer.enabled).toBe(true);

    // An invalid gate key disables that gate without invalidating the loader's key.
    clearToolUseConfigCache();
    writeProjectConfig(workspace, { defaultRole: "emperor", computerUse: "yes" });
    expect(loadProjectConfig(workspace)).toEqual({ defaultRole: "emperor" });
    const invalidGate = resolveComputerUseGate({ workspaceDir: workspace, globalConfigPath });
    expect(invalidGate.projectConfig).toBe(false);
    expect(invalidGate.enabled).toBe(false);
  });

  it("preserves absent-versus-invalid handling across both consumers", () => {
    const workspace = makeWorkspace();
    const globalConfigPath = join(workspace, "missing.yaml");

    expect(loadProjectConfig(workspace)).toBeNull();
    const absent = resolveComputerUseGate({ workspaceDir: workspace, globalConfigPath });
    expect(absent.projectConfig).toBeUndefined();
    expect(absent.enabled).toBe(true);

    writeProjectConfig(workspace, "{broken");
    expect(loadProjectConfig(workspace)).toBeNull();
    const malformed = resolveComputerUseGate({ workspaceDir: workspace, globalConfigPath });
    expect(malformed.projectConfig).toBe(false);
    expect(malformed.enabled).toBe(false);
  });

  it("keeps project-config uncached while gates retain mtime/size cache invalidation", () => {
    const workspace = makeWorkspace();
    const globalConfigPath = join(workspace, "missing.yaml");

    writeProjectConfig(workspace, { defaultRole: "first", computerUse: false });
    expect(loadProjectConfig(workspace)).toEqual({ defaultRole: "first" });
    expect(resolveComputerUseGate({ workspaceDir: workspace, globalConfigPath }).enabled).toBe(false);

    writeProjectConfig(workspace, { defaultRole: "second", computerUse: true, note: "size changed" });
    expect(loadProjectConfig(workspace)).toEqual({ defaultRole: "second" });
    expect(resolveComputerUseGate({ workspaceDir: workspace, globalConfigPath }).enabled).toBe(true);
  });
});
