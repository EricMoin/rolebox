/**
 * The Pi graph worker boundary — the DOCUMENTED BEHAVIOUR CHANGE.
 *
 * rolebox no longer applies an OS profile of its own to a graph-worker pi child.
 * This spawn path has no host sandbox service to resolve the session's policy, so
 * rolebox stops wrapping the child and spawns the resolved pi binary directly:
 * the child's boundary is whatever the host session gives that process (see
 * docs/graph-outcome-protocol.md, "Worker execution boundary").
 *
 * The tests spawn a recording stand-in for the pi CLI through the adapter's real
 * spawn path (`PI_BIN_PATH`), so they pin what the child actually receives: the
 * worker delivery grant, and no rolebox profile. Each scenario (worker boundary,
 * ordinary prompt, memory grants, computer grants, native child identity) is a
 * focused test over a fresh temp workspace.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PiProcessSessionAdapter } from "../../../../../src/platform/adapters/pi/session/process-session.ts";
import { childSessionFile } from "../../../../../src/platform/adapters/pi/session/child-session.ts";
import { buildGraphWorkerRolePrompt } from "../../../../../src/prompt/graph-worker.ts";
import { MemoryStore } from "../../../../../src/memory/store.ts";
import type { MemoryConfig } from "../../../../../src/memory/types.ts";
import type { PiWorkerToolConfig } from "../../../../../src/platform/adapters/pi/tools/worker-tools.ts";
import { createTempWorkspaces } from "../../../../helpers/temp-workspace.ts";
import { drainSidecarPersistence } from "../helpers/sidecar-persistence-tracker.ts";
import {
  createWorkerSandboxFixture,
  waitForSpawnRecord,
  type WorkerSandboxFixture,
} from "./worker-sandbox-fixture.ts";

vi.mock("../../../../../src/platform/adapters/pi/session/sidecar-persister.ts", async (importOriginal) => {
  const actual = await importOriginal<
    typeof import("../../../../../src/platform/adapters/pi/session/sidecar-persister.ts")
  >();
  const { trackSidecarPersistence } = await import("../helpers/sidecar-persistence-tracker.ts");
  return trackSidecarPersistence(actual);
});

const workspaces = createTempWorkspaces();
let root: string;
let sandbox: WorkerSandboxFixture;
let originalCwd: string;
let originalBinary: string | undefined;
let originalRecord: string | undefined;

beforeAll(async () => {
  // Initialize process-wide SDK helpers before entering a disposable worktree.
  await import("@earendil-works/pi-coding-agent");
});

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "graph-worker-pi-"));
  workspaces.adopt(root);
  sandbox = createWorkerSandboxFixture(root);
  originalCwd = process.cwd();
  originalBinary = process.env.PI_BIN_PATH;
  originalRecord = process.env.PI_SPAWN_RECORD;
  process.env.PI_BIN_PATH = sandbox.binary;
  // The adapter resolves its child session file against process.cwd(); run the
  // spawn from the fixture root so nothing is written into the checkout.
  process.chdir(root);
});

afterEach(async () => {
  try {
    await drainSidecarPersistence();
  } finally {
    process.chdir(originalCwd);
    if (originalBinary === undefined) delete process.env.PI_BIN_PATH;
    else process.env.PI_BIN_PATH = originalBinary;
    if (originalRecord === undefined) delete process.env.PI_SPAWN_RECORD;
    else process.env.PI_SPAWN_RECORD = originalRecord;
    await workspaces.disposeAll();
  }
});

function registerWorkerAgent(adapter: PiProcessSessionAdapter): void {
  adapter.registerAgentConfig("worker", {
    model: "example/model", tools: [], systemPrompt: "Ordinary agent context",
    graphWorkerSystemPrompt: buildGraphWorkerRolePrompt({
      id: "worker", config: { name: "Worker", description: "Worker", prompt: "Worker assignment", auto_activate: ["active"] },
      prompt: "Unused rendered context", subagents: [], skills: [], references: [],
      functions: ["active", "inactive"].map(name => ({
        name, description: name, content: `${name} function instructions`,
        filePath: `${name}.md`, source: "role-local" as const,
      })),
    }),
  });
}

async function seedMemoryStore(): Promise<void> {
  const store = await MemoryStore.create(root);
  try {
    for (const [scope, roleId, title] of [
      ["role", "memory-worker", "Worker remembered decision"],
      ["workspace", "shared", "Workspace remembered decision"],
      ["role", "other-worker", "Other worker private decision"],
    ]) {
      store.write({ scope, role_id: roleId, title, content: title, category: "fact", relevance: "high", tags: [], session_id: null, source_sessions: [] });
    }
  } finally {
    store.close();
  }
}

interface MemoryWorkerCase {
  name: string;
  tools: string[];
  config?: MemoryConfig;
  presentation?: PiWorkerToolConfig["presentation"];
}

async function runMemoryWorkerCase(item: MemoryWorkerCase): Promise<string> {
  const adapter = new PiProcessSessionAdapter();
  adapter.registerAgentConfig("memory-worker", {
    model: "example/model", tools: [], systemPrompt: "Worker context", memory: item.config,
  });
  adapter.setGraphWorkerToolConfig(() => ({
    baseline: ["bash", "graph_submit_outcome"], grants: item.tools, inheritedTools: item.tools, presentation: item.presentation,
    proxies: ["memory_recall", "memory_read", "memory_write", "memory_update"].map(name => ({ name, description: name, inputSchema: {} })),
  }));
  const worker = await adapter.create({ directory: root, agent: "memory-worker" });
  if (!worker) throw new Error("the adapter did not create a memory worker");
  process.env.PI_SPAWN_RECORD = join(root, `memory-${item.name}.txt`);
  await adapter.runGraphWorker(() => adapter.promptSync(worker.id, {
    agent: "memory-worker", parts: [{ type: "text", text: "Memory task" }],
  }));
  await waitForSpawnRecord(process.env.PI_SPAWN_RECORD);
  return readFileSync(process.env.PI_SPAWN_RECORD + ".prompt", "utf8");
}

interface ComputerWorkerCase {
  name: string;
  grants: string[];
  proxies: string[];
  policy?: Record<string, boolean>;
  presentation?: PiWorkerToolConfig["presentation"];
}

async function runComputerWorkerCase(item: ComputerWorkerCase): Promise<string> {
  const adapter = new PiProcessSessionAdapter();
  adapter.registerAgentConfig("computer-worker", {
    model: "example/model", tools: [], systemPrompt: "Computer worker context",
    toolPolicy: item.policy ?? { "computer_*": true },
  });
  adapter.setGraphWorkerToolConfig(() => ({
    baseline: ["bash", "graph_submit_outcome"], grants: item.grants, inheritedTools: item.grants, presentation: item.presentation,
    proxies: item.proxies.map(name => ({ name, description: name, inputSchema: {} })),
  }));
  const worker = await adapter.create({ directory: root, agent: "computer-worker" });
  if (!worker) throw new Error("the adapter did not create a computer worker");
  process.env.PI_SPAWN_RECORD = join(root, `computer-${item.name}.txt`);
  await adapter.runGraphWorker(() => adapter.promptSync(worker.id, {
    agent: "computer-worker", parts: [{ type: "text", text: "Desktop task" }],
  }));
  await waitForSpawnRecord(process.env.PI_SPAWN_RECORD);
  return readFileSync(process.env.PI_SPAWN_RECORD + ".prompt", "utf8");
}

describe("Pi graph worker boundary", () => {
  it("spawns the resolved pi binary itself, with the worker grant and no rolebox OS profile", async () => {
    const record = join(root, "spawn-record.txt");
    process.env.PI_SPAWN_RECORD = record;
    const adapter = new PiProcessSessionAdapter();
    registerWorkerAgent(adapter);
    adapter.setGraphWorkerChannel(() => ({ endpoint: "http://127.0.0.1:9/worker", token: "attempt-token",
      routeFile: join(root, "route.json") }));
    const info = await adapter.create({ directory: root, agent: "worker" });
    if (!info) throw new Error("the adapter did not create a session");
    await adapter.runGraphWorker(() => adapter.promptSync(info.id, { parts: [{ type: "text", text: "Task: fixture" }] }));
    const output = await waitForSpawnRecord(record);
    // The child's argv[0] is the resolved fixture binary itself. Compared as
    // the file it names: cmd may quote %0, and Windows may report a short
    // (8.3) or differently-cased spelling of the same path.
    const argv0 = (output.split(/\r?\n/).find(line => line.startsWith("argv0=")) ?? "").slice("argv0=".length);
    expect(realpathSync(argv0.replace(/^"|"$/g, ""))).toBe(realpathSync(sandbox.binary));
    expect(output).not.toContain("sandbox-exec");
    expect(output).toContain("ROLEBOX_GRAPH_WORKER_ENDPOINT=http://127.0.0.1:9/worker");
    expect(output).toContain("ROLEBOX_GRAPH_WORKER_TOKEN=attempt-token");
    expect(output).toContain("record-complete");
    const prompt = readFileSync(record + ".prompt", "utf8");
    expect(prompt).toContain("Worker assignment");
    expect(prompt).toContain("active function instructions");
    expect(prompt).not.toContain("inactive function instructions");
    expect(prompt).not.toContain("Ordinary agent context");
  });

  it("persists the ordinary agent context for a non-graph-worker spawn", async () => {
    const record = join(root, "ordinary-record.txt");
    process.env.PI_SPAWN_RECORD = record;
    const adapter = new PiProcessSessionAdapter();
    registerWorkerAgent(adapter);
    const ordinary = await adapter.create({ directory: root, agent: "worker" });
    if (!ordinary) throw new Error("the adapter did not create an ordinary session");
    await adapter.promptSync(ordinary.id, { parts: [{ type: "text", text: "Ordinary task" }] });
    await waitForSpawnRecord(record);
    expect(readFileSync(record + ".prompt", "utf8")).toBe("Ordinary agent context");
  });
});

describe("Pi graph worker memory prompt grants", () => {
  beforeEach(async () => {
    await seedMemoryStore();
  });

  it("omits memory workflow and available memory when memory tools are ungranted", async () => {
    const workerPrompt = await runMemoryWorkerCase({ name: "ungranted", tools: [] });
    expect(workerPrompt).not.toContain("Other worker private decision");
    expect(workerPrompt).not.toContain("memory_update");
    expect(workerPrompt).not.toContain("## Memory workflow");
    expect(workerPrompt).not.toContain("## Available memory");
  });

  it("includes the memory workflow and matching memory entries for read-granted workers", async () => {
    const workerPrompt = await runMemoryWorkerCase({ name: "read", tools: ["memory_recall", "memory_read"] });
    expect(workerPrompt).not.toContain("Other worker private decision");
    expect(workerPrompt).not.toContain("memory_update");
    expect(workerPrompt).toContain("## Memory workflow");
    expect(workerPrompt).toContain("Worker remembered decision");
    expect(workerPrompt).toContain("Workspace remembered decision");
  });

  it("grants only write guidance for write-granted workers without available memory", async () => {
    const workerPrompt = await runMemoryWorkerCase({ name: "write", tools: ["memory_write"] });
    expect(workerPrompt).not.toContain("Other worker private decision");
    expect(workerPrompt).not.toContain("memory_update");
    expect(workerPrompt).toContain("## Memory workflow");
    expect(workerPrompt).not.toContain("## Available memory");
    expect(workerPrompt).not.toContain("memory_recall");
  });

  it("omits available memory and recall guidance when memory injection is disabled", async () => {
    const workerPrompt = await runMemoryWorkerCase({ name: "disabled", tools: ["memory_recall"], config: { inject: false } });
    expect(workerPrompt).not.toContain("Other worker private decision");
    expect(workerPrompt).not.toContain("memory_update");
    expect(workerPrompt).toContain("## Memory workflow");
    expect(workerPrompt).not.toContain("## Available memory");
  });

  it("uses discovery guidance for discover-mode memory grants while still excluding private entries", async () => {
    const workerPrompt = await runMemoryWorkerCase({
      name: "discover", tools: ["memory_recall"], presentation: { mode: "discover" },
    });
    expect(workerPrompt).not.toContain("Other worker private decision");
    expect(workerPrompt).not.toContain("memory_update");
    expect(workerPrompt).toContain("## Memory workflow");
    expect(workerPrompt).toContain("Worker remembered decision");
    expect(workerPrompt).toContain("Workspace remembered decision");
    expect(workerPrompt).toContain("graph_worker_tools");
    expect(workerPrompt).not.toContain('action="call"');
  });
});

describe("Pi graph worker computer prompt grants", () => {
  it("omits computer workflow when computer tools are ungranted", async () => {
    const workerPrompt = await runComputerWorkerCase({
      name: "ungranted", grants: [], proxies: ["computer_screenshot"],
    });
    expect(workerPrompt).not.toContain("## Computer use workflow");
  });

  it("omits computer workflow when no computer proxy is registered", async () => {
    const workerPrompt = await runComputerWorkerCase({
      name: "unregistered", grants: ["computer_screenshot"], proxies: [],
    });
    expect(workerPrompt).not.toContain("## Computer use workflow");
  });

  it("omits computer workflow when the tool policy denies the computer tool", async () => {
    const workerPrompt = await runComputerWorkerCase({
      name: "denied", grants: ["computer_screenshot"], proxies: ["computer_screenshot"],
      policy: { computer_screenshot: false },
    });
    expect(workerPrompt).not.toContain("## Computer use workflow");
  });

  it("includes observe guidance only for the granted computer tool", async () => {
    const workerPrompt = await runComputerWorkerCase({
      name: "observe", grants: ["computer_screenshot"], proxies: ["computer_screenshot", "computer_click"],
    });
    expect(workerPrompt).toContain("## Computer use workflow");
    expect(workerPrompt).not.toContain("computer_click");
  });

  it("uses discovery guidance for discover-mode computer grants", async () => {
    const workerPrompt = await runComputerWorkerCase({
      name: "discover", grants: ["computer_screenshot", "computer_permissions"],
      proxies: ["computer_screenshot", "computer_permissions"], presentation: { mode: "discover" },
    });
    expect(workerPrompt).toContain("## Computer use workflow");
    expect(workerPrompt).not.toContain("computer_click");
    expect(workerPrompt).toContain("computer_permissions(request=true)");
    expect(workerPrompt).toContain("call the native tool on the next step");
    expect(workerPrompt).not.toContain('action="call"');
  });
});

describe("Pi native child session identity", () => {
  it("creates the native SDK session with the identity dispatch records and rejects replacement", async () => {
    const path = await childSessionFile(root, "fixture-session");
    expect(JSON.parse(readFileSync(path, "utf8")).id).toBe("fixture-session");
    expect(await childSessionFile(root, "fixture-session")).toBe(path);
    const header = JSON.parse(readFileSync(path, "utf8")); header.id = "replacement";
    writeFileSync(path, JSON.stringify(header) + "\n");
    await expect(childSessionFile(root, "fixture-session")).rejects.toThrow("identity mismatch");
  });
});
