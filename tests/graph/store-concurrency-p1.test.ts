/**
 * Phase-1 graph store concurrency regressions:
 * - ST-P1-1: write-first / BEGIN IMMEDIATE write paths wait out another
 *   process's write lock and classify concurrent duplicates instead of failing
 *   lock promotion or primary-key conflicts.
 * - ST-P1-2: two processes opening a brand-new store root at the same time both
 *   succeed with one identity; an orphan identity marker still fails closed.
 */
import { spawnProcess, readableToText } from "../../scripts/node-process.ts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, watch, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { GraphStore } from "../../src/graph/store/graph-store.ts";
import {
  GRAPH_STORE_IDENTITY_FILE,
  initializeStoreIdentity,
  readStoreIdentity,
} from "../../src/graph/store/identity.ts";
import { loadGraphStoreSync } from "../../src/graph/store/load.ts";
import {
  GRAPH_STORE_FILE,
  GRAPH_STORE_TABLES,
  graphStoreFilePath,
} from "../../src/graph/store/schema.ts";

vi.setConfig({ testTimeout: 120_000 });

const WORKER = fileURLToPath(
  new URL("./helpers/store-p1-xproc-worker.ts", import.meta.url),
);
const CHILD_DEADLINE_MS = 30_000;
const BARRIER_DEADLINE_MS = 15_000;
const NOW = 1_700_000_000_000;
const HOLD_MS = 400;

const roots: string[] = [];
const children: { kill: () => void }[] = [];

afterEach(() => {
  for (const child of children.splice(0)) child.kill();
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  roots.push(dir);
  return dir;
}

function initializedStoreDir(prefix: string): string {
  const base = tempDir(prefix);
  const root = join(base, "store");
  GraphStore.openFile(root).close();
  return root;
}

interface Child {
  readonly id: string;
  readonly pid: number;
  readonly done: Promise<Record<string, unknown>>;
  readonly kill: () => void;
}

function spawnWorker(id: string, args: readonly string[]): Child {
  const proc = spawnProcess([process.execPath, WORKER, ...args], {
    env: { ...process.env },
    stdout: "pipe",
    stderr: "pipe",
  });
  const stdout = readableToText(proc.stdout);
  const stderr = readableToText(proc.stderr);
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    proc.kill("SIGKILL");
  }, CHILD_DEADLINE_MS);
  const done = (async (): Promise<Record<string, unknown>> => {
    const code = await proc.exited;
    clearTimeout(timer);
    const [out, err] = await Promise.all([stdout, stderr]);
    if (timedOut) {
      throw new Error(
        `worker ${id} (pid ${proc.pid}) timed out after ${CHILD_DEADLINE_MS}ms — stdout: ${out.trim()} stderr: ${err.trim()}`,
      );
    }
    const line = out
      .split("\n")
      .map((entry) => entry.trim())
      .filter((entry) => entry.startsWith("{"))
      .pop();
    if (line === undefined) {
      throw new Error(
        `worker ${id} (pid ${proc.pid}) exited ${code} without JSON — stdout: ${out.trim()} stderr: ${err.trim()}`,
      );
    }
    return JSON.parse(line) as Record<string, unknown>;
  })();
  void done.catch(() => undefined);
  const child: Child = {
    id,
    pid: proc.pid,
    done,
    kill: () => {
      try {
        proc.kill("SIGKILL");
      } catch {
        // already exited
      }
    },
  };
  children.push(child);
  return child;
}

/**
 * Wait for cross-process handshake markers using filesystem notifications
 * instead of a short polling loop. Listeners on each marker directory are
 * notified as soon as a marker is created/renamed; the deadline timer exists
 * only to fail a broken barrier. Participant workers are also observed so a
 * child that exits before reaching the barrier fails the wait immediately.
 */
async function waitForMarkers(
  entries: readonly string[],
  participants: readonly Child[] = [],
): Promise<void> {
  const missing = (): string[] => entries.filter((path) => !existsSync(path));
  if (missing().length === 0) return;

  await new Promise<void>((resolve, reject) => {
    const watchers: ReturnType<typeof watch>[] = [];
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const finish = (error?: Error): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      for (const watcher of watchers.splice(0)) {
        try {
          watcher.close();
        } catch {
          // already closed
        }
      }
      if (error === undefined) resolve();
      else reject(error);
    };

    const check = (): void => {
      if (settled) return;
      if (missing().length === 0) finish();
    };

    timer = setTimeout(() => {
      finish(
        new Error(
          `barrier timed out after ${BARRIER_DEADLINE_MS}ms; missing: ${missing().join(", ")}`,
        ),
      );
    }, BARRIER_DEADLINE_MS);

    for (const dir of new Set(entries.map((path) => dirname(path)))) {
      try {
        const watcher = watch(dir, { persistent: false }, () => check());
        watcher.on("error", (error) => {
          finish(
            new Error(
              `barrier watcher failed for ${dir}: ${error instanceof Error ? error.message : String(error)}`,
            ),
          );
        });
        watchers.push(watcher);
      } catch (error) {
        finish(
          new Error(
            `barrier could not watch ${dir}: ${error instanceof Error ? error.message : String(error)}`,
          ),
        );
        return;
      }
    }

    for (const worker of participants) {
      void worker.done.then(
        () => {
          const absent = missing();
          if (absent.length > 0) {
            finish(
              new Error(
                `worker ${worker.id} exited before the barrier; missing: ${absent.join(", ")}`,
              ),
            );
          } else {
            check();
          }
        },
        (error: unknown) => {
          finish(
            new Error(
              `worker ${worker.id} failed before the barrier: ${error instanceof Error ? error.message : String(error)}`,
            ),
          );
        },
      );
    }

    // A marker may have appeared while the watchers were being registered.
    check();
  });
}

// ── ST-P1-2: concurrent first open ─────────────────────────────────────────

describe("GraphStore — concurrent first open (ST-P1-2)", () => {
  it("lets two racing async openers initialize the same brand-new root", async () => {
    const base = tempDir("graph-open-async-");
    const root = join(base, "store");
    const opened = await Promise.all([
      GraphStore.openFileAsync(root),
      GraphStore.openFileAsync(root),
    ]);
    const [first, second] = opened;
    try {
      const storeId = readStoreIdentity(first.path);
      expect(readStoreIdentity(second.path)).toBe(storeId);
      const meta = first.get(`SELECT store_id FROM ${GRAPH_STORE_TABLES.meta} WHERE id = 1`);
      expect(meta?.["store_id"]).toBe(storeId);
      expect(
        second.get(`SELECT store_id FROM ${GRAPH_STORE_TABLES.meta} WHERE id = 1`),
      ).toEqual(meta);
      expect(readdirSync(root).sort()).toEqual(
        [GRAPH_STORE_FILE, GRAPH_STORE_IDENTITY_FILE].sort(),
      );
    } finally {
      first.close();
      second.close();
    }
    const loaded = loadGraphStoreSync(root);
    expect(loaded.kind).toBe("valid");
    if (loaded.kind === "valid") loaded.value.close();
  });

  it("lets every concurrent process open a brand-new store with one identity", async () => {
    const base = tempDir("graph-open-xproc-");
    const root = join(base, "store");
    const markerDir = join(base, "markers");
    mkdirSync(markerDir, { recursive: true });
    const ids = ["w1", "w2", "w3", "w4"];
    const workers = ids.map((id, index) =>
      spawnWorker(id, [
        "--root",
        root,
        "--mode",
        "open-race",
        "--id",
        id,
        "--marker-dir",
        markerDir,
        "--async",
        index % 2 === 0 ? "off" : "on",
      ]),
    );
    await waitForMarkers(ids.map((id) => join(markerDir, `ready-${id}.marker`)), workers);
    writeFileSync(join(markerDir, "go.marker"), "1");
    const reports = await Promise.all(workers.map((worker) => worker.done));
    expect(new Set(reports.map((report) => report["pid"])).size).toBe(ids.length);
    for (const report of reports) {
      expect(report["ok"], JSON.stringify(report)).toBe(true);
      expect(report["mode"]).toBe("open-race");
      expect(typeof report["storeId"]).toBe("string");
      expect(report["metaStoreId"]).toBe(report["storeId"]);
    }
    const storeIds = new Set(reports.map((report) => report["storeId"]));
    expect(storeIds.size).toBe(1);
    expect(readdirSync(root).sort()).toEqual(
      [GRAPH_STORE_FILE, GRAPH_STORE_IDENTITY_FILE].sort(),
    );
    expect(readStoreIdentity(graphStoreFilePath(root))).toBe([...storeIds][0]);
    const loaded = loadGraphStoreSync(root);
    expect(loaded.kind).toBe("valid");
    if (loaded.kind === "valid") {
      try {
        expect(
          loaded.value.get(`SELECT store_id FROM ${GRAPH_STORE_TABLES.meta} WHERE id = 1`),
        ).toEqual({ store_id: [...storeIds][0] });
      } finally {
        loaded.value.close();
      }
    }
  });

  it("still refuses an orphan identity marker with no database", () => {
    const base = tempDir("graph-open-orphan-");
    const root = join(base, "store");
    mkdirSync(root, { recursive: true });
    const file = graphStoreFilePath(root);
    initializeStoreIdentity(file);
    expect(existsSync(file)).toBe(false);
    expect(() => GraphStore.openFile(root)).toThrow(/initialization was interrupted/);
    expect(existsSync(file)).toBe(false);
  });
});

// ── ST-P1-1: cross-process write-first races ───────────────────────────────

interface RoundOutcome {
  readonly definition?: unknown;
  readonly observation?: unknown;
  readonly conflict?: unknown;
  readonly reexecution?: unknown;
  readonly origin?: unknown;
}

describe("GraphStore — cross-process write-first behavior (ST-P1-1)", () => {
  it("classifies concurrent duplicate writes instead of failing on lock promotion or primary keys", async () => {
    const base = tempDir("graph-write-race-");
    const root = join(base, "store");
    const markerDir = join(base, "markers");
    mkdirSync(markerDir, { recursive: true });
    GraphStore.openFile(root).close();
    const rounds = 3;
    const prefix = "race";
    const workerA = spawnWorker("a", [
      "--root", root, "--mode", "write-race", "--id", "a",
      "--marker-dir", markerDir, "--rounds", String(rounds),
      "--prefix", prefix, "--now", String(NOW), "--conflict-kind", "completed",
    ]);
    const workerB = spawnWorker("b", [
      "--root", root, "--mode", "write-race", "--id", "b",
      "--marker-dir", markerDir, "--rounds", String(rounds),
      "--prefix", prefix, "--now", String(NOW), "--conflict-kind", "failed",
    ]);
    for (let round = 1; round <= rounds; round += 1) {
      await waitForMarkers(
        [
          join(markerDir, `ready-a-${round}.marker`),
          join(markerDir, `ready-b-${round}.marker`),
        ],
        [workerA, workerB],
      );
      writeFileSync(join(markerDir, `go-${round}.marker`), "1");
    }
    const [reportA, reportB] = await Promise.all([workerA.done, workerB.done]);
    expect(reportA["ok"], JSON.stringify(reportA)).toBe(true);
    expect(reportB["ok"], JSON.stringify(reportB)).toBe(true);
    const resultsA = reportA["results"] as RoundOutcome[];
    const resultsB = reportB["results"] as RoundOutcome[];
    expect(resultsA).toHaveLength(rounds);
    expect(resultsB).toHaveLength(rounds);
    for (let index = 0; index < rounds; index += 1) {
      const pair = [resultsA[index]!, resultsB[index]!];
      expect(pair.map((entry) => entry.definition).sort()).toEqual([
        "preserved",
        "recorded",
      ]);
      expect(pair.map((entry) => entry.observation)).toEqual(["ok", "ok"]);
      const conflicts = pair.map((entry) => entry.conflict);
      expect(conflicts.filter((entry) => entry === "ok")).toHaveLength(1);
      expect(
        conflicts.filter(
          (entry) =>
            typeof entry === "string" &&
            entry.includes("Conflicting terminal execution observation"),
        ),
      ).toHaveLength(1);
      expect(pair.map((entry) => entry.reexecution).sort()).toEqual([
        "recorded",
        "replayed",
      ]);
      expect(pair.map((entry) => entry.origin).sort()).toEqual([false, true]);
    }

    const store = GraphStore.openFile(root);
    try {
      for (let round = 1; round <= rounds; round += 1) {
        expect(store.readDefinition(`${prefix}-def-${round}`)?.declarationDigest).toBe(
          "digest:shared",
        );
        expect(store.readExecutionObservation(`${prefix}-obs-${round}`)).toEqual({
          kind: "completed",
          reason: "Finished",
          observedAt: NOW,
        });
        expect(store.readExecutionObservation(`${prefix}-conflict-${round}`)).toBeDefined();
        expect(store.readReexecution(`${prefix}-re-${round}`, "run-1")).toMatchObject({
          graphId: `${prefix}-re-${round}`,
          runId: "run-1",
          reason: "retry",
        });
        expect(store.readInvocationOrigin(`${prefix}-origin-${round}`)).toEqual({
          sessionId: "session.same",
        });
      }
    } finally {
      store.close();
    }
  });

  it("waits out a second process's write lock instead of failing lock promotion for every listed write path", async () => {
    const base = tempDir("graph-write-lockwait-");
    const root = join(base, "store");
    const store = GraphStore.openFile(root);
    const markerBase = join(base, "markers");
    mkdirSync(markerBase, { recursive: true });
    try {
      // Seed the effect used by the transition case before contention begins.
      store.writeEffect({
        graphId: "p1-effect",
        effectId: "effect-1",
        attemptId: "attempt-1",
        kind: "dispatch",
        payload: { nodeId: "work" },
        createdAt: NOW,
        status: "pending",
      });

      const cases: readonly {
        readonly name: string;
        readonly run: () => unknown;
        readonly verify: (result: unknown) => void;
      }[] = [
        {
          name: "writeDefinition",
          run: () =>
            store.writeDefinition({
              graphId: "p1-definition",
              declarationDigest: "digest:p1",
              planRevision: "revision:p1",
              declaration: { version: 3 },
              plan: { planRevision: "revision:p1" },
              recordedAt: NOW,
            }),
          verify: (result) => expect(result).toEqual({ kind: "recorded" }),
        },
        {
          name: "rememberExecutionObservation",
          run: () =>
            store.rememberExecutionObservation("p1-observation", {
              kind: "completed",
              reason: "Finished",
              observedAt: NOW,
            }),
          verify: () =>
            expect(store.readExecutionObservation("p1-observation")).toEqual({
              kind: "completed",
              reason: "Finished",
              observedAt: NOW,
            }),
        },
        {
          name: "recordInvocationOrigin",
          run: () =>
            store.recordInvocationOrigin("p1-origin", { sessionId: "session.p1" }, NOW),
          verify: (result) => expect(result).toBe(true),
        },
        {
          name: "recordReexecution",
          run: () =>
            store.runs.recordReexecution({
              graphId: "p1-reexecution",
              runId: "run-1",
              reason: "retry",
              decidedAt: NOW,
            }),
          verify: (result) => expect(result).toMatchObject({ kind: "recorded" }),
        },
        {
          name: "writeGraphState",
          run: () =>
            store.transaction((tx) =>
              tx.writeGraphState({
                graphId: "p1-state",
                planRevision: "revision:p1",
                body: { phase: "executing" },
                updatedAt: NOW,
              }),
            ),
          verify: () =>
            expect(store.readGraphState("p1-state")).toMatchObject({
              graphId: "p1-state",
              planRevision: "revision:p1",
            }),
        },
        {
          name: "writeEffect",
          run: () =>
            store.transaction((tx) =>
              tx.writeEffect({
                graphId: "p1-write-effect",
                effectId: "effect-tx",
                attemptId: "attempt-tx",
                kind: "dispatch",
                payload: { nodeId: "work" },
                createdAt: NOW,
                status: "pending",
              }),
            ),
          verify: () =>
            expect(
              store.pendingEffects("p1-write-effect").map((effect) => effect.effectId),
            ).toEqual(["effect-tx"]),
        },
        {
          name: "markEffectDone",
          run: () =>
            store.transaction((tx) => tx.markEffectDone("p1-effect", "effect-1")),
          verify: (result) => expect(result).toMatchObject({ kind: "transitioned" }),
        },
      ];

      for (const testCase of cases) {
        const markerDir = join(markerBase, testCase.name);
        mkdirSync(markerDir, { recursive: true });
        const holder = spawnWorker(`holder-${testCase.name}`, [
          "--root", root, "--mode", "hold-write-lock",
          "--marker-dir", markerDir, "--hold-ms", String(HOLD_MS),
          "--now", String(NOW),
        ]);
        await waitForMarkers([join(markerDir, "lock-held.marker")], [holder]);
        const started = Date.now();
        const result = testCase.run();
        const waited = Date.now() - started;
        testCase.verify(result);
        expect(
          waited,
          `${testCase.name} returned after ${waited}ms while another process held the write lock for ${HOLD_MS}ms; it must wait rather than fail lock promotion`,
        ).toBeGreaterThanOrEqual(HOLD_MS / 2 - 50);
        const holderReport = await holder.done;
        expect(holderReport["ok"], JSON.stringify(holderReport)).toBe(true);
      }
    } finally {
      store.close();
    }
  });
});
