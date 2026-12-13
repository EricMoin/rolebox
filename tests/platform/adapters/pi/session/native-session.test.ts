/**
 * Pi native v3 session contract tests: host path/filename encoding, header
 * discovery, filename-id fallback, and tree/context projection through the
 * host's public SessionManager API.
 *
 * @module
 */

import { afterEach, beforeEach, describe, expect, it, beforeAll } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import type { SessionManager as HostSessionManager } from "@earendil-works/pi-coding-agent";
import { PiSessionAdapter } from "../../../../../src/platform/adapters/pi/session/session.ts";
import {
  encodePiWorkspaceDirName,
  parsePiSessionFilename,
  readPiSessionHeader,
} from "../../../../../src/platform/adapters/pi/session/native-session.ts";

type HostAppendMessage = Parameters<HostSessionManager["appendMessage"]>[0];

let SessionManager: typeof import("@earendil-works/pi-coding-agent").SessionManager;
beforeAll(async () => {
  ({ SessionManager } = await import("@earendil-works/pi-coding-agent"));
});

function userMessage(content: string, timestamp: number): HostAppendMessage {
  return { role: "user", content, timestamp } as unknown as HostAppendMessage;
}

describe("Pi host workspace directory encoding", () => {
  it("matches the host's getDefaultSessionDirPath transformation across platforms", () => {
    expect(encodePiWorkspaceDirName("/Users/alice/dev/project")).toBe(
      "--Users-alice-dev-project--",
    );
    expect(encodePiWorkspaceDirName("//Users/Example/My Project")).toBe(
      "---Users-Example-My Project--",
    );
    expect(encodePiWorkspaceDirName("C:\\Users\\Alice\\Project")).toBe(
      "--C--Users-Alice-Project--",
    );
    expect(encodePiWorkspaceDirName("C:\\a:b\\c")).toBe("--C--a-b-c--");
    expect(encodePiWorkspaceDirName("\\\\server\\share\\dir")).toBe(
      "---server-share-dir--",
    );
  });

  it("parses timestamp-prefixed host filenames and underscore-containing ids", () => {
    expect(
      parsePiSessionFilename("2026-12-11T16-57-12-769Z_session-a_b.jsonl"),
    ).toEqual({
      timestamp: "2026-12-11T16-57-12-769Z",
      id: "session-a_b",
    });
    expect(parsePiSessionFilename("/tmp/x/legacy-session.jsonl")).toEqual({
      id: "legacy-session",
    });
  });
});

describe("Pi session header discovery", () => {
  let tmp: string;
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "pi-native-header-"));
  });
  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  it("skips blank and malformed leading lines and returns the session header", () => {
    const file = join(tmp, "s.jsonl");
    writeFileSync(
      file,
      "\n{not-json\n" +
        JSON.stringify({
          type: "session",
          version: 3,
          id: "header-id",
          timestamp: "2026-01-01T00:00:00.000Z",
          cwd: "/workspace/demo",
        }) +
        "\n" +
        JSON.stringify({ type: "message", id: "e1", parentId: null, message: { role: "user", content: "hi" } }) +
        "\n",
      "utf-8",
    );
    expect(readPiSessionHeader(file)).toMatchObject({
      type: "session",
      version: 3,
      id: "header-id",
      cwd: "/workspace/demo",
    });
  });

  it("rejects a file whose first parsed object is not a session header", () => {
    const file = join(tmp, "legacy.jsonl");
    writeFileSync(
      file,
      JSON.stringify({
        info: { id: "m1", sessionID: "s1", role: "user", time: { created: 1 } },
        parts: [{ id: "p1", type: "text", text: "old format" }],
      }) + "\n",
      "utf-8",
    );
    expect(readPiSessionHeader(file)).toBeNull();
  });
});

describe("PiSessionAdapter — host v3 projection and id fallbacks", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "pi-native-v3-"));
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("projects the active branch rather than every abandoned branch in the file", async () => {
    const cwd = resolve("/workspace/branch-test");
    const wsDir = join(root, encodePiWorkspaceDirName(cwd));
    mkdirSync(wsDir, { recursive: true });
    const manager = SessionManager.create(cwd, wsDir, { id: "branch-session" });
    const firstId = manager.appendMessage(userMessage("first", 1000));
    manager.appendMessage(userMessage("abandoned branch", 2000));
    manager.branch(firstId);
    const activeId = manager.appendMessage(userMessage("active branch", 3000));

    const adapter = new PiSessionAdapter(root);
    const messages = await adapter.messages("branch-session", { directory: cwd });
    expect(messages.map((message) => message.info.id)).toEqual([firstId, activeId]);
    const texts = messages.map((message) =>
      message.parts
        .filter((part) => part.type === "text")
        .map((part) => (part as { text?: string }).text)
        .join(""),
    );
    expect(texts).toEqual(["first", "active branch"]);
  });


  it("projects only type:\"message\" entries and reads model_change/session_info metadata", async () => {
    const cwd = resolve("/workspace/mixed-entries");
    const wsDir = join(root, encodePiWorkspaceDirName(cwd));
    mkdirSync(wsDir, { recursive: true });
    const manager = SessionManager.create(cwd, wsDir, { id: "mixed-session" });
    manager.appendModelChange("provider-x", "model-y");
    manager.appendSessionInfo("Named session");
    manager.appendMessage(userMessage("only message", 5000));

    const adapter = new PiSessionAdapter(root);
    const info = await adapter.get("mixed-session", cwd);
    expect(info?.title).toBe("only message");
    expect(info?.version).toBe("model-y");
    const messages = await adapter.messages("mixed-session", { directory: cwd });
    expect(messages).toHaveLength(1);
    expect(messages[0]!.info.role).toBe("user");
    expect(messages[0]!.parts).toHaveLength(1);
  });

  it("falls back to the filename id suffix when the v3 header has no id", async () => {
    const cwd = resolve("/workspace/fallback");
    const wsDir = join(root, encodePiWorkspaceDirName(cwd));
    mkdirSync(wsDir, { recursive: true });
    const filePath = join(wsDir, "2026-12-11T16-57-12-769Z_fallback-id.jsonl");
    const lines = [
      {
        type: "session",
        version: 3,
        timestamp: "2026-12-11T16:57:12.769Z",
        cwd,
      },
      {
        type: "message",
        id: "entry-1",
        parentId: null,
        timestamp: "2026-12-11T16:57:13.000Z",
        message: { role: "user", content: "from filename id", timestamp: 1 },
      },
    ];
    writeFileSync(filePath, lines.map((line) => JSON.stringify(line)).join("\n") + "\n", "utf-8");

    const adapter = new PiSessionAdapter(root);
    const info = await adapter.get("fallback-id", cwd);
    expect(info?.id).toBe("fallback-id");
    const messages = await adapter.messages("fallback-id", { directory: cwd });
    expect(messages).toHaveLength(1);
    expect(messages[0]!.info.id).toBe("entry-1");
  });

  it("ignores legacy non-header JSONL files under the sessions root", async () => {
    const cwd = resolve("/workspace/legacy");
    const wsDir = join(root, encodePiWorkspaceDirName(cwd));
    mkdirSync(wsDir, { recursive: true });
    writeFileSync(
      join(wsDir, "legacy-id.jsonl"),
      JSON.stringify({
        info: { id: "m1", sessionID: "legacy-id", role: "user", time: { created: 1 } },
        parts: [{ id: "p1", type: "text", text: "old" }],
      }) + "\n",
      "utf-8",
    );
    const adapter = new PiSessionAdapter(root);
    expect(await adapter.list(cwd)).toEqual([]);
    expect(await adapter.get("legacy-id", cwd)).toBeNull();
    expect(await adapter.messages("legacy-id", { directory: cwd })).toEqual([]);
  });
});
