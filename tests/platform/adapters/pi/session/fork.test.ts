/**
 * PiSessionAdapter fork() tests — filesystem-backed session forking.
 *
 * Verifies that fork() writes a real host v3 session file with the host's
 * timestamp-prefixed file name in the same encoded workspace directory,
 * optionally truncating at a given message entry id, and returns null only
 * when the source session cannot be found.
 *
 * @module
 */

import { describe, it, expect, beforeEach, afterEach, beforeAll } from "vitest";
import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import type { SessionManager as HostSessionManager } from "@earendil-works/pi-coding-agent";
import { PiSessionAdapter } from "../../../../../src/platform/adapters/pi/session/session.ts";
import { encodePiWorkspaceDirName, parsePiSessionFilename } from "../../../../../src/platform/adapters/pi/session/native-session.ts";
import type { Message } from "../../../../../src/session/types.ts";

type HostAppendMessage = Parameters<HostSessionManager["appendMessage"]>[0];

let SessionManager: typeof import("@earendil-works/pi-coding-agent").SessionManager;
beforeAll(async () => {
  ({ SessionManager } = await import("@earendil-works/pi-coding-agent"));
});

function userMessage(content: string, timestamp: number): HostAppendMessage {
  return { role: "user", content, timestamp } as unknown as HostAppendMessage;
}

function assistantMessage(
  text: string,
  timestamp: number,
  model = "claude-3",
): HostAppendMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    api: "test-api",
    provider: "test-provider",
    model,
    usage: {
      input: 1,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp,
    durationMs: 1000,
  } as unknown as HostAppendMessage;
}

function normalizeSessionScope(messages: Message[]): unknown {
  return messages.map((message) => ({
    info: { ...message.info, sessionID: "session" },
    parts: message.parts.map((part) => ({
      ...part,
      sessionID: "session",
    })),
  }));
}

const SESSION_ID = "session-fork-source";
const TEST_WORKSPACE = resolve("/Users/test/project");
const MESSAGES = [
  userMessage("Implement the login feature", 1700000000000),
  assistantMessage("I'll add a login form component", 1700000010000),
  userMessage("Looks good, ship it", 1700000020000),
];

describe("PiSessionAdapter — fork()", () => {
  let tmpDir: string;
  let sessionsRoot: string;
  let wsDir: string;
  let sourcePath: string;
  let entryIds: string[];
  let adapter: PiSessionAdapter;
  const originalAgentDir = process.env.PI_CODING_AGENT_DIR;

  beforeEach(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), "pi-fork-test-"));
    const agentDir = join(tmpDir, "agent");
    sessionsRoot = join(agentDir, "sessions");
    process.env.PI_CODING_AGENT_DIR = agentDir;

    const manager = SessionManager.create(TEST_WORKSPACE, undefined, {
      id: SESSION_ID,
    });
    entryIds = MESSAGES.map((message) => manager.appendMessage(message));
    const file = manager.getSessionFile();
    if (!file) throw new Error("host SessionManager did not write the source session");
    sourcePath = file;
    wsDir = dirname(sourcePath);
    adapter = new PiSessionAdapter(sessionsRoot);
  });

  afterEach(() => {
    if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("fork() returns SessionInfo with a different id and source parentID", async () => {
    const forkInfo = await adapter.fork(SESSION_ID);
    expect(forkInfo).not.toBeNull();
    expect(forkInfo!.id).not.toBe(SESSION_ID);
    expect(forkInfo!.id.length).toBeGreaterThan(0);
    expect(forkInfo!.parentID).toBe(SESSION_ID);
    expect(forkInfo!.directory).toBe(TEST_WORKSPACE);
    expect(forkInfo!.version).toBe("claude-3");
  });

  it("fork() writes a host-format session file in the same workspace dir", async () => {
    const forkInfo = await adapter.fork(SESSION_ID);
    expect(forkInfo).not.toBeNull();

    expect(wsDir).toBe(join(sessionsRoot, encodePiWorkspaceDirName(TEST_WORKSPACE)));

    const files = readdirSync(wsDir)
      .filter((name) => name.endsWith(".jsonl"))
      .sort();
    expect(files).toHaveLength(2);
    const forkFileName = files.find((name) => parsePiSessionFilename(name).id === forkInfo!.id);
    expect(forkFileName).toBeDefined();
    expect(forkFileName).toMatch(
      new RegExp(`^\\d{4}-\\d{2}-\\d{2}T\\d{2}-\\d{2}-\\d{2}-\\d{3}Z_${forkInfo!.id}\\.jsonl$`),
    );

    const forkPath = join(wsDir, forkFileName!);
    const lines = readFileSync(forkPath, "utf-8").trim().split("\n");
    const header = JSON.parse(lines[0]!) as Record<string, unknown>;
    expect(header).toMatchObject({
      type: "session",
      version: 3,
      id: forkInfo!.id,
      cwd: TEST_WORKSPACE,
      parentSession: sourcePath,
    });
    expect(lines.slice(1).every((line) => JSON.parse(line).type !== "session")).toBe(true);
    // Source file is untouched.
    expect(basename(sourcePath)).toContain(SESSION_ID);
  });

  it("fork() produces a session whose messages equal the source", async () => {
    const forkInfo = await adapter.fork(SESSION_ID);
    expect(forkInfo).not.toBeNull();

    const sourceMessages = await adapter.messages(SESSION_ID);
    const forkMessages = await adapter.messages(forkInfo!.id);
    expect(normalizeSessionScope(forkMessages)).toEqual(normalizeSessionScope(sourceMessages));
    expect(forkMessages).toHaveLength(MESSAGES.length);
    expect(forkMessages.map((m) => m.info.id)).toEqual(entryIds);
  });

  it("get() resolves the forked session's parentID from the v3 header", async () => {
    const forkInfo = await adapter.fork(SESSION_ID);
    expect(forkInfo).not.toBeNull();
    const loaded = await adapter.get(forkInfo!.id);
    expect(loaded).not.toBeNull();
    expect(loaded!.id).toBe(forkInfo!.id);
    expect(loaded!.parentID).toBe(SESSION_ID);
  });

  it("fork() with messageID truncates to messages up to and including it", async () => {
    const forkInfo = await adapter.fork(SESSION_ID, { messageID: entryIds[1] });
    expect(forkInfo).not.toBeNull();

    const forkMessages = await adapter.messages(forkInfo!.id);
    expect(forkMessages).toHaveLength(2);
    expect(normalizeSessionScope(forkMessages)).toEqual(
      normalizeSessionScope((await adapter.messages(SESSION_ID)).slice(0, 2)),
    );
    expect(forkMessages.map((m) => m.info.id)).toEqual(entryIds.slice(0, 2));
  });

  it("fork() with messageID equal to the last message copies the full session", async () => {
    const forkInfo = await adapter.fork(SESSION_ID, { messageID: entryIds[2] });
    expect(forkInfo).not.toBeNull();

    const forkMessages = await adapter.messages(forkInfo!.id);
    expect(normalizeSessionScope(forkMessages)).toEqual(
      normalizeSessionScope(await adapter.messages(SESSION_ID)),
    );
  });

  it("fork() with an unknown messageID copies the full session", async () => {
    const forkInfo = await adapter.fork(SESSION_ID, { messageID: "missing-entry-id" });
    expect(forkInfo).not.toBeNull();
    expect(normalizeSessionScope(await adapter.messages(forkInfo!.id))).toEqual(
      normalizeSessionScope(await adapter.messages(SESSION_ID)),
    );
  });

  it("fork() on a missing session id returns null", async () => {
    const forkInfo = await adapter.fork("non-existent-session");
    expect(forkInfo).toBeNull();
  });

  it("fork() honors the directory scope when provided", async () => {
    // Session is in TEST_WORKSPACE — forking with a different directory fails.
    const wrongDir = await adapter.fork(SESSION_ID, { directory: "/other/path" });
    expect(wrongDir).toBeNull();

    const rightDir = await adapter.fork(SESSION_ID, { directory: TEST_WORKSPACE });
    expect(rightDir).not.toBeNull();
    expect(rightDir!.id).not.toBe(SESSION_ID);
  });
});
