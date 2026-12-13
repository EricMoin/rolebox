/**
 * Security/lifecycle hardening regressions for the Pi sidecar persister:
 * private permissions, atomic writes, symlink refusal, and prune/scan bounds.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  appendEvent,
  getNotifyDedupPath,
  getSidecarDir,
  getSidecarPath,
  getSystemPromptPath,
  loadNotifyDedup,
  persistNotifyDedup,
  pruneSidecars,
  readSession,
  writeSystemPrompt,
} from "../../../../../src/platform/adapters/pi/session/sidecar-persister.ts";

let workspace: string;
let originalCwd: string;

beforeEach(() => {
  workspace = realpathSync(mkdtempSync(join(tmpdir(), "pi-sidecar-hardening-")));
  originalCwd = process.cwd();
  process.chdir(workspace);
});

afterEach(() => {
  process.chdir(originalCwd);
  rmSync(workspace, { recursive: true, force: true });
});

describe("Pi sidecar persistence hygiene", () => {
  it("creates a private sidecar directory and 0600 transcript/prompt files", async () => {
    expect(await appendEvent("perm", { type: "message_start" })).toBe(true);
    await writeSystemPrompt("perm", "prompt");
    await persistNotifyDedup(new Set(["s1"]));
    if (process.platform !== "win32") {
      expect(statSync(getSidecarDir()).mode & 0o777).toBe(0o700);
      expect(statSync(getSidecarPath("perm")).mode & 0o777).toBe(0o600);
      expect(statSync(getSystemPromptPath("perm")).mode & 0o777).toBe(0o600);
      expect(statSync(getNotifyDedupPath()).mode & 0o777).toBe(0o600);
    }
    expect([...loadNotifyDedup()]).toEqual(["s1"]);
  });

  it("tightens an existing group/world-readable transcript to 0600 on append", async () => {
    const dir = getSidecarDir();
    mkdirSync(dir, { recursive: true });
    const path = getSidecarPath("legacy-perm");
    writeFileSync(path, "", "utf8");
    if (process.platform !== "win32") {
      chmodSync(path, 0o644);
      expect(statSync(path).mode & 0o777).toBe(0o644);
    }
    expect(await appendEvent("legacy-perm", { type: "agent_start" })).toBe(true);
    if (process.platform !== "win32") {
      expect(statSync(path).mode & 0o777).toBe(0o600);
    }
  });

  it("leaves no temp file behind when an atomic write fails", async () => {
    const dir = getSidecarDir();
    mkdirSync(join(dir, "blocked.systemprompt.txt"), { recursive: true });
    expect(await writeSystemPrompt("blocked", "text")).toBe(false);
    const entries = readdirSync(dir);
    expect(entries.filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });

  it("validates pruneSidecars retention bounds without deleting data", async () => {
    expect(await appendEvent("kept", { type: "agent_start" })).toBe(true);
    expect(pruneSidecars(-1)).toBe(0);
    expect(pruneSidecars(Number.NaN)).toBe(0);
    expect(existsSync(getSidecarPath("kept"))).toBe(true);
  });

  it("refuses symlinked sidecar files and replaces (never follows) symlinks on prompt write", async () => {
    if (process.platform === "win32") return;
    const dir = getSidecarDir();
    mkdirSync(dir, { recursive: true });
    const outside = join(workspace, "outside.jsonl");
    const outsidePrompt = join(workspace, "outside-prompt.txt");
    writeFileSync(outside, '{"type":"secret"}\n', "utf8");
    writeFileSync(outsidePrompt, "outside prompt", "utf8");
    symlinkSync(outside, getSidecarPath("linked"));
    symlinkSync(outsidePrompt, getSystemPromptPath("linked-prompt"));

    expect(await readSession("linked")).toBeNull();
    expect(await appendEvent("linked", { type: "agent_start" })).toBe(false);
    expect(readFileSync(outside, "utf8")).toBe('{"type":"secret"}\n');

    expect(await writeSystemPrompt("linked-prompt", "new prompt")).toBe(true);
    expect(readFileSync(outsidePrompt, "utf8")).toBe("outside prompt");
    expect(lstatSync(getSystemPromptPath("linked-prompt")).isSymbolicLink()).toBe(false);
    expect(readFileSync(getSystemPromptPath("linked-prompt"), "utf8")).toBe("new prompt");
  });
});
