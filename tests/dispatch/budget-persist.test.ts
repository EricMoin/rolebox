import { shortHash } from "../../src/utils/state-paths.ts";
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import {
  mkdtempSync,
  rmSync,
  existsSync,
  readFileSync,
  mkdirSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { BudgetTracker } from "../../src/dispatch/budget/budget-tracker.ts";
import { DEFAULT_CONFIG } from "../../src/dispatch/config.ts";
import { DispatchManager } from "../../src/dispatch/core/manager.ts";
import { createDispatchManager } from "../../src/dispatch/factory.ts";
import { useDispatchTestHarness } from "../helpers/dispatch.ts";
import { createMockClient } from "./helpers.ts";

const harness = useDispatchTestHarness({ prefix: "budget-manager-" });

describe("BudgetTracker persistence", () => {
  let tempDir: string;
  const trackers: BudgetTracker[] = [];

  function makeTracker(dir: string = tempDir): BudgetTracker {
    const tracker = new BudgetTracker(DEFAULT_CONFIG, dir);
    trackers.push(tracker);
    return tracker;
  }

  beforeAll(() => {
    tempDir = mkdtempSync(join(tmpdir(), "budget-persist-"));
  });

  afterAll(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    // Clean up any state files between tests
    const stateDir = join(tempDir, ".rolebox", "state");
    try { rmSync(stateDir, { recursive: true, force: true }); } catch {}
  });

  afterEach(() => {
    for (const tracker of trackers.splice(0)) {
      try { tracker.dispose(); } catch {}
    }
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  function budgetPath(): string {
    return join(tempDir, ".rolebox", "state", `budget-${shortHash(tempDir)}.json`);
  }

  // ── T1: persist() writes a valid file ─────────────────────────────

  it("persist() writes a file that can be read back", () => {
    const tracker = makeTracker();
    tracker.recordUsage("s1", "p1", { input: 100, output: 50 }, 0.01);

    // Call persist() directly (bypass debounce)
    tracker.persist();

    const path = budgetPath();
    expect(existsSync(path)).toBe(true);

    const raw = readFileSync(path, "utf-8");
    const parsed = JSON.parse(raw);
    expect(parsed.version).toBe(1);
    expect(parsed.requestUsage).toBeDefined();
    expect(parsed.sessionUsage).toBeDefined();
  });

  // ── T2: restore() reads back the Maps ─────────────────────────────

  it("restore() recovers usage Maps from disk", () => {
    const tracker1 = makeTracker();
    tracker1.recordUsage("s1", "parent1", { input: 200, output: 100 }, 0.02);
    tracker1.recordUsage("s2", "parent1", { input: 50, output: 25 }, 0.005);
    tracker1.persist();

    // Create a second tracker — should restore from the same file
    const tracker2 = makeTracker();

    const reqUsage = tracker2.getRequestUsage("parent1");
    expect(reqUsage.inputTokens).toBe(250);
    expect(reqUsage.outputTokens).toBe(125);
    expect(reqUsage.cost).toBeCloseTo(0.025, 6);

    const ses1 = tracker2.getSessionUsage("s1");
    expect(ses1.inputTokens).toBe(200);
    expect(ses1.outputTokens).toBe(100);

    const ses2 = tracker2.getSessionUsage("s2");
    expect(ses2.inputTokens).toBe(50);
    expect(ses2.outputTokens).toBe(25);
  });

  // ── T3: Missing file → starts fresh ───────────────────────────────

  it("restore() starts fresh when file is missing", () => {
    const tracker = makeTracker();
    // No file written yet — should start with empty Maps
    expect(tracker.getRequestUsage("any")).toEqual({
      inputTokens: 0,
      outputTokens: 0,
      cost: 0,
    });
    expect(tracker.getSessionUsage("any")).toEqual({
      inputTokens: 0,
      outputTokens: 0,
      cost: 0,
    });
  });

  // ── T4: Corrupt file → starts fresh ───────────────────────────────

  it("restore() starts fresh when file is corrupt", () => {
    const path = budgetPath();
    mkdirSync(join(tempDir, ".rolebox", "state"), { recursive: true });
    writeFileSync(path, "not valid json {{{");

    const tracker = makeTracker();
    expect(tracker.getRequestUsage("any")).toEqual({
      inputTokens: 0,
      outputTokens: 0,
      cost: 0,
    });
  });

  // ── T5: Version mismatch → starts fresh ───────────────────────────

  it("restore() starts fresh on version mismatch", () => {
    const path = budgetPath();
    mkdirSync(join(tempDir, ".rolebox", "state"), { recursive: true });
    writeFileSync(
      path,
      JSON.stringify({ version: 2, requestUsage: [], sessionUsage: [] }),
    );

    const tracker = makeTracker();
    expect(tracker.getRequestUsage("any")).toEqual({
      inputTokens: 0,
      outputTokens: 0,
      cost: 0,
    });
  });

  // ── T6: recordUsage() triggers debounced persist ──────────────────

  it("recordUsage() triggers debounced persist after 200ms", () => {
    vi.useFakeTimers();
    const tracker = makeTracker();
    const path = budgetPath();
    expect(existsSync(path)).toBe(false);

    tracker.recordUsage("s-debounce", "p-debounce", { input: 10, output: 5 }, 0.001);
    expect(existsSync(path)).toBe(false);

    vi.advanceTimersByTime(199);
    expect(existsSync(path)).toBe(false);

    vi.advanceTimersByTime(1);
    expect(existsSync(path)).toBe(true);

    const parsed = JSON.parse(readFileSync(path, "utf-8"));
    expect(parsed.sessionUsage).toHaveLength(1);
    expect(parsed.requestUsage).toHaveLength(1);
  });

  // ── T7: Atomic write pattern leaves no .tmp file ──────────────────

  it("persist() leaves no .tmp file after write", () => {
    const tracker = makeTracker();
    tracker.recordUsage("s-tmp", "p-tmp", { input: 1, output: 1 }, 0.001);
    tracker.persist();

    const stateDir = join(tempDir, ".rolebox", "state");
    const tmpFiles = readdirSync(stateDir).filter((f) => f.endsWith(".tmp"));
    expect(tmpFiles.length).toBe(0);
  });


  // ── T8: Debounced persist failure keeps dirty + backoff retry ─────

  it("debounced persist catches write failures, keeps dirty state and retries with backoff", async () => {
    vi.useFakeTimers();
    const tracker = makeTracker();
    const originalPersist = tracker.persist.bind(tracker);
    const persistSpy = vi.spyOn(tracker, "persist")
      .mockImplementationOnce(() => { throw new Error("ENOSPC"); })
      .mockImplementationOnce(() => { throw new Error("ENOSPC"); })
      .mockImplementation(() => { originalPersist(); });
    try {
      tracker.recordUsage("s-retry", "p-retry", { input: 4, output: 2 }, 0.03);

      await vi.advanceTimersByTimeAsync(200);
      expect(persistSpy).toHaveBeenCalledTimes(1);
      expect(existsSync(budgetPath())).toBe(false);

      // First retry is scheduled 200ms after the initial failure.
      await vi.advanceTimersByTimeAsync(199);
      expect(persistSpy).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(persistSpy).toHaveBeenCalledTimes(2);
      expect(existsSync(budgetPath())).toBe(false);

      // Second retry backs off to 400ms.
      await vi.advanceTimersByTimeAsync(399);
      expect(persistSpy).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(persistSpy).toHaveBeenCalledTimes(3);
      expect(existsSync(budgetPath())).toBe(true);
      const parsed = JSON.parse(readFileSync(budgetPath(), "utf-8"));
      expect(parsed.requestUsage).toContainEqual([
        "p-retry",
        { inputTokens: 4, outputTokens: 2, cost: 0.03 },
      ]);

      // Success clears dirty state — no further writes are scheduled.
      await vi.advanceTimersByTimeAsync(5_000);
      expect(persistSpy).toHaveBeenCalledTimes(3);
    } finally {
      tracker.dispose();
    }
  });

  // ── T9: dispose flushes pending usage before reset ────────────────

  it("dispose() flushes pending debounced usage before resetting state", () => {
    vi.useFakeTimers();
    const tracker = makeTracker();
    const persistSpy = vi.spyOn(tracker, "persist");
    tracker.recordUsage("s-dispose", "p-dispose", { input: 3, output: 4 }, 0.02);

    tracker.dispose();

    expect(persistSpy).toHaveBeenCalledTimes(1);
    expect(existsSync(budgetPath())).toBe(true);
    const restored = makeTracker();
    expect(restored.getRequestUsage("p-dispose").inputTokens).toBe(3);
    restored.dispose();

    vi.advanceTimersByTime(1000);
    expect(persistSpy).toHaveBeenCalledTimes(1);
  });

  // ── T10: dispose flush failure is contained ───────────────────────

  it("dispose() does not throw when the final flush fails", () => {
    vi.useFakeTimers();
    const tracker = makeTracker();
    const persistSpy = vi.spyOn(tracker, "persist").mockImplementation(() => {
      throw new Error("EACCES");
    });
    tracker.recordUsage("s-fail", "p-fail", { input: 1, output: 1 }, 0.01);
    expect(() => tracker.dispose()).not.toThrow();
    expect(persistSpy).toHaveBeenCalledTimes(1);
  });

  // ── T11: setDirectory redirects persistence between workspaces ────

  it("setDirectory() flushes old state and restores the new workspace state", () => {
    const dirA = mkdtempSync(join(tmpdir(), "budget-dir-a-"));
    const dirB = mkdtempSync(join(tmpdir(), "budget-dir-b-"));
    try {
      const seedB = makeTracker(dirB);
      seedB.recordUsage("sB", "pB", { input: 7, output: 1 }, 0.07);
      seedB.dispose();

      const tracker = makeTracker(dirA);
      tracker.recordUsage("sA", "pA", { input: 5, output: 3 }, 0.05);
      tracker.setDirectory(dirB);

      const pathA = join(dirA, ".rolebox", "state", `budget-${shortHash(dirA)}.json`);
      expect(existsSync(pathA)).toBe(true);
      const parsedA = JSON.parse(readFileSync(pathA, "utf-8"));
      expect(parsedA.requestUsage).toContainEqual([
        "pA",
        { inputTokens: 5, outputTokens: 3, cost: 0.05 },
      ]);

      expect(tracker.getRequestUsage("pA").inputTokens).toBe(0);
      expect(tracker.getRequestUsage("pB").inputTokens).toBe(7);
      tracker.dispose();
    } finally {
      rmSync(dirA, { recursive: true, force: true });
      rmSync(dirB, { recursive: true, force: true });
    }
  });

  // ── T12: workspace directory ≠ process.cwd() ─────────────────────

  it("DispatchManager.setStoreDirectory persists budget state in the workspace, not cwd", async () => {
    const base = harness.tempStoreDir("budget-manager-cwd-");
    const workspace = join(base, "workspace");
    mkdirSync(workspace, { recursive: true });
    const cwdSpy = vi.spyOn(process, "cwd").mockReturnValue(base);
    const manager = harness.trackManager(new DispatchManager(createMockClient(), DEFAULT_CONFIG));
    try {
      manager.setStoreDirectory(workspace);
      manager.getBudgetTracker().recordUsage("s-ws", "p-ws", { input: 12, output: 8 }, 0.05);
      await manager.dispose();

      const workspacePath = join(workspace, ".rolebox", "state", `budget-${shortHash(workspace)}.json`);
      expect(existsSync(workspacePath)).toBe(true);
      const parsed = JSON.parse(readFileSync(workspacePath, "utf-8"));
      expect(parsed.requestUsage).toContainEqual([
        "p-ws",
        { inputTokens: 12, outputTokens: 8, cost: 0.05 },
      ]);
      const cwdPath = join(base, ".rolebox", "state", `budget-${shortHash(base)}.json`);
      expect(existsSync(cwdPath)).toBe(false);
    } finally {
      cwdSpy.mockRestore();
    }
  });

  it("createDispatchManager persists budget state under storeDirectory when it differs from cwd", async () => {
    const base = harness.tempStoreDir("budget-factory-cwd-");
    const workspace = join(base, "workspace");
    mkdirSync(workspace, { recursive: true });
    const cwdSpy = vi.spyOn(process, "cwd").mockReturnValue(base);
    try {
      const result = await createDispatchManager({
        sessionClient: createMockClient(),
        resolvedRoles: [],
        storeDirectory: workspace,
      });
      const manager = harness.trackManager(result.manager);
      manager.getBudgetTracker().recordUsage("s-factory", "p-factory", { input: 9, output: 4 }, 0.04);
      await manager.dispose();

      const workspacePath = join(workspace, ".rolebox", "state", `budget-${shortHash(workspace)}.json`);
      expect(existsSync(workspacePath)).toBe(true);
      const parsed = JSON.parse(readFileSync(workspacePath, "utf-8"));
      expect(parsed.requestUsage).toContainEqual([
        "p-factory",
        { inputTokens: 9, outputTokens: 4, cost: 0.04 },
      ]);
      const cwdPath = join(base, ".rolebox", "state", `budget-${shortHash(base)}.json`);
      expect(existsSync(cwdPath)).toBe(false);
    } finally {
      cwdSpy.mockRestore();
    }
  });
});
