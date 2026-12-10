import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { PiSessionAdapter } from "../../../../../src/platform/adapters/pi/session/session.ts";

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
  it("reads sessions from $PI_CODING_AGENT_DIR/sessions at call time (trimmed)", async () => {
    const agentDir = join(tempRoot, "custom-agent");
    const sessionsDir = join(agentDir, "sessions");
    const workspaceDir = join(sessionsDir, ";workspace;project");
    mkdirSync(workspaceDir, { recursive: true });
    writeFileSync(
      join(workspaceDir, "env-session-1.jsonl"),
      JSON.stringify({
        info: { id: "msg-1", sessionID: "env-session-1", role: "user", time: { created: 100 } },
        parts: [{ id: "p1", sessionID: "env-session-1", messageID: "msg-1", type: "text", text: "hello env" }],
      }) + "\n",
      "utf-8",
    );
    process.env.PI_CODING_AGENT_DIR = `  ${agentDir}  `;

    const adapter = new PiSessionAdapter();
    const sessions = await adapter.list();
    expect(sessions.map((session) => session.id)).toContain("env-session-1");
    const messages = await adapter.messages("env-session-1");
    expect(messages).toHaveLength(1);
  });

  it("expands ~ through os.homedir() instead of falling back to /tmp", () => {
    delete process.env.HOME;
    const adapter = new PiSessionAdapter("~/custom-pi-sessions");
    const resolved = (adapter as any)._resolvedDir() as string;
    expect(resolved).toBe(join(homedir(), "custom-pi-sessions"));
  });
});
