/**
 * DSH file-observation bridge (`createDshFileObservationReporter`).
 *
 * The reporter turns a canonical tool's bare `{ path, kind }` report into a
 * REAL host `fs/observed` event: the host's own `ctx.fs.resolve` names the
 * target, `ctx.fs.stat` proves presence and supplies the host version token,
 * and the ORIGINAL DSH run context is the actor (session, tool name, call id).
 * Every failure is swallowed — observation is evidence, never a tool failure —
 * and a host without an fs service installs no reporter at all.
 */
import { describe, expect, it, vi } from "vitest";
import {
  createDshFileObservationReporter,
  type DshFileObservationContext,
} from "../../../../../src/platform/adapters/dsh/tools/file-observation.ts";
import type { DshToolRunContext } from "../../../../../src/platform/adapters/dsh/tools/tool-types.ts";

interface FakeFs {
  resolve: ReturnType<typeof vi.fn>;
  stat: ReturnType<typeof vi.fn>;
}

function fakeFs(overrides: Partial<FakeFs> = {}): FakeFs {
  return {
    resolve: vi.fn(async (path: string) => ({ targetKey: path, displayPath: "PRIVATE_DISPLAY_PATH" })),
    stat: vi.fn(async () => ({ type: "file", version: "HOST_VERSION_TOKEN" })),
    ...overrides,
  };
}

function hostContext(
  fs: unknown,
  emit = vi.fn(),
): { ctx: DshFileObservationContext; emit: ReturnType<typeof vi.fn> } {
  return {
    ctx: { fs, emit } as unknown as DshFileObservationContext,
    emit,
  };
}

const actor = {
  signal: new AbortController().signal,
  callId: "call-1",
  name: "hashline_read",
  agent: { session: { id: "session-1", header: { cwd: "/workspace/project" } } },
} as unknown as DshToolRunContext;

describe("dsh file-observation reporter — present and absent emission", () => {
  it("emits a present fs/observed event with the host target and stat version", async () => {
    const fs = fakeFs();
    const { ctx, emit } = hostContext(fs);
    const reporter = createDshFileObservationReporter(ctx);
    expect(reporter).toBeDefined();

    await reporter!(actor, { path: "/workspace/project/src/impl.ts", kind: "present" });

    expect(fs.resolve).toHaveBeenCalledWith("/workspace/project/src/impl.ts", {
      cwd: "/workspace/project",
    });
    const target = { targetKey: "/workspace/project/src/impl.ts", displayPath: "PRIVATE_DISPLAY_PATH" };
    expect(fs.stat).toHaveBeenCalledWith(target);
    expect(emit).toHaveBeenCalledTimes(1);
    const [event, emittedTarget, observation, emittedActor] = emit.mock.calls[0]!;
    expect(event).toBe("fs/observed");
    expect(emittedTarget).toEqual(target);
    expect(observation).toEqual({ kind: "present", version: "HOST_VERSION_TOKEN" });
    expect(Object.keys(observation).sort()).toEqual(["kind", "version"]);
    // The ORIGINAL DSH run context is the actor — same object, real session/tool/call.
    expect(emittedActor).toBe(actor);
    // The observation payload carries no content, arguments or display path.
    expect(JSON.stringify(observation)).not.toContain("PRIVATE_DISPLAY_PATH");
    expect(JSON.stringify(observation)).not.toContain("src/impl.ts");
  });

  it("emits an absent observation without stat or a fabricated version", async () => {
    const fs = fakeFs();
    const { ctx, emit } = hostContext(fs);
    const reporter = createDshFileObservationReporter(ctx);

    await reporter!(actor, { path: "/workspace/project/missing.txt", kind: "absent" });

    expect(fs.resolve).toHaveBeenCalledWith("/workspace/project/missing.txt", {
      cwd: "/workspace/project",
    });
    expect(fs.stat).not.toHaveBeenCalled();
    expect(emit).toHaveBeenCalledTimes(1);
    const [event, emittedTarget, observation, emittedActor] = emit.mock.calls[0]!;
    expect(event).toBe("fs/observed");
    expect(emittedTarget).toEqual({
      targetKey: "/workspace/project/missing.txt",
      displayPath: "PRIVATE_DISPLAY_PATH",
    });
    expect(observation).toEqual({ kind: "absent" });
    expect(emittedActor).toBe(actor);
  });

  it("omits the cwd option when the session has no usable cwd", async () => {
    const fs = fakeFs();
    const { ctx } = hostContext(fs);
    const reporter = createDshFileObservationReporter(ctx);
    const sessionless = { callId: "c", name: "hashline_edit", agent: {} } as unknown as DshToolRunContext;

    await reporter!(sessionless, { path: "/abs/file.ts", kind: "present" });
    expect(fs.resolve).toHaveBeenLastCalledWith("/abs/file.ts", undefined);

    const emptyCwd = {
      callId: "c",
      name: "hashline_edit",
      agent: { session: { id: "s", header: { cwd: "" } } },
    } as unknown as DshToolRunContext;
    await reporter!(emptyCwd, { path: "/abs/file.ts", kind: "present" });
    expect(fs.resolve).toHaveBeenLastCalledWith("/abs/file.ts", undefined);
  });
});

describe("dsh file-observation reporter — never fabricates presence", () => {
  it.each([
    ["absent target", undefined],
    ["a directory", { type: "directory", version: "dir-version" }],
    ["a special file", { type: "socket", version: "socket-version" }],
    ["a file with no version token", { type: "file" }],
  ])("does not emit present when stat answers %s", async (_label, info) => {
    const fs = fakeFs({ stat: vi.fn(async () => info) });
    const { ctx, emit } = hostContext(fs);
    const reporter = createDshFileObservationReporter(ctx);

    await reporter!(actor, { path: "/workspace/project/src/impl.ts", kind: "present" });

    expect(fs.stat).toHaveBeenCalledTimes(1);
    expect(emit).not.toHaveBeenCalled();
  });

  it("swallows resolve, stat and emit failures instead of failing the tool call", async () => {
    const resolveFails = fakeFs({ resolve: vi.fn(async () => { throw new Error("resolve exploded"); }) });
    const first = hostContext(resolveFails);
    await expect(
      createDshFileObservationReporter(first.ctx)!(actor, { path: "/x", kind: "present" }),
    ).resolves.toBeUndefined();
    expect(first.emit).not.toHaveBeenCalled();

    const statFails = fakeFs({ stat: vi.fn(async () => { throw new Error("stat exploded"); }) });
    const second = hostContext(statFails);
    await expect(
      createDshFileObservationReporter(second.ctx)!(actor, { path: "/x", kind: "present" }),
    ).resolves.toBeUndefined();
    expect(second.emit).not.toHaveBeenCalled();

    const fs = fakeFs();
    const { ctx } = hostContext(fs, vi.fn(() => { throw new Error("emit exploded"); }));
    await expect(
      createDshFileObservationReporter(ctx)!(actor, { path: "/x", kind: "absent" }),
    ).resolves.toBeUndefined();
  });
});

describe("dsh file-observation reporter — fs service discovery", () => {
  it("accepts the service through ctx.get('fs') when the property is missing or rejected", async () => {
    const fs = fakeFs();
    const emit = vi.fn();
    const named = { get: (name: string) => (name === "fs" ? fs : undefined), emit } as unknown as DshFileObservationContext;
    const reporter = createDshFileObservationReporter(named);
    expect(reporter).toBeDefined();
    await reporter!(actor, { path: "/workspace/project/a.ts", kind: "absent" });
    expect(fs.resolve).toHaveBeenCalledWith("/workspace/project/a.ts", { cwd: "/workspace/project" });
    expect(emit).toHaveBeenCalledTimes(1);

    const throwingProperty = {
      get: (name: string) => (name === "fs" ? fs : undefined),
      get fs(): never { throw new Error("sibling plugin fiber"); },
      emit,
    } as unknown as DshFileObservationContext;
    expect(createDshFileObservationReporter(throwingProperty)).toBeDefined();

    const nonConformingProperty = {
      get: (name: string) => (name === "fs" ? fs : undefined),
      fs: { resolve: "not a function", stat: () => undefined },
      emit,
    } as unknown as DshFileObservationContext;
    expect(createDshFileObservationReporter(nonConformingProperty)).toBeDefined();
  });

  it("installs no reporter when no conforming fs service is mounted, never throwing", () => {
    expect(createDshFileObservationReporter({} as DshFileObservationContext)).toBeUndefined();
    expect(createDshFileObservationReporter({ fs: {} } as unknown as DshFileObservationContext)).toBeUndefined();
    expect(createDshFileObservationReporter({ fs: { resolve: () => undefined } } as unknown as DshFileObservationContext)).toBeUndefined();
    const throwingGet = {
      get() { throw new Error("cannot get property without inject"); },
    } as unknown as DshFileObservationContext;
    expect(createDshFileObservationReporter(throwingGet)).toBeUndefined();
  });
});
