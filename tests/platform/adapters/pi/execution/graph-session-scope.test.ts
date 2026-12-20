import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  collectPiOwnedSessionIds,
  createPiOwnedSessionScope,
} from "../../../../../src/platform/adapters/pi/execution/graph-session-scope.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function nativeFile(dir: string, id: string): string {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `2026-01-01T00-00-00-000Z_${id}.jsonl`);
  writeFileSync(
    path,
    `${JSON.stringify({ type: "session", version: 3, id, timestamp: "2026-01-01T00:00:00Z", cwd: "/w" })}\n`,
    "utf-8",
  );
  return path;
}

describe("Pi-owned graph scope", () => {
  it("collects session ids from active dir, sidecars, native, team descriptors and current session", () => {
    const root = mkdtempSync(join(tmpdir(), "pi-graph-scope-"));
    roots.push(root);
    const workspace = join(root, "workspace");
    const sidecarDir = join(workspace, ".rolebox", "pi-sessions");
    const nativeDir = join(sidecarDir, "native");
    const teamDir = join(workspace, ".rolebox", "pi-team-sessions");
    const activeDir = join(root, "custom-session-dir");
    mkdirSync(sidecarDir, { recursive: true });
    mkdirSync(teamDir, { recursive: true });
    mkdirSync(activeDir, { recursive: true });
    writeFileSync(join(sidecarDir, "sidecar-id.jsonl"), "{}\n", "utf-8");
    nativeFile(nativeDir, "native-id");
    writeFileSync(
      join(teamDir, "team-peer-id.json"),
      JSON.stringify({ version: 1, sessionId: "team-peer-id", roleId: "r", directory: workspace, createdAt: 1 }),
      "utf-8",
    );
    nativeFile(activeDir, "active-id");
    // Header id distinct from the filename id must also be collected.
    const customHeader = join(activeDir, "2026-01-01T00-00-00-000Z_filename-id.jsonl");
    writeFileSync(
      customHeader,
      `${JSON.stringify({ type: "session", version: 3, id: "header-id", timestamp: "2026-01-01T00:00:00Z", cwd: "/w" })}\n`,
      "utf-8",
    );

    const ids = collectPiOwnedSessionIds({
      workspace,
      activeSessionDir: activeDir,
      currentSessionId: "current-id",
    });
    expect([...ids].sort()).toEqual([
      "active-id",
      "current-id",
      "filename-id",
      "header-id",
      "native-id",
      "sidecar-id",
      "team-peer-id",
    ]);
    expect(ids.has("foreign-dsh-session")).toBe(false);
  });

  it("refreshes its ownership set when the active session and directory change", () => {
    const root = mkdtempSync(join(tmpdir(), "pi-graph-scope-refresh-"));
    roots.push(root);
    const workspace = join(root, "workspace");
    mkdirSync(join(workspace, ".rolebox", "pi-sessions"), { recursive: true });
    const scope = createPiOwnedSessionScope({ workspace, currentSessionId: "first" });
    expect(scope.isOwned("first")).toBe(true);
    expect(scope.isOwned("second")).toBe(false);

    const activeDir = join(root, "active");
    nativeFile(activeDir, "active-added");
    const refreshed = scope.refresh({ activeSessionDir: activeDir, currentSessionId: "second" });
    expect(refreshed.has("second")).toBe(true);
    expect(scope.isOwned("active-added")).toBe(true);
    expect(scope.sessionIds().has("foreign")).toBe(false);
  });
});
