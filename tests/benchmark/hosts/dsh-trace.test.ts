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
