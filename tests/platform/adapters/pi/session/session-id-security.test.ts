/**
 * Pi session path-safety regressions (AP-02).
 *
 * Session ids are model-controlled through the session_* tools. They must be
 * rejected before being joined into the Pi session root or the rolebox sidecar
 * directory, and every resolved path must stay inside its root.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { PiSessionAdapter } from "../../../../../src/platform/adapters/pi/session/session.ts";
import { childSessionFile } from "../../../../../src/platform/adapters/pi/session/child-session.ts";
import {
  InvalidSessionIdError,
  assertPathWithinRoot,
  assertSafeSessionId,
  isValidSessionId,
} from "../../../../../src/platform/adapters/pi/session/session-id.ts";
import {
  appendEvent,
  cleanup,
  getNotifyDedupPath,
  getSidecarDir,
  getSidecarPath,
  getSystemPromptPath,
  loadNotifyDedup,
  pruneSidecars,
  readSession,
  scanOrphanedSessions,
  writeSystemPrompt,
} from "../../../../../src/platform/adapters/pi/session/sidecar-persister.ts";
import { encodePiWorkspaceDirName } from "../../../../../src/platform/adapters/pi/session/native-session.ts";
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
    // Use an existing temp root so the lstat probe is permitted on every OS
    // (a literal /root path is unreadable on CI Linux, which is a valid
    // "cannot verify" refusal rather than the lexical case under test).
    const sessionsRoot = sessionDir;
    expect(() => assertPathWithinRoot(sessionsRoot, join(root, "sessions-other", "x.jsonl"))).toThrow(
      RangeError,
    );
    expect(() => assertPathWithinRoot(sessionsRoot, join(sessionsRoot, "..", "x.jsonl"))).toThrow(
      RangeError,
    );
    expect(assertPathWithinRoot(sessionsRoot, join(sessionsRoot, "ws", "id.jsonl"))).toBe(
      resolve(sessionsRoot, "ws", "id.jsonl"),
    );
  });

  it("rejects Windows reserved names, trailing dots, and ids too long for suffixed files", () => {
    for (const id of ["CON", "nul", "aux.txt", "COM1", "LPT9", "trailing.", "a".repeat(201)]) {
      expect(isValidSessionId(id), id).toBe(false);
      expect(() => assertSafeSessionId(id), id).toThrow(InvalidSessionIdError);
    }
    expect(isValidSessionId("a".repeat(200))).toBe(true);
    expect(isValidSessionId("console-1")).toBe(true);
  });

  it("childSessionFile rejects unsafe ids and symlinked session files", async () => {
    await expect(childSessionFile(workspace, "../escape")).rejects.toThrow(
      InvalidSessionIdError,
    );
    if (process.platform !== "win32") {
      const nativeRoot = join(workspace, ".rolebox", "pi-sessions", "native");
      mkdirSync(nativeRoot, { recursive: true });
      const outside = join(workspace, "outside-session.jsonl");
      writeFileSync(outside, "{}\n", "utf8");
      symlinkSync(outside, join(nativeRoot, "linked.jsonl"));
      await expect(childSessionFile(workspace, "linked")).rejects.toThrow(
        /not a regular file/,
      );
    }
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

describe("Pi path confinement through symlinks (P3-25)", () => {
  it("rejects symlinked directories escaping the root and symlinked roots", () => {
    if (process.platform === "win32") return;
    const base = join(root, "symlink-base");
    const outside = join(root, "symlink-outside");
    const inside = join(base, "inside");
    mkdirSync(base, { recursive: true });
    mkdirSync(outside, { recursive: true });
    mkdirSync(inside, { recursive: true });
    symlinkSync(outside, join(base, "escape"));
    symlinkSync(inside, join(base, "nested"));
    symlinkSync(join(outside, "missing-target"), join(base, "dangling"));

    expect(() => assertPathWithinRoot(base, join(base, "escape", "file.jsonl"))).toThrow(
      RangeError,
    );
    expect(() => assertPathWithinRoot(base, join(base, "dangling", "file.jsonl"))).toThrow(
      RangeError,
    );
    // Intermediate symlinks are refused even when their target sits inside root.
    expect(() => assertPathWithinRoot(base, join(base, "nested", "file.jsonl"))).toThrow(
      RangeError,
    );
    expect(assertPathWithinRoot(base, join(base, "inside", "file.jsonl"))).toBe(
      resolve(base, "inside", "file.jsonl"),
    );

    const outsideRoot = join(outside, "root-inside");
    mkdirSync(outsideRoot, { recursive: true });
    const symlinkedRoot = join(root, "symlinked-root");
    symlinkSync(outsideRoot, symlinkedRoot);
    expect(() => assertPathWithinRoot(symlinkedRoot, join(symlinkedRoot, "id.jsonl"))).toThrow(
      /must not be a symbolic link/,
    );
  });

  it("refuses symlinked sidecar ancestors and never reads or writes outside the workspace", async () => {
    if (process.platform === "win32") return;
    process.chdir(workspace);
    const outside = join(workspace, "outside-sidecar");
    const outsideSidecars = join(outside, "pi-sessions");
    mkdirSync(outsideSidecars, { recursive: true });
    const outsideTranscript = join(outsideSidecars, "escape.jsonl");
    writeFileSync(outsideTranscript, piEvents, "utf-8");
    writeFileSync(
      join(outsideSidecars, "notify-dedup.json"),
      JSON.stringify(["leaked"]),
      "utf-8",
    );
    symlinkSync(outside, join(workspace, ".rolebox"));

    expect(() => getSidecarPath("escape")).toThrow(RangeError);
    expect(() => getSystemPromptPath("escape")).toThrow(RangeError);
    expect(() => getNotifyDedupPath()).toThrow(RangeError);
    expect(loadNotifyDedup()).toEqual(new Set());
    await expect(readSession("escape")).rejects.toThrow(RangeError);
    expect(await appendEvent("escape", { type: "message_start" })).toBe(false);
    expect(await writeSystemPrompt("escape", "secret prompt")).toBe(false);
    expect(existsSync(join(outsideSidecars, "escape.systemprompt.txt"))).toBe(false);
    expect(readFileSync(outsideTranscript, "utf8")).toBe(piEvents);

    const adapter = new PiSessionAdapter(join(workspace, "no-native"));
    expect(await adapter.messages("escape")).toEqual([]);
    expect(await adapter.get("escape")).toBeNull();
    expect(await adapter.status("escape")).toBeNull();
  });

  it("refuses a symlinked sidecar root for scan, prune, and path resolution", async () => {
    if (process.platform === "win32") return;
    process.chdir(workspace);
    const outside = join(workspace, "outside-root");
    const outsideSidecars = join(outside, "pi-sessions");
    mkdirSync(outsideSidecars, { recursive: true });
    const kept = join(outsideSidecars, "kept.jsonl");
    writeFileSync(kept, "{}\n", "utf-8");
    const roleboxDir = join(workspace, ".rolebox");
    mkdirSync(roleboxDir, { recursive: true });
    symlinkSync(outsideSidecars, join(roleboxDir, "pi-sessions"));

    expect(() => getSidecarPath("kept")).toThrow(/must not be a symbolic link/);
    expect(scanOrphanedSessions()).toEqual([]);
    expect(pruneSidecars(0)).toBe(0);
    expect(existsSync(kept)).toBe(true);
  });

  it("skips native session files reached through a symlinked workspace directory", async () => {
    if (process.platform === "win32") return;
    const sessionsRoot = join(root, "native-root");
    mkdirSync(sessionsRoot, { recursive: true });
    const outside = join(root, "outside-native");
    mkdirSync(outside, { recursive: true });
    const { SessionManager } = await import("@earendil-works/pi-coding-agent");
    const manager = SessionManager.create(workspace, outside, { id: "symlink-session" });
    manager.appendMessage({
      role: "user",
      content: "OUTSIDE NATIVE SECRET",
      timestamp: 1,
    } as unknown as Parameters<typeof manager.appendMessage>[0]);
    expect(manager.getSessionFile()).toBeDefined();
    symlinkSync(outside, join(sessionsRoot, encodePiWorkspaceDirName(resolve(workspace))));

    const adapter = new PiSessionAdapter(sessionsRoot);
    expect(await adapter.list(workspace)).toEqual([]);
    expect(await adapter.get("symlink-session", workspace)).toBeNull();
    expect(await adapter.messages("symlink-session", { directory: workspace })).toEqual([]);
    expect(await adapter.status("symlink-session", workspace)).toBeNull();
  });
});
