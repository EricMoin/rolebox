/**
 * Unit coverage for the extracted dsh tool registration state machine
 * (`src/platform/adapters/dsh/entry/tool-registration.ts`).
 *
 * Proves the two registration paths keep the entry's gate order (computer
 * family, browse family, namespace filter, collision probe), filteredTools
 * bookkeeping, canonical/published map maintenance and disposer semantics.
 */

import { describe, expect, it, vi } from "vitest";
import {
  createDshToolRegistration,
  type DshToolRegistration,
} from "../../../src/platform/adapters/dsh/entry/tool-registration.ts";
import { DshToolFactory } from "../../../src/platform/adapters/dsh/tools/tool-factory.ts";
import type { DshToolDefinition } from "../../../src/platform/adapters/dsh/tools/tool-factory.ts";
import { DSH_GRAPH_WORKER_TOOLS } from "../../../src/platform/adapters/dsh/execution/graph-worker.ts";
import { COMPUTER_TOOL_NAMES } from "../../../src/loader/computer-grants.ts";
import { BROWSE_TOOL_NAMES } from "../../../src/loader/browse-grants.ts";
import { SkillScope } from "../../../src/constants.ts";
import type { ResolvedRole } from "../../../src/types.ts";

function definition(name: string): DshToolDefinition {
  return {
    name,
    description: `tool ${name}`,
    parameters: {},
    execute: async () => `ran ${name}`,
  } as unknown as DshToolDefinition;
}

interface FakeRegistry {
  readonly registered: Map<string, DshToolDefinition>;
  readonly register: (def: DshToolDefinition) => () => void;
  readonly get?: (name: string) => unknown;
}

function createFakeRegistry(options: {
  readonly existing?: ReadonlySet<string>;
  readonly rejectDuplicate?: boolean;
  readonly onDispose?: (name: string) => void;
} = {}): FakeRegistry {
  const registered = new Map<string, DshToolDefinition>();
  const existing = options.existing ?? new Set<string>();
  return {
    registered,
    register(def: DshToolDefinition) {
      if (options.rejectDuplicate && (existing.has(def.name) || registered.has(def.name))) {
        throw new Error(`tool "${def.name}" is already registered`);
      }
      registered.set(def.name, def);
      return () => {
        registered.delete(def.name);
        options.onDispose?.(def.name);
      };
    },
    get(name: string) {
      if (existing.has(name)) return definition(name);
      return registered.get(name);
    },
  };
}

function makeRegistration(
  registry: FakeRegistry,
  overrides: Partial<Parameters<typeof createDshToolRegistration>[0]> = {},
): DshToolRegistration {
  return createDshToolRegistration({
    tools: registry as unknown as Parameters<typeof createDshToolRegistration>[0]["tools"],
    log: { warn: vi.fn(), debug: vi.fn() },
    enabledNamespaces: undefined,
    computerUseEnabled: false,
    browseUseEnabled: false,
    canonicalToolNames: new Map(),
    publishedToolNames: new Map(),
    factory: new DshToolFactory(),
    getEffectiveAgent: () => undefined,
    ...overrides,
  });
}

function role(roleId: string): ResolvedRole {
  return {
    id: roleId,
    config: {
      name: "Tool Registration Role",
      description: "unit fixture",
      prompt: "You are the fixture role.",
    },
    prompt: "You are the fixture role.",
    skills: [
      {
        name: "checklist",
        description: "A fixture skill.",
        scope: SkillScope.Rolebox,
        filePath: `/tmp/roles/${roleId}/skills/checklist/SKILL.md`,
        references: [],
      },
    ],
    functions: [],
    references: [],
    subagents: [],
  } as unknown as ResolvedRole;
}

describe("dsh tool registration state machine", () => {
  it("filters families before namespaces and keeps role-snapshot keys out of the boot path", () => {
    const registry = createFakeRegistry();
    const canonicalToolNames = new Map<string, string>();
    const publishedToolNames = new Map<string, string>();
    const registration = makeRegistration(registry, {
      enabledNamespaces: ["web", "hashline", "!web_search"],
      computerUseEnabled: false,
      browseUseEnabled: false,
      canonicalToolNames,
      publishedToolNames,
    });
    const compiled = {
      hashline_read: definition("hashline_read"),
      web_search: definition("web_search"),
      web_fetch: definition("web_fetch"),
      memory_list: definition("memory_list"),
      [COMPUTER_TOOL_NAMES[0]!]: definition(COMPUTER_TOOL_NAMES[0]!),
      [BROWSE_TOOL_NAMES[0]!]: definition(BROWSE_TOOL_NAMES[0]!),
      asset_search: definition("asset_search"),
    };

    const count = registration.registerBootTools(compiled);

    expect(count).toBe(2);
    expect([...registry.registered.keys()].sort()).toEqual(["hashline_read", "web_fetch"]);
    expect(canonicalToolNames.get("hashline_read")).toBe("hashline_read");
    expect(publishedToolNames.get("hashline_read")).toBe("hashline_read");
    // Family-gate and namespace refusals are filter drops; the role-snapshot
    // key skipped before the gates is NOT reported as a filter drop.
    expect([...registration.filteredTools].sort()).toEqual([
      BROWSE_TOOL_NAMES[0]!,
      COMPUTER_TOOL_NAMES[0]!,
      "memory_list",
      "web_search",
    ]);

    registration.disposeBootTools();
    expect(registry.registered.size).toBe(0);
  });

  it("keeps the enabledNamespaces baseline and exclusions unchanged", () => {
    const registry = createFakeRegistry();
    const registration = makeRegistration(registry, { enabledNamespaces: ["!web"] });
    expect(registration.registerBootTools({
      hashline_read: definition("hashline_read"),
      web_search: definition("web_search"),
    })).toBe(1);
    expect([...registry.registered.keys()]).toEqual(["hashline_read"]);
    expect([...registration.filteredTools]).toEqual(["web_search"]);
  });

  it("resolves host collisions with the rb_ prefix and skips worker-literal names", () => {
    const workerTool = DSH_GRAPH_WORKER_TOOLS[0]!;
    const registry = createFakeRegistry({ existing: new Set(["memory_list", workerTool]) });
    const warn = vi.fn();
    const canonicalToolNames = new Map<string, string>();
    const publishedToolNames = new Map<string, string>();
    const registration = makeRegistration(registry, {
      log: { warn, debug: vi.fn() },
      canonicalToolNames,
      publishedToolNames,
    });

    const count = registration.registerBootTools({
      memory_list: definition("memory_list"),
      [workerTool]: definition(workerTool),
    });

    expect(count).toBe(1);
    expect([...registry.registered.keys()]).toEqual(["rb_memory_list"]);
    expect(canonicalToolNames.get("rb_memory_list")).toBe("memory_list");
    expect(publishedToolNames.get("memory_list")).toBe("rb_memory_list");
    expect(warn).toHaveBeenCalledTimes(2);

    const prefixTaken = makeRegistration(createFakeRegistry({ existing: new Set(["web_fetch", "rb_web_fetch"]) }));
    expect(prefixTaken.registerBootTools({ web_fetch: definition("web_fetch") })).toBe(0);
    expect(prefixTaken.filteredTools.size).toBe(0);
  });

  it("disposes and replaces the role-snapshot generation, maintaining the name maps", () => {
    const disposed: string[] = [];
    const registry = createFakeRegistry({
      rejectDuplicate: true,
      onDispose: name => disposed.push(name),
    });
    const canonicalToolNames = new Map<string, string>();
    const publishedToolNames = new Map<string, string>();
    const registration = makeRegistration(registry, { canonicalToolNames, publishedToolNames });
    const fixtureRole = role("tester");

    const first = registration.registerRoleSnapshotTools([fixtureRole]);
    expect(first).toBe(6);
    expect([...registry.registered.keys()].sort()).toEqual([
      "asset_inspect",
      "asset_search",
      "asset_validate",
      "load_reference",
      "load_role_skill",
      "reference_search",
    ]);
    expect(canonicalToolNames.get("asset_search")).toBe("asset_search");
    expect(publishedToolNames.get("asset_search")).toBe("asset_search");

    // A second generation disposes the first BEFORE registering, so the
    // duplicate-throwing host registry never rejects the re-registration.
    const second = registration.registerRoleSnapshotTools([fixtureRole]);
    expect(second).toBe(6);
    expect(disposed).toHaveLength(6);
    expect(registry.registered.size).toBe(6);

    registration.disposeRoleSnapshotTools();
    expect(registry.registered.size).toBe(0);
    expect(canonicalToolNames.size).toBe(0);
    expect(publishedToolNames.size).toBe(0);
    // Idempotent cleanup.
    registration.disposeRoleSnapshotTools();
    expect(registry.registered.size).toBe(0);
    expect(canonicalToolNames.size).toBe(0);
    expect(publishedToolNames.size).toBe(0);
  });

  it("applies the same family gates to role-snapshot registration", () => {
    const registry = createFakeRegistry();
    const registration = makeRegistration(registry, { enabledNamespaces: ["asset"] });
    const count = registration.registerRoleSnapshotTools([role("tester")]);
    expect(count).toBe(3);
    expect([...registration.filteredTools].sort()).toEqual([
      "load_reference",
      "load_role_skill",
      "reference_search",
    ]);
  });
});
