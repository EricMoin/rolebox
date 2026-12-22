import { existsSync, readFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { roleboxDataDir } from "../platform/paths.ts";
import { compareVersions } from "./support/version.ts";
import { escapeForDisplay } from "./display-safety.ts";
import { ansiPalette } from "./support/color.ts";
import { writeStderrRaw } from "./support/output.ts";
import { isCiEnvironment, isColorSupported, isDumbTerminal } from "./support/terminal.ts";
import { displayWidth, padDisplayEnd, padDisplayStart } from "../utils/text-format.ts";

// ── Constants ────────────────────────────────────────────────────

const CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000; // 24 hours
const NPM_REGISTRY_URL = "https://registry.npmjs.org/rolebox/latest";
const FETCH_TIMEOUT_MS = 3000; // Bounds the detached background refresh
const MAX_VERSION_LENGTH = 128;
const MAX_DISPLAY_VERSION_WIDTH = 24;

/** Environment variable that disables both the notice and background refresh. */
export const UPDATE_CHECK_DISABLE_ENV = "ROLEBOX_NO_UPDATE_CHECK";

// ── Cache ────────────────────────────────────────────────────────

interface VersionCache {
  latestVersion: string;
  checkedAt: string;
}

function getCacheFile(): string {
  return join(roleboxDataDir(), "cache", "version-check.json");
}

function readCache(): VersionCache | null {
  try {
    const file = getCacheFile();
    if (!existsSync(file)) return null;
    const data = JSON.parse(readFileSync(file, "utf-8")) as Partial<VersionCache> | null;
    if (
      data === null ||
      typeof data !== "object" ||
      typeof data.latestVersion !== "string" ||
      data.latestVersion.trim().length === 0 ||
      data.latestVersion.length > MAX_VERSION_LENGTH ||
      typeof data.checkedAt !== "string"
    ) {
      return null;
    }
    return { latestVersion: data.latestVersion, checkedAt: data.checkedAt };
  } catch {
    return null;
  }
}

/**
 * Detached best-effort cache refresh.
 *
 * The command never awaits the network: it spawns a short-lived helper and
 * unrefs it, so a slow or unreachable registry can neither delay completion
 * nor keep the process alive. The helper writes a validated cache entry only
 * after a successful fetch, bounded by the same 3 s timeout the old inline
 * fetch used.
 */
function startBackgroundRefresh(cacheFile: string): void {
  const script = [
    'const fs=require("node:fs"),path=require("node:path");',
    'const cacheFile=process.env.ROLEBOX_UPDATE_CACHE_FILE;',
    'const url=process.env.ROLEBOX_UPDATE_REGISTRY_URL;',
    'const timeoutMs=Number(process.env.ROLEBOX_UPDATE_TIMEOUT_MS)||3000;',
    'if(!cacheFile||!url)process.exit(0);',
    '(async()=>{',
    'const controller=new AbortController();',
    'const timer=setTimeout(()=>controller.abort(),timeoutMs);',
    'try{',
    'const response=await fetch(url,{headers:{Accept:"application/json"},signal:controller.signal});',
    'if(!response.ok)return;',
    'const data=await response.json();',
    'const latestVersion=data&&typeof data.version==="string"?data.version.trim():"";',
    'if(!latestVersion||latestVersion.length>128)return;',
    'const dir=path.dirname(cacheFile);',
    'fs.mkdirSync(dir,{recursive:true,mode:0o700});',
    'const tmp=cacheFile+"."+process.pid+".tmp";',
    'fs.writeFileSync(tmp,JSON.stringify({latestVersion,checkedAt:new Date().toISOString()}),{encoding:"utf8",mode:0o600});',
    'fs.renameSync(tmp,cacheFile);',
    '}catch{}finally{clearTimeout(timer);}',
    '})();',
  ].join("");
  try {
    const child = spawn(process.execPath, ["-e", script], {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
      env: {
        ...process.env,
        ROLEBOX_UPDATE_CACHE_FILE: cacheFile,
        ROLEBOX_UPDATE_REGISTRY_URL: NPM_REGISTRY_URL,
        ROLEBOX_UPDATE_TIMEOUT_MS: String(FETCH_TIMEOUT_MS),
      },
    });
    child.on("error", () => {
      // Refresh is best-effort; a spawn failure must never reach the command.
    });
    child.unref();
  } catch {
    // Best-effort only.
  }
}

// ── Notice eligibility and rendering ─────────────────────────────

/** Whether the user disabled update checks with the documented env switch. */
export function isUpdateCheckDisabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env[UPDATE_CHECK_DISABLE_ENV]);
}

/**
 * Whether the update notice may be written: an interactive terminal, not CI
 * or a dumb terminal, and not opted out.
 */
export function shouldShowUpdateNotice(
  env: NodeJS.ProcessEnv = process.env,
  isTTY: boolean = Boolean(process.stderr.isTTY),
): boolean {
  if (isUpdateCheckDisabled(env)) return false;
  if (!isTTY) return false;
  if (isCiEnvironment(env)) return false;
  if (isDumbTerminal(env)) return false;
  return true;
}

/**
 * Whether ANSI styling is enabled for the notice. Follows the shared terminal
 * color policy for stderr (`NO_COLOR`, `CI`, `TERM=dumb` and non-TTY disable).
 */
export function isColorEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return isColorSupported(process.stderr, env);
}

/**
 * Render the update notice for a human terminal, or `null` when no newer
 * version exists. Remote version text is escaped and width-bounded before it
 * can reach the terminal.
 */
export function formatUpdateNotice(
  currentVersion: string,
  latestVersion: string,
  options: { color?: boolean } = {},
): string | null {
  if (typeof latestVersion !== "string" || typeof currentVersion !== "string") return null;
  if (compareVersions(latestVersion, currentVersion) <= 0) return null;

  const currentText = truncateDisplay(escapeForDisplay(currentVersion), MAX_DISPLAY_VERSION_WIDTH);
  const latestText = truncateDisplay(escapeForDisplay(latestVersion), MAX_DISPLAY_VERSION_WIDTH);

  const color = options.color !== false;
  if (!color) {
    return (
      `\nUpdate available! ${currentText} \u2192 ${latestText}\n` +
      "Run `npm install rolebox` to update\n\n"
    );
  }

  const styles = ansiPalette(true);
  const title = `${styles.bold(styles.yellow("Update available!"))} ${styles.dim(currentText)} \u2192 ${styles.bold(styles.green(latestText))}`;
  const command = `Run ${styles.cyan(styles.bold("npm install rolebox"))} to update`;
  const boxWidth = Math.max(46, displayWidth(title) + 2, displayWidth(command) + 2);
  const border = styles.yellow("\u2503");
  const line = styles.yellow("\u2501".repeat(boxWidth));

  const lines = [
    "",
    styles.yellow("\u250f") + line + styles.yellow("\u2513"),
    border + " ".repeat(boxWidth) + border,
    border + centerPad(title, boxWidth) + border,
    border + " ".repeat(boxWidth) + border,
    border + centerPad(command, boxWidth) + border,
    border + " ".repeat(boxWidth) + border,
    styles.yellow("\u2517") + line + styles.yellow("\u251b"),
    "",
    "",
  ];
  return lines.join("\n");
}

function truncateDisplay(text: string, maxWidth: number): string {
  if (displayWidth(text) <= maxWidth) return text;
  let result = "";
  for (const ch of text) {
    if (displayWidth(result + ch) > maxWidth - 1) break;
    result += ch;
  }
  return result + "\u2026";
}

// ── Version Check ────────────────────────────────────────────────

/**
 * Show the update notice from cached data and schedule a detached cache
 * refresh when stale. Never awaits a network fetch, never writes to stdout,
 * and silently skips everything outside an eligible human terminal session.
 * Never throws — all failures are swallowed.
 */
export function checkForUpdate(currentVersion: string): void {
  try {
    if (!shouldShowUpdateNotice()) return;

    const cache = readCache();
    const now = Date.now();
    if (cache) {
      const cachedAt = new Date(cache.checkedAt).getTime();
      if (!isNaN(cachedAt) && now - cachedAt >= 0 && now - cachedAt < CHECK_INTERVAL_MS) {
        const notice = formatUpdateNotice(currentVersion, cache.latestVersion, {
          color: isColorEnabled(),
        });
        if (notice) writeStderrRaw(notice);
        return;
      }
    }

    // Missing or stale cache: refresh off the command's critical path.
    startBackgroundRefresh(getCacheFile());
  } catch {
    // Never throw — version check is best-effort, must not break CLI.
  }
}

/**
 * Center-pad a string (accounting for ANSI escape codes in visible length).
 *
 * Composed from the canonical `padDisplayStart` + `padDisplayEnd` so the
 * padding uses the same display-width model as every other surface.
 */
function centerPad(text: string, width: number): string {
  const textWidth = displayWidth(text);
  const left = Math.floor(Math.max(0, width - textWidth) / 2);
  const centered = padDisplayStart(text, textWidth + left);
  return padDisplayEnd(centered, width);
}
