/**
 * One rolebox Tool-call row, registered for every rolebox wire tool name in the
 * host's keyed `tool.call.toolview` slot.
 *
 * The slot hands the row the call's stage (`preparing` / `start` / `result`),
 * the raw arguments and the settled content — NOT any host presentation view
 * (the Web client does not consume `presentCall`). Everything this row says is
 * therefore derived locally:
 *
 *   - the TITLE is the descriptor's localized action + object, rendered in the
 *     running or completed tense from `phase` ("正在声明图结构" / "已声明图结构");
 *   - the SUMMARY is the descriptor's salient argument (graph id + node/edge
 *     counts, a URL, a coordinate) and never echoes a payload that may hold a
 *     secret (`computer_type` / `browse_type` typed text);
 *   - the DETAILS body is the raw argument JSON and the result text, so the row
 *     stays inspectable without opening the session log.
 *
 * `t` is the namespace seat the slot synthesizes for entries registered with
 * `locale`; it follows the active dsh UI locale. The English dictionary is the
 * fallback when a host composes no locale service.
 *
 * @module
 */

import { useState } from "react";
import { TOOL_DESCRIPTORS } from "./tool-view-descriptors.ts";
import type { RoleboxToolViewProps, ToolCallBlockLike } from "./tool-view-contract.ts";
import { ToolViewIcon } from "./tool-view-icons.tsx";
import { toolViewClasses as css } from "./tool-view-css.ts";
import { en } from "./tool-view-locales.ts";
import { renderLoadingSpinner } from "./loading-indicator.tsx";

export type { RoleboxToolViewProps, ToolCallBlockLike } from "./tool-view-contract.ts";

/** Longest result body rendered in the disclosure before clipping. */
const RESULT_CLIP = 4000;

/** Locale-free fallback: interpolate the English dictionary directly. */
function fallbackTranslate(key: string, params?: Record<string, unknown>): string {
  const template = en[key] ?? key;
  if (params === undefined) return template;
  return template.replace(/\{(\w+)\}/g, (match, name: string) =>
    name in params ? String(params[name]) : match);
}

/** First line of a value, clipped for one row. */
function firstLine(value: string, max = 120): string {
  const line = value.split("\n")[0] ?? "";
  const trimmed = line.trim();
  return trimmed.length > max ? `${trimmed.slice(0, max - 1)}…` : trimmed;
}

/** Parse the call's argument JSON; a replay may carry malformed text. */
function parsedArgs(props: RoleboxToolViewProps): Record<string, unknown> | undefined {
  const raw = props.phase === "result"
    ? props.block.call?.argsRaw
    : props.phase === "start" ? props.block.argsRaw : undefined;
  if (typeof raw !== "string" || raw.trim() === "") return undefined;
  try {
    const value: unknown = JSON.parse(raw);
    return value !== null && typeof value === "object" && !Array.isArray(value)
      ? value as Record<string, unknown>
      : undefined;
  } catch {
    return undefined;
  }
}

/** First present string argument, skipping payload fields that may hold secrets. */
function genericSummary(args: Readonly<Record<string, unknown>>): string | undefined {
  for (const [key, value] of Object.entries(args)) {
    if (key === "text" || key === "content" || key === "typed") continue;
    if (typeof value === "string" && value.trim() !== "") return firstLine(value);
  }
  return undefined;
}

/** Cheap presence probe: does the block carry any displayable result text? */
function hasResultContent(block: ToolCallBlockLike): boolean {
  if (block.error !== undefined) return true;
  for (const part of block.content ?? []) {
    if (part.type === "text") {
      if (/\S/.test(part.text ?? "")) return true;
    } else {
      return true;
    }
  }
  return false;
}

/**
 * Flatten a settled result's content to display text, clipping BEFORE joining
 * so a huge transcript result never allocates its full joined string. The
 * result is at most `limit` characters plus the ellipsis marker line.
 */
export function clippedResultText(block: ToolCallBlockLike, limit = RESULT_CLIP): string {
  const parts = block.content ?? [];
  const rawBudget = limit + 1;
  let raw = "";
  let complete = true;
  for (let index = 0; index < parts.length; index += 1) {
    if (index > 0) {
      if (raw.length >= rawBudget) {
        complete = false;
        break;
      }
      raw += "\n";
    }
    if (raw.length >= rawBudget) {
      complete = false;
      break;
    }
    const part = parts[index]!;
    const piece = part.type === "text" ? part.text ?? "" : JSON.stringify(part);
    const room = rawBudget - raw.length;
    if (piece.length > room) {
      raw += piece.slice(0, room);
      complete = false;
      break;
    }
    raw += piece;
  }
  const text = raw.trim();
  if (text === "") {
    return block.error === undefined ? "" : `${block.error.name}: ${block.error.code}`;
  }
  if (!complete || text.length > limit) {
    return (text.length > limit ? text.slice(0, limit) : text) + "\n…";
  }
  return text;
}

/** First non-whitespace line of a result, bounded for the collapsed error row. */
function resultFirstLine(block: ToolCallBlockLike): string {
  for (const part of block.content ?? []) {
    const piece = part.type === "text" ? part.text ?? "" : JSON.stringify(part);
    const start = piece.search(/\S/);
    if (start === -1) continue;
    const sample = piece.slice(start, start + 256);
    const newline = sample.indexOf("\n");
    const lineSample = newline === -1 ? sample : sample.slice(0, newline);
    if (lineSample.trim() !== "") return firstLine(lineSample);
  }
  return "";
}

/** The raw argument JSON string for the current phase, if present. */
function rawArgsOf(props: RoleboxToolViewProps): string | undefined {
  const raw = props.phase === "result" ? props.block.call?.argsRaw : props.block.argsRaw;
  return typeof raw === "string" && raw.trim() !== "" ? raw : undefined;
}

/** Pretty-print the raw arguments for the details body (only while open). */
function prettyArgs(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  try {
    return JSON.stringify(JSON.parse(raw), null, 2);
  } catch {
    return raw;
  }
}

/**
 * Render one rolebox tool call as a host-shaped transcript row.
 * @param props - slot owner share for this call (stage, arguments, result, `t`).
 * @returns the row, its optional error line, and the disclosure body.
 */
export function RoleboxToolRow(props: RoleboxToolViewProps) {
  const [open, setOpen] = useState(false);
  const t = props.t ?? fallbackTranslate;
  const descriptor = TOOL_DESCRIPTORS[props.toolName];
  const running = props.phase !== "result";
  const failed = props.phase === "result" && props.block.isError === true;
  const args = parsedArgs(props);
  const summary = (args === undefined ? undefined : descriptor?.summarize?.(args, t)) ??
    (args === undefined ? undefined : genericSummary(args));
  const title = descriptor === undefined
    ? props.toolName
    : running
      ? t("title.run", { verb: t(`verb.${descriptor.verb}.run`), noun: t(`noun.${descriptor.noun}`) })
      : t("title.done", { verb: t(`verb.${descriptor.verb}.done`), noun: t(`noun.${descriptor.noun}`) });
  const rawArgs = rawArgsOf(props);
  const hasDetails = rawArgs !== undefined || (props.phase === "result" && hasResultContent(props.block));
  const state = running ? "running" : failed ? "error" : "ok";
  const errorLine = failed
    ? resultFirstLine(props.block) ||
      `${props.block.error?.name ?? "Error"}: ${props.block.error?.code ?? ""}`
    : undefined;
  // Details are built lazily only when the row is open; collapsed rows pay no
  // O(result bytes) string allocation.
  const argsBody = open && hasDetails ? prettyArgs(rawArgs) : undefined;
  const body = open && hasDetails && props.phase === "result"
    ? clippedResultText(props.block)
    : "";
  return (
    <div className={css.row} data-tool={props.toolName} data-state={state} data-open={open ? "true" : "false"}>
      <button
        type="button"
        className={css.head}
        aria-expanded={open}
        title={hasDetails ? t(open ? "details.hide" : "details.show") : undefined}
        disabled={!hasDetails}
        onClick={() => setOpen(!open)}
      >
        <ToolViewIcon icon={descriptor?.icon ?? "sparkle"} />
        <span className={css.title} title={title}>{title}</span>
        {summary === undefined ? null : <span className={css.summary} title={summary}>{summary}</span>}
        <span className={css.state}>
          {running
            ? renderLoadingSpinner()
            : <svg
                className={css.chevron}
                viewBox="0 0 16 16"
                width={12}
                height={12}
                fill="none"
                stroke="currentColor"
                strokeWidth={1.6}
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <path d="m6 3.5 4.5 4.5L6 12.5" />
              </svg>}
        </span>
      </button>
      {errorLine === undefined ? null : <p className={css.error} title={errorLine}>{errorLine}</p>}
      {open && hasDetails ? (
        <div className={css.details}>
          {argsBody === undefined ? null : (
            <section className={css.section}>
              <h4 className={css.sectionLabel}>{t("details.args")}</h4>
              <pre className={css.pre}>{argsBody}</pre>
            </section>
          )}
          {body === "" ? null : (
            <section className={css.section}>
              <h4 className={css.sectionLabel}>{t(failed ? "details.error" : "details.result")}</h4>
              <pre className={css.pre}>{body}</pre>
            </section>
          )}
        </div>
      ) : null}
    </div>
  );
}
