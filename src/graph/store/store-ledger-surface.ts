import { dirname } from "node:path";
import { readArtifactById, type ArtifactObjectRead } from "./artifacts.ts";
import type {
  AcceptedEventRecord,
  CommitResult,
  EffectTransition,
  GraphStateRecord,
  PendingEffectRecord,
  ReceiptRecord,
  SubmissionKey,
} from "../ledger/types.ts";
import type { LedgerTables } from "./ledger-tables.ts";
import type {
  AcceptedResultRecord,
  GraphAcceptanceBatch,
} from "./records.ts";
import type { StoreOperations } from "./store-types.ts";

/**
 * Delegation to the ledger tables plus the accepted-result and artifact
 * surface. Every operation verifies the store handle first, exactly like the
 * ledger table's own boundary does.
 */
export class LedgerSurface {
  private readonly filePath: string;
  private readonly ops: StoreOperations;
  private readonly ledger: LedgerTables;

  constructor(ledger: LedgerTables, filePath: string, ops: StoreOperations) {
    this.ledger = ledger;
    this.filePath = filePath;
    this.ops = ops;
  }

  /** Commit one acceptance batch atomically; see {@link CommitResult}. */
  commitAccepted(batch: GraphAcceptanceBatch): CommitResult {
    this.ops.assertOpen("commitAccepted");
    return this.ledger.commitAccepted(batch);
  }

  /** The persisted state snapshot of one graph, or `undefined`. */
  readGraphState(graphId: string): GraphStateRecord | undefined {
    this.ops.assertOpen("readGraphState");
    return this.ledger.readGraphState(graphId);
  }

  /** ONE run's state snapshot, by its own id. */
  readGraphStateOf(graphId: string, runId: string): GraphStateRecord | undefined {
    this.ops.assertOpen("readGraphStateOf");
    return this.ledger.readGraphStateOf(graphId, runId);
  }

  /** Write (or replace) one graph's state snapshot. */
  writeGraphState(record: GraphStateRecord): void {
    this.ops.assertOpen("writeGraphState");
    this.ledger.writeGraphState(record);
  }

  /** The persisted receipt for a submission key, or `undefined`. */
  lookupReceipt(key: SubmissionKey): ReceiptRecord | undefined {
    this.ops.assertOpen("lookupReceipt");
    return this.ledger.lookupReceipt(key);
  }

  /** Every accepted event of one graph, in accepted order. */
  acceptedEvents(graphId: string): readonly AcceptedEventRecord[] {
    this.ops.assertOpen("acceptedEvents");
    return this.ledger.acceptedEvents(graphId);
  }

  /** The UNSETTLED effects of one graph — rows still `pending` or `started`. */
  pendingEffects(graphId: string, runId?: string): readonly PendingEffectRecord[] {
    this.ops.assertOpen("pendingEffects");
    return this.ledger.pendingEffects(graphId, runId);
  }

  /** The attempts of one run whose cancellation the PLATFORM CONFIRMED. */
  confirmedCancelAttempts(graphId: string, runId?: string): readonly string[] {
    this.ops.assertOpen("confirmedCancelAttempts");
    return this.ledger.confirmedCancelAttempts(graphId, runId);
  }

  /** Write one NEW effect as the durable INTENT of work about to be done. */
  writeEffect(record: PendingEffectRecord): void {
    this.ops.assertOpen("writeEffect");
    this.ledger.writeEffect(record);
  }

  markEffectStarted(graphId: string, effectId: string): EffectTransition {
    this.ops.assertOpen("markEffectStarted");
    return this.ledger.markEffectStarted(graphId, effectId);
  }

  markEffectDone(graphId: string, effectId: string): EffectTransition {
    this.ops.assertOpen("markEffectDone");
    return this.ledger.markEffectDone(graphId, effectId);
  }

  markEffectFailed(graphId: string, effectId: string): EffectTransition {
    this.ops.assertOpen("markEffectFailed");
    return this.ledger.markEffectFailed(graphId, effectId);
  }

  /** Write one accepted result; an existing result for the attempt is never replaced. */
  writeAcceptedResult(record: AcceptedResultRecord): void {
    this.ops.assertOpen("writeAcceptedResult");
    this.ledger.writeAcceptedResult(record);
  }

  /** The accepted result of one settled attempt, or `undefined`. */
  readAcceptedResult(
    graphId: string,
    attemptId: string,
  ): AcceptedResultRecord | undefined {
    this.ops.assertOpen("readAcceptedResult");
    return this.ledger.readAcceptedResult(graphId, attemptId);
  }

  /**
   * The BYTES of one artifact revision an accepted result retained.
   *
   * SQLite names which revision was accepted; the immutable store holds its
   * bytes. Every way this can fail is a PROBLEM — the attempt has no accepted
   * result, the reference was not retained by that acceptance, or the object is
   * gone or no longer hashes to its identity. The mutable path the reference
   * names is NEVER read as a substitute: by the time a consumer asks, that path
   * may hold a different revision, and delivering it would be the very
   * "validated A, consumed B" defect this record exists to make impossible.
   */
  readAcceptedArtifact(
    graphId: string,
    attemptId: string,
    ref: string,
  ): ArtifactObjectRead {
    this.ops.assertOpen("readAcceptedArtifact");
    const record = this.ledger.readAcceptedResult(graphId, attemptId);
    if (record === undefined) {
      return {
        kind: "problem",
        reason:
          "attempt " +
          JSON.stringify(attemptId) +
          " of graph " +
          JSON.stringify(graphId) +
          " has no accepted result, so no artifact revision was accepted for it — a reference is not resolved without an acceptance",
      };
    }
    const retained = (record.artifacts ?? []).find(
      (artifact) => artifact.ref === ref,
    );
    if (retained === undefined) {
      return {
        kind: "problem",
        reason:
          "the accepted result of attempt " +
          JSON.stringify(attemptId) +
          " retained no artifact for reference " +
          JSON.stringify(ref) +
          " — a reference the acceptance did not retain is REFUSED, never resolved from the path",
      };
    }
    return readArtifactById(dirname(this.filePath), retained.artifactId);
  }
}
