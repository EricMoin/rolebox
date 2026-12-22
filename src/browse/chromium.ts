import { accessSync, constants, statSync, globSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, parse, basename } from "node:path";

const requireHere = createRequire(import.meta.url);

function executable(file: string): boolean {
  try {
    accessSync(file, constants.X_OK);
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

// Only fixed system locations. Never resolve a browser from PATH, cwd or tool input.
function systemBrowsers(): string[] {
  switch (process.platform) {
    case "darwin": return [
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
    ];
    case "linux": return ["/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser"];
    case "win32": return ["C:/Program Files/Google/Chrome/Application/chrome.exe"];
    default: return [];
  }
}

// Playwright may install the headless shell alone. Match the exact revision,
// not an arbitrary cache directory left behind by an older Playwright.
function hasShell(full: string): boolean {
  for (let dir = dirname(full); dir !== parse(dir).root; dir = dirname(dir)) {
    const revision = /^chromium-(\d+)$/.exec(basename(dir))?.[1];
    if (!revision) continue;
    const cwd = join(dirname(dir), "chromium_headless_shell-" + revision);
    try {
      return globSync("*/{chrome-headless-shell,headless_shell}{,.exe}", { cwd })
        .some(path => executable(join(cwd, path)));
    } catch { return false; }
  }
  return false;
}

export function chromiumSource(headless = true, system = systemBrowsers(), full?: string) {
  if (full === undefined) {
    try { full = requireHere("playwright").chromium.executablePath(); }
    catch { return undefined; }
  }
  if (full && headless && hasShell(full)) return { source: "playwright-shell" };
  if (full && executable(full)) return { source: "playwright", executablePath: full };
  const executablePath = system.find(executable);
  return executablePath ? { source: "system", executablePath } : undefined;
}

export function chromiumOptions(headless: boolean) {
  const executablePath = chromiumSource(headless)?.executablePath;
  return { chromiumSandbox: true, ...(executablePath ? { executablePath } : {}) };
}
