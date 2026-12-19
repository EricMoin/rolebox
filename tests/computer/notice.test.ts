import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CUA_NOTICE_ACTIVE_TOOLS,
  clearComputerNoticeCache,
  COMPUTER_NOTICE_CONFIG_KEY,
  COMPUTER_NOTICE_ENV_KEY,
  ComputerNoticeManager,
  computerNoticeApplies,
  computerNoticeManager,
  resolveComputerNotice,
  withComputerNotice,
  type ComputerNoticeManagerOptions,
  type ComputerNoticeMode,
  type ComputerNoticeResolution,
  type CuaActivityTracker,
} from "../../src/computer/notice.ts";
import {
  CUA_NOTICE_END_BODY,
  CUA_NOTICE_START_BODY,
  CUA_NOTICE_TOAST_TITLE,
  type CuaNoticeDriver,
  type CuaNoticeHandle,
} from "../../src/computer/indicator.ts";
import { createComputerTools } from "../../src/computer/tools.ts";
import { darwinComputerUse } from "../../src/computer/drivers/darwin/index.ts";
import { setPlatformForTest } from "../../src/platform/system/index.ts";
import type { ComputerPlan } from "../../src/platform/system/types.ts";
import type { CanonicalToolContext, ToolResult } from "../../src/platform/types.ts";

const directories: string[] = [];

function makeWorktree(): string {
  const directory = mkdtempSync(join(tmpdir(), "rolebox-notice-test-"));
  directories.push(directory);
  return directory;
}

function makeContext(worktree: string): CanonicalToolContext {
  return {
    sessionID: "session-notice",
    messageID: "message-notice",
    agent: "agent-notice",
    directory: worktree,
    worktree,
    abort: new AbortController().signal,
    metadata() {},
    async ask() {},
  };
}

function fixturePlan(output: string): ComputerPlan {
  return {
    argv: [process.execPath, "-e", `process.stdout.write(${JSON.stringify(output)})`],
    requires: [process.execPath],
    windowsVerbatimArguments: false,
    driver: "fixture",
  };
}

function structured(result: ToolResult): Exclude<ToolResult, string> {
  if (typeof result === "string") throw new Error(`expected structured result, got ${result}`);
  return result;
}

function fakeDriver() {
  const toasts: Array<{ title: string; body: string }> = [];
  const handles: Array<{ stops: number; stop(): void }> = [];
  let showCount = 0;
  const driver: CuaNoticeDriver = {
    toast(title, body) {
      toasts.push({ title, body });
    },
    showIndicator() {
      showCount += 1;
      const handle = { stops: 0, stop() { handle.stops += 1; } };
      handles.push(handle);
      return handle;
    },
  };
  return { driver, toasts, handles, showCount: () => showCount };
}

function modeResolver(mode: ComputerNoticeMode): (worktree: string | undefined) => ComputerNoticeResolution {
  return () => ({ ok: true, mode, source: "override" });
}

function createManager(
  driver: CuaNoticeDriver,
  mode: ComputerNoticeMode = "both",
  extra: Partial<ComputerNoticeManagerOptions> = {},
): ComputerNoticeManager {
  return new ComputerNoticeManager({
    driver,
    idleGraceMs: 5000,
    resolveNotice: modeResolver(mode),
    logger: { warn: vi.fn() },
    ...extra,
  });
}

function trackerSpy() {
  const finishes: number[] = [];
  const beginActivity = vi.fn((_worktree?: string) => {
    let done = false;
    return vi.fn(() => {
      if (done) return;
      done = true;
      finishes.push(1);
    });
  });
  const tracker: CuaActivityTracker = { beginActivity };
  return { tracker, beginActivity, finishes };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  setPlatformForTest(undefined);
  clearComputerNoticeCache();
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe("computerNotice configuration resolution", () => {
  it("resolves override > env > project > global > default and accepts all values", () => {
    const worktree = makeWorktree();
    const globalPath = join(worktree, "global.yaml");
    const projectDir = join(worktree, ".rolebox");
    const projectPath = join(projectDir, "config.json");
    const missingProject = join(worktree, "missing.json");
    const missingGlobal = join(worktree, "missing.yaml");
    mkdirSync(projectDir, { recursive: true });
    writeFileSync(globalPath, "computerNotice: toast\n");
    writeFileSync(projectPath, JSON.stringify({ [COMPUTER_NOTICE_CONFIG_KEY]: "indicator" }));

    expect(resolveComputerNotice({
      projectConfigPath: missingProject, globalConfigPath: globalPath, env: {},
    })).toEqual({ ok: true, mode: "toast", source: "global" });
    expect(resolveComputerNotice({
      projectConfigPath: projectPath, globalConfigPath: globalPath, env: {},
    })).toEqual({ ok: true, mode: "indicator", source: "project" });
    expect(resolveComputerNotice({
      projectConfigPath: projectPath,
      globalConfigPath: globalPath,
      env: { [COMPUTER_NOTICE_ENV_KEY]: "  OFF " },
    })).toEqual({ ok: true, mode: "off", source: "env" });
    expect(resolveComputerNotice({
      override: "both",
      projectConfigPath: projectPath,
      globalConfigPath: globalPath,
      env: { [COMPUTER_NOTICE_ENV_KEY]: "toast" },
    })).toEqual({ ok: true, mode: "both", source: "override" });
    expect(resolveComputerNotice({
      projectConfigPath: missingProject, globalConfigPath: missingGlobal, env: {},
    })).toEqual({ ok: true, mode: "both", source: "default" });

    for (const mode of ["both", "toast", "indicator", "off"] as const) {
      writeFileSync(projectPath, JSON.stringify({ [COMPUTER_NOTICE_CONFIG_KEY]: mode }));
      expect(resolveComputerNotice({
        projectConfigPath: projectPath, globalConfigPath: missingGlobal, env: {},
      })).toEqual({ ok: true, mode, source: "project" });
    }
  });

  it("returns explicit errors for invalid values and malformed or non-object files", () => {
    const worktree = makeWorktree();
    const globalPath = join(worktree, "global.yaml");
    const projectDir = join(worktree, ".rolebox");
    const projectPath = join(projectDir, "config.json");
    mkdirSync(projectDir, { recursive: true });
    writeFileSync(globalPath, "computerNotice: toast\n");

    const badEnv = resolveComputerNotice({
      env: { [COMPUTER_NOTICE_ENV_KEY]: "loud" },
      projectConfigPath: join(worktree, "missing.json"),
      globalConfigPath: globalPath,
    });
    expect(badEnv.ok).toBe(false);
    if (!badEnv.ok) {
      expect(badEnv.error).toContain(COMPUTER_NOTICE_ENV_KEY);
      expect(badEnv.error).toContain("both");
    }

    writeFileSync(projectPath, JSON.stringify({ [COMPUTER_NOTICE_CONFIG_KEY]: "bogus" }));
    const badProject = resolveComputerNotice({
      projectConfigPath: projectPath, globalConfigPath: globalPath, env: {},
    });
    expect(badProject.ok).toBe(false);
    if (!badProject.ok) {
      expect(badProject.error).toContain("invalid computerNotice value");
      expect(badProject.error).toContain(projectPath);
    }
    clearComputerNoticeCache();

    writeFileSync(projectPath, "{ not valid json");
    const malformed = resolveComputerNotice({
      projectConfigPath: projectPath, globalConfigPath: globalPath, env: {},
    });
    expect(malformed.ok).toBe(false);
    if (!malformed.ok) {
      expect(malformed.error).toContain("could not parse");
      expect(malformed.error).toContain("while checking computerNotice");
    }
    clearComputerNoticeCache();

    writeFileSync(projectPath, JSON.stringify(["toast"]));
    const nonObject = resolveComputerNotice({
      projectConfigPath: projectPath, globalConfigPath: globalPath, env: {},
    });
    expect(nonObject.ok).toBe(false);
    if (!nonObject.ok) expect(nonObject.error).toContain("not a valid config object");
    clearComputerNoticeCache();

    writeFileSync(projectPath, JSON.stringify({}));
    writeFileSync(globalPath, "computerNotice: [unterminated\n");
    const malformedGlobal = resolveComputerNotice({
      projectConfigPath: projectPath, globalConfigPath: globalPath, env: {},
    });
    expect(malformedGlobal.ok).toBe(false);
    if (!malformedGlobal.ok) {
      expect(malformedGlobal.error).toContain(`could not parse ${globalPath}`);
    }
  });

  it("reports unreadable config paths and invalidates cached parses on file change", () => {
    const worktree = makeWorktree();
    const missingGlobal = join(worktree, "missing.yaml");
    const projectDir = join(worktree, ".rolebox");
    const projectPath = join(projectDir, "config.json");
    mkdirSync(projectDir, { recursive: true });
    writeFileSync(projectPath, JSON.stringify({ [COMPUTER_NOTICE_CONFIG_KEY]: "toast" }));

    const sources = { workspaceDir: worktree, globalConfigPath: missingGlobal, env: {} };
    expect(resolveComputerNotice(sources)).toEqual({ ok: true, mode: "toast", source: "project" });
    expect(resolveComputerNotice(sources)).toEqual({ ok: true, mode: "toast", source: "project" });

    writeFileSync(projectPath, JSON.stringify({ [COMPUTER_NOTICE_CONFIG_KEY]: "indicator" }));
    expect(resolveComputerNotice(sources)).toEqual({ ok: true, mode: "indicator", source: "project" });

    writeFileSync(projectPath, JSON.stringify({ [COMPUTER_NOTICE_CONFIG_KEY]: "off" }));
    clearComputerNoticeCache();
    expect(resolveComputerNotice(sources)).toEqual({ ok: true, mode: "off", source: "project" });

    const projectAsDir = join(worktree, "project-config-dir");
    mkdirSync(projectAsDir);
    const unreadable = resolveComputerNotice({
      workspaceDir: worktree,
      projectConfigPath: projectAsDir,
      globalConfigPath: missingGlobal,
      env: {},
    });
    expect(unreadable.ok).toBe(false);
    if (!unreadable.ok) {
      expect(unreadable.error).toContain(`could not parse ${projectAsDir}`);
      expect(unreadable.error).toContain("while checking computerNotice");
    }
  });
});

describe("ComputerNoticeManager lifecycle", () => {
  it("shows one start notice, keeps it across concurrent and nested activity, and ends after the grace period", () => {
    const fake = fakeDriver();
    const manager = createManager(fake.driver);

    const finishA = manager.beginActivity("/worktree");
    expect(fake.toasts).toEqual([{ title: CUA_NOTICE_TOAST_TITLE, body: CUA_NOTICE_START_BODY }]);
    expect(fake.showCount()).toBe(1);
    expect(fake.handles[0]!.stops).toBe(0);

    const finishB = manager.beginActivity("/worktree");
    expect(fake.toasts).toHaveLength(1);
    expect(fake.showCount()).toBe(1);
    finishB();
    finishB();
    vi.advanceTimersByTime(10_000);
    expect(fake.handles[0]!.stops).toBe(0);
    expect(fake.toasts).toHaveLength(1);

    finishA();
    finishA();
    vi.advanceTimersByTime(4999);
    expect(fake.handles[0]!.stops).toBe(0);
    expect(fake.toasts).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(fake.handles[0]!.stops).toBe(1);
    expect(fake.toasts).toEqual([
      { title: CUA_NOTICE_TOAST_TITLE, body: CUA_NOTICE_START_BODY },
      { title: CUA_NOTICE_TOAST_TITLE, body: CUA_NOTICE_END_BODY },
    ]);

    const finishC = manager.beginActivity("/worktree");
    expect(fake.showCount()).toBe(2);
    expect(fake.toasts).toHaveLength(3);
    finishC();
    vi.advanceTimersByTime(5000);
    expect(fake.handles[1]!.stops).toBe(1);
    expect(fake.toasts).toHaveLength(4);
  });

  it("cancels the idle grace timer and keeps the indicator without re-announcing when new activity arrives", () => {
    const fake = fakeDriver();
    const manager = createManager(fake.driver);
    const finishA = manager.beginActivity("/worktree");
    finishA();
    vi.advanceTimersByTime(4000);
    const finishB = manager.beginActivity("/worktree");
    expect(fake.showCount()).toBe(1);
    expect(fake.toasts).toHaveLength(1);
    vi.advanceTimersByTime(10_000);
    expect(fake.handles[0]!.stops).toBe(0);
    expect(fake.toasts).toHaveLength(1);
    finishB();
    vi.advanceTimersByTime(5000);
    expect(fake.handles[0]!.stops).toBe(1);
    expect(fake.toasts).toHaveLength(2);
  });

  it.each([
    ["both", true, true],
    ["toast", true, false],
    ["indicator", false, true],
    ["off", false, false],
  ] as const)("honors computerNotice mode %s", (mode, expectToast, expectIndicator) => {
    const fake = fakeDriver();
    const manager = createManager(fake.driver, mode);
    const finish = manager.beginActivity("/worktree");
    expect(fake.toasts).toHaveLength(expectToast ? 1 : 0);
    expect(fake.showCount()).toBe(expectIndicator ? 1 : 0);
    finish();
    vi.advanceTimersByTime(5000);
    if (expectToast) {
      expect(fake.toasts).toEqual([
        { title: CUA_NOTICE_TOAST_TITLE, body: CUA_NOTICE_START_BODY },
        { title: CUA_NOTICE_TOAST_TITLE, body: CUA_NOTICE_END_BODY },
      ]);
    } else {
      expect(fake.toasts).toEqual([]);
    }
    if (expectIndicator) expect(fake.handles[0]!.stops).toBe(1);
    else expect(fake.handles).toHaveLength(0);
  });

  it("logs invalid or throwing configuration and skips notices without throwing", () => {
    const fake = fakeDriver();
    const warn = vi.fn();
    const invalid = new ComputerNoticeManager({
      driver: fake.driver,
      logger: { warn },
      resolveNotice: () => ({ ok: false, error: "bad configuration" }),
    });
    const finish = invalid.beginActivity("/worktree");
    expect(() => finish()).not.toThrow();
    vi.advanceTimersByTime(5000);
    expect(warn).toHaveBeenCalledWith(
      "computer-use notices are disabled for this activity because the configuration is invalid",
      "bad configuration",
    );
    expect(fake.toasts).toEqual([]);
    expect(fake.showCount()).toBe(0);

    const warnThrow = vi.fn();
    const throwing = new ComputerNoticeManager({
      driver: fake.driver,
      logger: { warn: warnThrow },
      resolveNotice: () => { throw new Error("resolver boom"); },
    });
    const finishThrowing = throwing.beginActivity("/worktree");
    expect(() => finishThrowing()).not.toThrow();
    vi.advanceTimersByTime(5000);
    expect(warnThrow).toHaveBeenCalledWith(
      "computer-use notices are disabled for this activity because the configuration is invalid",
      "resolver boom",
    );
    expect(fake.toasts).toEqual([]);
  });

  it("catches and logs synchronous and asynchronous toast, indicator and stop failures", async () => {
    const warn = vi.fn();
    const handle = { stop: vi.fn(() => { throw new Error("stop boom"); }) };
    const driver: CuaNoticeDriver = {
      toast: vi.fn(async () => { throw new Error("toast boom"); }),
      showIndicator: vi.fn(async () => handle),
    };
    const manager = new ComputerNoticeManager({
      driver,
      idleGraceMs: 0,
      resolveNotice: modeResolver("both"),
      logger: { warn },
    });
    const finish = manager.beginActivity("/worktree");
    expect(() => finish()).not.toThrow();
    await vi.runAllTimersAsync();
    await Promise.resolve();
    expect(handle.stop).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalled();

    const syncWarn = vi.fn();
    const syncDriver: CuaNoticeDriver = {
      toast() { throw new Error("sync toast"); },
      showIndicator() { throw new Error("sync indicator"); },
    };
    const syncManager = new ComputerNoticeManager({
      driver: syncDriver,
      idleGraceMs: 0,
      resolveNotice: modeResolver("both"),
      logger: { warn: syncWarn },
    });
    const syncFinish = syncManager.beginActivity("/worktree");
    expect(() => syncFinish()).not.toThrow();
    await vi.runAllTimersAsync();
    expect(syncWarn).toHaveBeenCalledTimes(3);

    const rejectWarn = vi.fn();
    const rejectDriver: CuaNoticeDriver = {
      toast: vi.fn(),
      showIndicator: vi.fn(async () => { throw new Error("indicator rejected"); }),
    };
    const rejectManager = new ComputerNoticeManager({
      driver: rejectDriver,
      idleGraceMs: 0,
      resolveNotice: modeResolver("indicator"),
      logger: { warn: rejectWarn },
    });
    const rejectFinish = rejectManager.beginActivity("/worktree");
    await Promise.resolve();
    await Promise.resolve();
    rejectFinish();
    await vi.runAllTimersAsync();
    expect(rejectWarn).toHaveBeenCalledWith("computer-use indicator could not start", expect.any(Error));
  });

  it("stops a late-resolving indicator handle after idle end and keeps it separate from a new cycle", async () => {
    const warn = vi.fn();
    let resolveFirst!: (handle: CuaNoticeHandle) => void;
    let calls = 0;
    const firstHandle = { stop: vi.fn() };
    const secondHandle = { stop: vi.fn() };
    const driver: CuaNoticeDriver = {
      toast: vi.fn(),
      showIndicator: vi.fn(() => {
        calls += 1;
        if (calls === 1) return new Promise<CuaNoticeHandle>(resolve => { resolveFirst = resolve; });
        return secondHandle;
      }),
    };
    const manager = new ComputerNoticeManager({
      driver,
      idleGraceMs: 5000,
      resolveNotice: modeResolver("indicator"),
      logger: { warn },
    });

    const finishFirst = manager.beginActivity("/worktree");
    finishFirst();
    vi.advanceTimersByTime(5000);
    expect(firstHandle.stop).not.toHaveBeenCalled();
    resolveFirst(firstHandle);
    await Promise.resolve();
    await Promise.resolve();
    expect(firstHandle.stop).toHaveBeenCalledTimes(1);

    const finishSecond = manager.beginActivity("/worktree");
    expect(calls).toBe(2);
    finishSecond();
    vi.advanceTimersByTime(5000);
    expect(secondHandle.stop).toHaveBeenCalledTimes(1);
  });

  it("stops a late handle when a new cycle starts before the previous indicator promise resolves", async () => {
    let resolveFirst!: (handle: CuaNoticeHandle) => void;
    let calls = 0;
    const firstHandle = { stop: vi.fn() };
    const secondHandle = { stop: vi.fn() };
    const driver: CuaNoticeDriver = {
      toast: vi.fn(),
      showIndicator: vi.fn(() => {
        calls += 1;
        if (calls === 1) return new Promise<CuaNoticeHandle>(resolve => { resolveFirst = resolve; });
        return secondHandle;
      }),
    };
    const manager = createManager(driver, "indicator");
    const finishFirst = manager.beginActivity("/worktree");
    finishFirst();
    vi.advanceTimersByTime(5000);
    const finishSecond = manager.beginActivity("/worktree");
    expect(calls).toBe(2);
    expect(secondHandle.stop).not.toHaveBeenCalled();
    resolveFirst(firstHandle);
    await Promise.resolve();
    await Promise.resolve();
    expect(firstHandle.stop).toHaveBeenCalledTimes(1);
    expect(secondHandle.stop).not.toHaveBeenCalled();
    finishSecond();
    vi.advanceTimersByTime(5000);
    expect(secondHandle.stop).toHaveBeenCalledTimes(1);
  });

  it("dispose stops the indicator, clears timers and ignores later activity", async () => {
    const fake = fakeDriver();
    const manager = createManager(fake.driver);
    const finish = manager.beginActivity("/worktree");
    manager.dispose();
    manager.dispose();
    expect(fake.handles[0]!.stops).toBe(1);
    finish();
    vi.advanceTimersByTime(10_000);
    expect(fake.toasts).toHaveLength(1);
    const late = manager.beginActivity("/worktree");
    late();
    vi.advanceTimersByTime(10_000);
    expect(fake.toasts).toHaveLength(1);
    expect(fake.showCount()).toBe(1);

    const fakeTwo = fakeDriver();
    const managerTwo = createManager(fakeTwo.driver);
    const finishTwo = managerTwo.beginActivity("/worktree");
    finishTwo();
    managerTwo.dispose();
    expect(fakeTwo.handles[0]!.stops).toBe(1);
    vi.advanceTimersByTime(5000);
    expect(fakeTwo.toasts).toHaveLength(1);

    let resolvePending!: (handle: CuaNoticeHandle) => void;
    const pendingHandle = { stop: vi.fn() };
    const pendingManager = createManager({
      toast: vi.fn(),
      showIndicator: () => new Promise<CuaNoticeHandle>(resolve => { resolvePending = resolve; }),
    }, "indicator");
    pendingManager.beginActivity("/worktree");
    pendingManager.dispose();
    resolvePending(pendingHandle);
    await Promise.resolve();
    await Promise.resolve();
    expect(pendingHandle.stop).toHaveBeenCalledTimes(1);
  });

  it("exports a default process-wide manager instance", () => {
    expect(computerNoticeManager).toBeInstanceOf(ComputerNoticeManager);
  });
});

describe("computer tool notice wrapper integration", () => {
  it("triggers begin and finish for every active tool and preserves results", async () => {
    setPlatformForTest("darwin");
    const context = makeContext(makeWorktree());
    const cases: Array<[string, Record<string, unknown>]> = [
      ["computer_screenshot", { path: "" }],
      ["computer_windows", { timeout_ms: 0 }],
      ["computer_click", { x: 1, y: 2, timeout_ms: 0 }],
      ["computer_move", { x: 1, y: 2, timeout_ms: 0 }],
      ["computer_type", { text: "x", timeout_ms: 0 }],
      ["computer_key", { keys: ["Return"], timeout_ms: 0 }],
      ["computer_scroll", { direction: "down", timeout_ms: 0 }],
      ["computer_drag", { from_x: 0, from_y: 0, to_x: 1, to_y: 1, timeout_ms: 0 }],
      ["computer_focus", { window_id: 1, timeout_ms: 0 }],
      ["computer_record", { action: "start", fps: 99 }],
    ];
    expect(cases.map(([name]) => name).sort()).toEqual([...CUA_NOTICE_ACTIVE_TOOLS].sort());

    for (const [name, args] of cases) {
      const tracker = trackerSpy();
      const tools = createComputerTools({ notice: tracker.tracker });
      const result = structured(await tools[name]!.execute(args, context));
      expect(tracker.beginActivity).toHaveBeenCalledTimes(1);
      expect(tracker.beginActivity).toHaveBeenCalledWith(context.worktree);
      expect(tracker.finishes).toHaveLength(1);
      expect(result.metadata?.error).toBe(true);
    }
  });

  it("keeps active tool output and metadata unchanged", async () => {
    setPlatformForTest("darwin");
    vi.spyOn(darwinComputerUse, "inputPlan").mockReturnValue(fixturePlan("42\tfixture"));
    const context = makeContext(makeWorktree());
    const tracker = trackerSpy();
    const tracked = await createComputerTools({ notice: tracker.tracker })
      .computer_windows!.execute({}, context);
    const plain = await createComputerTools({ notice: { beginActivity: () => () => {} } })
      .computer_windows!.execute({}, context);

    expect(structured(tracked)).toEqual({
      title: "windows",
      output: "42\tfixture",
      metadata: { platform: "darwin", driver: "fixture", action: "windows", count: 1 },
    });
    expect(tracked).toEqual(plain);
    expect(tracker.beginActivity).toHaveBeenCalledTimes(1);
    expect(tracker.finishes).toHaveLength(1);
  });

  it("skips dry_run calls, diagnostic tools and computer_record status", async () => {
    setPlatformForTest("darwin");
    const context = makeContext(makeWorktree());
    const tracker = trackerSpy();
    const tools = createComputerTools({ notice: tracker.tracker });

    const click = structured(await tools.computer_click!.execute({ x: 1, y: 2, dry_run: true }, context));
    expect(click.metadata).toMatchObject({ dry_run: true });
    const screenshot = structured(await tools.computer_screenshot!.execute({ dry_run: true }, context));
    expect(screenshot.metadata).toMatchObject({ dry_run: true });
    for (const name of CUA_NOTICE_ACTIVE_TOOLS) {
      expect(computerNoticeApplies(name, { dry_run: true })).toBe(false);
    }
    expect(computerNoticeApplies("computer_record", { action: "status" })).toBe(false);
    expect(computerNoticeApplies("computer_record", { action: "start" })).toBe(true);
    expect(computerNoticeApplies("computer_status", {})).toBe(false);
    expect(computerNoticeApplies("computer_permissions", {})).toBe(false);
    expect(computerNoticeApplies("computer_displays", {})).toBe(false);
    expect(computerNoticeApplies("computer_virtual", { action: "start" })).toBe(false);

    for (const [name, args] of [
      ["computer_status", { timeout_ms: 0 }],
      ["computer_permissions", { timeout_ms: 0 }],
      ["computer_displays", { timeout_ms: 0 }],
      ["computer_virtual", { action: "list", timeout_ms: 0 }],
    ] as Array<[string, Record<string, unknown>]>) {
      const result = structured(await tools[name]!.execute(args, context));
      expect(result.metadata?.error).toBe(true);
    }
    structured(await tools.computer_record!.execute({ action: "status" }, context));
    await tools.computer_virtual!.execute({ action: "list" }, context);
    expect(tracker.beginActivity).not.toHaveBeenCalled();
    expect(tracker.finishes).toHaveLength(0);
  });

  it("finishes activity when a wrapped tool throws and does not swallow tool failures", async () => {
    const finishes: number[] = [];
    const tracker: CuaActivityTracker = {
      beginActivity: vi.fn(() => () => { finishes.push(1); }),
    };
    const tools = withComputerNotice(tracker, {
      computer_click: {
        description: "fixture",
        args: {},
        async execute() { throw new Error("tool boom"); },
      },
      computer_status: {
        description: "fixture",
        args: {},
        async execute() { return "status ok"; },
      },
    });
    const context = makeContext(makeWorktree());
    await expect(tools.computer_click!.execute({}, context)).rejects.toThrow("tool boom");
    expect(finishes).toHaveLength(1);
    expect(tracker.beginActivity).toHaveBeenCalledWith(context.worktree);
    await expect(tools.computer_status!.execute({}, context)).resolves.toBe("status ok");
    expect(tracker.beginActivity).toHaveBeenCalledTimes(1);
  });

  it("never fails tool execution when notice tracking itself throws", async () => {
    const context = makeContext(makeWorktree());
    const beginThrows: CuaActivityTracker = {
      beginActivity() { throw new Error("begin boom"); },
    };
    const tools = withComputerNotice(beginThrows, {
      computer_click: {
        description: "fixture",
        args: {},
        async execute() { return "result"; },
      },
    });
    await expect(tools.computer_click!.execute({}, context)).resolves.toBe("result");

    const finishThrows: CuaActivityTracker = {
      beginActivity: () => () => { throw new Error("finish boom"); },
    };
    const toolsTwo = withComputerNotice(finishThrows, {
      computer_click: {
        description: "fixture",
        args: {},
        async execute() { return "result two"; },
      },
    });
    await expect(toolsTwo.computer_click!.execute({}, context)).resolves.toBe("result two");
  });
});
