import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import {
  LANGUAGE_SERVER_REGISTRY,
  getLanguageIdFromExtension,
  isServerAvailable,
  getServerConfig,
  autoDetectServers,
} from "../../src/lsp/servers.ts";

describe("Node PATH lookup", () => {
  let directory: string;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "rolebox-lsp-path-"));
    vi.stubEnv("PATH", directory);
    vi.stubEnv("PATHEXT", ".CMD");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(directory, { recursive: true, force: true });
  });

  it("finds language-server executables through PATH and PATHEXT", () => {
    const command = LANGUAGE_SERVER_REGISTRY.typescript![0]!.command;
    const filename = join(directory, command + (process.platform === "win32" ? ".CMD" : ""));
    writeFileSync(filename, "", { mode: 0o755 });
    expect(isServerAvailable("typescript")).toBe(true);
    expect(getServerConfig("typescript")?.command).toBe(filename);
  });

  it("ignores empty PATH entries before the configured directory", () => {
    const command = LANGUAGE_SERVER_REGISTRY.typescript![0]!.command;
    const filename = join(directory, command + (process.platform === "win32" ? ".CMD" : ""));
    writeFileSync(filename, "", { mode: 0o755 });
    vi.stubEnv("PATH", delimiter + directory);
    expect(getServerConfig("typescript")?.command).toBe(filename);
  });
});

// ---------------------------------------------------------------------------
// LANGUAGE_SERVER_REGISTRY (structural assertions)
// ---------------------------------------------------------------------------

describe("LANGUAGE_SERVER_REGISTRY", () => {
  it("defines entries for all expected languages", () => {
    const expected = ["typescript", "python", "go", "rust", "c", "cpp", "java", "ruby", "bash", "lua", "kotlin"];
    for (const lang of expected) {
      expect(LANGUAGE_SERVER_REGISTRY[lang]).toBeDefined();
      expect(Array.isArray(LANGUAGE_SERVER_REGISTRY[lang])).toBe(true);
    }
  });

  it("each entry has required fields", () => {
    for (const [langId, configs] of Object.entries(LANGUAGE_SERVER_REGISTRY)) {
      for (const config of configs) {
        expect(config.languageId).toBe(langId);
        expect(typeof config.command).toBe("string");
        expect(config.command.length).toBeGreaterThan(0);
        expect(Array.isArray(config.args)).toBe(true);
        expect(Array.isArray(config.filePatterns)).toBe(true);
        expect(Array.isArray(config.extensions)).toBe(true);
        expect(config.extensions.length).toBeGreaterThan(0);
      }
    }
  });

  it("no extension is shared between language entries", () => {
    const extToLang: Record<string, string> = {};
    for (const [langId, configs] of Object.entries(LANGUAGE_SERVER_REGISTRY)) {
      for (const config of configs) {
        for (const ext of config.extensions) {
          if (extToLang[ext] && extToLang[ext] !== langId) {
            // .h is shared between c and cpp — this is expected
            // .hpp is cpp-only; .c is c-only
            if (ext === ".h") continue; // c and cpp both handle .h
            throw new Error(`Extension ${ext} is claimed by both ${extToLang[ext]} and ${langId}`);
          }
          extToLang[ext] = langId;
        }
      }
    }
  });
});

// ---------------------------------------------------------------------------
// getLanguageIdFromExtension
// ---------------------------------------------------------------------------

describe("getLanguageIdFromExtension", () => {
  it("returns typescript for .ts", () => {
    expect(getLanguageIdFromExtension("file.ts")).toBe("typescript");
  });

  it("returns typescript for .tsx", () => {
    expect(getLanguageIdFromExtension("component.tsx")).toBe("typescript");
  });

  it("returns python for .py", () => {
    expect(getLanguageIdFromExtension("main.py")).toBe("python");
  });

  it("returns go for .go", () => {
    expect(getLanguageIdFromExtension("main.go")).toBe("go");
  });

  it("returns rust for .rs", () => {
    expect(getLanguageIdFromExtension("lib.rs")).toBe("rust");
  });

  it("returns bash for .sh", () => {
    expect(getLanguageIdFromExtension("script.sh")).toBe("bash");
  });

  it("returns bash for .bash", () => {
    expect(getLanguageIdFromExtension("script.bash")).toBe("bash");
  });

  it("handles full paths", () => {
    expect(getLanguageIdFromExtension("/home/user/project/src/index.ts")).toBe("typescript");
  });

  it("handles paths with multiple dots", () => {
    expect(getLanguageIdFromExtension("my.component.test.tsx")).toBe("typescript");
  });

  it("returns undefined for unknown extension", () => {
    expect(getLanguageIdFromExtension("file.xyz")).toBeUndefined();
  });

  it("returns undefined when file has no extension", () => {
    expect(getLanguageIdFromExtension("Makefile")).toBeUndefined();
  });

  it("is case-insensitive for extensions", () => {
    expect(getLanguageIdFromExtension("file.TS")).toBe("typescript");
    expect(getLanguageIdFromExtension("file.PY")).toBe("python");
    expect(getLanguageIdFromExtension("file.RS")).toBe("rust");
  });

  it("returns c for .c and cpp for .cpp", () => {
    expect(getLanguageIdFromExtension("source.c")).toBe("c");
    expect(getLanguageIdFromExtension("source.cpp")).toBe("cpp");
  });
});

// ---------------------------------------------------------------------------
// isServerAvailable
// ---------------------------------------------------------------------------

describe("isServerAvailable", () => {
  it("returns false for unknown language", () => {
    expect(isServerAvailable("unknown-lang")).toBe(false);
  });

});

// ---------------------------------------------------------------------------
// getServerConfig
// ---------------------------------------------------------------------------

describe("getServerConfig", () => {
  it("returns null for unknown language", () => {
    expect(getServerConfig("nonexistent")).toBeNull();
  });

  it("returns the configured shape for a known language", () => {
    const config = getServerConfig("typescript");
    expect(config).not.toBeNull();
    expect(config!.languageId).toBe("typescript");
    expect(config!.command.length).toBeGreaterThan(0);
    expect(Array.isArray(config!.args)).toBe(true);
    expect(Array.isArray(config!.filePatterns)).toBe(true);
    expect(config!.extensions).toContain(".ts");
  });
});

// ---------------------------------------------------------------------------
// autoDetectServers
// ---------------------------------------------------------------------------

describe("autoDetectServers", () => {
  it.skipIf(!isServerAvailable("typescript"))("detects typescript when package.json is present", () => {
    // rolebox project has package.json, so typescript should be detected
    const result = autoDetectServers(process.cwd());
    expect(result).toContain("typescript");
  });
});


describe("autoDetectServers project gating", () => {
  const roots: string[] = [];
  const temporary = (prefix: string): string => {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    roots.push(dir);
    return dir;
  };

  afterEach(() => {
    vi.unstubAllEnvs();
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  it("does not report a language whose executable exists without its project marker", () => {
    const emptyProject = temporary("rolebox-lsp-empty-");
    const bin = temporary("rolebox-lsp-bin-");
    const home = temporary("rolebox-lsp-home-");
    const suffix = process.platform === "win32" ? ".CMD" : "";
    writeFileSync(join(bin, "gopls" + suffix), "", { mode: 0o755 });
    vi.stubEnv("PATH", bin);
    vi.stubEnv("HOME", home);
    vi.stubEnv("USERPROFILE", home);
    vi.stubEnv("PATHEXT", ".CMD");

    expect(autoDetectServers(emptyProject)).not.toContain("go");

    writeFileSync(join(emptyProject, "go.mod"), "module example.com/empty\n");
    expect(autoDetectServers(emptyProject)).toContain("go");
  });

  it("still detects filePatterns-free shell servers with only an executable", () => {
    const emptyProject = temporary("rolebox-lsp-empty-");
    const bin = temporary("rolebox-lsp-bin-");
    const home = temporary("rolebox-lsp-home-");
    const suffix = process.platform === "win32" ? ".CMD" : "";
    writeFileSync(join(bin, "bash-language-server" + suffix), "", { mode: 0o755 });
    vi.stubEnv("PATH", bin);
    vi.stubEnv("HOME", home);
    vi.stubEnv("USERPROFILE", home);
    vi.stubEnv("PATHEXT", ".CMD");

    expect(autoDetectServers(emptyProject)).toContain("bash");
  });
});


describe("autoDetectServers target-directory scope", () => {
  const roots: string[] = [];
  const temporary = (prefix: string): string => {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    roots.push(dir);
    return dir;
  };
  afterEach(() => {
    vi.unstubAllEnvs();
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  it("does not use the process cwd as an extra project root", () => {
    const emptyProject = temporary("rolebox-lsp-empty-cwd-");
    const bin = temporary("rolebox-lsp-bin-cwd-");
    const home = temporary("rolebox-lsp-home-cwd-");
    const suffix = process.platform === "win32" ? ".CMD" : "";
    writeFileSync(join(bin, "typescript-language-server" + suffix), "", { mode: 0o755 });
    vi.stubEnv("PATH", bin);
    vi.stubEnv("HOME", home);
    vi.stubEnv("USERPROFILE", home);
    vi.stubEnv("PATHEXT", ".CMD");

    // The repository cwd has package.json, so scanning cwd would falsely detect
    // typescript for this empty target directory.
    expect(autoDetectServers(emptyProject)).not.toContain("typescript");
  });

  it.skipIf(process.platform === "win32" ||
    existsSync("/usr/local/bin/bash-language-server") ||
    existsSync("/opt/homebrew/bin/bash-language-server") ||
    existsSync("/usr/bin/bash-language-server"))(
    "ignores relative common paths when HOME is unset",
    () => {
      const root = temporary("rolebox-lsp-home-relative-");
      mkdirSync(join(root, ".local", "bin"), { recursive: true });
      writeFileSync(join(root, ".local", "bin", "bash-language-server"), "", { mode: 0o755 });
      const previous = process.cwd();
      vi.stubEnv("PATH", "");
      vi.stubEnv("HOME", "");
      vi.stubEnv("USERPROFILE", "");
      vi.stubEnv("PATHEXT", ".CMD");
      try {
        process.chdir(root);
        expect(isServerAvailable("bash")).toBe(false);
      } finally {
        process.chdir(previous);
      }
    },
  );
});
