import type { DatabaseDriver } from "../../memory/db-driver.ts";
import type {
  ControlCommandName,
  ControlDecisionRecord,
  RunControlRecord,
  RunControlWrite,
  RunControlWriteResult,
  RunIdentityRecord,
  RunReexecutionRecord,
  RunReexecutionWriteResult,
  StoredRunIdentity,
} from "../ledger/types.ts";
import { writeControlDecisionInTransaction } from "./control-writes.ts";
import { GraphStoreWriteError, wrapStoreWrite } from "./errors.ts";
import { GRAPH_STORE_TABLES, STOPPING_CONTROL_COMMAND_SQL } from "./schema.ts";
import {
  asStoreRow,
  readStoreEpoch,
  readStoreInteger,
  readStoreText,
  requireStoreEpoch,
  requireStoreIdentifier,
} from "./row-readers.ts";
import {
  assertControlWriteShape,
  assertReexecutionShape,
  assertRunControlShape,
  assertRunShape,
  readControlCommand,
  readControlDecisionRow,
  readDecidedBy,
  readReexecutionRow,
} from "./store-rows.ts";
import type { StoreOperations } from "./store-types.ts";

/** Run identity, trusted control decisions and terminal-run re-execution. */
export class RunControlStore {
  private readonly db: DatabaseDriver;
  private readonly filePath: string;
  private readonly ops: StoreOperations;

  constructor(db: DatabaseDriver, filePath: string, ops: StoreOperations) {
    this.db = db;
    this.filePath = filePath;
    this.ops = ops;
  }

  /**
   * Record one run identity, or return the one already recorded.
   *
   * IDEMPOTENT BY CONSTRUCTION: `ON CONFLICT DO NOTHING` then a read, so two
   * processes that raced the same graph's first execution agree on ONE run id —
   * the first writer's — instead of each minting its own. The caller mints the
   * candidate id; the store decides which one is the run's.
   */
  mintRun(record: RunIdentityRecord): StoredRunIdentity {
    this.ops.assertOpen("mintRun");
    assertRunShape(record);
    return wrapStoreWrite("mintRun", () => this.ops.joinOrBegin(() => {
      // FIRST-WINS ON THE FIRST RUN, and ONLY on the first: the insert lands
      // only while the graph has NO run at all, so two processes that raced this
      // graph's first execution agree on ONE run id instead of each minting its
      // own — while a mint issued after a re-execution is answered the CURRENT
      // run rather than appending a third identity. A successor run is minted
      // exclusively through `mintNextRun`, which is conditional on the run it
      // supersedes.
      this.db.run(
        `INSERT INTO ${GRAPH_STORE_TABLES.runs}
           (graph_id, run_id, run_seq, plan_revision, started_at)
         SELECT ?, ?, 1, ?, ?
         WHERE NOT EXISTS (
           SELECT 1 FROM ${GRAPH_STORE_TABLES.runs} WHERE graph_id = ?
         )`,
        record.graphId,
        record.runId,
        record.planRevision,
        record.startedAt,
        record.graphId,
      );
      const stored = this.readRun(record.graphId);
      if (stored === undefined) {
        throw new GraphStoreWriteError(
          "invalid-record",
          "graph-store: run identity of graph " +
          JSON.stringify(record.graphId) +
          " disappeared between the mint and the read — the run was not recorded",
        );
      }
      return stored;
    }));
  }

  /**
   * Mint the SUCCESSOR of one run, conditional on that run still being current.
   *
   * ONE row per `(graph, run_seq)` makes two successors for one run
   * unrepresentable, and the `WHERE` makes the winner the process that observed
   * the run it supersedes: a racer whose `afterRunId` is no longer the graph's
   * current run writes NOTHING and is answered `undefined` — never a second
   * run, and never a silent adoption of the winner's. The sequence is read and
   * incremented INSIDE this transaction, whose first statement takes the write
   * lock, so the read cannot be stale.
   */
  mintNextRun(
    record: RunIdentityRecord,
    afterRunId: string,
  ): StoredRunIdentity | undefined {
    this.ops.assertOpen("mintNextRun");
    assertRunShape(record);
    return wrapStoreWrite("mintNextRun", () => this.ops.joinOrBegin(() => {
      // THE WRITE LOCK FIRST, exactly as the control path does: this operation
      // reads the current run and then writes, and SQLite refuses a
      // shared-to-reserved PROMOTION immediately when another connection holds
      // the write lock. The statement changes no value.
      this.db.run(
        `UPDATE ${GRAPH_STORE_TABLES.runs}
         SET started_at = started_at
         WHERE graph_id = ?`,
        record.graphId,
      );
      const current = this.readRun(record.graphId);
      if (current === undefined || current.runId !== afterRunId) return undefined;
      this.db.run(
        `INSERT INTO ${GRAPH_STORE_TABLES.runs}
           (graph_id, run_id, run_seq, plan_revision, started_at)
         VALUES (?, ?, ?, ?, ?)`,
        record.graphId,
        record.runId,
        current.runSeq + 1,
        record.planRevision,
        record.startedAt,
      );
      return this.readRunOf(record.graphId, record.runId);
    }));
  }

  /** The CURRENT run identity of one graph, or `undefined`. */
  readRun(graphId: string): StoredRunIdentity | undefined {
    this.ops.assertOpen("readRun");
    const row = this.db
      .query(
        `SELECT graph_id, run_id, run_seq, plan_revision, started_at
         FROM ${GRAPH_STORE_TABLES.runs}
         WHERE graph_id = ?
         ORDER BY run_seq DESC LIMIT 1`,
      )
      .get(graphId);
    if (row === undefined || row === null) return undefined;
    return this.runIdentityOfRow(row);
  }

  /** One SUPERSEDED run, by its own id, or `undefined`. */
  readRunOf(graphId: string, runId: string): StoredRunIdentity | undefined {
    this.ops.assertOpen("readRunOf");
    const row = this.db
      .query(
        `SELECT graph_id, run_id, run_seq, plan_revision, started_at
         FROM ${GRAPH_STORE_TABLES.runs}
         WHERE graph_id = ? AND run_id = ?`,
      )
      .get(graphId, runId);
    if (row === undefined || row === null) return undefined;
    return this.runIdentityOfRow(row);
  }

  /** Every run of one graph, oldest first. */
  runsOf(graphId: string): readonly StoredRunIdentity[] {
    this.ops.assertOpen("runsOf");
    const rows = this.db
      .query(
        `SELECT graph_id, run_id, run_seq, plan_revision, started_at
         FROM ${GRAPH_STORE_TABLES.runs}
         WHERE graph_id = ?
         ORDER BY run_seq`,
      )
      .all(graphId);
    const runs: StoredRunIdentity[] = [];
    for (const row of rows) {
      runs.push(this.runIdentityOfRow(row));
    }
    return Object.freeze(runs);
  }

  /** Project one `graph_runs` row onto the run identity. */
  private runIdentityOfRow(row: unknown): StoredRunIdentity {
    const table = GRAPH_STORE_TABLES.runs;
    const entry = asStoreRow(row, this.filePath, table);
    return Object.freeze({
      graphId: readStoreText(entry, "graph_id", this.filePath, table),
      runId: readStoreText(entry, "run_id", this.filePath, table),
      runSeq: readStoreInteger(entry, "run_seq", this.filePath, table),
      planRevision: readStoreText(entry, "plan_revision", this.filePath, table),
      startedAt: readStoreEpoch(entry, "started_at", this.filePath, table),
    });
  }

  /** The run-level control fact of one graph's CURRENT run, or `undefined`. */
  readRunControl(graphId: string): RunControlRecord | undefined {
    this.ops.assertOpen("readRunControl");
    const run = this.readRun(graphId);
    if (run === undefined) return undefined;
    return this.readRunControlOf(graphId, run.runId);
  }

  /**
   * The run-level control fact of ONE named run, or `undefined`.
   *
   * The read that keeps a superseded run's stop addressable: a run's
   * control fact belongs to that run, never to the graph, so a later run is not
   * answered with the command that stopped the earlier one.
   */
  readRunControlOf(graphId: string, runId: string): RunControlRecord | undefined {
    this.ops.assertOpen("readRunControlOf");
    const row = this.db
      .query(
        `SELECT run_id, control_command, control_reason, control_decided_at,
                control_decided_by_session, control_decided_by_agent
         FROM ${GRAPH_STORE_TABLES.runs}
         WHERE graph_id = ? AND run_id = ? AND control_command IS NOT NULL`,
      )
      .get(graphId, runId);
    if (row === undefined || row === null) return undefined;
    const table = GRAPH_STORE_TABLES.runs;
    const entry = asStoreRow(row, this.filePath, table);
    return Object.freeze({
      graphId,
      runId: readStoreText(entry, "run_id", this.filePath, table),
      command: readControlCommand(entry, "control_command", this.filePath, table),
      reason: readStoreText(entry, "control_reason", this.filePath, table),
      decidedAt: readStoreEpoch(entry, "control_decided_at", this.filePath, table),
      ...readDecidedBy(
        entry,
        "control_decided_by_session",
        "control_decided_by_agent",
        this.filePath,
        table,
      ),
    });
  }

  /**
   * The `retry` decision that superseded ONE attempt, or `undefined`.
   *
   * An attempt is retried at most once, so this is a single row and the
   * acceptance core asks it inside the transaction that would otherwise settle
   * the superseded attempt.
   */
  readSupersedingRetry(
    graphId: string,
    attemptId: string,
  ): ControlDecisionRecord | undefined {
    this.ops.assertOpen("readSupersedingRetry");
    const row = this.db
      .query(
        `SELECT graph_id, run_id, node_id, attempt_id, command, reason, decided_at,
                decided_by_session, decided_by_agent, successor_attempt_id
         FROM ${GRAPH_STORE_TABLES.controlDecisions}
         WHERE graph_id = ? AND attempt_id = ? AND command = 'retry'
         ORDER BY decided_at DESC LIMIT 1`,
      )
      .get(graphId, attemptId);
    if (row === undefined || row === null) return undefined;
    return readControlDecisionRow(
      asStoreRow(row, this.filePath, GRAPH_STORE_TABLES.controlDecisions),
      this.filePath,
    );
  }

  /**
   * The STOPPING control decision ONE attempt carries, or `undefined`.
   *
   * An attempt carries at most one stopping decision (`failure`, `timeout`,
   * `cancel`, `budget-stop`; the store refuses a competing one), and the
   * decision is never cleared, so this is a single row and the acceptance core
   * asks it inside the transaction that would otherwise settle the attempt. It
   * is the attempt-level twin of {@link readSupersedingRetry}: a stopped
   * attempt accepts nothing, while the RUN it belongs to keeps executing.
   */
  readStoppingDecision(
    graphId: string,
    attemptId: string,
  ): ControlDecisionRecord | undefined {
    this.ops.assertOpen("readStoppingDecision");
    const row = this.db
      .query(
        `SELECT graph_id, run_id, node_id, attempt_id, command, reason, decided_at,
                decided_by_session, decided_by_agent, successor_attempt_id
         FROM ${GRAPH_STORE_TABLES.controlDecisions}
         WHERE graph_id = ? AND attempt_id = ?
           AND command IN (${STOPPING_CONTROL_COMMAND_SQL})
         ORDER BY decided_at LIMIT 1`,
      )
      .get(graphId, attemptId);
    if (row === undefined || row === null) return undefined;
    return readControlDecisionRow(
      asStoreRow(row, this.filePath, GRAPH_STORE_TABLES.controlDecisions),
      this.filePath,
    );
  }

  /** The control decision one attempt carries, or `undefined`. */
  readControlDecision(
    graphId: string,
    runId: string,
    nodeId: string,
    attemptId: string,
  ): ControlDecisionRecord | undefined {
    this.ops.assertOpen("readControlDecision");
    const row = this.db
      .query(
        `SELECT graph_id, run_id, node_id, attempt_id, command, reason, decided_at,
                decided_by_session, decided_by_agent, successor_attempt_id
         FROM ${GRAPH_STORE_TABLES.controlDecisions}
         WHERE graph_id = ? AND run_id = ? AND node_id = ? AND attempt_id = ?
         ORDER BY decided_at, rowid LIMIT 1`,
      )
      .get(graphId, runId, nodeId, attemptId);
    if (row === undefined || row === null) return undefined;
    return readControlDecisionRow(
      asStoreRow(row, this.filePath, GRAPH_STORE_TABLES.controlDecisions),
      this.filePath,
    );
  }

  /**
   * The control decision ONE ATTEMPT carries FOR ONE COMMAND, or `undefined`.
   *
   * The retry's idempotency key is exactly this triple: a repeated retry of the
   * same attempt must REPLAY the decision that minted its successor instead of
   * minting another.
   */
  readControlCommandDecision(
    graphId: string,
    runId: string,
    nodeId: string,
    attemptId: string,
    command: ControlCommandName,
  ): ControlDecisionRecord | undefined {
    this.ops.assertOpen("readControlCommandDecision");
    const row = this.db
      .query(
        `SELECT graph_id, run_id, node_id, attempt_id, command, reason, decided_at,
                decided_by_session, decided_by_agent, successor_attempt_id
         FROM ${GRAPH_STORE_TABLES.controlDecisions}
         WHERE graph_id = ? AND run_id = ? AND node_id = ? AND attempt_id = ? AND command = ?`,
      )
      .get(graphId, runId, nodeId, attemptId, command);
    if (row === undefined || row === null) return undefined;
    return readControlDecisionRow(
      asStoreRow(row, this.filePath, GRAPH_STORE_TABLES.controlDecisions),
      this.filePath,
    );
  }

  /**
   * The control decisions of ONE RUN, in decision order.
   *
   * RUN-SCOPED: `runId` omitted means the graph's CURRENT run, and a graph
   * with no run row has exactly one implicit run and is answered in full.
   */
  controlDecisions(graphId: string, runId?: string): readonly ControlDecisionRecord[] {
    this.ops.assertOpen("controlDecisions");
    const scope = runId ?? this.readRun(graphId)?.runId;
    const rows =
      scope === undefined
        ? this.db
          .query(
            `SELECT graph_id, run_id, node_id, attempt_id, command, reason, decided_at,
                      decided_by_session, decided_by_agent, successor_attempt_id
               FROM ${GRAPH_STORE_TABLES.controlDecisions}
               WHERE graph_id = ? ORDER BY decided_at, rowid`,
          )
          .all(graphId)
        : this.db
          .query(
            `SELECT graph_id, run_id, node_id, attempt_id, command, reason, decided_at,
                      decided_by_session, decided_by_agent, successor_attempt_id
               FROM ${GRAPH_STORE_TABLES.controlDecisions}
               WHERE graph_id = ? AND run_id = ? ORDER BY decided_at, rowid`,
          )
          .all(graphId, scope);
    const decisions: ControlDecisionRecord[] = [];
    for (const row of rows) {
      decisions.push(
        readControlDecisionRow(
          asStoreRow(row, this.filePath, GRAPH_STORE_TABLES.controlDecisions),
          this.filePath,
        ),
      );
    }
    return Object.freeze(decisions);
  }

  /**
   * Record one control decision, and the run's control fact when it is
   * unclaimed — in ONE boundary (`joinOrBegin`), so the decision and the run
   * fact a reader combines them from commit together.
   *
   * THREE CONDITIONAL RULES, all structural:
   * - THE ATTEMPT: a row already exists under the decision's key. The SAME
   *   command is a REPLAY (the persisted decision is returned, nothing is
   *   written); a DIFFERENT command is a CONFLICT and nothing is written. An
   *   attempt therefore never carries two control facts.
   * - THE ACCEPTANCE: the INSERT carries its own `WHERE NOT EXISTS (accepted
   *   event for this attempt)`, so an attempt that settled through the
   *   acceptance core is reported `settled` and NOTHING is written — decided
   *   against the committed store at the moment of the write, not against a
   *   value read earlier in the transaction. That is what makes a control
   *   command race an acceptance deterministically, and the acceptance side
   *   carries the SYMMETRIC rule: `commitAccepted` refuses a batch whose run
   *   already has a control fact (verdict `controlled`, nothing written), and
   *   the run path refuses the same fact by name before it settles. Whichever
   *   COMMITS first is the fact that stands, the loser writes nothing, and one
   *   attempt can never carry both an accepted event and a control decision.
   * - THE RUN: the control fact is claimed by `WHERE control_command IS NULL`.
   *   A second command — an identical repeat after an unrelated decision, or a
   *   different command for another attempt — never replaces the first; the
   *   caller is handed the run fact that actually stands. The claim runs ONLY
   *   after the decision itself landed, so a refused command never stops a run.
   */
  writeControlDecision(write: RunControlWrite): RunControlWriteResult {
    this.ops.assertOpen("writeControlDecision");
    assertControlWriteShape(write);
    return wrapStoreWrite("writeControlDecision", () => this.ops.joinOrBegin(() => writeControlDecisionInTransaction({
      db: this.db,
      changes: () => this.ops.changes(),
      readControlCommandDecision: (graphId, runId, nodeId, attemptId, command) =>
        this.readControlCommandDecision(graphId, runId, nodeId, attemptId, command),
      readStoppingControlDecision: (graphId, runId, nodeId, attemptId, except) =>
        this.readStoppingControlDecision(graphId, runId, nodeId, attemptId, except),
      readRunControlOf: (graphId, runId) => this.readRunControlOf(graphId, runId),
    }, write)));
  }

  /**
   * One attempt's STOPPING control decision for a command OTHER than `except`.
   *
   * The `conflict` half of "one attempt, one stopping fact": a failure, a
   * cancellation, a timeout and a budget stop are competing terminal decisions
   * about one attempt, while a `retry` is a SUCCESSOR command recorded beside
   * them and never a competitor.
   */
  private readStoppingControlDecision(
    graphId: string,
    runId: string,
    nodeId: string,
    attemptId: string,
    except: ControlCommandName,
  ): ControlDecisionRecord | undefined {
    const row = this.db
      .query(
        `SELECT graph_id, run_id, node_id, attempt_id, command, reason, decided_at,
                decided_by_session, decided_by_agent, successor_attempt_id
         FROM ${GRAPH_STORE_TABLES.controlDecisions}
         WHERE graph_id = ? AND run_id = ? AND node_id = ? AND attempt_id = ?
           AND command IN (${STOPPING_CONTROL_COMMAND_SQL})
           AND command <> ?
         ORDER BY decided_at, rowid LIMIT 1`,
      )
      .get(graphId, runId, nodeId, attemptId, except);
    if (row === undefined || row === null) return undefined;
    return readControlDecisionRow(
      asStoreRow(row, this.filePath, GRAPH_STORE_TABLES.controlDecisions),
      this.filePath,
    );
  }

  /**
   * Take the store's WRITE LOCK for one graph's control path, and record
   * nothing.
   *
   * A control command reads before it writes, and SQLite refuses a
   * shared-to-reserved lock PROMOTION immediately when another connection holds
   * the write lock (it does not wait on `busy_timeout`) — the
   * `database is locked` failure two racing commands produced cross-process
   * before this method existed. The UPDATE below is the transaction's FIRST
   * write, so RESERVED is taken before any read; it writes the value that is
   * already there, so a transaction that rolls back leaves no trace, and a
   * missing run row (the graph has no run yet) still takes the lock: the
   * statement is a write whether or not it matches a row.
   */
  lockControlWrite(graphId: string): void {
    this.ops.assertOpen("lockControlWrite");
    requireStoreIdentifier(graphId, "control.graphId");
    wrapStoreWrite("lockControlWrite", () => this.ops.joinOrBegin(() => {
      this.db.run(
        `UPDATE ${GRAPH_STORE_TABLES.runs}
         SET started_at = started_at
         WHERE graph_id = ?`,
        graphId,
      );
    }));
  }

  /**
   * Claim one run's control fact when the run is unclaimed, and answer with the
   * fact that stands.
   *
   * The conditional UPDATE is the whole rule: a second command never replaces
   * the first, and a caller always learns which command actually stopped the
   * run. `undefined` means the run row is not there at all — a caller mints a
   * run identity before it controls one, so that is an inconsistency to report,
   * not a claim to record.
   */
  claimRunControl(control: RunControlRecord): RunControlRecord | undefined {
    this.ops.assertOpen("claimRunControl");
    assertRunControlShape(control);
    return wrapStoreWrite("claimRunControl", () => this.ops.joinOrBegin(() => {
      this.db.run(
        `UPDATE ${GRAPH_STORE_TABLES.runs}
         SET control_command = ?, control_reason = ?, control_decided_at = ?,
             control_decided_by_session = ?, control_decided_by_agent = ?
         WHERE graph_id = ? AND run_id = ? AND control_command IS NULL`,
        control.command,
        control.reason,
        control.decidedAt,
        control.decidedBy?.sessionId ?? null,
        control.decidedBy?.agentId ?? null,
        control.graphId,
        control.runId,
      );
      return this.readRunControlOf(control.graphId, control.runId);
    }));
  }

  // ── Terminal-run re-execution ──────────────────────────────────────────────

  /**
   * One run's trusted re-execution decision, or `undefined`.
   *
   * The read that makes an ORDER durable independently of the run it produced:
   * a process that dies between the decision and the mint leaves this row, and
   * the next window (the tool call's own follow-up, the boot sweep) HONOURS it
   * instead of a command nothing would finish.
   */
  readReexecution(graphId: string, runId: string): RunReexecutionRecord | undefined {
    this.ops.assertOpen("readReexecution");
    const row = this.db
      .query(
        `SELECT graph_id, run_id, reason, decided_at, decided_by_session,
                decided_by_agent, successor_run_id, successor_started_at
         FROM ${GRAPH_STORE_TABLES.runReexecutions}
         WHERE graph_id = ? AND run_id = ?`,
      )
      .get(graphId, runId);
    if (row === undefined || row === null) return undefined;
    return readReexecutionRow(
      asStoreRow(row, this.filePath, GRAPH_STORE_TABLES.runReexecutions),
      this.filePath,
    );
  }

  /**
   * Record one trusted order to re-execute a run, or replay the one recorded.
   *
   * IDEMPOTENT ON `(graph, run)`: the primary key makes two orders for one run
   * unrepresentable, so a repeated order REPLAYS the persisted decision —
   * including the successor it already minted — and writes nothing. That is what
   * makes a repeated run-scoped retry safe: it cannot become a second new run.
   */
  recordReexecution(record: RunReexecutionRecord): RunReexecutionWriteResult {
    this.ops.assertOpen("recordReexecution");
    assertReexecutionShape(record);
    return wrapStoreWrite("recordReexecution", () => this.ops.joinOrBegin(() => {
      // WRITE-FIRST, THEN CLASSIFY: the primary key decides which decision
      // stands; a losing INSERT changes nothing and the read-back answers the
      // replay with the row that is actually stored.
      this.db.run(
        `INSERT INTO ${GRAPH_STORE_TABLES.runReexecutions}
           (graph_id, run_id, reason, decided_at, decided_by_session, decided_by_agent,
            successor_run_id, successor_started_at)
         VALUES (?, ?, ?, ?, ?, ?, NULL, NULL)
         ON CONFLICT (graph_id, run_id) DO NOTHING`,
        record.graphId,
        record.runId,
        record.reason,
        record.decidedAt,
        record.decidedBy?.sessionId ?? null,
        record.decidedBy?.agentId ?? null,
      );
      const inserted = this.ops.changes() === 1;
      const stored = this.readReexecution(record.graphId, record.runId);
      if (stored === undefined) {
        throw new GraphStoreWriteError(
          "invalid-record",
          "graph-store: the re-execution decision of run " +
          JSON.stringify(record.runId) +
          " disappeared between the write and the read — nothing was recorded",
        );
      }
      return Object.freeze({ kind: inserted ? ("recorded" as const) : ("replayed" as const), reexecution: stored });
    }));
  }

  /**
   * Link the successor run to the order that authorized it, ONCE.
   *
   * Conditional on the order still being OWED (`successor_run_id IS NULL`), so a
   * racing second executor's link lands nothing and it must roll back the run it
   * tried to mint. Called INSIDE the transaction that mints the successor, so an
   * order is never marked executed without the run it names.
   */
  markReexecutionExecuted(
    graphId: string,
    runId: string,
    successorRunId: string,
    successorStartedAt: number,
  ): boolean {
    this.ops.assertOpen("markReexecutionExecuted");
    requireStoreIdentifier(successorRunId, "reexecution.successorRunId");
    requireStoreEpoch(successorStartedAt, "reexecution.successorStartedAt");
    return wrapStoreWrite("markReexecutionExecuted", () => this.ops.joinOrBegin(() => {
      this.db.run(
        `UPDATE ${GRAPH_STORE_TABLES.runReexecutions}
         SET successor_run_id = ?, successor_started_at = ?
         WHERE graph_id = ? AND run_id = ? AND successor_run_id IS NULL`,
        successorRunId,
        successorStartedAt,
        graphId,
        runId,
      );
      return this.ops.changes() === 1;
    }));
  }
}
