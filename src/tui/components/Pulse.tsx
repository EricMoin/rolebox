/**
 * TUI pulse / health status components.
 *
 * @module
 */

/** @jsxImportSource @opentui/solid */
import type { RGBA } from "@opentui/core";
import type { ThemeColors, HealthState } from "../helpers.ts";
import { rgbaToCSS, BOLD, DIM, DIM_ITALIC, G_RUNNING, G_PENDING, G_ERROR, G_SUB, truncate } from "../helpers.ts";
import { INDENT } from "../layout.ts";
import { scopeHintLines } from "../logic.ts";
import type { SessionScopeProblem } from "../../utils/session-scope.ts";

// ── Health display ───────────────────────────────────────────────────────

export function healthDisplay(
  h: HealthState | null,
  c: ThemeColors,
): { glyph: string; label: string; color: RGBA; glyphBold: boolean; labelBold: boolean } | null {
  if (h === null) return null;
  switch (h) {
    case "ACTIVE":  return { glyph: G_RUNNING, label: "ACTIVE",  color: c.info,    glyphBold: true,  labelBold: true };
    case "IDLE":    return { glyph: G_PENDING, label: "IDLE",    color: c.warning, glyphBold: false, labelBold: true };
    case "ERROR":   return { glyph: G_ERROR,   label: "ERROR",   color: c.error,   glyphBold: true,  labelBold: true };
    case "NO_STATE":return { glyph: G_ERROR,   label: "NO STATE",color: c.error,   glyphBold: true,  labelBold: true };
    case "STALE":   return { glyph: G_ERROR,   label: "STALE",   color: c.error,   glyphBold: true,  labelBold: true };
  }
}

// ── Render: Pulse ────────────────────────────────────────────────────────

export function renderPulse(props: {
  c: ThemeColors;
  hd: ReturnType<typeof healthDisplay>;
  active: number;
  limit: number;
  queued: number;
  showConcurrency: boolean;
}) {
  const { c, hd, active, limit, queued, showConcurrency } = props;
  if (!hd) return null;

  return (
    <>
      <text>
        <span style={{ fg: rgbaToCSS(hd.color), attributes: hd.glyphBold ? BOLD : 0 }}>{hd.glyph}</span>
        <span style={{ fg: rgbaToCSS(hd.color), attributes: hd.labelBold ? BOLD : 0 }}>{" " + hd.label}</span>
      </text>
      {showConcurrency && (
        <text>
          <span style={{ fg: rgbaToCSS(c.textMuted), attributes: DIM }}>{INDENT + "concurrency: "}</span>
          <span style={{ fg: rgbaToCSS(c.textMuted), attributes: DIM }}>{String(active)}</span>
          <span style={{ fg: rgbaToCSS(c.textMuted), attributes: DIM }}>{"/"}</span>
          <span style={{ fg: rgbaToCSS(c.textMuted), attributes: DIM }}>{String(limit)}</span>
          {queued > 0 && (
            <>
              <span style={{ fg: rgbaToCSS(c.textMuted), attributes: DIM }}>{" " + G_SUB + " "}</span>
              <span style={{ fg: rgbaToCSS(c.warning), attributes: DIM }}>{String(queued)}</span>
              <span style={{ fg: rgbaToCSS(c.textMuted), attributes: DIM }}>{"q"}</span>
            </>
          )}
        </text>
      )}
    </>
  );
}

// ── Render: Stale hint ──────────────────────────────────────────────────

function firstLine(value: string | undefined, max = 120): string | undefined {
  const line = value?.split(/\r?\n/, 1)[0]?.trim();
  if (line === undefined || line === "") return undefined;
  return truncate(line, max);
}

export function renderStaleHint(props: { c: ThemeColors; isStale: boolean; reason?: string }) {
  if (!props.isStale) return null;
  const c = props.c;
  const reason = firstLine(props.reason);
  return (
    <>
      <text fg={rgbaToCSS(c.textMuted)} attributes={DIM_ITALIC}>{"data may be outdated"}</text>
      {reason !== undefined && (
        <text fg={rgbaToCSS(c.textMuted)} attributes={DIM_ITALIC}>{truncate(reason, 38)}</text>
      )}
    </>
  );
}

/** Show why the last refresh failed when no snapshot is available. */
export function renderRefreshError(props: { c: ThemeColors; reason: string }) {
  const reason = firstLine(props.reason);
  if (reason === undefined) return null;
  return (
    <text fg={rgbaToCSS(props.c.error)} attributes={DIM_ITALIC}>
      {"refresh failed: " + truncate(reason, 26)}
    </text>
  );
}

// ── Render: Scope-incomplete hint ───────────────────────────────────────

export function renderScopeHint(props: { c: ThemeColors; problems: readonly SessionScopeProblem[] }) {
  const lines = scopeHintLines(props.problems);
  if (lines.length === 0) return null;
  const c = props.c;
  return (
    <>
      <text fg={rgbaToCSS(c.warning)} attributes={DIM_ITALIC}>{lines[0]}</text>
      {lines.slice(1).map((line) => (
        <text fg={rgbaToCSS(c.textMuted)} attributes={DIM_ITALIC}>{line}</text>
      ))}
    </>
  );
}

// ── Render: No state body ───────────────────────────────────────────────

export function renderNoStateBody(props: { c: ThemeColors; show: boolean }) {
  if (!props.show) return null;
  const c = props.c;
  return (
    <>
      <text fg={rgbaToCSS(c.textMuted)} attributes={DIM_ITALIC}>{"No .rolebox/state found"}</text>
      <text fg={rgbaToCSS(c.textMuted)} attributes={DIM_ITALIC}>{"Run rolebox to init"}</text>
    </>
  );
}
