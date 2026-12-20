import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { PiSessionAdapter } from "../../../../../src/platform/adapters/pi/session/session.ts";
import { encodePiWorkspaceDirName } from "../../../../../src/platform/adapters/pi/session/native-session.ts";

const originalPiDir = process.env.PI_CODING_AGENT_DIR;
const originalHome = process.env.HOME;
let tempRoot: string;

beforeEach(() => {
  tempRoot = mkdtempSync(join(tmpdir(), "pi-session-dir-"));
});
afterEach(() => {
  if (originalPiDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = originalPiDir;
  if (originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = originalHome;
  rmSync(tempRoot, { recursive: true, force: true });
});

describe("PiSessionAdapter default session directory (M-14)", () => {
  it("reads host v3 sessions from $PI_CODING_AGENT_DIR/sessions at call time (trimmed)", async () => {
    const agentDir = join(tempRoot, "custom-agent");
    process.env.PI_CODING_AGENT_DIR = agentDir;

    const { SessionManager } = await import("@earendil-works/pi-coding-agent");
    const workspace = "/workspace/project";
    const manager = SessionManager.create(workspace, undefined, { id: "env-session-1" });
    manager.appendMessage({
      role: "user",
      content: "hello env",
      timestamp: 100,
    } as unknown as Parameters<typeof manager.appendMessage>[0]);
    const file = manager.getSessionFile();
    expect(file).toBeDefined();
    expect(basename(file!)).toMatch(/_env-session-1\.jsonl$/);
    const header = manager.getHeader();
    expect(header?.cwd).toBeDefined();
    // Workspace directory name must match the host's own encoding rule.
    expect(basename(dirname(file!))).toBe(encodePiWorkspaceDirName(header!.cwd));

    process.env.PI_CODING_AGENT_DIR = `  ${agentDir}  `;
    const adapter = new PiSessionAdapter();
    const sessions = await adapter.list();
    expect(sessions.map((session) => session.id)).toContain("env-session-1");
    const messages = await adapter.messages("env-session-1");
    expect(messages).toHaveLength(1);
    const textPart = messages[0]!.parts.find((part) => part.type === "text") as
      | { text?: string }
      | undefined;
    expect(textPart?.text).toBe("hello env");
  });

  it("expands ~ through os.homedir() instead of falling back to /tmp", () => {
    delete process.env.HOME;
    const adapter = new PiSessionAdapter("~/custom-pi-sessions");
    const resolved = (adapter as any)._resolvedDir() as string;
    expect(resolved).toBe(join(homedir(), "custom-pi-sessions"));
  });

  it("resolves a dynamic provider at call time for list/get/read/fork", async () => {
    const workspace = resolve(tempRoot, "workspace");
    const dirA = join(tempRoot, "custom-a");
    const dirB = join(tempRoot, "custom-b");
    mkdirSync(workspace, { recursive: true });
    mkdirSync(dirA, { recursive: true });
    mkdirSync(dirB, { recursive: true });
    const writeNative = (dir: string, id: string, text: string) => {
      const header = {
        type: "session",
        version: 3,
        id,
        timestamp: "2026-01-01T00:00:00.000Z",
        cwd: workspace,
      };
      const message = {
        type: "message",
        id: "entry-1",
        parentId: null,
        timestamp: "2026-01-01T00:00:01.000Z",
        message: { role: "user", content: text, timestamp: 10 },
      };
      writeFileSync(
        join(dir, `2026-01-01T00-00-00-000Z_${id}.jsonl`),
        `${JSON.stringify(header)}\n${JSON.stringify(message)}\n`,
        "utf-8",
      );
    };
    writeNative(dirA, "dynamic-session-a", "from a");
    writeNative(dirB, "dynamic-session-b", "from b");

    let current = dirA;
    const adapter = new PiSessionAdapter(() => current);
    const listedA = await adapter.list(workspace);
    expect(listedA.map((session) => session.id)).toEqual(["dynamic-session-a"]);
    expect(await adapter.get("dynamic-session-a", workspace)).not.toBeNull();
    const messagesA = await adapter.messages("dynamic-session-a", { directory: workspace });
    expect(messagesA).toHaveLength(1);

    current = dirB;
    const listedB = await adapter.list(workspace);
    expect(listedB.map((session) => session.id)).toEqual(["dynamic-session-b"]);
    expect(await adapter.get("dynamic-session-a", workspace)).toBeNull();
    const forked = await adapter.fork("dynamic-session-b", { directory: workspace });
    expect(forked).not.toBeNull();
    expect(forked!.parentID).toBe("dynamic-session-b");
  });
});
