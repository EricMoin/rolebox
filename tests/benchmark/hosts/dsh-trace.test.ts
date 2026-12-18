import { afterEach, describe, expect, it } from "vitest";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildTraceEvidence,
  createDshTraceRecorder,
  deriveReadFlags,
  flattenRoleCatalog,
  hashVersion,
  normalizeWorkspaceTarget,
  type DshTraceInputFileEvent,
} from "../../../src/benchmark/hosts/dsh-trace.ts";

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function workspace(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "bench-trace-"));
  roots.push(root);
  const directory = join(root, "workspace");
  await mkdir(directory, { recursive: true });
  return realpath(directory);
}

function rawEvent(overrides: Partial<DshTraceInputFileEvent> = {}): DshTraceInputFileEvent {
  return {
    seq: 1,
    at: 1,
    session: "s1",
    tool: "read",
    op: "read",
    workspace: true,
    path: "src/a.ts",
    version: `v1:${"a".repeat(16)}`,
    exists: true,
    result: "ok",
    ...overrides,
  };
}

describe("trace path and version redaction helpers", () => {
  it("hashes version tokens deterministically and never returns the raw token", () => {
    const token = "fs-local:dev:ino:123456:mtime:987654";
    const hashed = hashVersion(token);
    expect(hashed).toBe(hashVersion(token));
    expect(hashed).toMatch(/^v1:[a-f0-9]{16}$/);
    expect(hashed).not.toContain(token);
    expect(hashed).not.toContain("987654");
    expect(hashVersion(`${token}!`)).not.toBe(hashed);
    expect(hashVersion("")).toMatch(/^v1:[a-f0-9]{16}$/);
  });

  it("normalizes workspace paths, tokenizes external/long/opaque targets and prefers targetKey", async () => {
    const root = await workspace();
    const base = join(root, "..");
    expect(normalizeWorkspaceTarget(root, { targetKey: join(root, "src", "impl.ts") }))
      .toEqual({ workspace: true, path: "src/impl.ts" });
    expect(normalizeWorkspaceTarget(root, { targetKey: join(root, "src", "impl.ts"), displayPath: join(base, "outside.ts") }))
      .toEqual({ workspace: true, path: "src/impl.ts" });
    expect(normalizeWorkspaceTarget(root, { displayPath: "src/from-display.ts" }))
      .toEqual({ workspace: true, path: "src/from-display.ts" });
    // A relative host targetKey is opaque, not resolved into the workspace.
    const relativeKey = normalizeWorkspaceTarget(root, { targetKey: "src/relative.ts" });
    expect(relativeKey.workspace).toBe(false);
    expect(relativeKey.path).toMatch(/^~external\/[a-f0-9]{16}$/);
    // Opaque URIs and missing targets are external tokens, never workspace paths.
    for (const target of [
      { targetKey: "local://backend/file" },
      { targetKey: "" },
      { displayPath: "" },
      {},
      undefined,
      { targetKey: 5, displayPath: {} },
    ]) {
      const normalized = normalizeWorkspaceTarget(root, target as never);
      expect(normalized.workspace, JSON.stringify(target)).toBe(false);
      expect(normalized.path).toMatch(/^~external\/[a-f0-9]{16}$/);
    }
    // Same external identity yields the same token; no basename or extension leaks.
    const externalFile = join(base, "secret-name.txt");
    const externalA = normalizeWorkspaceTarget(root, { targetKey: externalFile });
    const externalB = normalizeWorkspaceTarget(root, { targetKey: externalFile });
    expect(externalA).toEqual(externalB);
    expect(externalA.path).not.toContain("secret-name");
    expect(externalA.path).not.toContain(".txt");
    expect(normalizeWorkspaceTarget(root, { targetKey: join(base, "other.txt") }).path).not.toBe(externalA.path);
    // Prefix confusion is external, not a workspace path.
    expect(normalizeWorkspaceTarget(root, { targetKey: `${root}-other/file.ts` }).workspace).toBe(false);
    // The root itself is not a workspace-relative file path.
    expect(normalizeWorkspaceTarget(root, { targetKey: root }).workspace).toBe(false);
    // Symlinks resolving outside the workspace stay external (targetKey is authoritative).
    const link = join(root, "link-out");
    await writeFile(join(base, "outside.txt"), "outside");
    await symlink(join(base, "outside.txt"), link);
    const resolvedLink = await realpath(link);
    const symlinkOut = normalizeWorkspaceTarget(root, { targetKey: resolvedLink });
    expect(symlinkOut.workspace).toBe(false);
    expect(symlinkOut.path).toMatch(/^~external\/[a-f0-9]{16}$/);
    // Long and control-character relative paths become bounded ~long tokens.
    const longPath = `src/${"a".repeat(200)}.ts`;
    const long = normalizeWorkspaceTarget(root, { targetKey: join(root, longPath) });
    expect(long.workspace).toBe(true);
    expect(long.path).toMatch(/^~long\/[a-f0-9]{16}$/);
    expect(long.path.length).toBeLessThanOrEqual(200);
    expect(normalizeWorkspaceTarget(root, { targetKey: join(root, longPath) })).toEqual(long);
    const control = normalizeWorkspaceTarget(root, { targetKey: join(root, "src", "bad\nname.ts") });
    expect(control.workspace).toBe(true);
    expect(control.path).toMatch(/^~long\/[a-f0-9]{16}$/);
    expect(control.path).not.toContain("\n");
  });

  it("flattens a nested role catalog to owning root roles without string splitting", () => {
    const roles = [
      {
        id: "root-a",
        subagents: [
          { id: "root-a--worker", subagents: [{ id: "root-a--worker--deep" }] },
          { id: "root-a--worker" },
        ],
      },
      { id: "root-b", subagents: [{ id: "root-a--worker" }] },
      { id: "", subagents: [] },
      { id: "root-c" },
      null as never,
    ];
    expect(flattenRoleCatalog(roles)).toEqual([
      { agent: "root-a", roleId: "root-a" },
      { agent: "root-a--worker", roleId: "root-a" },
      { agent: "root-a--worker--deep", roleId: "root-a" },
      { agent: "root-b", roleId: "root-b" },
      { agent: "root-c", roleId: "root-c" },
    ]);
    expect(flattenRoleCatalog(undefined as never)).toEqual([]);
    // Depth is bounded; a deep chain terminates and omits entries past the cap.
    let deep: { id: string; subagents?: unknown[] } = { id: "leaf" };
    for (let index = 0; index < 20; index++) deep = { id: `level-${index}`, subagents: [deep] };
    const flattened = flattenRoleCatalog([deep as never]);
    expect(flattened.length).toBeLessThanOrEqual(18);
    expect(flattened[0]).toEqual({ agent: "level-19", roleId: "level-19" });
  });
});

describe("trace read-flag derivation", () => {
  it("classifies first/repeat/changed reads and fresh/independent flags by sequence", () => {
    const events = deriveReadFlags([
      rawEvent({ seq: 1, session: "s1", tool: "read", op: "read" }),
      rawEvent({ seq: 2, session: "s1", tool: "write", op: "write", version: "v1:aaaaaaaaaaaaaaaa" }),
      rawEvent({ seq: 3, session: "s1", tool: "read", op: "read", version: "v1:aaaaaaaaaaaaaaaa" }),
      rawEvent({ seq: 4, session: "s1", tool: "read", op: "read", version: "v1:aaaaaaaaaaaaaaaa" }),
      rawEvent({ seq: 5, session: "s2", tool: "read", op: "read", version: "v1:aaaaaaaaaaaaaaaa" }),
      rawEvent({ seq: 6, session: "s2", tool: "write", op: "write", version: "v1:bbbbbbbbbbbbbbbb" }),
      rawEvent({ seq: 7, session: "s2", tool: "read", op: "read", version: "v1:bbbbbbbbbbbbbbbb" }),
      rawEvent({ seq: 8, session: "s1", tool: "apply_patch", op: "delete", version: null, exists: false }),
      rawEvent({ seq: 9, session: "s1", tool: "read", op: "read", version: null, exists: false }),
    ]);
    expect(events.map(event => [event.seq, event.op, event.readClass, event.fresh, event.independent])).toEqual([
      [1, "read", "first", false, false],
      [2, "write", undefined, undefined, undefined],
      [3, "read", "changed", true, false],
      [4, "read", "repeat", true, false],
      [5, "read", "first", true, true],
      [6, "write", undefined, undefined, undefined],
      [7, "read", "changed", true, false],
      [8, "delete", undefined, undefined, undefined],
      [9, "read", "changed", false, false],
    ]);
    // lastMutation names the latest prior write/delete with its session and version.
    expect(events[2]!.lastMutation).toEqual({ seq: 2, session: "s1", op: "write", version: "v1:aaaaaaaaaaaaaaaa" });
    expect(events[4]!.lastMutation).toEqual({ seq: 2, session: "s1", op: "write", version: "v1:aaaaaaaaaaaaaaaa" });
    expect(events[6]!.lastMutation).toEqual({ seq: 6, session: "s2", op: "write", version: "v1:bbbbbbbbbbbbbbbb" });
    expect(events[8]!.lastMutation).toEqual({ seq: 8, session: "s1", op: "delete", version: null });
    expect(events[0]!.lastMutation).toBeUndefined();
  });

  it("treats an intervening mutation as changed even when the version token repeats", () => {
    const sameVersion = "v1:cccccccccccccccc";
    const events = deriveReadFlags([
      rawEvent({ seq: 1, session: "s1", op: "write", version: sameVersion }),
      rawEvent({ seq: 2, session: "s1", op: "read", version: sameVersion }),
      rawEvent({ seq: 3, session: "s1", op: "write", version: sameVersion }),
      rawEvent({ seq: 4, session: "s1", op: "read", version: sameVersion }),
      rawEvent({ seq: 5, session: "s1", op: "read", version: sameVersion }),
    ]);
    expect(events[1]!.readClass).toBe("first");
    expect(events[1]!.fresh).toBe(true);
    expect(events[1]!.final).toBe(false);
    expect(events[3]!.readClass).toBe("changed");
    expect(events[3]!.final).toBe(true);
    expect(events[4]!.readClass).toBe("repeat");
    expect(events[4]!.final).toBe(true);
    // A changed version is never fresh against an older write.
    const stale = deriveReadFlags([
      rawEvent({ seq: 1, session: "s1", op: "write", version: sameVersion }),
      rawEvent({ seq: 2, session: "s2", op: "read", version: "v1:dddddddddddddddd" }),
    ]);
    expect(stale[1]!).toMatchObject({ fresh: false, final: false, independent: false, readClass: "first" });
  });

  it("marks a read final only when no later write/delete supersedes it", () => {
    const v1 = "v1:aaaaaaaaaaaaaaaa";
    const v2 = "v1:bbbbbbbbbbbbbbbb";
    const events = deriveReadFlags([
      rawEvent({ seq: 1, session: "writer", op: "write", tool: "write", version: v1 }),
      rawEvent({ seq: 2, session: "reviewer", op: "read", version: v1 }),
      // A read of a pre-existing/unwritten path is never fresh or final.
      rawEvent({ seq: 3, session: "reviewer", op: "read", path: "src/preexisting.ts", version: v1 }),
      rawEvent({ seq: 4, session: "writer", op: "write", tool: "write", version: v2 }),
      rawEvent({ seq: 5, session: "reviewer", op: "read", version: v2 }),
      rawEvent({ seq: 6, session: "writer", op: "read", version: v2 }),
    ]);
    expect(events.map(event => [event.seq, event.op, event.fresh, event.final, event.independent])).toEqual([
      [1, "write", undefined, undefined, undefined],
      [2, "read", true, false, true],
      [3, "read", false, false, false],
      [4, "write", undefined, undefined, undefined],
      [5, "read", true, true, true],
      [6, "read", true, true, false],
    ]);
    // Non-read operations never carry a final flag.
    expect("final" in events[0]!).toBe(false);
    expect("final" in events[3]!).toBe(false);
  });

  it("keeps final false across deletes, reads after delete and delete-then-recreate", () => {
    const v1 = "v1:aaaaaaaaaaaaaaaa";
    const v3 = "v1:cccccccccccccccc";
    const events = deriveReadFlags([
      rawEvent({ seq: 1, op: "write", version: v1 }),
      rawEvent({ seq: 2, op: "read", version: v1 }),
      rawEvent({ seq: 3, op: "delete", tool: "apply_patch", version: null, exists: false }),
      rawEvent({ seq: 4, op: "read", version: null, exists: false }),
      rawEvent({ seq: 5, op: "write", version: v3 }),
      rawEvent({ seq: 6, op: "read", version: v3 }),
      rawEvent({ seq: 7, op: "write", path: "src/b.ts", version: v1 }),
      rawEvent({ seq: 8, op: "read", path: "src/b.ts", version: v1 }),
      rawEvent({ seq: 9, op: "delete", tool: "apply_patch", path: "src/b.ts", version: null, exists: false }),
    ]);
    expect(events.filter(event => event.op === "read").map(event => [event.seq, event.fresh, event.final])).toEqual([
      [2, true, false],
      [4, false, false],
      [6, true, true],
      [8, true, false],
    ]);
  });

  it("derives final across sessions independently per path and keeps reviewer independence", () => {
    const v1 = "v1:aaaaaaaaaaaaaaaa";
    const v2 = "v1:bbbbbbbbbbbbbbbb";
    // s1 writes v1 -> s2 reads v1 -> s1 writes v2: the interim reviewer read is
    // fresh and independent but superseded, so it is not final.
    const interim = deriveReadFlags([
      rawEvent({ seq: 1, session: "s1", op: "write", version: v1 }),
      rawEvent({ seq: 2, session: "s2", op: "read", version: v1 }),
      rawEvent({ seq: 3, session: "s1", op: "write", version: v2 }),
    ]);
    expect(interim[1]).toMatchObject({ fresh: true, independent: true, final: false });
    // Mutating a different path does not invalidate the final read of src/a.ts.
    const reviewed = deriveReadFlags([
      rawEvent({ seq: 1, session: "s1", op: "write", version: v1 }),
      rawEvent({ seq: 2, session: "s2", op: "read", version: v1 }),
      rawEvent({ seq: 3, session: "s1", op: "write", path: "src/other.ts", version: v2 }),
    ]);
    expect(reviewed[1]).toMatchObject({ fresh: true, independent: true, final: true });
  });

  it("uses explicit finalMutations as the complete observed universe", () => {
    const v1 = "v1:aaaaaaaaaaaaaaaa";
    const readEvents = [
      rawEvent({ seq: 1, op: "write", version: v1 }),
      rawEvent({ seq: 2, session: "reviewer", op: "read", version: v1 }),
    ];
    // A later write beyond the stored prefix invalidates the retained read.
    expect(deriveReadFlags(readEvents, [
      { workspace: true, path: "src/a.ts", seq: 300, op: "write" },
    ])[1]).toMatchObject({ fresh: true, final: false });
    // A matching latest mutation keeps final true.
    expect(deriveReadFlags(readEvents, [
      { workspace: true, path: "src/a.ts", seq: 1, op: "write" },
    ])[1]).toMatchObject({ fresh: true, final: true });
    // A later delete on the same path also invalidates final.
    expect(deriveReadFlags(readEvents, [
      { workspace: true, path: "src/a.ts", seq: 9, op: "delete" },
    ])[1]).toMatchObject({ fresh: true, final: false });
    // An empty explicit universe makes every read non-final even with an
    // in-list write; workspace/external path keys stay distinct.
    expect(deriveReadFlags(readEvents, [])[1]).toMatchObject({ final: false });
    expect(deriveReadFlags(readEvents, [
      { workspace: false, path: "src/a.ts", seq: 1, op: "write" },
    ])[1]).toMatchObject({ final: false });
    // Malformed explicit mutations are ignored and leave no final entry.
    expect(deriveReadFlags(readEvents, [
      null as never,
      { workspace: true, path: "src/a.ts", seq: Number.NaN, op: "write" },
      { workspace: true, path: "src/a.ts", seq: 5, op: "read" } as never,
    ])[1]).toMatchObject({ final: false });
    // Inputs are not mutated; omitting the argument derives from the event list.
    expect("final" in readEvents[1]!).toBe(false);
    expect(deriveReadFlags(readEvents)[1]).toMatchObject({ fresh: true, final: true });
  });

  it("sorts out-of-order input, ignores unrelated operations and separates workspace from external keys", () => {
    const events = deriveReadFlags([
      rawEvent({ seq: 3, session: "s1", op: "read", path: "src/a.ts" }),
      rawEvent({ seq: 1, session: "s1", op: "write", path: "src/a.ts", version: "v1:aaaaaaaaaaaaaaaa" }),
      rawEvent({ seq: 2, session: "s1", op: "other", path: "src/a.ts", version: "v1:ffffffffffffffff" }),
      rawEvent({ seq: 4, session: "s1", op: "read", workspace: false, path: "src/a.ts", version: "v1:aaaaaaaaaaaaaaaa" }),
    ]);
    expect(events.map(event => event.seq)).toEqual([1, 2, 3, 4]);
    // The unrelated operation is not a mutation; the workspace read is the
    // first read of that path (the only earlier event was a write).
    expect(events[2]).toMatchObject({ readClass: "first", fresh: true, lastMutation: { seq: 1 } });
    // The external path is a distinct key and has no mutation there.
    expect(events[3]).toMatchObject({ readClass: "first", fresh: false, independent: false });
    expect(events[3]!.lastMutation).toBeUndefined();
    // Absent reads never become fresh and repeat requires a present previous read.
    const absent = deriveReadFlags([
      rawEvent({ seq: 1, exists: false, version: null }),
      rawEvent({ seq: 2, exists: false, version: null }),
    ]);
    expect(absent[0]).toMatchObject({ readClass: "first", fresh: false, independent: false });
    expect(absent[1]).toMatchObject({ readClass: "changed", fresh: false, independent: false });
  });
});

describe("bounded real-event trace recorder", () => {
  it("captures safe file events, joins tool results by call id and counts every tool per session", async () => {
    const root = await workspace();
    const startedAt = 1_000;
    const recorder = createDshTraceRecorder({ workspace: root, startedAt });
    const exec = (session: string, name: string, callId?: string) => ({
      name,
      callId,
      arguments: { file_path: "PRIVATE_ARGUMENT_PATH", content: "PRIVATE_CONTENT" },
      agent: { session: { id: session } },
    });
    const target = { targetKey: join(root, "src", "impl.ts"), displayPath: "PRIVATE_DISPLAY_PATH" };
    recorder.recordFsObserved(target, { kind: "present", version: "RAW_VERSION_TOKEN" }, exec("s1", "write", "call-1"));
    recorder.recordToolResult(exec("s1", "write", "call-1"), { isError: false });
    recorder.recordFsObserved(target, { kind: "present", version: "RAW_VERSION_TOKEN" }, exec("s1", "read", "call-2"));
    recorder.recordToolResult(exec("s1", "read", "call-2"), { isError: true });
    recorder.recordToolResult(exec("s1", "bash", "call-3"), { isError: true });
    recorder.recordToolResult(exec("s1", "bash", "call-4"), { isError: false });
    const snapshot = recorder.snapshot();
    expect(snapshot.sources).toEqual({ fsObserved: false, subagentStart: false, sessionCreated: false });
    expect(snapshot.fileEventsTotal).toBe(2);
    expect(snapshot.fileEvents).toHaveLength(2);
    expect(snapshot.fileEvents[0]).toMatchObject({
      seq: 1, session: "s1", tool: "write", op: "write", workspace: true,
      path: "src/impl.ts", exists: true, result: "ok",
    });
    expect(snapshot.fileEvents[0]!.version).toMatch(/^v1:[a-f0-9]{16}$/);
    expect(snapshot.fileEvents[1]).toMatchObject({
      seq: 2, session: "s1", tool: "read", op: "read", result: "error",
      readClass: "first", fresh: true, independent: false,
    });
    expect(snapshot.fileEvents[1]!.lastMutation).toEqual({
      seq: 1, session: "s1", op: "write", version: snapshot.fileEvents[0]!.version,
    });
    expect(snapshot.sessions).toEqual([{
      session: "s1", firstSeenSeq: 1, subagentStart: false, headerSubagent: false,
      tools: { total: 4, errors: 2, byName: [{ name: "bash", count: 2 }, { name: "read", count: 1 }, { name: "write", count: 1 }] },
    }]);
    expect(snapshot.sessionsTotal).toBe(1);
    // Raw paths, raw versions, tool arguments and arbitrary actor payloads never leak.
    const serialized = JSON.stringify(snapshot);
    for (const secret of [root, "PRIVATE_ARGUMENT_PATH", "PRIVATE_CONTENT", "PRIVATE_DISPLAY_PATH", "RAW_VERSION_TOKEN", "file_path"]) {
      expect(serialized).not.toContain(secret);
    }
  });

  it("classifies fs tool operations and handles absent/present apply_patch and unknown tools", async () => {
    const root = await workspace();
    const recorder = createDshTraceRecorder({ workspace: root, startedAt: Date.now() });
    const actor = (name: string) => ({ name, arguments: {}, agent: { id: "fallback-session" } });
    recorder.recordFsObserved({ targetKey: join(root, "a") }, { kind: "present", version: "v-a" }, actor("read_image"));
    recorder.recordFsObserved({ targetKey: join(root, "b") }, { kind: "present", version: "v-b" }, actor("edit"));
    recorder.recordFsObserved({ targetKey: join(root, "c") }, { kind: "present", version: "v-c" }, actor("apply_patch"));
    recorder.recordFsObserved({ targetKey: join(root, "d") }, { kind: "absent" }, actor("apply_patch"));
    recorder.recordFsObserved({ targetKey: join(root, "e") }, { kind: "present", version: "v-e" }, actor("custom_fs"));
    recorder.recordFsObserved({ targetKey: join(root, "f") }, { kind: "absent" }, actor("read"));
    recorder.recordFsObserved({ targetKey: join(root, "g") }, { kind: "present", version: 42 }, { name: "", arguments: {}, agent: { id: "fallback-session" } });
    const snapshot = recorder.snapshot();
    expect(snapshot.fileEvents.map(event => [event.tool, event.op, event.exists, event.version])).toEqual([
      ["read_image", "read", true, hashVersion("v-a")],
      ["edit", "write", true, hashVersion("v-b")],
      ["apply_patch", "write", true, hashVersion("v-c")],
      ["apply_patch", "delete", false, null],
      ["custom_fs", "other", true, hashVersion("v-e")],
      ["read", "read", false, null],
      ["unknown", "other", true, null],
    ]);
    expect(snapshot.fileEvents.every(event => event.session === "fallback-session")).toBe(true);
    expect(snapshot.sessions[0]!.tools.total).toBe(0);
  });

  it("classifies hashline_read and hashline_edit and their rb_ collision aliases", async () => {
    const root = await workspace();
    const recorder = createDshTraceRecorder({ workspace: root, startedAt: Date.now() });
    const actor = (name: string) => ({ name, arguments: { filePath: "PRIVATE_ARG" }, agent: { session: { id: "s1" } } });
    for (const [name, version] of [
      ["hashline_read", "v-1"],
      ["hashline_edit", "v-2"],
      ["rb_hashline_read", "v-3"],
      ["rb_hashline_edit", "v-4"],
      ["rb_read", "v-5"],
      ["rb_write", "v-6"],
      ["rb_custom", "v-7"],
    ] as const) {
      recorder.recordFsObserved(
        { targetKey: join(root, "src", "impl.ts") },
        { kind: "present", version },
        actor(name),
      );
    }
    const snapshot = recorder.snapshot();
    expect(snapshot.fileEvents.map(event => [event.tool, event.op])).toEqual([
      ["hashline_read", "read"],
      ["hashline_edit", "write"],
      ["rb_hashline_read", "read"],
      ["rb_hashline_edit", "write"],
      ["rb_read", "read"],
      ["rb_write", "write"],
      ["rb_custom", "other"],
    ]);
    // The tool name is retained verbatim; only the classification strips rb_.
    expect(snapshot.fileEvents[2]!.tool).toBe("rb_hashline_read");
    expect(JSON.stringify(snapshot)).not.toContain("PRIVATE_ARG");
  });

  it("pins a missing read observation to error and never lets a non-error tool result overwrite it", async () => {
    const root = await workspace();
    const recorder = createDshTraceRecorder({ workspace: root, startedAt: Date.now() });
    const actor = (name: string, callId: string) => ({
      name, callId, arguments: {}, agent: { session: { id: "s1" } },
    });
    const target = { targetKey: join(root, "src", "impl.ts") };

    // A native read and a hashline read that proved the target absent both get
    // a non-error tool result in the fixture (hashline uses a string error
    // contract); the trace still pins them to error.
    recorder.recordFsObserved(target, { kind: "absent" }, actor("read", "c-native"));
    recorder.recordToolResult(actor("read", "c-native"), { isError: false });
    recorder.recordFsObserved(target, { kind: "absent" }, actor("hashline_read", "c-hashline"));
    recorder.recordToolResult(actor("hashline_read", "c-hashline"), { isError: false });
    // apply_patch's absent observation is a DELETE, and its result stays joined
    // to the tool result (not pinned to error).
    recorder.recordFsObserved(target, { kind: "absent" }, actor("apply_patch", "c-patch"));
    recorder.recordToolResult(actor("apply_patch", "c-patch"), { isError: false });
    // A present hashline read joins its tool result as before.
    recorder.recordFsObserved(target, { kind: "present", version: "v-ok" }, actor("hashline_read", "c-ok"));
    recorder.recordToolResult(actor("hashline_read", "c-ok"), { isError: false });

    const snapshot = recorder.snapshot();
    expect(snapshot.fileEvents.map(event => [event.tool, event.op, event.exists, event.result])).toEqual([
      ["read", "read", false, "error"],
      ["hashline_read", "read", false, "error"],
      ["apply_patch", "delete", false, "ok"],
      ["hashline_read", "read", true, "ok"],
    ]);
    expect(snapshot.fileEvents[0]!.version).toBeNull();
    expect(snapshot.fileEvents[1]!.version).toBeNull();
  });

  it("joins multiple observations from one call and leaves unmatched call results unknown", async () => {
    const root = await workspace();
    const recorder = createDshTraceRecorder({ workspace: root, startedAt: Date.now() });
    const actor = { name: "apply_patch", callId: "move-call", arguments: {}, agent: { session: { id: "s1" } } };
    recorder.recordFsObserved({ targetKey: join(root, "new.ts") }, { kind: "present", version: "v-new" }, actor);
    recorder.recordFsObserved({ targetKey: join(root, "old.ts") }, { kind: "absent" }, actor);
    recorder.recordFsObserved({ targetKey: join(root, "orphan.ts") }, { kind: "present", version: "v-orphan" }, { name: "write", callId: "never-resolved", arguments: {}, agent: { session: { id: "s1" } } });
    recorder.recordToolResult(actor, { isError: true });
    const snapshot = recorder.snapshot();
    expect(snapshot.fileEvents.map(event => [event.path, event.op, event.result])).toEqual([
      ["new.ts", "write", "error"],
      ["old.ts", "delete", "error"],
      ["orphan.ts", "write", "unknown"],
    ]);
  });

  it("records session lineage with subagent-start precedence and never stores cwd or payload text", async () => {
    const root = await workspace();
    const recorder = createDshTraceRecorder({ workspace: root, startedAt: Date.now() });
    recorder.recordSessionCreated({
      id: "child-a",
      header: { parentSession: "header-parent", origin: "subagent", cwd: "PRIVATE_CWD" },
    } as never);
    recorder.recordSessionCreated({ id: "child-b", header: { parentSession: "primary", origin: "user" } });
    recorder.recordSubagentStart({
      id: "child-a", parentSessionId: "provider-parent", provider: "provider--role",
      local: true, runId: "PRIVATE_RUN_ID", lastAssistantMessage: "PRIVATE_MESSAGE",
    } as never);
    // A later header does not override the subagent/start parent.
    recorder.recordSessionCreated({ id: "child-a", header: { parentSession: "late-parent", origin: "subagent" } });
    recorder.recordSubagentStart({ id: "child-c", provider: "plain-provider" });
    recorder.recordSubagentStart(undefined as never);
    recorder.recordSessionCreated(undefined as never);
    const snapshot = recorder.snapshot();
    const bySession = new Map(snapshot.sessions.map(entry => [entry.session, entry]));
    expect(bySession.get("child-a")).toMatchObject({
      parent: "provider-parent", parentSource: "subagent-start", subagentStart: true, headerSubagent: true, provider: "provider--role",
    });
    expect(bySession.get("child-b")).toMatchObject({
      parent: "primary", parentSource: "session-header", subagentStart: false, headerSubagent: false,
    });
    expect(bySession.get("child-c")).toMatchObject({ subagentStart: true, provider: "plain-provider" });
    expect(bySession.get("child-c")?.parent).toBeUndefined();
    const serialized = JSON.stringify(snapshot);
    for (const secret of ["PRIVATE_CWD", "PRIVATE_RUN_ID", "PRIVATE_MESSAGE", root]) {
      expect(serialized).not.toContain(secret);
    }
  });

  it("bounds file events at 256 and sessions at 512 while preserving totals", async () => {
    const root = await workspace();
    const recorder = createDshTraceRecorder({ workspace: root, startedAt: Date.now() });
    for (let index = 0; index < 260; index++) {
      recorder.recordFsObserved(
        { targetKey: join(root, `file-${index}.ts`) },
        { kind: "present", version: `version-${index}` },
        { name: "write", arguments: {}, agent: { session: { id: "s1" } } },
      );
    }
    const events = recorder.snapshot();
    expect(events.fileEvents).toHaveLength(256);
    expect(events.fileEventsTotal).toBe(260);
    expect(events.fileEvents[0]!.seq).toBe(1);
    expect(events.fileEvents.at(-1)!.seq).toBe(256);
    // Reads after truncation are derived only from the retained prefix.
    recorder.recordFsObserved(
      { targetKey: join(root, "file-0.ts") },
      { kind: "present", version: "version-x" },
      { name: "read", arguments: {}, agent: { session: { id: "s1" } } },
    );
    const after = recorder.snapshot();
    expect(after.fileEvents).toHaveLength(256);
    expect(after.fileEventsTotal).toBe(261);

    const sessionRecorder = createDshTraceRecorder({ workspace: root, startedAt: Date.now() });
    for (let index = 0; index < 520; index++) {
      sessionRecorder.recordSubagentStart({ id: `session-${index}`, parentSessionId: "primary" });
    }
    const sessions = sessionRecorder.snapshot();
    expect(sessions.sessions).toHaveLength(512);
    expect(sessions.sessionsTotal).toBe(520);
    expect(sessions.sessions[0]!.session).toBe("session-0");
    expect(sessions.sessions.at(-1)!.session).toBe("session-511");
    expect(sessions.sessions.every(entry => entry.parent === "primary" && entry.parentSource === "subagent-start")).toBe(true);
    // A file event attributed to an overflowed session is still counted, even
    // though no session record remains (the collector projects relation unknown).
    sessionRecorder.recordFsObserved(
      { targetKey: join(root, "overflow.ts") },
      { kind: "present", version: "v" },
      { name: "read", arguments: {}, agent: { session: { id: "session-519" } } },
    );
    const overflowEvent = sessionRecorder.snapshot().fileEvents.at(-1)!;
    expect(overflowEvent.session).toBe("session-519");
    expect(sessionRecorder.snapshot().sessionsTotal).toBe(520);
  });

  it("flags retained reads final true after the last write and false when a later write supersedes them", async () => {
    const root = await workspace();
    const recorder = createDshTraceRecorder({ workspace: root, startedAt: Date.now() });
    const actor = (session: string, name: string) => ({ name, arguments: {}, agent: { session: { id: session } } });
    const target = { targetKey: join(root, "src", "impl.ts") };
    recorder.recordFsObserved(target, { kind: "present", version: "v-1" }, actor("writer", "write"));
    recorder.recordFsObserved(target, { kind: "present", version: "v-1" }, actor("reviewer", "read"));
    recorder.recordFsObserved(target, { kind: "present", version: "v-2" }, actor("writer", "edit"));
    recorder.recordFsObserved(target, { kind: "present", version: "v-2" }, actor("reviewer", "read"));
    const events = recorder.snapshot().fileEvents;
    expect(events.map(event => [event.op, event.seq, event.fresh, event.independent, event.final])).toEqual([
      ["write", 1, undefined, undefined, undefined],
      ["read", 2, true, true, false],
      ["write", 3, undefined, undefined, undefined],
      ["read", 4, true, true, true],
    ]);
  });

  it("invalidates a retained read when a mutation lands beyond the 256-event storage cap", async () => {
    const root = await workspace();
    const recorder = createDshTraceRecorder({ workspace: root, startedAt: Date.now() });
    const actor = (session: string, name: string) => ({ name, arguments: {}, agent: { session: { id: session } } });
    const target = { targetKey: join(root, "src", "impl.ts") };
    recorder.recordFsObserved(target, { kind: "present", version: "v-1" }, actor("writer", "write"));
    recorder.recordFsObserved(target, { kind: "present", version: "v-1" }, actor("reviewer", "read"));
    for (let index = 0; index < 254; index++) {
      recorder.recordFsObserved(
        { targetKey: join(root, "fill", `file-${index}.ts`) },
        { kind: "present", version: `fill-${index}` },
        actor("writer", "write"),
      );
    }
    // The stored prefix is full; this write is counted and tracked for final
    // derivation but is not retained in fileEvents.
    recorder.recordFsObserved(target, { kind: "present", version: "v-2" }, actor("writer", "write"));
    const snapshot = recorder.snapshot();
    expect(snapshot.fileEvents).toHaveLength(256);
    expect(snapshot.fileEventsTotal).toBe(257);
    expect(snapshot.fileEvents[1]).toMatchObject({ seq: 2, op: "read", fresh: true, independent: true, final: false });
    expect(snapshot.fileEvents.at(-1)!.seq).toBe(256);
  });

  it("keeps updating known final-mutation paths after the 512-path map cap without disturbing unrelated reads", async () => {
    const root = await workspace();
    const actor = (session: string, name: string) => ({ name, arguments: {}, agent: { session: { id: session } } });
    const target = { targetKey: join(root, "src", "impl.ts") };
    const recorder = createDshTraceRecorder({ workspace: root, startedAt: Date.now() });
    recorder.recordFsObserved(target, { kind: "present", version: "v-1" }, actor("writer", "write"));
    recorder.recordFsObserved(target, { kind: "present", version: "v-1" }, actor("reviewer", "read"));
    for (let index = 0; index < 520; index++) {
      recorder.recordFsObserved(
        { targetKey: join(root, "flood", `file-${index}.ts`) },
        { kind: "present", version: `flood-${index}` },
        actor("writer", "write"),
      );
    }
    // The final-mutation map is full, but an existing path key still updates so
    // the retained read is truthfully marked non-final.
    recorder.recordFsObserved(target, { kind: "present", version: "v-2" }, actor("writer", "write"));
    const capped = recorder.snapshot();
    expect(capped.fileEventsTotal).toBe(523);
    expect(capped.fileEvents).toHaveLength(256);
    expect(capped.fileEvents[1]).toMatchObject({ seq: 2, fresh: true, final: false });

    // Unrelated paths never invalidate a retained read's final flag.
    const isolated = createDshTraceRecorder({ workspace: root, startedAt: Date.now() });
    isolated.recordFsObserved(target, { kind: "present", version: "v-1" }, actor("writer", "write"));
    isolated.recordFsObserved(target, { kind: "present", version: "v-1" }, actor("reviewer", "read"));
    for (let index = 0; index < 600; index++) {
      isolated.recordFsObserved(
        { targetKey: join(root, "other", `file-${index}.ts`) },
        { kind: "present", version: `other-${index}` },
        actor("writer", "write"),
      );
    }
    const snapshot = isolated.snapshot();
    expect(snapshot.fileEventsTotal).toBe(602);
    expect(snapshot.fileEvents).toHaveLength(256);
    expect(snapshot.fileEvents[1]).toMatchObject({ seq: 2, fresh: true, independent: true, final: true });
  });

  it("clamps elapsed times and never throws on malformed payloads", async () => {
    const root = await workspace();
    const future = createDshTraceRecorder({ workspace: root, startedAt: 0 });
    future.recordFsObserved({ targetKey: join(root, "a.ts") }, { kind: "present", version: "v" }, { name: "read", arguments: {}, agent: { session: { id: "s1" } } });
    expect(future.snapshot().fileEvents[0]!.at).toBe(2_147_483_647);
    const past = createDshTraceRecorder({ workspace: root, startedAt: Date.now() + 1_000_000 });
    past.recordFsObserved({ targetKey: join(root, "a.ts") }, { kind: "present", version: "v" }, { name: "read", arguments: {}, agent: { session: { id: "s1" } } });
    expect(past.snapshot().fileEvents[0]!.at).toBe(0);

    const recorder = createDshTraceRecorder({ workspace: root, startedAt: Date.now() });
    const malformed = [
      () => recorder.recordFsObserved(undefined as never, undefined as never, undefined as never),
      () => recorder.recordFsObserved(5 as never, "x" as never, { name: "read" } as never),
      () => recorder.recordFsObserved({ targetKey: 1 }, { kind: "present", version: {} }, { agent: { session: {} } } as never),
      () => recorder.recordFsObserved({ displayPath: "x" }, { kind: "present", version: "v" }, { name: 7, agent: { id: 9 } } as never),
      () => recorder.recordSubagentStart({ id: 5, parentSessionId: {}, provider: [] } as never),
      () => recorder.recordSessionCreated({ id: "s", header: { parentSession: 7, origin: 8 } } as never),
      () => recorder.recordToolResult(undefined as never, undefined as never),
      () => recorder.recordToolResult({ name: "read", arguments: {}, agent: { session: { id: "s1" } } } as never, { isError: "yes" } as never),
      () => recorder.recordToolResult({ name: 5, callId: 9, agent: { session: { id: "{bad}" } } } as never, {} as never),
    ];
    for (const operation of malformed) expect(operation).not.toThrow();
    const snapshot = recorder.snapshot();
    expect(parseableSnapshot(snapshot)).toBe(true);
    // The missing/empty actor observation was skipped, not attributed to a guess.
    expect(snapshot.fileEvents).toHaveLength(0);
    expect(snapshot.fileEventsTotal).toBe(0);
  });

  it("builds evidence with merged source flags and derived read flags", () => {
    const evidence = buildTraceEvidence({
      sources: { fsObserved: true, subagentStart: false, sessionCreated: true },
      sessions: [],
      fileEvents: [
        rawEvent({ seq: 1, session: "s1", op: "write", version: "v1:aaaaaaaaaaaaaaaa" }),
        rawEvent({ seq: 2, session: "s2", op: "read", version: "v1:aaaaaaaaaaaaaaaa" }),
      ],
      fileEventsTotal: 5,
    });
    expect(evidence.sources).toEqual({ fsObserved: true, subagentStart: false, sessionCreated: true });
    expect(evidence.fileEventsTotal).toBe(5);
    expect(evidence.sessionsTotal).toBe(0);
    expect(evidence.fileEvents[1]).toMatchObject({ fresh: true, independent: true, final: true, readClass: "first" });
    expect(evidence.fileEvents[1]!.lastMutation).toMatchObject({ seq: 1, session: "s1", op: "write" });
    // Passing finalMutations through buildTraceEvidence models a mutation that
    // happened beyond the retained event prefix.
    const overflowed = buildTraceEvidence({
      fileEvents: [
        rawEvent({ seq: 1, session: "s1", op: "write", version: "v1:aaaaaaaaaaaaaaaa" }),
        rawEvent({ seq: 2, session: "s2", op: "read", version: "v1:aaaaaaaaaaaaaaaa" }),
      ],
      finalMutations: [{ workspace: true, path: "src/a.ts", seq: 300, op: "write" }],
      fileEventsTotal: 300,
    });
    expect(overflowed.fileEvents[1]).toMatchObject({ fresh: true, final: false });
    expect(overflowed.fileEventsTotal).toBe(300);
  });
});

function parseableSnapshot(value: unknown): boolean {
  if (value === null || typeof value !== "object") return false;
  const snapshot = value as { fileEvents?: unknown; sessions?: unknown; sources?: unknown };
  return Array.isArray(snapshot.fileEvents) && Array.isArray(snapshot.sessions)
    && snapshot.sources !== null && typeof snapshot.sources === "object";
}

// ── Asset-load capture ─────────────────────────────────────────────────────

describe("asset-load trace capture", () => {
  interface SessionEvent {
    type: string;
    seq?: number;
    data: Record<string, unknown>;
  }

  function call(
    seq: number,
    turn: number,
    step: number,
    callId: string,
    name: string,
    args: unknown = {},
  ): SessionEvent {
    return {
      seq,
      type: "tool/call",
      data: {
        turn, step, callId, name,
        arguments: typeof args === "string" ? args : JSON.stringify(args),
      },
    };
  }

  function resultEvent(
    seq: number,
    turn: number,
    step: number,
    callId: string,
    isError = false,
    extra: Record<string, unknown> = {},
  ): SessionEvent {
    return {
      seq,
      type: "tool/result",
      data: { turn, step, message: { toolCallId: callId, isError }, ...extra },
    };
  }

  function exec(session: string, name: string, callId: string | undefined, args: unknown = {}) {
    return {
      name,
      ...(callId !== undefined ? { callId } : {}),
      arguments: args,
      agent: { session: { id: session } },
    };
  }

  function descriptor(kind: "skill" | "reference", name: string, ok: boolean, error?: string) {
    return { assetLoad: { kind, name, ok, ...(error !== undefined ? { error } : {}) } };
  }

  function fsWrite(root: string, recorder: ReturnType<typeof createDshTraceRecorder>, session: string, callId: string | undefined, path = "src/a.ts") {
    recorder.recordFsObserved(
      { targetKey: join(root, path) },
      { kind: "present", version: "v-1" },
      exec(session, "write", callId),
    );
  }

  it("captures a native skill success with turn/step/callSeq/sessionSeq and no content", async () => {
    const root = await workspace();
    const recorder = createDshTraceRecorder({ workspace: root, startedAt: Date.now() });
    recorder.recordSessionEvent("s1", call(10, 1, 2, "c-skill", "skill", { name: "fixture-note" }));
    recorder.recordToolResult(
      exec("s1", "skill", "c-skill", { name: "fixture-note" }),
      { isError: false, value: { name: "fixture-note", provider: "rolebox", content: "PRIVATE_SKILL_BODY" } },
    );
    recorder.recordSessionEvent("s1", resultEvent(11, 1, 2, "c-skill"));
    const snapshot = recorder.snapshot();
    expect(snapshot.assetEvents).toEqual([{
      seq: 1,
      at: expect.any(Number),
      session: "s1",
      tool: "skill",
      loader: "native-skill",
      kind: "skill",
      name: "fixture-note",
      success: true,
      turn: 1,
      step: 2,
      callSeq: 10,
      sessionSeq: 11,
    }]);
    expect(snapshot.assetEventsTotal).toBe(1);
    // No write/declare reference exists, so no before-* flag is guessed.
    expect("beforeFirstWrite" in snapshot.assetEvents![0]!).toBe(false);
    expect("beforeFirstWriteInTurn" in snapshot.assetEvents![0]!).toBe(false);
    expect("beforeFirstGraphDeclare" in snapshot.assetEvents![0]!).toBe(false);
    const serialized = JSON.stringify(snapshot);
    for (const secret of ["PRIVATE_SKILL_BODY", "fixture-note\":\"", root, "provider"]) {
      expect(serialized).not.toContain(secret);
    }
  });

  it("classifies rolebox loader outcomes from meta and the private value key without duplication", async () => {
    const root = await workspace();
    const recorder = createDshTraceRecorder({ workspace: root, startedAt: Date.now() });
    const openCall = (session: string, seq: number, callId: string, name: string, args: unknown) => {
      recorder.recordSessionEvent(session, call(seq, 1, 0, callId, name, args));
    };

    // 1. meta success
    openCall("s1", 1, "c1", "load_reference", { name: "guide" });
    recorder.recordToolResult(
      exec("s1", "load_reference", "c1", { name: "guide" }),
      { isError: false, meta: descriptor("reference", "guide", true), value: { output: "## Reference: guide" } },
    );
    recorder.recordSessionEvent("s1", resultEvent(2, 1, 0, "c1"));

    // 2. failure riding the private value key (no meta)
    openCall("s1", 3, "c2", "load_reference", { name: "missing" });
    recorder.recordToolResult(
      exec("s1", "load_reference", "c2", { name: "missing" }),
      {
        isError: false,
        value: {
          output: "Reference not found...",
          roleboxAssetLoad: { kind: "reference", name: "missing", ok: false, error: "not-found" },
        },
      },
    );
    recorder.recordSessionEvent("s1", resultEvent(4, 1, 0, "c2"));

    // 3. malformed meta + object result: falls back to the canonical success shape
    openCall("s1", 5, "c3", "load_role_skill", { name: "guide-skill" });
    recorder.recordToolResult(
      exec("s1", "load_role_skill", "c3", { name: "guide-skill", content: "PRIVATE_ARG" }),
      { isError: false, meta: { assetLoad: { kind: "bogus", name: "spoofed" } }, value: { output: "ok" } },
    );
    recorder.recordSessionEvent("s1", resultEvent(6, 1, 0, "c3"));

    // 4. malformed meta + string result: a failed attempt with the closed tool-error category
    openCall("s1", 7, "c4", "load_reference", { name: "odd" });
    recorder.recordToolResult(
      exec("s1", "load_reference", "c4", { name: "odd" }),
      { isError: false, meta: { assetLoad: "PRIVATE_META_TEXT" }, value: "PRIVATE_FAILURE_TEXT" },
    );
    recorder.recordSessionEvent("s1", resultEvent(8, 1, 0, "c4"));

    // 5. rb_ collision alias: same loader identity, published tool name kept
    openCall("s1", 9, "c5", "rb_load_reference", { name: "guide" });
    recorder.recordToolResult(
      exec("s1", "rb_load_reference", "c5", { name: "guide" }),
      { isError: false, meta: descriptor("reference", "guide", true) },
    );
    recorder.recordSessionEvent("s1", resultEvent(10, 1, 0, "c5"));

    const events = recorder.snapshot().assetEvents!;
    expect(events).toHaveLength(5);
    expect(events.map(event => [event.tool, event.loader, event.kind, event.name, event.success, event.error])).toEqual([
      ["load_reference", "role-reference", "reference", "guide", true, undefined],
      ["load_reference", "role-reference", "reference", "missing", false, "not-found"],
      ["load_role_skill", "role-skill", "skill", "guide-skill", true, undefined],
      ["load_reference", "role-reference", "reference", "odd", false, "tool-error"],
      ["rb_load_reference", "role-reference", "reference", "guide", true, undefined],
    ]);
    expect(events.map(event => [event.callSeq, event.sessionSeq])).toEqual([
      [1, 2], [3, 4], [5, 6], [7, 8], [9, 10],
    ]);
    expect(recorder.snapshot().assetEventsTotal).toBe(5);
    // Every event has turn/step backfilled from the pending call.
    expect(events.every(event => event.turn === 1 && event.step === 0)).toBe(true);
    const serialized = JSON.stringify(events);
    for (const secret of ["PRIVATE_ARG", "PRIVATE_META_TEXT", "PRIVATE_FAILURE_TEXT", "spoofed", "output"]) {
      expect(serialized).not.toContain(secret);
    }
  });

  it("maps native skill failure codes only from error.info.code and never reads error text", async () => {
    const root = await workspace();
    const recorder = createDshTraceRecorder({ workspace: root, startedAt: Date.now() });
    const cases: Array<[string, string | undefined, string]> = [
      ["UNKNOWN_TOOL", "UNKNOWN_TOOL", "unavailable"],
      ["TOOL_ACTIVATION_FAILED", "TOOL_ACTIVATION_FAILED", "unavailable"],
      ["TOOL_CONTEXT_UNAVAILABLE", "TOOL_CONTEXT_UNAVAILABLE", "unavailable"],
      ["ABORTED", "ABORTED", "cancelled"],
      ["ABORTED_BEFORE_DISPATCH", "ABORTED_BEFORE_DISPATCH", "cancelled"],
      ["APPROVAL_DENIED", "APPROVAL_DENIED", "denied"],
      ["INVALID_TOOL_OUTPUT", "INVALID_TOOL_OUTPUT", "invalid-output"],
      ["EACCES", "EACCES", "tool-error"],
      ["missing-code", undefined, "tool-error"],
    ];
    cases.forEach(([name, code, _expected], index) => {
      recorder.recordToolResult(
        exec("s1", "skill", `c${index}`, { name }),
        {
          isError: true,
          value: "PRIVATE_ERROR_VALUE",
          content: [{ text: "PRIVATE_ERROR_CONTENT" }],
          ...(code !== undefined ? { error: { info: { name: "ToolError", code, reason: "PRIVATE_REASON" } } } : {}),
        } as never,
      );
    });
    const events = recorder.snapshot().assetEvents!;
    expect(events.map(event => [event.name, event.success, event.error])).toEqual(
      cases.map(([name, _code, expected]) => [name, false, expected]),
    );
    // No tool/call was observed: PTC-like calls omit turn/step/callSeq/sessionSeq.
    expect(events.every(event => event.turn === undefined && event.sessionSeq === undefined)).toBe(true);
    const serialized = JSON.stringify(events);
    for (const secret of ["PRIVATE_ERROR_VALUE", "PRIVATE_ERROR_CONTENT", "PRIVATE_REASON", "ToolError"]) {
      expect(serialized).not.toContain(secret);
    }
  });

  it("classifies rolebox loader DSH-layer failures from error.info.code and rejects non-success value shapes", async () => {
    const root = await workspace();
    const recorder = createDshTraceRecorder({ workspace: root, startedAt: Date.now() });
    const identity: Record<string, [string, string]> = {
      load_reference: ["role-reference", "reference"],
      load_role_skill: ["role-skill", "skill"],
      rb_load_reference: ["role-reference", "reference"],
      rb_load_role_skill: ["role-skill", "skill"],
    };
    const tools = Object.keys(identity);
    const codeCases: Array<[string, unknown, string]> = [
      ["ABORTED", "ABORTED", "cancelled"],
      ["aborted-before-dispatch", "ABORTED_BEFORE_DISPATCH", "cancelled"],
      ["UNKNOWN_TOOL", "UNKNOWN_TOOL", "unavailable"],
      ["TOOL_ACTIVATION_FAILED", "TOOL_ACTIVATION_FAILED", "unavailable"],
      ["TOOL_CONTEXT_UNAVAILABLE", "TOOL_CONTEXT_UNAVAILABLE", "unavailable"],
      ["INVALID_TOOL_OUTPUT", "INVALID_TOOL_OUTPUT", "invalid-output"],
      ["APPROVAL_DENIED", "APPROVAL_DENIED", "denied"],
      ["APPROVAL_PENDING", "APPROVAL_PENDING", "denied"],
      ["TOOL_DISCLOSED", "TOOL_DISCLOSED", "tool-error"],
      ["EACCES", "EACCES", "tool-error"],
      ["missing-code", undefined, "tool-error"],
      ["numeric-code", 42, "tool-error"],
      ["object-code", { code: "ABORTED" }, "tool-error"],
    ];
    tools.forEach((tool, toolIndex) => {
      codeCases.forEach(([_label, code, _expected], index) => {
        const callId = `c-${toolIndex}-${index}`;
        const name = `asset-${index}`;
        recorder.recordSessionEvent("s1", call(1 + index, 1, toolIndex, callId, tool, { name }));
        recorder.recordToolResult(
          exec("s1", tool, callId, { name }),
          {
            isError: true,
            // A failed DSH-layer result can still carry a wrapper value/meta; neither may flip it to success.
            value: { output: "PRIVATE_OUTPUT", roleboxAssetLoad: "PRIVATE_BAD_DESCRIPTOR" },
            content: [{ text: "PRIVATE_CONTENT" }],
            meta: { assetLoad: "PRIVATE_META" },
            error: {
              info: {
                name: "PRIVATE_ERROR_NAME",
                ...(code !== undefined ? { code } : {}),
                reason: "PRIVATE_REASON",
                message: "PRIVATE_MESSAGE",
              },
            },
          } as never,
        );
      });
    });
    const events = recorder.snapshot().assetEvents!;
    expect(events).toHaveLength(tools.length * codeCases.length);
    expect(events.map(event => [event.tool, event.loader, event.kind, event.name, event.success, event.error])).toEqual(
      tools.flatMap(tool => codeCases.map(([_label, _code, error], index) => [
        tool, ...identity[tool]!, `asset-${index}`, false, error,
      ])),
    );
    // Live-only capture: call identity is bound from the pending tool/call but
    // the durable tool/result never arrives, so sessionSeq stays absent.
    expect(events.every(event => event.turn === 1 && event.callSeq !== undefined && event.sessionSeq === undefined)).toBe(true);
    const serialized = JSON.stringify(events);
    for (const secret of [
      "PRIVATE_OUTPUT", "PRIVATE_BAD_DESCRIPTOR", "PRIVATE_CONTENT", "PRIVATE_META",
      "PRIVATE_ERROR_NAME", "PRIVATE_REASON", "PRIVATE_MESSAGE", "ABORTED", "TOOL_DISCLOSED",
      "UNKNOWN_TOOL", "INVALID_TOOL_OUTPUT", "APPROVAL_",
    ]) {
      expect(serialized).not.toContain(secret);
    }

    // Value-shape classification: for rolebox loaders only a non-array object
    // value is the success shape; isError true or any other shape is a failure.
    const shapeRecorder = createDshTraceRecorder({ workspace: root, startedAt: Date.now() });
    const shapes: Array<[string, boolean, unknown, string | undefined, boolean, string | undefined]> = [
      // [label, isError, value, code, expectedSuccess, expectedError]
      ["isError-false-string", false, "PRIVATE_TEXT", undefined, false, "tool-error"],
      ["isError-false-null", false, null, undefined, false, "tool-error"],
      ["isError-false-array", false, ["PRIVATE_ARRAY"], undefined, false, "tool-error"],
      ["isError-false-number", false, 7, "EACCES", false, "tool-error"],
      ["isError-true-object-aborted", true, { output: "PRIVATE_OBJECT" }, "ABORTED_BEFORE_DISPATCH", false, "cancelled"],
      ["isError-true-object-unavailable", true, { output: "PRIVATE_OBJECT" }, "TOOL_CONTEXT_UNAVAILABLE", false, "unavailable"],
      ["isError-true-object-nocode", true, { output: "PRIVATE_OBJECT" }, undefined, false, "tool-error"],
      ["isError-false-object-ok", false, { output: "PRIVATE_OBJECT" }, undefined, true, undefined],
      ["isError-false-object-code", false, { output: "PRIVATE_OBJECT" }, "APPROVAL_DENIED", true, undefined],
    ];
    shapes.forEach(([label, isError, value, code, _expectedSuccess, _expectedError], index) => {
      const callId = `shape-${index}`;
      shapeRecorder.recordSessionEvent("s1", call(index + 1, 1, 0, callId, "load_role_skill", { name: label }));
      shapeRecorder.recordToolResult(
        exec("s1", "load_role_skill", callId, { name: label }),
        {
          isError,
          value,
          ...(code !== undefined ? { error: { info: { name: "PrivateToolError", code } } } : {}),
        } as never,
      );
    });
    // Malformed arguments win over the value/error-code fallbacks.
    shapeRecorder.recordSessionEvent("s1", call(50, 1, 0, "shape-invalid", "load_reference", "not json"));
    shapeRecorder.recordToolResult(
      exec("s1", "load_reference", "shape-invalid", "not json"),
      { isError: true, value: "PRIVATE_TEXT", error: { info: { code: "ABORTED" } } } as never,
    );
    const shapeEvents = shapeRecorder.snapshot().assetEvents!;
    expect(shapeEvents.slice(0, shapes.length).map(event => [event.name, event.success, event.error])).toEqual(
      shapes.map(([label, _isError, _value, _code, expectedSuccess, expectedError]) => [label, expectedSuccess, expectedError]),
    );
    expect(shapeEvents.at(-1)).toMatchObject({
      tool: "load_reference", name: "unknown", success: false, error: "invalid-arguments",
    });
    const shapeSerialized = JSON.stringify(shapeEvents);
    for (const secret of ["PRIVATE_TEXT", "PRIVATE_ARRAY", "PRIVATE_OBJECT", "PrivateToolError", "not json"]) {
      expect(shapeSerialized).not.toContain(secret);
    }
  });

  it("keeps live tools/result and durable-only classification in parity for rolebox loaders and native skill", async () => {
    const root = await workspace();
    const tools: Array<[string, string, string]> = [
      ["load_reference", "role-reference", "reference"],
      ["load_role_skill", "role-skill", "skill"],
      ["rb_load_reference", "role-reference", "reference"],
      ["rb_load_role_skill", "role-skill", "skill"],
      ["skill", "native-skill", "skill"],
    ];
    const codes: Array<[string | undefined, string]> = [
      ["ABORTED", "cancelled"],
      ["ABORTED_BEFORE_DISPATCH", "cancelled"],
      ["UNKNOWN_TOOL", "unavailable"],
      ["TOOL_ACTIVATION_FAILED", "unavailable"],
      ["TOOL_CONTEXT_UNAVAILABLE", "unavailable"],
      ["INVALID_TOOL_OUTPUT", "invalid-output"],
      ["APPROVAL_DENIED", "denied"],
      ["APPROVAL_PENDING", "denied"],
      ["TOOL_DISCLOSED", "tool-error"],
      ["EACCES", "tool-error"],
      [undefined, "tool-error"],
    ];
    const requestName = (tool: string) => (tool === "skill" ? "fixture-note" : "guide");
    const buildFailures = (mode: "live" | "durable") => {
      const recorder = createDshTraceRecorder({ workspace: root, startedAt: Date.now() });
      tools.forEach(([tool]) => {
        codes.forEach(([code], index) => {
          const callId = `${tool}-${code ?? "none"}`;
          const name = requestName(tool);
          recorder.recordSessionEvent("s1", call(1 + index * 2, 1, 0, callId, tool, { name }));
          if (mode === "live") {
            recorder.recordToolResult(
              exec("s1", tool, callId, { name }),
              {
                isError: true,
                value: { output: "PRIVATE_OUTPUT" },
                ...(code !== undefined
                  ? { error: { info: { name: "PrivateToolError", code, reason: "PRIVATE_REASON" } } }
                  : {}),
              } as never,
            );
          }
          recorder.recordSessionEvent("s1", resultEvent(2 + index * 2, 1, 0, callId, true, code !== undefined
            ? { error: { name: "PrivateToolError", code, reason: "PRIVATE_REASON" } }
            : {}));
        });
      });
      return recorder.snapshot().assetEvents!;
    };
    const normalize = (events: ReturnType<typeof buildFailures>) => events.map(event => ({ ...event, at: 0 }));
    const live = buildFailures("live");
    const durable = buildFailures("durable");
    expect(live).toHaveLength(tools.length * codes.length);
    expect(normalize(live)).toEqual(normalize(durable));
    expect(live.map(event => [event.tool, event.loader, event.kind, event.name, event.success, event.error])).toEqual(
      tools.flatMap(([tool, loader, kind]) => codes.map(([_code, error]) => [
        tool, loader, kind, requestName(tool), false, error,
      ])),
    );
    expect(live.every(event => event.turn === 1 && event.step === 0
      && event.callSeq !== undefined && event.sessionSeq === event.callSeq + 1)).toBe(true);
    const serialized = JSON.stringify({ live, durable });
    for (const secret of [
      "PRIVATE_OUTPUT", "PRIVATE_REASON", "PrivateToolError",
      "ABORTED", "TOOL_DISCLOSED", "UNKNOWN_TOOL", "INVALID_TOOL_OUTPUT", "APPROVAL_",
      "TOOL_ACTIVATION_FAILED", "TOOL_CONTEXT_UNAVAILABLE",
    ]) {
      expect(serialized).not.toContain(secret);
    }

    // Success parity: tools/result (object value or isError false) and the
    // durable-only fallback both record success with no error category.
    const buildSuccess = (mode: "live" | "durable") => {
      const recorder = createDshTraceRecorder({ workspace: root, startedAt: Date.now() });
      tools.forEach(([tool], index) => {
        const callId = `${tool}-ok`;
        const name = requestName(tool);
        recorder.recordSessionEvent("s1", call(1 + index * 2, 1, 0, callId, tool, { name }));
        if (mode === "live") {
          recorder.recordToolResult(
            exec("s1", tool, callId, { name }),
            { isError: false, value: { output: "PRIVATE_BODY" } } as never,
          );
        }
        recorder.recordSessionEvent("s1", resultEvent(2 + index * 2, 1, 0, callId));
      });
      return recorder.snapshot().assetEvents!;
    };
    const liveSuccess = buildSuccess("live");
    const durableSuccess = buildSuccess("durable");
    expect(normalize(liveSuccess)).toEqual(normalize(durableSuccess));
    expect(liveSuccess.map(event => [event.tool, event.loader, event.name, event.success, event.error])).toEqual(
      tools.map(([tool, loader]) => [tool, loader, requestName(tool), true, undefined]),
    );
    expect(JSON.stringify(liveSuccess)).not.toContain("PRIVATE_BODY");
  });

  it("treats malformed/missing argument names as invalid-arguments and hashes path-shaped names", async () => {
    const root = await workspace();
    const recorder = createDshTraceRecorder({ workspace: root, startedAt: Date.now() });
    const encodings: unknown[] = [
      "not json at all",
      { name: 42 },
      { name: "" },
      { name: "   " },
      { name: "ok-\u0000name" },
      { something_else: "PRIVATE_ARG" },
      { name: "/private/role/skills/guide/SKILL.md" },
      { name: `long-${"a".repeat(300)}` },
    ];
    const invalidIndexes = new Set([0, 1, 2, 3, 5]);
    encodings.forEach((args, index) => {
      recorder.recordSessionEvent("s1", call(index + 1, 1, 0, `c${index}`, "load_reference", args));
      recorder.recordToolResult(
        exec("s1", "load_reference", `c${index}`, args),
        invalidIndexes.has(index)
          ? { isError: false }
          : { isError: false, value: { output: "ok" } },
      );
      recorder.recordSessionEvent("s1", resultEvent(index + 100, 1, 0, `c${index}`));
    });
    const events = recorder.snapshot().assetEvents!;
    // Invalid encodings never reach the descriptor branch: they fail as
    // invalid-arguments with name "unknown".
    // (The first four have invalid parsed arguments; the control-char name is valid after cleaning.)
    expect(events.slice(0, 4)).toMatchObject([
      { name: "unknown", success: false, error: "invalid-arguments" },
      { name: "unknown", success: false, error: "invalid-arguments" },
      { name: "unknown", success: false, error: "invalid-arguments" },
      { name: "unknown", success: false, error: "invalid-arguments" },
    ]);
    expect(events[4]).toMatchObject({ name: "ok-name" });
    expect(events[4]!.error).toBeUndefined();
    expect(events[5]).toMatchObject({ name: "unknown", success: false, error: "invalid-arguments" });
    expect(events[6]!.name).toMatch(/^~name\/[a-f0-9]{16}$/);
    expect(events[7]!.name).toHaveLength(200);
    const serialized = JSON.stringify(events);
    for (const secret of ["PRIVATE_ARG", "not json at all", "/private/role", "SKILL.md"]) {
      expect(serialized).not.toContain(secret);
    }
  });

  it("backfills sessionSeq and creates the event from a durable tool/result when tools/result was missed", async () => {
    const root = await workspace();
    const recorder = createDshTraceRecorder({ workspace: root, startedAt: Date.now() });
    recorder.recordSessionEvent("s1", call(1, 2, 1, "c-durable", "load_role_skill", { name: "ghost" }));
    // Only the durable session event arrives (tools/result never captured).
    recorder.recordSessionEvent("s1", resultEvent(2, 2, 1, "c-durable", false, {
      meta: descriptor("skill", "ghost", false, "unreadable"),
    }));
    const snapshot = recorder.snapshot();
    expect(snapshot.assetEvents).toEqual([{
      seq: 1,
      at: expect.any(Number),
      session: "s1",
      tool: "load_role_skill",
      loader: "role-skill",
      kind: "skill",
      name: "ghost",
      success: false,
      error: "unreadable",
      turn: 2,
      step: 1,
      callSeq: 1,
      sessionSeq: 2,
    }]);
    expect(snapshot.assetEventsTotal).toBe(1);

    // A durable event for an unrecognized tool with no asset meta is ignored.
    recorder.recordSessionEvent("s1", call(3, 2, 2, "c-other", "read", { file_path: "x" }));
    recorder.recordSessionEvent("s1", resultEvent(4, 2, 2, "c-other"));
    expect(recorder.snapshot().assetEventsTotal).toBe(1);
  });

  it("derives before* flags from real capture order for writes and graph_declare", async () => {
    const root = await workspace();
    const recorder = createDshTraceRecorder({ workspace: root, startedAt: Date.now() });
    const load = (seq: number, callId: string, name: string, ok = true, error?: string) => {
      recorder.recordSessionEvent("s1", call(seq, 1, 0, callId, "load_reference", { name }));
      recorder.recordToolResult(
        exec("s1", "load_reference", callId, { name }),
        ok
          ? { isError: false, meta: descriptor("reference", name, true) }
          : { isError: false, meta: descriptor("reference", name, false, error) },
      );
      recorder.recordSessionEvent("s1", resultEvent(seq + 1, 1, 0, callId));
    };
    // Load 1 completes before the first write.
    load(1, "c1", "guide");
    // The write's tool/call maps its fs observation to turn 1.
    recorder.recordSessionEvent("s1", call(3, 1, 1, "c-write", "write", { file_path: "src/a.ts" }));
    fsWrite(root, recorder, "s1", "c-write");
    recorder.recordToolResult(exec("s1", "write", "c-write", {}), { isError: false });
    recorder.recordSessionEvent("s1", resultEvent(4, 1, 1, "c-write"));
    // Load 2 completes after the write but before the graph declaration.
    load(5, "c2", "guide");
    recorder.recordSessionEvent("s1", call(7, 1, 2, "c-graph", "graph_declare", {
      graph_id: "g", declaration: { version: 3, name: "g", nodes: [], edges: [] },
    }));
    // Load 3 completes after the declaration request.
    load(8, "c3", "guide");
    // A failed attempt after every threshold is still marked false, not omitted.
    load(10, "c4", "missing", false, "not-found");

    const events = recorder.snapshot().assetEvents!;
    expect(events.map(event => [
      event.name, event.success, event.error,
      event.beforeFirstWrite, event.beforeFirstWriteInTurn, event.beforeFirstGraphDeclare,
    ])).toEqual([
      ["guide", true, undefined, true, true, true],
      ["guide", true, undefined, false, false, true],
      ["guide", true, undefined, false, false, false],
      ["missing", false, "not-found", false, false, false],
    ]);
    // Thresholds survive when the asset stream itself has more than 256 events;
    // graph_declare was a real tool/call, so the declare order is its arrival.
    expect(recorder.snapshot().fileEventsTotal).toBe(1);
  });

  it("separates beforeFirstWrite from beforeFirstWriteInTurn across turns", async () => {
    const root = await workspace();
    const recorder = createDshTraceRecorder({ workspace: root, startedAt: Date.now() });
    // Turn 1: one write.
    recorder.recordSessionEvent("s2", call(1, 1, 0, "w1", "write", { file_path: "src/a.ts" }));
    fsWrite(root, recorder, "s2", "w1");
    recorder.recordSessionEvent("s2", resultEvent(2, 1, 0, "w1"));
    // Turn 2: load, then its own write.
    recorder.recordSessionEvent("s2", { seq: 3, type: "turn/start", data: { turn: 2 } });
    recorder.recordSessionEvent("s2", { seq: 4, type: "step/start", data: { turn: 2, step: 0 } });
    recorder.recordSessionEvent("s2", call(5, 2, 0, "l1", "load_reference", { name: "guide" }));
    recorder.recordToolResult(
      exec("s2", "load_reference", "l1", { name: "guide" }),
      { isError: false, meta: descriptor("reference", "guide", true) },
    );
    recorder.recordSessionEvent("s2", resultEvent(6, 2, 0, "l1"));
    recorder.recordSessionEvent("s2", call(7, 2, 1, "w2", "write", { file_path: "src/b.ts" }));
    fsWrite(root, recorder, "s2", "w2", "src/b.ts");
    recorder.recordSessionEvent("s2", resultEvent(8, 2, 1, "w2"));
    // Turn 3: load with no write in that turn.
    recorder.recordSessionEvent("s2", { seq: 9, type: "turn/start", data: { turn: 3 } });
    recorder.recordSessionEvent("s2", { seq: 10, type: "step/start", data: { turn: 3, step: 0 } });
    recorder.recordSessionEvent("s2", call(11, 3, 0, "l2", "load_reference", { name: "guide" }));
    recorder.recordToolResult(
      exec("s2", "load_reference", "l2", { name: "guide" }),
      { isError: false, meta: descriptor("reference", "guide", true) },
    );
    recorder.recordSessionEvent("s2", resultEvent(12, 3, 0, "l2"));

    const events = recorder.snapshot().assetEvents!;
    expect(events.map(event => [event.turn, event.beforeFirstWrite, event.beforeFirstWriteInTurn])).toEqual([
      [2, false, true],
      [3, false, undefined],
    ]);
    // A session with no observed write omits both write flags.
    recorder.recordToolResult(
      exec("s3", "load_reference", "l3", { name: "guide" }),
      { isError: false, meta: descriptor("reference", "guide", true) },
    );
    const last = recorder.snapshot().assetEvents!.at(-1)!;
    expect(last.session).toBe("s3");
    expect("beforeFirstWrite" in last).toBe(false);
    expect("beforeFirstWriteInTurn" in last).toBe(false);
  });

  it("isolates parent and child sessions and the same callId across sessions", async () => {
    const root = await workspace();
    const recorder = createDshTraceRecorder({ workspace: root, startedAt: Date.now() });
    // Parent writes before the child ever loads.
    recorder.recordSessionEvent("parent", call(1, 1, 0, "cw", "write", { file_path: "src/a.ts" }));
    fsWrite(root, recorder, "parent", "cw");
    recorder.recordSessionEvent("parent", resultEvent(2, 1, 0, "cw"));

    // Child loads and then writes. Same callId as the parent's later load.
    recorder.recordSessionEvent("child", call(1, 1, 0, "shared-call", "load_reference", { name: "guide" }));
    recorder.recordToolResult(
      exec("child", "load_reference", "shared-call", { name: "guide" }),
      { isError: false, meta: descriptor("reference", "guide", true) },
    );
    recorder.recordSessionEvent("child", resultEvent(2, 1, 0, "shared-call"));
    recorder.recordSessionEvent("child", call(3, 1, 1, "cw-child", "write", { file_path: "src/child.ts" }));
    fsWrite(root, recorder, "child", "cw-child", "src/child.ts");
    recorder.recordSessionEvent("child", resultEvent(4, 1, 1, "cw-child"));

    // Parent load (same call id as the child) completes after its own write.
    recorder.recordSessionEvent("parent", call(3, 1, 1, "shared-call", "load_reference", { name: "guide" }));
    recorder.recordToolResult(
      exec("parent", "load_reference", "shared-call", { name: "guide" }),
      { isError: false, meta: descriptor("reference", "guide", true) },
    );
    recorder.recordSessionEvent("parent", resultEvent(4, 1, 1, "shared-call"));

    const events = recorder.snapshot().assetEvents!;
    expect(events.map(event => [
      event.session, event.callSeq, event.sessionSeq,
      event.beforeFirstWrite, event.beforeFirstWriteInTurn,
    ])).toEqual([
      ["child", 1, 2, true, true],
      ["parent", 3, 4, false, false],
    ]);
    // The parent's observed write never became the child's threshold.
    expect(recorder.snapshot().fileEvents.map(event => [event.session, event.path])).toEqual([
      ["parent", "src/a.ts"],
      ["child", "src/child.ts"],
    ]);
  });

  it("treats an observed delete as the first mutation threshold", async () => {
    const root = await workspace();
    const recorder = createDshTraceRecorder({ workspace: root, startedAt: Date.now() });
    const load = (session: string, callId: string) => {
      recorder.recordToolResult(
        exec(session, "load_reference", callId, { name: "guide" }),
        { isError: false, meta: descriptor("reference", "guide", true) },
      );
    };
    // s1: load, then a delete observation (apply_patch absent) => true.
    load("s1", "l1");
    recorder.recordFsObserved(
      { targetKey: join(root, "src", "gone.ts") },
      { kind: "absent" },
      exec("s1", "apply_patch", "patch-call"),
    );
    // s2: delete first, then load => false.
    recorder.recordFsObserved(
      { targetKey: join(root, "src", "gone2.ts") },
      { kind: "absent" },
      exec("s2", "apply_patch", "patch-call-2"),
    );
    load("s2", "l2");
    const events = recorder.snapshot().assetEvents!;
    expect(events.map(event => [event.session, event.beforeFirstWrite])).toEqual([
      ["s1", true],
      ["s2", false],
    ]);
  });

  it("bounds asset events at 256 while counting every attempt, and keeps flags for retained events", async () => {
    const root = await workspace();
    const recorder = createDshTraceRecorder({ workspace: root, startedAt: Date.now() });
    for (let index = 0; index < 260; index++) {
      recorder.recordToolResult(
        exec("s1", "load_reference", `c${index}`, { name: `n${index}` }),
        { isError: false, meta: descriptor("reference", `n${index}`, true) },
      );
    }
    // A write after every load still determines the retained prefix's flag.
    recorder.recordSessionEvent("s1", call(1, 1, 0, "cw", "write", { file_path: "src/a.ts" }));
    fsWrite(root, recorder, "s1", "cw");
    const snapshot = recorder.snapshot();
    expect(snapshot.assetEvents).toHaveLength(256);
    expect(snapshot.assetEventsTotal).toBe(260);
    expect(snapshot.assetEvents![0]).toMatchObject({ seq: 1, name: "n0", beforeFirstWrite: true });
    expect(snapshot.assetEvents!.at(-1)).toMatchObject({ seq: 256, name: "n255", beforeFirstWrite: true });
    expect(snapshot.assetEvents!.map(event => event.seq)).toEqual(Array.from({ length: 256 }, (_, index) => index + 1));
  });

  it("counts writes beyond the 256-event fs cap for beforeFirstWrite and per-turn thresholds", async () => {
    const root = await workspace();
    const recorder = createDshTraceRecorder({ workspace: root, startedAt: Date.now() });
    // s1: load -> 256 reads -> write beyond the fs storage cap -> true flag.
    recorder.recordToolResult(
      exec("s1", "load_reference", "l1", { name: "guide" }),
      { isError: false, meta: descriptor("reference", "guide", true) },
    );
    for (let index = 0; index < 256; index++) {
      recorder.recordFsObserved(
        { targetKey: join(root, "reads", `f${index}.ts`) },
        { kind: "present", version: `v${index}` },
        exec("s1", "read", `r${index}`),
      );
    }
    recorder.recordFsObserved(
      { targetKey: join(root, "src", "late.ts") },
      { kind: "present", version: "v-late" },
      exec("s1", "write", undefined),
    );
    const s1Event = recorder.snapshot().assetEvents!.find(event => event.session === "s1")!;
    expect(s1Event.beforeFirstWrite).toBe(true);
    expect(recorder.snapshot().fileEvents).toHaveLength(256);
    expect(recorder.snapshot().fileEventsTotal).toBe(257);

    // s2: 256 reads -> write (beyond cap, linked to turn 1) -> load => false.
    for (let index = 0; index < 256; index++) {
      recorder.recordFsObserved(
        { targetKey: join(root, "more", `f${index}.ts`) },
        { kind: "present", version: `v${index}` },
        exec("s2", "read", `r${index}`),
      );
    }
    recorder.recordSessionEvent("s2", call(1, 1, 0, "cw2", "write", { file_path: "src/late2.ts" }));
    recorder.recordFsObserved(
      { targetKey: join(root, "src", "late2.ts") },
      { kind: "present", version: "v-late2" },
      exec("s2", "write", "cw2"),
    );
    recorder.recordSessionEvent("s2", call(2, 1, 1, "l2", "load_reference", { name: "guide" }));
    recorder.recordToolResult(
      exec("s2", "load_reference", "l2", { name: "guide" }),
      { isError: false, meta: descriptor("reference", "guide", true) },
    );
    const s2Event = recorder.snapshot().assetEvents!.find(event => event.session === "s2")!;
    expect(s2Event.beforeFirstWrite).toBe(false);
    expect(s2Event.beforeFirstWriteInTurn).toBe(false);
  });

  it("derives beforeFirstGraphDeclare from the declaration request arrival and rb_ aliases", async () => {
    const root = await workspace();
    const recorder = createDshTraceRecorder({ workspace: root, startedAt: Date.now() });
    const loadOnly = (session: string, callId: string, name = "guide") => {
      recorder.recordToolResult(
        exec(session, "load_reference", callId, { name }),
        { isError: false, meta: descriptor("reference", name, true) },
      );
    };
    // s1: load completes before graph_declare call => true.
    loadOnly("s1", "l1");
    recorder.recordSessionEvent("s1", call(1, 1, 0, "g1", "graph_declare", {}));
    // s2: graph_declare request arrives before the load completes => false.
    recorder.recordSessionEvent("s2", call(1, 1, 0, "g2", "graph_declare", {}));
    loadOnly("s2", "l2");
    // s3: a load started before declaration but finishing after it => false
    // (completion-order semantics, as documented).
    recorder.recordSessionEvent("s3", call(1, 1, 0, "l3", "load_reference", { name: "guide" }));
    recorder.recordSessionEvent("s3", call(2, 1, 0, "g3", "graph_declare", {}));
    recorder.recordToolResult(
      exec("s3", "load_reference", "l3", { name: "guide" }),
      { isError: false, meta: descriptor("reference", "guide", true) },
    );
    // s4: rb_graph_declare is the same canonical declaration, so a later load is false.
    recorder.recordSessionEvent("s4", call(1, 1, 0, "g4", "rb_graph_declare", {}));
    loadOnly("s4", "l4");
    // s5: no declaration => flag omitted.
    loadOnly("s5", "l5");

    const events = recorder.snapshot().assetEvents!;
    expect(events.map(event => [event.session, event.beforeFirstGraphDeclare])).toEqual([
      ["s1", true],
      ["s2", false],
      ["s3", false],
      ["s4", false],
      ["s5", undefined],
    ]);
    expect("beforeFirstGraphDeclare" in events.at(-1)!).toBe(false);
    // A second declaration never resets the first-declaration threshold.
    recorder.recordSessionEvent("s1", call(2, 1, 1, "g1b", "graph_declare", {}));
    loadOnly("s1", "l1b");
    const later = recorder.snapshot().assetEvents!.at(-1)!;
    expect(later.session).toBe("s1");
    expect(later.beforeFirstGraphDeclare).toBe(false);
  });

  it("captures slash skill-invocation user messages with turn/step and ordering", async () => {
    const root = await workspace();
    const recorder = createDshTraceRecorder({ workspace: root, startedAt: Date.now() });
    const invoke = (session: string, seq: number, name: unknown, extra: Record<string, unknown> = {}) => {
      recorder.recordSessionEvent(session, {
        seq,
        type: "user/message",
        data: { source: { kind: "skill-invocation", name, form: "instructions" }, content: "PRIVATE_SKILL_CONTENT", ...extra },
      });
    };
    // s1: write first then slash injection => beforeFirstWrite false.
    recorder.recordFsObserved(
      { targetKey: join(root, "src", "a.ts") },
      { kind: "present", version: "v-1" },
      exec("s1", "write", undefined),
    );
    recorder.recordSessionEvent("s1", { seq: 1, type: "turn/start", data: { turn: 2 } });
    recorder.recordSessionEvent("s1", { seq: 2, type: "step/start", data: { turn: 2, step: 1 } });
    invoke("s1", 3, "fixture-note");
    // Non-skill sources and empty names are ignored.
    recorder.recordSessionEvent("s1", { seq: 4, type: "user/message", data: { source: { kind: "user" }, content: "ignored" } });
    invoke("s1", 5, "");
    invoke("s1", 6, "   ");
    // Control characters are cleaned; path-shaped names are hashed.
    invoke("s1", 7, "/private/guide\u0000");
    // s2: injection before write => true; no tool call exists.
    recorder.recordSessionEvent("s2", { seq: 1, type: "turn/start", data: { turn: 1 } });
    invoke("s2", 2, "fixture-note");
    recorder.recordFsObserved(
      { targetKey: join(root, "src", "b.ts") },
      { kind: "present", version: "v-1" },
      exec("s2", "write", undefined),
    );

    const events = recorder.snapshot().assetEvents!;
    expect(events).toHaveLength(3);
    expect(events[0]).toMatchObject({
      session: "s1", tool: "skill-invocation", loader: "native-skill-invocation",
      kind: "skill", name: "fixture-note", success: true,
      turn: 2, step: 1, sessionSeq: 3,
      beforeFirstWrite: false,
    });
    expect(events[0]!.callSeq).toBeUndefined();
    expect(events[1]).toMatchObject({ session: "s1", name: expect.stringMatching(/^~name\/[a-f0-9]{16}$/), sessionSeq: 7 });
    expect(events[2]).toMatchObject({ session: "s2", name: "fixture-note", turn: 1, beforeFirstWrite: true });
    expect(events[2]!.step).toBeUndefined();
    expect(JSON.stringify(events)).not.toContain("PRIVATE_SKILL_CONTENT");
  });

  it("never throws on malformed session/tool events and returns a valid snapshot", async () => {
    const root = await workspace();
    const recorder = createDshTraceRecorder({ workspace: root, startedAt: Date.now() });
    const hostileMeta = Object.defineProperty({}, "assetLoad", {
      get() { throw new Error("PRIVATE_META_GETTER"); },
      enumerable: true,
    });
    const operations = [
      () => recorder.recordSessionEvent(undefined as never, undefined as never),
      () => recorder.recordSessionEvent("", undefined as never),
      () => recorder.recordSessionEvent("s1", {} as never),
      () => recorder.recordSessionEvent("s1", { type: "tool/call", data: { name: "load_reference", callId: 5, arguments: 7 } } as never),
      () => recorder.recordSessionEvent("s1", { type: "tool/call", data: { name: 5, callId: "x", arguments: "{" } } as never),
      () => recorder.recordSessionEvent("s1", { type: "tool/result", data: { message: {} } } as never),
      () => recorder.recordSessionEvent("s1", { type: "tool/result", data: { message: { toolCallId: "unknown" } } } as never),
      () => recorder.recordSessionEvent("s1", { type: "user/message", data: { source: { kind: "skill-invocation", name: 5 } } } as never),
      () => recorder.recordSessionEvent("s1", { type: "user/message", data: { source: null } } as never),
      () => recorder.recordSessionEvent("s1", { type: "turn/start", data: { turn: -1 } } as never),
      () => recorder.recordToolResult(undefined as never, undefined as never),
      () => recorder.recordToolResult(exec("s1", "load_reference", "c1", "not json"), { isError: "no" } as never),
      () => recorder.recordToolResult(exec("s1", "load_reference", "c2", {}), { isError: false, meta: hostileMeta } as never),
      () => recorder.recordToolResult(exec("s1", "skill", undefined, { name: 5 }), { isError: true } as never),
      () => recorder.recordToolResult(exec("s1", "load_reference", "c3", {}), { isError: false, meta: descriptor("reference", "x", true), value: { roleboxAssetLoad: { kind: "bad" } } } as never),
    ];
    for (const operation of operations) expect(operation).not.toThrow();
    const snapshot = recorder.snapshot();
    expect(Array.isArray(snapshot.assetEvents)).toBe(true);
    expect(typeof snapshot.assetEventsTotal).toBe("number");
    expect(snapshot.assetEventsTotal).toBeGreaterThanOrEqual(snapshot.assetEvents!.length);
    expect(parseableSnapshot(snapshot)).toBe(true);
    expect(JSON.stringify(snapshot)).not.toContain("PRIVATE_META_GETTER");
  });

  it("builds evidence with optional asset telemetry while legacy calls stay byte-identical", () => {
    const legacy = buildTraceEvidence({
      sources: { fsObserved: true, subagentStart: false, sessionCreated: false },
      sessions: [],
      fileEvents: [rawEvent({ seq: 1 })],
    });
    expect("assetEvents" in legacy).toBe(false);
    expect("assetEventsTotal" in legacy).toBe(false);
    expect("assetEvents" in legacy.sources).toBe(false);

    const assetEvent = {
      seq: 1, at: 1, session: "s1", tool: "load_reference", loader: "role-reference" as const,
      kind: "reference" as const, name: "guide", success: true, beforeFirstWrite: true,
    };
    const evidence = buildTraceEvidence({
      sources: { fsObserved: true, subagentStart: false, sessionCreated: false, assetEvents: true },
      sessions: [],
      fileEvents: [],
      assetEvents: [assetEvent],
      assetEventsTotal: 0,
    });
    expect(evidence.sources).toEqual({
      fsObserved: true, subagentStart: false, sessionCreated: false, assetEvents: true,
    });
    expect(evidence.assetEvents).toEqual([assetEvent]);
    // The total never falls below the retained event count.
    expect(evidence.assetEventsTotal).toBe(1);
    expect(buildTraceEvidence({ fileEvents: [], assetEvents: [assetEvent], assetEventsTotal: 9 }).assetEventsTotal).toBe(9);
    // A total alone still marks telemetry with an empty event list.
    const totalOnly = buildTraceEvidence({ fileEvents: [], assetEventsTotal: 4 });
    expect(totalOnly.sources.assetEvents).toBe(true);
    expect(totalOnly.assetEvents).toEqual([]);
    expect(totalOnly.assetEventsTotal).toBe(4);
  });
});
