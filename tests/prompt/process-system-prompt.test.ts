/**
 * Core Pi process system-prompt builder tests.
 *
 * The builder moved out of the platform adapter into the core prompt layer.
 * These tests pin prompt selection, grant-block composition, the three
 * computer/browse restrictions plus the memory face, the MemoryStore open /
 * fallback / close lifecycle, and the adapter-predicate parity contract.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import {
  buildProcessSystemPrompt,
  type ProcessSystemPromptInput,
  type ProcessSystemPromptWorkerTools,
} from "../../src/prompt/process-system-prompt.ts";
import { buildGraphWorkerToolGrantBlock } from "../../src/prompt/graph-worker.ts";
import { buildComputerContext } from "../../src/computer/context.ts";
import { buildBrowseContext } from "../../src/browse/context.ts";
import { buildMemoryContext } from "../../src/memory/context.ts";
import { MemoryStore } from "../../src/memory/store.ts";
import type { MemorySummary } from "../../src/memory/types.ts";
import {
  piWorkerToolAllowed,
  type PiWorkerToolConfig,
} from "../../src/platform/adapters/pi/tools/worker-tools.ts";
import type { WorkerToolPresentation } from "../../src/graph/domain/worker-tools.ts";

afterEach(() => {
  vi.restoreAllMocks();
});

function logger(): ProcessSystemPromptInput["log"] & { debug: ReturnType<typeof vi.fn> } {
  return { debug: vi.fn() } as unknown as ProcessSystemPromptInput["log"] & {
    debug: ReturnType<typeof vi.fn>;
  };
}

function workerTools(overrides: Partial<ProcessSystemPromptWorkerTools> = {}): ProcessSystemPromptWorkerTools {
  return {
    baseline: ["bash", "graph_submit_outcome"],
    grants: [],
    presentation: { mode: "discover" },
    proxies: [],
    ...overrides,
  };
}

function expectedPrompt(input: {
  rolePrompt: string;
  tools: ProcessSystemPromptWorkerTools;
  agentConfig: ProcessSystemPromptInput["agentConfig"];
  agentId?: string;
  graphDispatchAgent?: string;
  computer: readonly string[];
  browse: readonly string[];
  memory: readonly string[];
}): string {
  const parts = [
    input.rolePrompt,
    buildGraphWorkerToolGrantBlock(
      input.tools.grants,
      input.tools.presentation,
      input.tools.baseline,
    ),
  ];
  const presentation = input.tools.presentation?.mode;
  const computer = buildComputerContext({ tools: input.computer, presentation });
  if (computer) parts.push(computer);
  const browse = buildBrowseContext({ tools: input.browse, presentation });
  if (browse) parts.push(browse);
  const memory = buildMemoryContext({
    roleId: input.agentId ?? input.graphDispatchAgent ?? "",
    config: input.agentConfig.memory,
    tools: input.memory,
    presentation,
  });
  if (memory) parts.push(memory);
  return parts.join("\n\n");
}

function fakeStore(summaries: readonly MemorySummary[] = []): {
  store: MemoryStore;
  list: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
} {
  const list = vi.fn(() => [...summaries]);
  const close = vi.fn();
  return { store: { list, close } as unknown as MemoryStore, list, close };
}

const SUMMARY: MemorySummary = {
  id: "mem-123",
  title: "A remembered decision",
  category: "note",
  relevance: "high",
  updated_at: "2026-01-02T03:04:05.000Z",
};

describe("ordinary and graph-worker role prompt selection", () => {
  it("selects the ordinary prompt from explicit input then agent config", () => {
    const log = logger();
    const config = { systemPrompt: "config prompt", graphWorkerSystemPrompt: "worker prompt" };
    expect(buildProcessSystemPrompt({ agentConfig: config, graphWorkerActive: false, log }))
      .toBe("config prompt");
    expect(buildProcessSystemPrompt({
      agentConfig: config,
      graphWorkerActive: false,
      systemPrompt: "explicit prompt",
      log,
    })).toBe("explicit prompt");
    expect(buildProcessSystemPrompt({
      agentConfig: { systemPrompt: "" },
      graphWorkerActive: false,
      log,
    })).toBe("");
    expect(buildProcessSystemPrompt({
      agentConfig: config,
      graphWorkerActive: false,
      systemPrompt: "",
      log,
    })).toBe("");
  });

  it("uses graphWorkerSystemPrompt only for graph workers and keeps the fallback chain", () => {
    const log = logger();
    expect(buildProcessSystemPrompt({
      agentConfig: { systemPrompt: "config", graphWorkerSystemPrompt: "worker" },
      graphWorkerActive: true,
      log,
    })).toBe("worker");
    expect(buildProcessSystemPrompt({
      agentConfig: { systemPrompt: "config", graphWorkerSystemPrompt: "worker" },
      graphWorkerActive: true,
      systemPrompt: "explicit",
      log,
    })).toBe("worker");
    expect(buildProcessSystemPrompt({
      agentConfig: { systemPrompt: "config" },
      graphWorkerActive: true,
      systemPrompt: "explicit",
      log,
    })).toBe("explicit");
    expect(buildProcessSystemPrompt({
      agentConfig: { systemPrompt: "config" },
      graphWorkerActive: true,
      log,
    })).toBe("config");
  });
});

describe("grant block composition", () => {
  it.each([undefined, "native", "discover", "code"] as const)(
    "appends the exact grant block for %s presentation",
    (mode) => {
      const log = logger();
      const presentation: WorkerToolPresentation | undefined = mode === undefined ? undefined : { mode };
      const tools = workerTools({
        baseline: ["bash", "graph_submit_outcome"],
        grants: ["docs_*"],
        presentation,
      });
      const output = buildProcessSystemPrompt({
        agentConfig: { systemPrompt: "worker role prompt" },
        graphWorkerActive: true,
        workerTools: tools,
        log,
      });
      const grant = buildGraphWorkerToolGrantBlock(tools.grants, presentation, tools.baseline);
      expect(output).toBe("worker role prompt\n\n" + grant);
      expect(output).toContain("Worker entry points are bash, graph_submit_outcome");
      if (mode === "discover") expect(output).toContain("Discovery cannot grant additional permissions");
      if (mode === "code") expect(output).toContain("graph_worker_code to call them from JavaScript");
    },
  );

  it("does not append any domain block when the worker's proxy face is empty", () => {
    const log = logger();
    const tools = workerTools({ proxies: [] });
    const output = buildProcessSystemPrompt({
      agentConfig: { systemPrompt: "role", toolPolicy: { "computer_*": true, "browse_*": true } },
      graphWorkerActive: true,
      workerTools: tools,
      log,
    });
    expect(output).toBe("role\n\n" + buildGraphWorkerToolGrantBlock(tools.grants, tools.presentation, tools.baseline));
    expect(output).not.toContain("## Computer use workflow");
    expect(output).not.toContain("## Browser use workflow");
    expect(output).not.toContain("## Memory workflow");
  });
});

describe("computer/browse/memory face filtering", () => {
  it("applies allowed predicate, role policy and proxy face to computer/browse, and predicate+proxy to memory", () => {
    const log = logger();
    const inheritedTools = [
      "computer_screenshot",
      "computer_click",
      "browse_snapshot",
      "browse_read",
      "memory_recall",
      "memory_read",
      "memory_write",
    ];
    const tools = workerTools({
      inheritedTools,
      proxies: [
        { name: "computer_screenshot" },
        { name: "computer_click" },
        { name: "computer_status" },
        { name: "browse_snapshot" },
        { name: "browse_read" },
        { name: "browse_status" },
        { name: "memory_recall" },
        { name: "memory_write" },
        { name: "memory_list" },
      ],
    });
    const agentConfig = {
      systemPrompt: "role prompt",
      memory: { inject: false },
      toolPolicy: { computer_click: false, browse_read: false },
    };
    const output = buildProcessSystemPrompt({
      agentConfig,
      agentId: "agent-1",
      graphWorkerActive: true,
      workerTools: tools,
      log,
    });
    expect(output).toBe(expectedPrompt({
      rolePrompt: "role prompt",
      tools,
      agentConfig,
      agentId: "agent-1",
      computer: ["computer_screenshot"],
      browse: ["browse_snapshot"],
      memory: ["memory_recall", "memory_write"],
    }));
  });

  it("honors wildcard policy denial with an exact grant taking precedence", () => {
    const log = logger();
    const tools = workerTools({
      inheritedTools: ["computer_screenshot", "computer_click", "browse_snapshot", "browse_status"],
      proxies: [
        { name: "computer_screenshot" },
        { name: "computer_click" },
        { name: "browse_snapshot" },
        { name: "browse_status" },
      ],
    });
    const agentConfig = {
      systemPrompt: "role",
      memory: { inject: false },
      toolPolicy: { "computer_*": false, computer_screenshot: true, "browse_*": false },
    };
    const output = buildProcessSystemPrompt({
      agentConfig,
      agentId: "agent-2",
      graphWorkerActive: true,
      workerTools: tools,
      log,
    });
    expect(output).toBe(expectedPrompt({
      rolePrompt: "role",
      tools,
      agentConfig,
      agentId: "agent-2",
      computer: ["computer_screenshot"],
      browse: [],
      memory: [],
    }));
    expect(output).not.toContain("## Browser use workflow");
  });

  it("excludes a family when the worker tool predicate denies it", () => {
    const log = logger();
    const tools = workerTools({
      inheritedTools: [],
      proxies: [{ name: "computer_status" }, { name: "browse_status" }, { name: "memory_recall" }],
    });
    const output = buildProcessSystemPrompt({
      agentConfig: { systemPrompt: "role" },
      graphWorkerActive: true,
      workerTools: tools,
      log,
    });
    expect(output).toBe("role\n\n" + buildGraphWorkerToolGrantBlock(tools.grants, tools.presentation, tools.baseline));
  });

  it("lets an injected workerToolAllowed predicate override the default gate", () => {
    const log = logger();
    const tools = workerTools({
      inheritedTools: [],
      proxies: [
        { name: "computer_screenshot" },
        { name: "computer_click" },
        { name: "memory_recall" },
        { name: "memory_write" },
      ],
    });
    const allowed: string[] = [];
    const agentConfig = { systemPrompt: "role", memory: { inject: false } };
    const output = buildProcessSystemPrompt({
      agentConfig,
      agentId: "agent-custom",
      graphWorkerActive: true,
      workerTools: tools,
      workerToolAllowed: (name) => {
        allowed.push(name);
        return name === "computer_screenshot" || name === "memory_write";
      },
      log,
    });
    expect(allowed).toContain("computer_screenshot");
    expect(allowed).toContain("computer_click");
    expect(allowed).toContain("memory_recall");
    expect(output).toBe(expectedPrompt({
      rolePrompt: "role",
      tools,
      agentConfig,
      agentId: "agent-custom",
      computer: ["computer_screenshot"],
      browse: [],
      memory: ["memory_write"],
    }));
  });

  it.each(["native", "discover", "code"] as const)(
    "forwards %s presentation to every domain block builder",
    (mode) => {
      const log = logger();
      const tools = workerTools({
        presentation: { mode },
        proxies: [
          { name: "computer_screenshot" },
          { name: "browse_snapshot" },
          { name: "memory_recall" },
        ],
      });
      const agentConfig = { systemPrompt: "role", memory: { inject: false } };
      const output = buildProcessSystemPrompt({
        agentConfig,
        agentId: "agent-mode",
        graphWorkerActive: true,
        workerTools: tools,
        log,
      });
      expect(output).toBe(expectedPrompt({
        rolePrompt: "role",
        tools,
        agentConfig,
        agentId: "agent-mode",
        computer: ["computer_screenshot"],
        browse: ["browse_snapshot"],
        memory: ["memory_recall"],
      }));
      expect(output).toContain(
        mode === "discover" ? "Call tools shown for this step directly" : mode === "code"
          ? "First inspect the authorized" : "Use computer_screenshot",
      );
    },
  );
});

describe("MemoryStore lifecycle and fallback", () => {
  it("opens the store in cwd, passes role/config/list options, renders summaries and closes", () => {
    const log = logger();
    const { store, list, close } = fakeStore([SUMMARY]);
    const open = vi.spyOn(MemoryStore, "open").mockReturnValue(store);
    const tools = workerTools({ proxies: [{ name: "memory_recall" }] });
    const agentConfig = {
      systemPrompt: "role",
      memory: { scope: "both" as const, max_inject: 2, min_relevance: "low" as const },
    };
    const output = buildProcessSystemPrompt({
      agentConfig,
      agentId: "agent-a",
      graphWorkerActive: true,
      workerTools: tools,
      log,
    });
    expect(open).toHaveBeenCalledTimes(1);
    expect(open).toHaveBeenCalledWith(process.cwd());
    expect(list).toHaveBeenCalledWith({
      roleId: "agent-a",
      scope: "both",
      limit: 2,
      minRelevance: "low",
    });
    expect(close).toHaveBeenCalledTimes(1);
    expect(output).toContain("## Available memory");
    expect(output).toContain(SUMMARY.id);
    expect(output).toContain(SUMMARY.title);
    const withoutSummary = expectedPrompt({
      rolePrompt: "role",
      tools,
      agentConfig,
      agentId: "agent-a",
      computer: [],
      browse: [],
      memory: ["memory_recall"],
    });
    expect(output.startsWith(withoutSummary + "\n\n")).toBe(true);
    expect(output.length).toBeGreaterThan(withoutSummary.length);
    expect(log.debug).not.toHaveBeenCalled();
  });

  it("resolves roleId as agentId then graphDispatchAgent then empty", () => {
    const log = logger();
    const { store, list, close } = fakeStore();
    vi.spyOn(MemoryStore, "open").mockReturnValue(store);
    const tools = workerTools({ proxies: [{ name: "memory_recall" }] });
    const calls = [
      { agentId: "agent-a", graphDispatchAgent: "dispatch-b" },
      { graphDispatchAgent: "dispatch-b" },
      {},
    ];
    for (const ids of calls) {
      buildProcessSystemPrompt({
        agentConfig: { systemPrompt: "role", memory: { max_inject: 3 } },
        graphWorkerActive: true,
        workerTools: tools,
        log,
        ...ids,
      });
    }
    expect(list.mock.calls.map(([options]) => (options as { roleId: string }).roleId))
      .toEqual(["agent-a", "dispatch-b", ""]);
    expect(list.mock.calls.map(([options]) => options)).toEqual([
      { roleId: "agent-a", scope: "both", limit: 3, minRelevance: "medium" },
      { roleId: "dispatch-b", scope: "both", limit: 3, minRelevance: "medium" },
      { roleId: "", scope: "both", limit: 3, minRelevance: "medium" },
    ]);
    expect(close).toHaveBeenCalledTimes(3);
  });

  it("falls back with the exact debug record when MemoryStore.open throws", () => {
    const log = logger();
    const error = new Error("open failed");
    const open = vi.spyOn(MemoryStore, "open").mockImplementation(() => { throw error; });
    const tools = workerTools({ proxies: [{ name: "memory_recall" }] });
    const agentConfig = { systemPrompt: "role", memory: {} };
    const output = buildProcessSystemPrompt({
      agentConfig,
      agentId: "agent-a",
      graphWorkerActive: true,
      workerTools: tools,
      log,
    });
    expect(open).toHaveBeenCalledWith(process.cwd());
    expect(log.debug).toHaveBeenCalledTimes(1);
    expect(log.debug).toHaveBeenCalledWith("Worker memory summaries unavailable", {
      error: "Error: open failed",
    });
    expect(output).not.toContain("## Available memory");
    expect(output).toBe(expectedPrompt({
      rolePrompt: "role",
      tools,
      agentConfig,
      agentId: "agent-a",
      computer: [],
      browse: [],
      memory: ["memory_recall"],
    }));
  });

  it("closes the opened store even when listing throws inside the context builder", () => {
    const log = logger();
    const { store, list, close } = fakeStore();
    list.mockImplementation(() => { throw new Error("list failed"); });
    vi.spyOn(MemoryStore, "open").mockReturnValue(store);
    const tools = workerTools({ proxies: [{ name: "memory_recall" }] });
    const output = buildProcessSystemPrompt({
      agentConfig: { systemPrompt: "role", memory: {} },
      agentId: "agent-a",
      graphWorkerActive: true,
      workerTools: tools,
      log,
    });
    expect(list).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledTimes(1);
    expect(log.debug).not.toHaveBeenCalled();
    expect(output).toContain("## Memory workflow");
    expect(output).not.toContain("## Available memory");
  });

  it.each([
    ["inject false", { inject: false }, [{ name: "memory_recall" }]],
    ["max_inject zero", { max_inject: 0 }, [{ name: "memory_recall" }]],
    ["max_inject negative", { max_inject: -1 }, [{ name: "memory_recall" }]],
    ["no read tool", {}, [{ name: "memory_write" }]],
  ] as const)("does not open the store for %s", (_label, memory, proxies) => {
    const log = logger();
    const open = vi.spyOn(MemoryStore, "open");
    const tools = workerTools({ proxies: [...proxies] });
    const agentConfig = { systemPrompt: "role", memory };
    const output = buildProcessSystemPrompt({
      agentConfig,
      agentId: "agent-a",
      graphWorkerActive: true,
      workerTools: tools,
      log,
    });
    expect(open).not.toHaveBeenCalled();
    expect(output).toContain("## Memory workflow");
    expect(output).not.toContain("## Available memory");
    expect(output).toBe(expectedPrompt({
      rolePrompt: "role",
      tools,
      agentConfig,
      agentId: "agent-a",
      computer: [],
      browse: [],
      memory: proxies.map((entry) => entry.name),
    }));
  });

  it("omits the memory block entirely when no memory tool survives the filter", () => {
    const log = logger();
    const open = vi.spyOn(MemoryStore, "open");
    const tools = workerTools({ proxies: [] });
    const output = buildProcessSystemPrompt({
      agentConfig: { systemPrompt: "role", memory: {} },
      graphWorkerActive: true,
      workerTools: tools,
      log,
    });
    expect(open).not.toHaveBeenCalled();
    expect(output).toBe("role\n\n" + buildGraphWorkerToolGrantBlock(tools.grants, tools.presentation, tools.baseline));
  });
});

describe("adapter predicate parity", () => {
  function descriptors(names: readonly string[]): { name: string; description: string; inputSchema: unknown }[] {
    return names.map((name) => ({ name, description: name, inputSchema: {} }));
  }

  it("matches piWorkerToolAllowed across baseline/inherited configurations", () => {
    const family = [
      "computer_screenshot",
      "computer_status",
      "browse_snapshot",
      "browse_status",
      "memory_recall",
      "memory_read",
      "memory_write",
    ];
    const configs: Array<{ baseline: string[]; inheritedTools?: string[]; expected: string[] }> = [
      { baseline: ["bash"], expected: family },
      { baseline: [], inheritedTools: [], expected: [] },
      {
        baseline: ["bash"],
        inheritedTools: ["computer_status", "memory_read"],
        expected: ["computer_status", "memory_read"],
      },
    ];
    for (const config of configs) {
      const log = logger();
      const tools = workerTools({
        baseline: config.baseline,
        inheritedTools: config.inheritedTools,
        proxies: descriptors(family),
      });
      const agentConfig = {
        systemPrompt: "role",
        memory: { inject: false },
        toolPolicy: {},
      };
      const adapterConfig: PiWorkerToolConfig = {
        baseline: tools.baseline,
        inheritedTools: tools.inheritedTools,
        presentation: tools.presentation,
        proxies: descriptors(family),
      };
      const implicit = buildProcessSystemPrompt({
        agentConfig,
        agentId: "agent",
        graphWorkerActive: true,
        workerTools: tools,
        log,
      });
      const explicit = buildProcessSystemPrompt({
        agentConfig,
        agentId: "agent",
        graphWorkerActive: true,
        workerTools: tools,
        workerToolAllowed: (name) => piWorkerToolAllowed(name, adapterConfig),
        log,
      });
      expect(explicit).toBe(implicit);
      expect(implicit).toBe(expectedPrompt({
        rolePrompt: "role",
        tools,
        agentConfig,
        agentId: "agent",
        computer: config.expected.filter((name) => name.startsWith("computer_")),
        browse: config.expected.filter((name) => name.startsWith("browse_")),
        memory: config.expected.filter((name) => name.startsWith("memory_")),
      }));
    }
  });

  it("pins piWorkerToolAllowed's special branches and closed exclusions", () => {
    const base = (overrides: Partial<PiWorkerToolConfig> = {}): PiWorkerToolConfig => ({
      baseline: ["bash"],
      proxies: [],
      ...overrides,
    });
    expect(piWorkerToolAllowed("graph_submit_outcome", base({ baseline: [] }))).toBe(true);
    expect(piWorkerToolAllowed("bash", base())).toBe(true);
    expect(piWorkerToolAllowed("bash", base({ inheritedTools: ["bash"] }))).toBe(true);
    expect(piWorkerToolAllowed("bash", base({ baseline: [], inheritedTools: [] }))).toBe(false);
    expect(piWorkerToolAllowed("bash", base({ baseline: [] }))).toBe(true);
    expect(piWorkerToolAllowed("memory_recall", base())).toBe(true);
    expect(piWorkerToolAllowed("memory_recall", base({ inheritedTools: ["memory_recall"] }))).toBe(true);
    expect(piWorkerToolAllowed("memory_recall", base({ inheritedTools: ["other"] }))).toBe(false);
    expect(piWorkerToolAllowed("graph_declare", base())).toBe(false);
    expect(piWorkerToolAllowed("team_list_roles", base())).toBe(false);
    expect(piWorkerToolAllowed("dispatch_task", base())).toBe(false);
    expect(piWorkerToolAllowed("loop_start", base())).toBe(false);
    expect(piWorkerToolAllowed("task", base())).toBe(false);
    expect(piWorkerToolAllowed("task_retry", base())).toBe(false);
    expect(piWorkerToolAllowed("session_fork", base())).toBe(false);
    expect(piWorkerToolAllowed("rb_memory_recall", base())).toBe(true);
    expect(piWorkerToolAllowed("rb_memory_recall", base({ inheritedTools: ["memory_recall"] }))).toBe(false);
  });
});

describe("core prompt module boundary", () => {
  it("has no platform-adapter import or adapter-local input type dependency", () => {
    const source = readFileSync("src/prompt/process-system-prompt.ts", "utf8");
    const specifiers = [...source.matchAll(/from\s+"([^"]+)"/g)].map((match) => match[1]!);
    expect(specifiers.length).toBeGreaterThan(0);
    for (const specifier of specifiers) {
      expect(specifier).not.toMatch(/platform\/adapters/);
      expect(specifier).not.toMatch(/process-session-types/);
    }
    expect(source).not.toContain("OutcomeDispatchRequest");
  });
});
