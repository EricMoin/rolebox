/**
 * The shared reader for outcome-protocol CLOSED request envelopes.
 *
 * Every boundary envelope (a worker proposal, a natural-completion delivery, a
 * host-completion fact and a host-derived completion fact) follows the same
 * contract: the value must be a record, every key outside the declared closed
 * set is refused BY NAME, each field is read EXACTLY ONCE into a local, every
 * violation becomes one structured issue rather than a throw, and even a
 * throwing accessor or hostile Proxy is contained as a malformed verdict.
 *
 * The four readers keep their own field order, issue code, diagnostics and
 * result shape; this module only owns that shared envelope discipline so the
 * readers cannot drift apart again.
 */
import { isRecord, nonEmptyString } from "../domain/reading.ts";
import { errorText } from "../../utils/error-text.ts";

/** One shape violation of a closed envelope. */
export interface ClosedEnvelopeIssue<C extends string> {
  readonly code: C;
  readonly path: string;
  readonly message: string;
}

/** What the shared reader produces: a typed value or the accumulated issues. */
export type ClosedEnvelopeReading<C extends string, T> =
  | { readonly kind: "ok"; readonly value: T }
  | { readonly kind: "malformed"; readonly issues: readonly ClosedEnvelopeIssue<C>[] };

/** What a reader's field phase answers once it has finished reading. */
export type ClosedEnvelopeOutcome<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false };

/** The accumulated issue sink and read-once field helpers for one envelope. */
export class ClosedEnvelope<C extends string> {
  private readonly issues: ClosedEnvelopeIssue<C>[] = [];

  constructor(
    readonly code: C,
    private readonly record: Record<string, unknown>,
  ) {}

  get hasIssues(): boolean {
    return this.issues.length > 0;
  }

  get collectedIssues(): readonly ClosedEnvelopeIssue<C>[] {
    return this.issues;
  }

  issue(path: string, message: string): void {
    this.issues.push({ code: this.code, path, message });
  }

  /** Record an issue for every key `record` carries outside the closed set. */
  rejectUnknownKeys(
    record: Record<string, unknown>,
    keys: readonly string[],
    pathPrefix: string,
    message: (key: string) => string,
  ): void {
    for (const key of Object.keys(record)) {
      if (!keys.includes(key)) this.issue(pathPrefix + "." + key, message(key));
    }
  }

  /** Read one field exactly once, even when the record is accessor-backed. */
  readField(key: string): unknown {
    return this.record[key];
  }

  /** A required non-empty text field; invalid reads record one issue. */
  requiredText(key: string, invalidMessage: (raw: unknown) => string): string {
    const raw = this.readField(key);
    const value = nonEmptyString(raw);
    if (value !== undefined) return value;
    this.issue("$." + key, invalidMessage(raw));
    return "";
  }

  /** An optional non-empty text field; `undefined` means absent. */
  optionalText(
    key: string,
    invalidMessage: (raw: unknown) => string,
  ): string | undefined {
    const raw = this.readField(key);
    if (raw === undefined) return undefined;
    const value = nonEmptyString(raw);
    if (value !== undefined) return value;
    this.issue("$." + key, invalidMessage(raw));
    return undefined;
  }

  /**
   * An optional list of non-empty strings, read once in element order.
   *
   * `present` distinguishes an absent key from an empty list so callers keep
   * their own presence rule for the normalized result.
   */
  stringList(
    key: string,
    messages: {
      readonly notArray: (raw: unknown) => string;
      readonly element: (index: number, raw: unknown) => string;
    },
  ): { readonly present: boolean; readonly values: string[] } {
    const raw = this.readField(key);
    if (raw === undefined) return { present: false, values: [] };
    if (!Array.isArray(raw)) {
      this.issue("$." + key, messages.notArray(raw));
      return { present: true, values: [] };
    }
    const values: string[] = [];
    raw.forEach((entry, index) => {
      const value = nonEmptyString(entry);
      if (value !== undefined) {
        values.push(value);
        return;
      }
      this.issue(`$.${key}[${index}]`, messages.element(index, entry));
    });
    return { present: true, values };
  }
}

export interface ClosedEnvelopeSpec<C extends string, T> {
  readonly code: C;
  /** The exact closed key set the envelope accepts. */
  readonly keys: readonly string[];
  /** The diagnostic for a value that is not a record at all. */
  readonly rootMessage: (value: unknown) => string;
  /** The diagnostic for a key outside `keys`. */
  readonly unknownKeyMessage: (key: string) => string;
  /** The subject in "the <subject> could not be read (<error>)". */
  readonly catchSubject: string;
  readonly read: (envelope: ClosedEnvelope<C>) => ClosedEnvelopeOutcome<T>;
}

/**
 * Read an untrusted value as a closed envelope.
 *
 * TOTAL: the record check, the unknown-key rejection and every field read sit
 * inside one containment boundary, so a throwing property access becomes the
 * root malformed issue instead of escaping to the caller.
 */
export function readClosedEnvelope<C extends string, T>(
  value: unknown,
  spec: ClosedEnvelopeSpec<C, T>,
): ClosedEnvelopeReading<C, T> {
  try {
    if (!isRecord(value)) {
      return {
        kind: "malformed",
        issues: [{ code: spec.code, path: "$", message: spec.rootMessage(value) }],
      };
    }
    const envelope = new ClosedEnvelope(spec.code, value);
    envelope.rejectUnknownKeys(value, spec.keys, "$", spec.unknownKeyMessage);
    const outcome = spec.read(envelope);
    if (!outcome.ok || envelope.hasIssues) {
      return { kind: "malformed", issues: envelope.collectedIssues };
    }
    return { kind: "ok", value: outcome.value };
  } catch (error) {
    return {
      kind: "malformed",
      issues: [
        {
          code: spec.code,
          path: "$",
          message:
            "the " +
            spec.catchSubject +
            " could not be read (" +
            errorText(error) +
            ")",
        },
      ],
    };
  }
}

