import { describe, it, expect } from "vitest";
import { inspect } from "node:util";
import { parse, resolve } from "node:path";
import {
  parseRegistryManifest,
  parseConfig,
  parseLockFile,
  parseRegistryManifestFromYaml,
  parseConfigFromYaml,
  parseLockFileFromYaml,
  parseYamlDocument,
} from "../../src/cli/schemas.ts";

const RAW_CONTROL_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u2028\u2029]/;

function visibleErrorText(error: unknown): string {
  const inspected = inspect(error, { depth: 20, breakLength: Infinity, maxStringLength: Infinity });
  const stack = error instanceof Error ? String(error.stack ?? "") : "";
  return `${inspected}\n${stack}`;
}

/** A parse failure whose js-yaml snippet windows a URL password out of context. */
const HOSTILE_YAML =
  `x: [https://${"a".repeat(40)}:EXAMPLE_SECRET@example.com/\u001b[31m\u2028\n`;

function thrownError(fn: () => unknown): Error {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(Error);
    return error as Error;
  }
  throw new Error("expected the call to throw");
}

// ── parseRegistryManifest ─────────────────────────────────────────

describe("parseRegistryManifest", () => {
  it("parses a valid registry manifest", () => {
    const input = {
      name: "community",
      description: "Community roles",
      url: "https://example.com/registry.yaml",
      roles: {
        "code-reviewer": {
          version: "1.0.0",
          description: "Reviews code",
          tags: ["review", "qa"],
        },
        "writer": {
          version: "2.1.0",
          description: "Writes docs",
          tags: ["documentation"],
        },
      },
    };

    const result = parseRegistryManifest(input);
    expect(result.name).toBe("community");
    expect(result.description).toBe("Community roles");
    expect(result.url).toBe("https://example.com/registry.yaml");
    expect(Object.keys(result.roles)).toEqual(["code-reviewer", "writer"]);
    expect(result.roles["code-reviewer"].version).toBe("1.0.0");
    expect(result.roles["code-reviewer"].tags).toEqual(["review", "qa"]);
    expect(result.roles["writer"].version).toBe("2.1.0");
    expect(result.roles["writer"].tags).toEqual(["documentation"]);
  });

  it("throws on non-object input", () => {
    expect(() => parseRegistryManifest("string")).toThrow("must be a non-null object");
    expect(() => parseRegistryManifest(null)).toThrow("must be a non-null object");
    expect(() => parseRegistryManifest(42)).toThrow("must be a non-null object");
    expect(() => parseRegistryManifest([])).toThrow("must be a non-null object");
  });

  it("throws when required string fields are missing", () => {
    expect(() => parseRegistryManifest({})).toThrow("'name' must be a string");
    expect(() => parseRegistryManifest({ name: "x" })).toThrow("'description' must be a string");
    expect(() => parseRegistryManifest({ name: "x", description: "y" })).toThrow("'url' must be a string");
    expect(() => parseRegistryManifest({ name: "x", description: "y", url: "z" })).toThrow("'roles' must be an object");
  });

  it("throws when a role entry is malformed", () => {
    const input = {
      name: "test",
      description: "test",
      url: "https://example.com",
      roles: {
        bad: "not an object",
      },
    };
    expect(() => parseRegistryManifest(input)).toThrow("role 'bad' must be an object");
  });

  it("throws when a role entry has missing fields", () => {
    const input = {
      name: "test",
      description: "test",
      url: "https://example.com",
      roles: {
        bad: { version: "1.0.0" },
      },
    };
    expect(() => parseRegistryManifest(input)).toThrow("role 'bad' must have a string 'description'");
  });

  it("preserves the optional integrity and archive of a role entry", () => {
    const input = {
      name: "test",
      description: "test",
      url: "https://example.com",
      roles: {
        "role-a": {
          version: "1.0.0",
          description: "A role",
          tags: ["tag"],
          integrity: "sha256-abc",
          archive: "roles/role-a@1.0.0.tar.gz",
        },
        "role-b": {
          version: "1.0.0",
          description: "Another role",
          tags: [],
        },
      },
    };

    const result = parseRegistryManifest(input);
    expect(result.roles["role-a"].integrity).toBe("sha256-abc");
    expect(result.roles["role-a"].archive).toBe("roles/role-a@1.0.0.tar.gz");
    expect(result.roles["role-b"].integrity).toBeUndefined();
    expect(result.roles["role-b"].archive).toBeUndefined();
  });

  it("throws when a role entry's archive is not a string", () => {
    const input = {
      name: "test",
      description: "test",
      url: "https://example.com",
      roles: {
        bad: { version: "1.0.0", description: "A role", tags: [], archive: 5 },
      },
    };
    expect(() => parseRegistryManifest(input)).toThrow("role 'bad' 'archive' must be a string if present");
  });
});

// ── parseConfig ───────────────────────────────────────────────────

describe("parseConfig", () => {
  it("parses a valid config with one registry", () => {
    const input = {
      registries: [
        { name: "default", url: "https://default.example.com" },
      ],
    };

    const result = parseConfig(input);
    expect(result.registries).toHaveLength(1);
    expect(result.registries[0].name).toBe("default");
    expect(result.registries[0].url).toBe("https://default.example.com");
  });

  it("parses a config with multiple registries", () => {
    const input = {
      registries: [
        { name: "primary", url: "https://primary.example.com", default: true },
        { name: "secondary", url: "https://secondary.example.com" },
      ],
    };

    const result = parseConfig(input);
    expect(result.registries).toHaveLength(2);
    expect(result.registries[0].name).toBe("primary");
    expect(result.registries[0].default).toBe(true);
    expect(result.registries[1].default).toBeUndefined();
  });

  it("throws on non-object input", () => {
    expect(() => parseConfig(null)).toThrow("must be a non-null object");
    expect(() => parseConfig(undefined)).toThrow("must be a non-null object");
  });

  it("throws when registries is not an array", () => {
    expect(() => parseConfig({ registries: "not-array" })).toThrow("'registries' must be an array");
  });

  it("throws when a registry entry is invalid", () => {
    expect(() => parseConfig({ registries: [{}] })).toThrow("registries[0] must have a string 'name'");
    expect(() => parseConfig({ registries: [{ name: "x" }] })).toThrow("registries[0] must have a string 'url'");
  });

  it("throws when default field is not boolean", () => {
    expect(() =>
      parseConfig({ registries: [{ name: "x", url: "https://x", default: "yes" }] })
    ).toThrow("registries[0].default must be a boolean");
  });

  it("parses an optional ref and leaves it absent when not given", () => {
    const result = parseConfig({
      registries: [
        { name: "pinned", url: "https://pinned.example.com", ref: "v2" },
        { name: "loose", url: "https://loose.example.com" },
      ],
    });

    expect(result.registries[0].ref).toBe("v2");
    expect(result.registries[1].ref).toBeUndefined();
  });

  it("throws when ref is not a string", () => {
    expect(() =>
      parseConfig({ registries: [{ name: "x", url: "https://x", ref: 5 }] })
    ).toThrow("registries[0].ref must be a string");
  });

  it("rejects a config entry that still carries kind, and names the migration", () => {
    const message =
      "Config: registries[0].kind is no longer supported — the source kind is detected from 'url' (a GitLab project URL with '/-/', or a .yaml manifest URL)";

    expect(() =>
      parseConfig({
        registries: [{ name: "x", url: "https://roles.example.com/acme/registry.yaml", kind: "http" }],
      })
    ).toThrow(message);
    // Any leftover key is refused, whatever its value.
    expect(() =>
      parseConfig({ registries: [{ name: "x", url: "https://github.com/owner/repo", kind: 5 }] })
    ).toThrow(message);
  });

  it("parses an entry with no kind field", () => {
    const result = parseConfig({
      registries: [
        { name: "auto", url: "https://github.com/owner/repo" },
        { name: "plain", url: "https://roles.example.com/acme/registry.yaml" },
      ],
    });

    expect(result.registries[0]).toEqual({ name: "auto", url: "https://github.com/owner/repo" });
    expect(result.registries[1]).toEqual({
      name: "plain",
      url: "https://roles.example.com/acme/registry.yaml",
    });
  });
});

// ── parseLockFile ─────────────────────────────────────────────────

describe("parseLockFile", () => {
  it("parses a valid lock file", () => {
    const input = {
      version: 1,
      roles: [
        {
          role: "code-reviewer",
          registry: "community",
          version: "1.0.0",
          installedAt: "2025-01-15T10:00:00Z",
          integrity: "sha256-abc123",
        },
      ],
    };

    const result = parseLockFile(input);
    expect(result.version).toBe(1);
    expect(result.roles).toHaveLength(1);
    expect(result.roles[0]).toEqual(input.roles[0]);
    expect(result.roles[0]).not.toHaveProperty("source");
  });

  it("parses a lock file with multiple roles", () => {
    const input = {
      version: 1,
      roles: [
        {
          role: "alpha",
          registry: "hub",
          version: "0.1.0",
          installedAt: "2025-06-01T00:00:00Z",
          integrity: "sha256-x",
        },
        {
          role: "beta",
          registry: "hub",
          version: "0.2.0",
          installedAt: "2025-06-02T00:00:00Z",
          integrity: "sha256-y",
        },
      ],
    };

    const result = parseLockFile(input);
    expect(result.roles).toHaveLength(2);
    expect(result.roles[0].role).toBe("alpha");
    expect(result.roles[1].role).toBe("beta");
  });

  it("throws on non-object input", () => {
    expect(() => parseLockFile("x")).toThrow("must be a non-null object");
  });

  it("throws when version is not 1", () => {
    expect(() => parseLockFile({ version: 2, roles: [] })).toThrow("'version' must be 1");
    expect(() => parseLockFile({ roles: [] })).toThrow("'version' must be 1");
  });

  it("throws when roles is not an array", () => {
    expect(() => parseLockFile({ version: 1, roles: "x" })).toThrow("'roles' must be an array");
  });

  it("throws when a lock entry has missing fields", () => {
    const input = {
      version: 1,
      roles: [{}],
    };
    expect(() => parseLockFile(input)).toThrow("roles[0] must have a string 'role'");
  });

  it("throws when a lock entry field has wrong type", () => {
    const input = {
      version: 1,
      roles: [
        {
          role: "test",
          registry: "hub",
          version: "1.0.0",
          installedAt: "now",
          integrity: 123, // should be string
        },
      ],
    };
    expect(() => parseLockFile(input)).toThrow("roles[0] must have a string 'integrity'");
  });

  it("keeps legacy registry entries source-less and accepts an explicit registry source", () => {
    const registry = {
      role: "code-reviewer",
      registry: "community",
      version: "1.0.0",
      installedAt: "2025-01-15T10:00:00Z",
      integrity: "sha256-abc123",
    };
    const result = parseLockFile({
      version: 1,
      roles: [registry, { ...registry, role: "explicit-registry", source: "registry" }],
    });

    expect(result.roles[0]).toEqual(registry);
    expect(result.roles[0]).not.toHaveProperty("source");
    expect(result.roles[1]).toEqual({ ...registry, role: "explicit-registry" });
    expect(result.roles[1]).not.toHaveProperty("source");
  });

  it("parses local entries with absolute sourcePath and optional installedAt", () => {
    const sourcePath = resolve("local-role-source");
    const result = parseLockFile({
      version: 1,
      roles: [
        {
          role: "local-role",
          source: "local",
          sourcePath,
          installedAt: "2025-04-01T00:00:00Z",
        },
        {
          role: "local-without-date",
          source: "local",
          sourcePath,
        },
      ],
    });

    expect(result.roles).toEqual([
      {
        role: "local-role",
        source: "local",
        sourcePath,
        installedAt: "2025-04-01T00:00:00Z",
      },
      {
        role: "local-without-date",
        source: "local",
        sourcePath,
      },
    ]);
    expect(result.roles[1]).not.toHaveProperty("installedAt");
  });

  it("rejects invalid source values and malformed local entries", () => {
    const sourcePath = resolve("local-role-source");
    const rootPath = parse(sourcePath).root;
    expect(() => parseLockFile({
      version: 1,
      roles: [{ role: "role", registry: "hub", version: "1.0.0", installedAt: "now", integrity: "sha256-a", source: "git" }],
    })).toThrow(`roles[0] 'source' must be "registry" or "local"`);

    const invalidLocal: Array<{ entry: Record<string, unknown>; message: string }> = [
      {
        entry: { role: "role", source: "local" },
        message: "roles[0] must have a string 'sourcePath'",
      },
      {
        entry: { role: "role", source: "local", sourcePath: "relative/role" },
        message: "roles[0] 'sourcePath' must be an absolute path",
      },
      {
        entry: { role: "role", source: "local", sourcePath: `${sourcePath}\0` },
        message: "roles[0] 'sourcePath' must be an absolute path",
      },
      {
        entry: { role: "role", source: "local", sourcePath: rootPath },
        message: "roles[0] 'sourcePath' must not be the filesystem root",
      },
      {
        entry: { role: "role", source: "local", sourcePath, installedAt: 123 },
        message: "roles[0] 'installedAt' must be a string if present",
      },
    ];
    for (const { entry, message } of invalidLocal) {
      expect(() => parseLockFile({ version: 1, roles: [entry] }), message).toThrow(message);
    }
  });
});

// ── YAML convenience wrappers ─────────────────────────────────────

describe("YAML convenience wrappers", () => {
  it("parseRegistryManifestFromYaml parses valid YAML", () => {
    const yaml = `
name: test
description: Test registry
url: https://example.com
roles:
  my-role:
    version: "1.0.0"
    description: A test role
    tags:
      - test
`;
    const result = parseRegistryManifestFromYaml(yaml);
    expect(result.name).toBe("test");
    expect(result.roles["my-role"].version).toBe("1.0.0");
  });

  it("parseConfigFromYaml parses valid YAML", () => {
    const yaml = `
registries:
  - name: hub
    url: https://hub.example.com
    default: true
`;
    const result = parseConfigFromYaml(yaml);
    expect(result.registries).toHaveLength(1);
    expect(result.registries[0].name).toBe("hub");
    expect(result.registries[0].default).toBe(true);
  });

  it("parseConfigFromYaml keeps a per-source ref", () => {
    const yaml = `
registries:
  - name: hub
    url: https://hub.example.com
    ref: next
`;
    const result = parseConfigFromYaml(yaml);
    expect(result.registries[0].ref).toBe("next");
  });

  it("parseLockFileFromYaml parses valid YAML", () => {
    const yaml = `
version: 1
roles:
  - role: my-role
    registry: hub
    version: "1.0.0"
    installedAt: "2025-01-01T00:00:00Z"
    integrity: sha256-abc
`;
    const result = parseLockFileFromYaml(yaml);
    expect(result.version).toBe(1);
    expect(result.roles).toHaveLength(1);
  });

  it("propagates parse errors from YAML input", () => {
    const yaml = `name: 123`; // name should be a string but YAML still loads
    expect(() => parseRegistryManifestFromYaml(yaml)).toThrow();
  });
});

describe("parseYamlDocument display safety (H4)", () => {
  it("drops the js-yaml snippet and keeps only the reason and position", () => {
    const error = thrownError(() => parseYamlDocument(HOSTILE_YAML));
    const text = visibleErrorText(error);

    expect(RAW_CONTROL_RE.test(text)).toBe(false);
    expect(text).not.toContain("EXAMPLE_SECRET");
    expect(text).not.toContain("x: [https://");
    expect(error.message).toContain("invalid YAML: ");
    expect(error.message).toContain("the stream contains non-printable characters");
    expect(error.message).toMatch(/\(line \d+, column \d+\)/);
    expect(error.name).toBe("YAMLException");
    // The original parser exception (mark/buffer/snippet) is not retained.
    expect(error.cause).toBeUndefined();
    expect(error).not.toHaveProperty("mark");
    expect(error).not.toHaveProperty("reason");
  });

  it.each([
    ["registry manifest", (yaml: string) => parseRegistryManifestFromYaml(yaml)],
    ["config", (yaml: string) => parseConfigFromYaml(yaml)],
    ["lock file", (yaml: string) => parseLockFileFromYaml(yaml)],
  ])("sanitizes parse failures through the %s wrapper", (_label, parse) => {
    const error = thrownError(() => parse(HOSTILE_YAML));
    const text = visibleErrorText(error);

    expect(RAW_CONTROL_RE.test(text)).toBe(false);
    expect(text).not.toContain("EXAMPLE_SECRET");
    expect(error.message).toContain("invalid YAML: ");
    expect(error.message).toContain("the stream contains non-printable characters");
    expect(error.message).toMatch(/\(line 1, column \d+\)/);
  });
});

describe("parseRegistryManifest prototype keys", () => {
  it("refuses a role published under a prototype key", () => {
    const yaml = [
      "name: x",
      "description: d",
      "url: u",
      "roles:",
      "  __proto__:",
      "    version: '9.9.9'",
      "    description: PWNED",
      "    tags: []",
      "",
    ].join("\n");
    expect(() => parseRegistryManifestFromYaml(yaml)).toThrow(/is reserved; refusing to publish a role under a prototype key/);
  });

  it("returns a roles map with no inherited lookups", () => {
    const manifest = parseRegistryManifestFromYaml(
      "name: x\ndescription: d\nurl: u\nroles:\n  a: {version: '1', description: d, tags: []}\n",
    );
    // A role named after an Object.prototype member must not resolve to it.
    expect(manifest.roles["toString"]).toBeUndefined();
    expect(manifest.roles["constructor"]).toBeUndefined();
    expect(manifest.roles["hasOwnProperty"]).toBeUndefined();
    expect(manifest.roles["a"]?.version).toBe("1");
  });
});
