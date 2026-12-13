/**
 * Cross-process worker for the Phase-1 graph store regressions.
 *
 * Modes:
 * - `open-race`: wait on a go marker, then open a brand-new store root at the
 *   same moment as sibling processes and report the identity it verifies.
 * - `write-race`: open an initialized store before a marker barrier, then run
 *   the write-first methods for each round on keys shared with its sibling.
 * - `hold-write-lock`: take the store's SQLite write lock, announce it from
 *   inside the transaction, and hold it for a fixed window so the parent can
 *   observe whether a write path waits instead of failing lock promotion.
 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { waitForFiles } from "../../helpers/barrier.ts";
import { GraphStore } from "../../../src/graph/store/graph-store.ts";
import { readStoreIdentity } from "../../../src/graph/store/identity.ts";
import { GRAPH_STORE_TABLES } from "../../../src/graph/store/schema.ts";

const argv = process.argv.slice(2);

function arg(name: string): string | undefined {
  const index = argv.indexOf(`--${name}`);
  return index >= 0 ? argv[index + 1] : undefined;
}

function required(name: string): string {
  const value = arg(name);
  if (value === undefined || value.length === 0) {
    throw new Error(`store-p1-xproc-worker: --${name} is required`);
  }
  return value;
}

function numberArg(name: string): number {
  const value = Number(required(name));
  if (!Number.isSafeInteger(value)) {
    throw new Error(`store-p1-xproc-worker: --${name} must be a safe integer`);
  }
  return value;
}

function errorInfo(error: unknown): { readonly error: string } {
  if (error instanceof Error) return { error: `${error.name}: ${error.message}` };
  return { error: String(error) };
}

function emit(payload: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify({ pid: process.pid, ...payload })}\n`);
}

function openRace(): Promise<void> {
  return (async () => {
    const id = required("id");
    const markerDir = required("marker-dir");
    const deadlineMs = Number(arg("deadline-ms") ?? "30000");
    writeFileSync(join(markerDir, `ready-${id}.marker`), "1");
    await waitForFiles([{ path: join(markerDir, "go.marker"), label: "go.marker" }], {
      timeoutMs: deadlineMs,
      description: "store-p1-xproc-worker",
    });
    try {
      const store = arg("async") === "on"
        ? await GraphStore.openFileAsync(required("root"))
        : GraphStore.openFile(required("root"));
      try {
        const meta = store.get(
          `SELECT store_id FROM ${GRAPH_STORE_TABLES.meta} WHERE id = 1`,
        );
        emit({
          ok: true,
          mode: "open-race",
          id,
          storeId: readStoreIdentity(store.path),
          metaStoreId: meta?.["store_id"],
        });
      } finally {
        store.close();
      }
    } catch (error) {
      emit({ ok: false, mode: "open-race", id, ...errorInfo(error) });
    }
  })();
}

async function writeRace(): Promise<void> {
  const id = required("id");
  const markerDir = required("marker-dir");
  const rounds = numberArg("rounds");
  const prefix = required("prefix");
  const now = numberArg("now");
  const conflictKind = required("conflict-kind");
  const deadlineMs = Number(arg("deadline-ms") ?? "30000");
  const results: Record<string, unknown>[] = [];
  const store = GraphStore.openFile(required("root"));
  try {
    for (let round = 1; round <= rounds; round += 1) {
      writeFileSync(join(markerDir, `ready-${id}-${round}.marker`), "1");
      await waitForFiles(
        [{ path: join(markerDir, `go-${round}.marker`), label: `go-${round}.marker` }],
        {
          timeoutMs: deadlineMs,
          description: "store-p1-xproc-worker",
        },
      );
      const outcome: Record<string, unknown> = {};
      try {
        const written = store.writeDefinition({
          graphId: `${prefix}-def-${round}`,
          declarationDigest: "digest:shared",
          planRevision: "revision:shared",
          declaration: { version: 3, name: `${prefix}-def-${round}` },
          plan: { planRevision: "revision:shared" },
          recordedAt: now,
        });
        outcome["definition"] = written.kind;
      } catch (error) {
        outcome["definition"] = errorInfo(error);
      }
      try {
        store.rememberExecutionObservation(`${prefix}-obs-${round}`, {
          kind: "completed",
          reason: "Finished",
          observedAt: now,
        });
        outcome["observation"] = "ok";
      } catch (error) {
        outcome["observation"] = errorInfo(error);
      }
      try {
        store.rememberExecutionObservation(`${prefix}-conflict-${round}`, {
          kind: conflictKind === "failed" ? "failed" : "completed",
          reason: conflictKind === "failed" ? "Failed" : "Finished",
          observedAt: now,
        });
        outcome["conflict"] = "ok";
      } catch (error) {
        outcome["conflict"] = error instanceof Error ? error.message : String(error);
      }
      try {
        const decision = store.runs.recordReexecution({
          graphId: `${prefix}-re-${round}`,
          runId: "run-1",
          reason: "retry",
          decidedAt: now,
        });
        outcome["reexecution"] = decision.kind;
      } catch (error) {
        outcome["reexecution"] = errorInfo(error);
      }
      try {
        outcome["origin"] = store.recordInvocationOrigin(
          `${prefix}-origin-${round}`,
          { sessionId: "session.same" },
          now,
        );
      } catch (error) {
        outcome["origin"] = errorInfo(error);
      }
      results.push(outcome);
    }
    emit({ ok: true, mode: "write-race", id, results });
  } finally {
    store.close();
  }
}

function holdWriteLock(): void {
  const markerDir = required("marker-dir");
  const holdMs = numberArg("hold-ms");
  const now = numberArg("now");
  const store = GraphStore.openFile(required("root"));
  try {
    store.transaction(() => {
      // First statement is a write, so the transaction owns RESERVED before the
      // marker announces it. The row value is unchanged.
      store.run(`UPDATE ${GRAPH_STORE_TABLES.meta} SET id = id WHERE id = 1`);
      writeFileSync(join(markerDir, "lock-held.marker"), "1");
      const until = Date.now() + holdMs;
      while (Date.now() < until) {
        // Synchronous hold: the transaction is synchronous, so an async sleep
        // could never keep it open.
      }
    });
  } finally {
    store.close();
  }
  emit({ ok: true, mode: "hold-write-lock", holdMs, now });
}

async function main(): Promise<void> {
  const mode = required("mode");
  if (mode === "open-race") return openRace();
  if (mode === "write-race") return writeRace();
  if (mode === "hold-write-lock") {
    holdWriteLock();
    return;
  }
  throw new Error(`store-p1-xproc-worker: unknown --mode ${JSON.stringify(mode)}`);
}

main().catch((error: unknown) => {
  emit({ ok: false, mode: arg("mode") ?? null, ...errorInfo(error) });
  process.exitCode = 0;
});
