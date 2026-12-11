/**
 * Pi session path-safety regressions (AP-02).
 *
 * Session ids are model-controlled through the session_* tools. They must be
 * rejected before being joined into the Pi session root or the rolebox sidecar
 * directory, and every resolved path must stay inside its root.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { PiSessionAdapter } from "../../../../../src/platform/adapters/pi/session/session.ts";
import {
  InvalidSessionIdError,
  assertPathWithinRoot,
  assertSafeSessionId,
  isValidSessionId,
} from "../../../../../src/platform/adapters/pi/session/session-id.ts";
import {
  appendEvent,
  cleanup,
  getSidecarDir,
  getSidecarPath,
  getSystemPromptPath,
  readSession,
} from "../../../../../src/platform/adapters/pi/session/sidecar-persister.ts";
import {
  createSessionDiffTool,
  createSessionForkTool,
  createSessionInfoTool,
  createSessionReadTool,
} from "../../../../../src/session/session-inspect-tools.ts";
import type { CanonicalToolContext } from "../../../../../src/platform/types.ts";

const UNSAFE_IDS = [
  "../secret",
  "../../secret",
  "a/b",
  "a\\b",
  "/etc/passwd",
  "..",
  ".",
  "",
  "C:\\secret",
  "a..b",
];

const outsideMessage = {
  info: {
    id: "outside-1",
    sessionID: "outside",
    role: "user",
    time: { created: 1 },
  },
  parts: [{ type: "text", text: "TRANSCRIPT OUTSIDE THE SESSION ROOT" }],
};

const piEvents = [
  JSON.stringify({
    type: "message_start",
    sessionID: "outside",
    messageID: "outside-1",
    message: { role: "user", timestamp: 1 },
  }),
  JSON.stringify({
    type: "message_end",
    sessionID: "outside",
    messageID: "outside-1",
    message: { role: "user", timestamp: 1, content: "SIDECAR SECRET OUTSIDE ROOT" },
  }),
].join("\n") + "\n";

let root: string;
let sessionDir: string;
let workspace: string;
let originalCwd: string;

beforeEach(() => {
  originalCwd = process.cwd();
  root = mkdtempSync(join(tmpdir(), "pi-session-security-"));
  sessionDir = join(root, "sessions");
  workspace = join(root, "workspace");
  mkdirSync(sessionDir, { recursive: true });
  mkdirSync(workspace, { recursive: true });
  // File the old _findSessionFile(../../secret, directory) reached.
  writeFileSync(join(root, "secret.jsonl"), JSON.stringify(outsideMessage) + "\n", "utf-8");
});

afterEach(() => {
  process.chdir(originalCwd);
  rmSync(root, { recursive: true, force: true });
});

function toolContext(): CanonicalToolContext {
  return {
    sessionID: "test-session",
    messageID: "test-message",
    agent: "test-agent",
    directory: workspace,
    worktree: workspace,
    abort: new AbortController().signal,
    metadata: () => {},
    ask: async () => {},
  };
}

describe("Pi session id validation", () => {
  it("rejects separators, dot-dot, dot, empty and absolute-path ids", () => {
    for (const id of UNSAFE_IDS) {
      expect(isValidSessionId(id), id).toBe(false);
      expect(() => assertSafeSessionId(id), id).toThrow(InvalidSessionIdError);
    }
    for (const id of ["session-a-123", "ses_abc.1", "UUID-1234"]) {
      expect(isValidSessionId(id), id).toBe(true);
      expect(assertSafeSessionId(id)).toBe(id);
    }
  });

  it("rejects resolved paths that escape a configured root", () => {
    expect(() => assertPathWithinRoot("/root/sessions", "/root/sessions-other/x.jsonl")).toThrow(
      RangeError,
    );
    expect(() => assertPathWithinRoot("/root/sessions", "/root/sessions/../x.jsonl")).toThrow(
      RangeError,
    );
    expect(assertPathWithinRoot("/root/sessions", "/root/sessions/ws/id.jsonl")).toBe(
      resolve("/root/sessions/ws/id.jsonl"),
    );
  });

  it("resolves every sidecar and system-prompt path inside the sidecar root", () => {
    process.chdir(workspace);
    const rootDir = resolve(getSidecarDir());
    const sidecarPath = getSidecarPath("session-a");
    expect(dirname(sidecarPath)).toBe(rootDir);
    expect(resolve(sidecarPath).startsWith(rootDir)).toBe(true);
    const promptPath = getSystemPromptPath("session-a");
    expect(dirname(promptPath)).toBe(rootDir);
  });

  it("rejects unsafe ids at the sidecar-persister boundary without touching outside files", async () => {
    process.chdir(workspace);
    for (const id of UNSAFE_IDS) {
      expect(() => getSidecarPath(id), id).toThrow(InvalidSessionIdError);
      expect(() => getSystemPromptPath(id), id).toThrow(InvalidSessionIdError);
      await expect(readSession(id), id).rejects.toThrow(InvalidSessionIdError);
      await expect(appendEvent(id, { type: "message_start" }), id).resolves.toBe(false);
      await expect(cleanup(id), id).resolves.toBeUndefined();
    }
  });
});

describe("PiSessionAdapter rejects traversal session ids", () => {
  it("cannot read a transcript outside the session root through _findSessionFile", async () => {
    const adapter = new PiSessionAdapter(sessionDir);
    expect(await adapter.get("../../secret", workspace)).toBeNull();
    expect(await adapter.messages("../../secret", { directory: workspace })).toEqual([]);
    expect(await adapter.todo("../../secret", workspace)).toEqual([]);
    expect(await adapter.diff("../../secret", { directory: workspace })).toEqual([]);
    expect(await adapter.status("../../secret", workspace)).toBeNull();
    expect(await adapter.fork("../../secret", { directory: workspace })).toBeNull();
  });

  it("cannot read a sidecar transcript outside the sidecar root", async () => {
    process.chdir(workspace);
    writeFileSync(join(workspace, "sidecar-secret.jsonl"), piEvents, "utf-8");
    const adapter = new PiSessionAdapter(sessionDir);

    expect(await adapter.messages("../../sidecar-secret")).toEqual([]);
    expect(await adapter.get("../../sidecar-secret")).toBeNull();
    expect(await adapter.status("../../sidecar-secret")).toBeNull();
  });

  it("protects the session tools that accept a model-controlled session_id", async () => {
    process.chdir(workspace);
    writeFileSync(join(workspace, "sidecar-secret.jsonl"), piEvents, "utf-8");
    const adapter = new PiSessionAdapter(sessionDir);
    const ctx = toolContext();
    const readTool = createSessionReadTool(adapter);
    const readResult = await readTool.execute(
      {
        session_id: "../../secret",
        include_todos: false,
        include_thinking: false,
        include_tool_results: false,
        offset: 0,
      },
      ctx,
    );
    expect(String(readResult)).toContain("Session not found");
    expect(String(readResult)).not.toContain("TRANSCRIPT OUTSIDE");

    const infoTool = createSessionInfoTool(adapter);
    const infoResult = await infoTool.execute({ session_id: "../../secret" }, ctx);
    expect(String(infoResult)).toContain("Session not found");
    expect(String(infoResult)).not.toContain("TRANSCRIPT OUTSIDE");

    const diffResult = await createSessionDiffTool(adapter).execute(
      { session_id: "../../secret" },
      ctx,
    );
    expect(String(diffResult)).not.toContain("TRANSCRIPT OUTSIDE");

    const forkTool = createSessionForkTool(adapter);
    const forkResult = await forkTool.execute({ session_id: "../../secret" }, ctx);
    expect(String(forkResult)).toContain("Session not found");

    // Sidecar fallback path: no directory-scoped Pi file exists, but the old
    // _sidecarPath(../../sidecar-secret) resolved to workspace/sidecar-secret.jsonl.
    expect(await adapter.messages("../../sidecar-secret", { directory: workspace })).toEqual([]);
    const sidecarRead = await readTool.execute(
      {
        session_id: "../../sidecar-secret",
        include_todos: false,
        include_thinking: false,
        include_tool_results: false,
        offset: 0,
      },
      { ...ctx, directory: "", worktree: "" },
    );
    expect(String(sidecarRead)).toContain("Session not found");
    expect(String(sidecarRead)).not.toContain("SIDECAR SECRET");
  });
});
