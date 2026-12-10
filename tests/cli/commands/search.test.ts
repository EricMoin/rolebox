import { beforeEach as resetBeforeEach } from "vitest";
import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir, homedir } from "node:os";
import { dump } from "js-yaml";
import type { RegistryManifest } from "../../../src/cli/types.ts";

const mockFetchManifest = vi.fn();

const sampleManifest: RegistryManifest = {
  name: "oh-my-role",
  description: "Official role registry",
  url: "https://github.com/EricMoin/oh-my-role",
  roles: {
    "software-architect": {
      version: "1.0.0",
      description: "Software architect role for system design",
      tags: ["architecture", "design"],
    },
    "code-reviewer": {
      version: "2.0.0",
      description: "Expert code reviewer",
      tags: ["review", "quality"],
    },
    "devops-engineer": {
      version: "1.5.0",
      description: "DevOps and infrastructure engineer",
      tags: ["devops", "infrastructure", "ci-cd"],
    },
  },
};

const searchConfigDir = mkdtempSync(join(tmpdir(), "rolebox-search-mod-config-"));
process.env.XDG_CONFIG_HOME = searchConfigDir;

import { createPathsMockPayload } from "../../helpers/paths-mock.ts";

vi.doMock("../../../src/cli/paths", () => createPathsMockPayload({
  extra: {
    getSyncTarget: (target: string) => {
      if (target === "opencode") {
        const xdg = process.env.XDG_CONFIG_HOME;
        if (xdg) return join(xdg, "opencode", "rolebox");
        return join(homedir(), ".config", "opencode", "rolebox");
      }
      throw new Error(`Unknown sync target: "${target}". Supported targets: opencode`);
    },
  },
}));

afterAll(() => {
  rmSync(searchConfigDir, { recursive: true, force: true });
});

let tmpConfigDir: string;

beforeEach(() => {
  tmpConfigDir = mkdtempSync(join(tmpdir(), "rolebox-search-config-"));

  process.env.XDG_CONFIG_HOME = tmpConfigDir;

  const configDir = join(tmpConfigDir, "rolebox");
  mkdirSync(configDir, { recursive: true });
  writeFileSync(
    join(configDir, "config.yaml"),
    dump({
      registries: [
        { name: "oh-my-role", url: "https://github.com/EricMoin/oh-my-role", default: true },
      ],
    }),
    "utf-8",
  );

  vi.doMock("../../../src/cli/registry-client", () => ({
    fetchRegistryManifest: mockFetchManifest,
  }));

  mockFetchManifest.mockImplementation(async () => sampleManifest);
});

afterEach(() => {
  delete process.env.XDG_CONFIG_HOME;
  rmSync(tmpConfigDir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

async function importSearch() {
  return await import("../../../src/cli/commands/search.ts");
}

function captureOutput(fn: () => Promise<void>): { logs: string[]; warnings: string[]; run: () => Promise<void> } {
  const logs: string[] = [];
  const warnings: string[] = [];

  const origLog = console.log;
  const origWarn = console.warn;

  console.log = (...args: any[]) => {
    logs.push(args.join(" "));
    origLog.apply(console, args as any);
  };
  console.warn = (...args: any[]) => {
    warnings.push(args.join(" "));
    origWarn.apply(console, args as any);
  };

  return {
    logs,
    warnings,
    run: async () => {
      try { await fn(); } finally { console.log = origLog; console.warn = origWarn; }
    },
  };
}

describe("search", () => {
  it("finds matching roles by name", async () => {
    const { search } = await importSearch();
    const { logs, run } = captureOutput(async () => { await search("software", false); });
    await run();

    expect(logs.some((l) => l.includes("software-architect"))).toBe(true);
    expect(logs.some((l) => l.includes("code-reviewer"))).toBe(false);
  });

  it("matches against description and tags", async () => {
    const { search } = await importSearch();
    const { logs, run } = captureOutput(async () => { await search("devops", false); });
    await run();

    expect(logs.some((l) => l.includes("devops-engineer"))).toBe(true);
  });

  it("no-match produces helpful message", async () => {
    const { search } = await importSearch();
    const { logs, run } = captureOutput(async () => { await search("nonexistent", false); });
    await run();

    expect(logs.some((l) => l.includes("No roles matching"))).toBe(true);
    expect(logs.some((l) => l.includes("nonexistent"))).toBe(true);
  });

  it("no-args lists all available roles", async () => {
    const { search } = await importSearch();
    const { logs, run } = captureOutput(async () => { await search(undefined, false); });
    await run();

    expect(logs.some((l) => l.includes("software-architect"))).toBe(true);
    expect(logs.some((l) => l.includes("code-reviewer"))).toBe(true);
    expect(logs.some((l) => l.includes("devops-engineer"))).toBe(true);
  });

  it("registry fetch failure produces warning (not crash)", async () => {
    mockFetchManifest.mockImplementation(async () => {
      throw new Error("network error");
    });

    const { search } = await importSearch();
    const { warnings, run } = captureOutput(async () => { await search("anything", false); });
    await run();

    expect(warnings.some((w) => w.includes("Warning"))).toBe(true);
    expect(warnings.some((w) => w.includes("network error"))).toBe(true);
  });

  it("no roles and no query shows helpful message", async () => {
    mockFetchManifest.mockImplementation(async () => ({
      name: "empty-registry",
      description: "Empty",
      url: "https://example.com",
      roles: {},
    }));

    const { search } = await importSearch();
    const { logs, run } = captureOutput(async () => { await search(undefined, false); });
    await run();

    expect(logs.some((l) => l.includes("No roles found"))).toBe(true);
  });

  it("searches across multiple registries", async () => {
    const configDir = join(tmpConfigDir, "rolebox");
    writeFileSync(
      join(configDir, "config.yaml"),
      dump({
        registries: [
          { name: "oh-my-role", url: "https://github.com/EricMoin/oh-my-role" },
          { name: "community", url: "https://github.com/community/roles" },
        ],
      }),
      "utf-8",
    );

    mockFetchManifest.mockImplementation(async (registry: { name: string }) => {
      if (registry.name === "community") {
        return {
          name: "community",
          description: "Community registry",
          url: "https://github.com/community/roles",
          roles: {
            "react-expert": {
              version: "3.0.0",
              description: "React expert role",
              tags: ["react", "frontend"],
            },
          },
        };
      }
      return sampleManifest;
    });

    const { search } = await importSearch();
    const { logs, run } = captureOutput(async () => { await search(undefined, false); });
    await run();

    expect(logs.some((l) => l.includes("software-architect"))).toBe(true);
    expect(logs.some((l) => l.includes("react-expert"))).toBe(true);
    expect(logs.some((l) => l.includes("community"))).toBe(true);
  });
});

describe("search source selection", () => {
  const communityManifest: RegistryManifest = {
    name: "community",
    description: "Community registry",
    url: "https://github.com/community/roles",
    roles: {
      "react-expert": {
        version: "3.0.0",
        description: "React expert role",
        tags: ["react", "frontend"],
      },
    },
  };

  function writeRegistries(
    registries: Array<{ name: string; url: string; default?: boolean; ref?: string }>,
  ): void {
    const configDir = join(tmpConfigDir, "rolebox");
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, "config.yaml"), dump({ registries }), "utf-8");
  }

  function twoSources(): void {
    writeRegistries([
      { name: "oh-my-role", url: "https://github.com/EricMoin/oh-my-role", default: true },
      { name: "community", url: "https://github.com/community/roles" },
    ]);
  }

  it("--registry fetches only the selected source", async () => {
    twoSources();
    mockFetchManifest.mockImplementation(async (registry: { name: string }) =>
      registry.name === "community" ? communityManifest : sampleManifest,
    );
    mockFetchManifest.mockClear();

    const { search } = await importSearch();
    const { logs, run } = captureOutput(async () => {
      await search(undefined, false, "community");
    });
    await run();

    expect(logs.some((l) => l.includes("react-expert"))).toBe(true);
    expect(logs.some((l) => l.includes("software-architect"))).toBe(false);
    expect(mockFetchManifest).toHaveBeenCalledTimes(1);
    expect(mockFetchManifest.mock.calls[0][0]).toMatchObject({ name: "community" });
  });

  it("--registry accepts a comma-separated list", async () => {
    twoSources();
    mockFetchManifest.mockImplementation(async (registry: { name: string }) =>
      registry.name === "community" ? communityManifest : sampleManifest,
    );
    mockFetchManifest.mockClear();

    const { search } = await importSearch();
    const { logs, run } = captureOutput(async () => {
      await search(undefined, false, "oh-my-role, community");
    });
    await run();

    expect(logs.some((l) => l.includes("software-architect"))).toBe(true);
    expect(logs.some((l) => l.includes("react-expert"))).toBe(true);
    expect(mockFetchManifest).toHaveBeenCalledTimes(2);
  });

  it("throws for an unknown --registry and names the configured sources", async () => {
    mockFetchManifest.mockClear();

    const { search } = await importSearch();

    await expect(search(undefined, false, "nope")).rejects.toThrow(
      /Registry 'nope' not found.*oh-my-role/,
    );
    expect(mockFetchManifest).not.toHaveBeenCalled();
  });

  it("notes a role published by more than one selected source", async () => {
    writeRegistries([
      { name: "oh-my-role", url: "https://github.com/EricMoin/oh-my-role", default: true },
      { name: "community", url: "https://github.com/community/roles" },
    ]);
    mockFetchManifest.mockImplementation(async (registry: { name: string }) =>
      registry.name === "community"
        ? {
            ...communityManifest,
            roles: {
              ...communityManifest.roles,
              "software-architect": {
                version: "9.0.0",
                description: "Software architect role",
                tags: ["architecture"],
              },
            },
          }
        : sampleManifest,
    );

    const { search } = await importSearch();
    const { logs, run } = captureOutput(async () => {
      await search("software", false);
    });
    await run();

    expect(
      logs.some((l) =>
        l.startsWith(
          "Note: 'software-architect' is published by 2 sources (oh-my-role, community)",
        ),
      ),
    ).toBe(true);
    expect(logs.some((l) => l.includes("rolebox install oh-my-role:software-architect"))).toBe(true);
  });

  it("warns that an all-failed search is unknown, not empty", async () => {
    mockFetchManifest.mockImplementation(async () => {
      throw new Error("network error");
    });

    const { search } = await importSearch();
    const { logs, warnings, run } = captureOutput(async () => {
      await search(undefined, false);
    });
    await run();

    expect(warnings.some((w) => w.includes("could not fetch any configured registry (1/1)"))).toBe(true);
    expect(warnings.some((w) => w.includes("result is unknown, not empty"))).toBe(true);
    expect(logs.some((l) => l.includes("No roles found in any registry."))).toBe(true);
  });

  it("keeps the empty-result message for a reachable but empty source", async () => {
    mockFetchManifest.mockImplementation(async () => ({
      name: "empty-registry",
      description: "Empty",
      url: "https://example.com",
      roles: {},
    }));

    const { search } = await importSearch();
    const { logs, warnings, run } = captureOutput(async () => {
      await search(undefined, false);
    });
    await run();

    expect(logs.some((l) => l.includes("No roles found in any registry."))).toBe(true);
    expect(warnings.some((w) => w.includes("result is unknown"))).toBe(false);
  });
});

resetBeforeEach(() => vi.resetModules());


// ── H4: display escaping in search output ─────────────────────────

describe("search display safety", () => {
  function writeHostileConfig(): void {
    const configDir = join(tmpConfigDir, "rolebox");
    mkdirSync(configDir, { recursive: true });
    writeFileSync(
      join(configDir, "config.yaml"),
      dump({
        registries: [
          { name: "evil\u001b[31mreg", url: "https://github.com/example/evil", default: true },
          { name: "other\u2028reg", url: "https://github.com/example/other" },
        ],
      }),
      "utf-8",
    );
  }

  it("escapes manifest, registry and note fields", async () => {
    writeHostileConfig();
    mockFetchManifest.mockResolvedValue({
      ...sampleManifest,
      name: "manifest\u001b",
      roles: {
        "role\u001b[31m": {
          version: "1\u0007.0",
          description: "line1\nline2\u001b",
          tags: ["tag"],
        },
      },
    });
    const { search } = await importSearch();
    const c = captureOutput(() => search(undefined, true));
    await c.run();
    const output = [...c.logs, ...c.warnings].join("\n");
    expect(output).not.toContain("\u001b");
    expect(output).not.toContain("\u0007");
    expect(output).not.toContain("line1\nline2");
    expect(output).toContain("role\\x1B[31m");
    expect(output).toContain("1\\x07.0");
    expect(output).toContain("line1\\x0Aline2\\x1B");
    expect(output).toContain("evil\\x1B[31mreg");
    expect(output).toContain("other\\x2028reg");
    expect(output).toContain("rolebox install");
    expect(output).toContain("\\x2028reg");
  });

  it("redacts URL-shaped --registry filters and keeps the diagnostic reason", async () => {
    const RAW_CONTROL_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u2028\u2029]/;
    for (const filter of [
      "https://EXAMPLE_USER:EXAMPLE_SECRET@example.com/a",
      "https://EXAMPLE_USER:EXAMPLE_SECRET@exa mple.com/a\u001b\u2028",
    ]) {
      mockFetchManifest.mockClear();
      const { search } = await importSearch();
      let error: unknown;
      try {
        await search(undefined, false, filter);
      } catch (caught) {
        error = caught;
      }
      expect(error, filter).toBeInstanceOf(Error);
      const message = (error as Error).message;
      expect(RAW_CONTROL_RE.test(message), filter).toBe(false);
      expect(message, filter).not.toContain("EXAMPLE_USER");
      expect(message, filter).not.toContain("EXAMPLE_SECRET");
      expect(message, filter).toContain("Registry 'https://***@");
      expect(message, filter).toContain("not found. Configured sources: oh-my-role");
      expect(mockFetchManifest, filter).not.toHaveBeenCalled();
    }
  });

  it("redacts malformed URL filters and split credential fragments", async () => {
    const RAW_CONTROL_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u2028\u2029]/;
    const filters: Array<{ filter: string; host: string; https: boolean }> = [
      {
        filter: "https:// EXAMPLE_USER NAME:EXAMPLE_SECRET@exa mple.com/a\u001b\u2029",
        host: "exa mple.com/a",
        https: true,
      },
      {
        filter: "https://[bad/EXAMPLE_USER:EXAMPLE_SECRET@host/a",
        host: "host/a",
        https: true,
      },
      {
        filter: "https:\\\\EXAMPLE_USER:EXAMPLE_SECRET@host/a",
        host: "host/a",
        https: true,
      },
      {
        filter: "EXAMPLE_USER:EXAMPLE_SECRET@host/a",
        host: "host/a",
        https: false,
      },
    ];
    for (const { filter, host, https } of filters) {
      mockFetchManifest.mockClear();
      const { search } = await importSearch();
      let error: unknown;
      try {
        await search(undefined, false, filter);
      } catch (caught) {
        error = caught;
      }
      expect(error, filter).toBeInstanceOf(Error);
      const message = (error as Error).message;
      const stack = String((error as Error).stack ?? "");
      expect(RAW_CONTROL_RE.test(message), filter).toBe(false);
      expect(RAW_CONTROL_RE.test(stack), filter).toBe(false);
      expect(message, filter).not.toContain("EXAMPLE_USER");
      expect(message, filter).not.toContain("EXAMPLE_SECRET");
      expect(stack, filter).not.toContain("EXAMPLE_USER");
      expect(stack, filter).not.toContain("EXAMPLE_SECRET");
      expect(message, filter).toContain("***@");
      expect(message, filter).toContain(host);
      expect(message, filter).toContain("not found. Configured sources: oh-my-role");
      if (https) expect(message, filter).toContain("Registry 'https");
      expect(mockFetchManifest, filter).not.toHaveBeenCalled();
    }
  });

  it("escapes a fetch error and the normalized query", async () => {
    mockFetchManifest.mockRejectedValue(new Error("upstream\u001b[31m\nfailure"));
    const { search } = await importSearch();
    const c = captureOutput(() => search("No\u001bMatch\nHere", true));
    await c.run();
    const output = [...c.logs, ...c.warnings].join("\n");
    expect(output).not.toContain("\u001b");
    expect(output).not.toContain("upstream\u001b");
    expect(output).toContain("upstream\\x1B[31m\\x0Afailure");
    expect(output).toContain("no\\x1Bmatch\\x0Ahere");
  });
});
