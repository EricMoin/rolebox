import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const repository = fileURLToPath(new URL("../", import.meta.url));
const npmCli = process.env.npm_execpath;
assert(npmCli, "Run package acceptance with npm run test:package");
const scratch = await mkdtemp(join(process.env.RUNNER_TEMP || tmpdir(), "rolebox-package-test-"));
const environment: NodeJS.ProcessEnv = { ...process.env, NODE_OPTIONS: "", CI: "1", ROLEBOX_NO_WELCOME: "1" };
environment.ROLEBOX_CONFIG_DIR = join(scratch, "config");
environment.ROLEBOX_DATA_DIR = join(scratch, "data");
environment.ROLEBOX_LOG_DIR = join(scratch, "logs");
environment.XDG_CONFIG_HOME = join(scratch, "harnesses");
environment.PI_CODING_AGENT_DIR = join(scratch, "pi");
environment.DSH_HOME = join(scratch, "dsh");
environment.CODEX_HOME = join(scratch, "codex");
environment.ANTIGRAVITY_CONFIG_DIR = join(scratch, "antigravity");

// Nested npm reads the original allow-scripts policy from its configuration file.
for (const key of Object.keys(environment)) if (/^npm_config_allow_scripts$/i.test(key)) delete environment[key];

function command(program: string, args: string[], cwd: string, timeout = 120_000): string {
  const result = spawnSync(program, args, {
    cwd, env: environment, encoding: "utf8", timeout,
    maxBuffer: 8 * 1024 * 1024,
  });
  const diagnostic = [result.stdout, result.stderr].filter(Boolean).join("\n");
  if (result.error) throw new Error(`${args[0] ?? program} failed: ${result.error.message}\n${diagnostic}`, { cause: result.error });
  if (result.status !== 0) throw new Error(`${program} failed (${result.status}): ${diagnostic}`);
  return result.stdout;
}

let verificationError: unknown;
try {
  const packedProject = join(scratch, "source");
  const consumer = join(scratch, "consumer");
  await mkdir(packedProject);
  await mkdir(consumer);
  await mkdir(join(environment.XDG_CONFIG_HOME!, "opencode"), { recursive: true });
  await mkdir(environment.DSH_HOME!, { recursive: true });
  for (const path of ["package.json", "README.md", "LICENSE", "dist", "dsh", "examples", "functions", "skills", "scripts/npm-readme.ts"]) {
    await cp(join(repository, path), join(packedProject, path), { recursive: true });
  }
  await symlink(join(repository, "node_modules"), join(packedProject, "node_modules"), process.platform === "win32" ? "junction" : "dir");
  const gitDirectory = command("git", ["rev-parse", "--absolute-git-dir"], repository).trim();
  await symlink(gitDirectory, join(packedProject, ".git"), process.platform === "win32" ? "junction" : "dir");
  const packed = command(process.execPath, [npmCli, "pack", "--json", "--pack-destination", scratch], packedProject);
  const manifest = JSON.parse(packed.slice(packed.indexOf("[\n"), packed.lastIndexOf("]") + 1)) as Array<{ filename: string; files: Array<{ path: string }> }>;
  const archive = join(scratch, manifest[0]!.filename);
  for (const legacy of ["pi-extension", "dsh-plugin"]) {
    for (const suffix of [".js", ".d.ts", ".js.map", ".d.ts.map"]) {
      assert(
        !existsSync(join(packedProject, "dist", `${legacy}${suffix}`)),
        `legacy alias artifact must not be built: dist/${legacy}${suffix}`,
      );
    }
  }
  assert(manifest[0]!.files.some(file => file.path === "dist/cli/main.js"));
  assert(manifest[0]!.files.some(file => file.path === "dist/entries/pi.js"));
  assert(manifest[0]!.files.some(file => file.path === "dist/entries/dsh.js"));
  assert(manifest[0]!.files.some(file => file.path === "dist/entries/antigravity.js"));
  assert(
    !manifest[0]!.files.some(file => /^dist\/(?:pi-extension|dsh-plugin)(?:\.|$)/.test(file.path)),
    "legacy entry alias artifacts must not be packed",
  );
  assert(manifest[0]!.files.some(file => file.path === "dist/platform/adapters/antigravity/hooks/hook-runner.js"));
  for (const moduleName of ["launcher-process", "relay-process"]) {
    assert(manifest[0]!.files.some(file => file.path === `dist/platform/adapters/codex/desktop/${moduleName}.js`));
  }
  assert(!manifest[0]!.files.some(file => file.path.startsWith("dist/entries/codex-desktop-")));
  assert(manifest[0]!.files.some(file => file.path === "skills/rolebox-config/SKILL.md"));
  assert(manifest[0]!.files.some(file => file.path === "skills/rolebox-config/references/roles.md"));
  assert(manifest[0]!.files.some(file => file.path === "functions/plan.md"));
  assert(manifest[0]!.files.some(file => file.path === "functions/execute.md"));
  assert(manifest[0]!.files.some(file => file.path.startsWith("examples/") && file.path !== "examples/.DS_Store"));
  assert(!manifest[0]!.files.some(file => /(?:bun\.lock|bunfig|patch-opentui)/.test(file.path)));
  const maps = manifest[0]!.files.filter(file => file.path.endsWith(".map"));
  assert(maps.length > 0, "source maps should be published");
  assert(!maps.some(file => file.path.endsWith(".d.ts.map")), "declaration maps must not point at unpublished sources");
  assert(
    maps.every(file => file.path.endsWith(".js.map") || file.path.endsWith(".jsx.map")),
    "only JavaScript source maps may be published",
  );
  const bin = await readFile(join(packedProject, "dist/cli/main.js"), "utf8");
  assert(bin.startsWith("#!/usr/bin/env node\n"));
  await writeFile(join(consumer, "package.json"), JSON.stringify({ private: true, type: "module" }));
  const development = JSON.parse(await readFile(join(repository, "package.json"), "utf8")).devDependencies as Record<string, string>;
  const peers = ["@opencode/plugin", "@opentui/core", "@opentui/solid", "solid-js", "@earendil-works/pi-coding-agent"].map(name => `${name}@${development[name]}`);
  command(process.execPath, [npmCli, "install", "--omit=optional", "--no-audit", "--no-fund", "--prefer-offline", "--foreground-scripts", "--loglevel=verbose", archive, ...peers], consumer, 300_000);
  const installedSkill = join(environment.XDG_CONFIG_HOME!, "opencode", "skills", "rolebox-config");
  assert.equal(
    await readFile(join(installedSkill, "SKILL.md"), "utf8"),
    await readFile(join(consumer, "node_modules/rolebox/skills/rolebox-config/SKILL.md"), "utf8"),
  );
  assert((await readFile(join(installedSkill, "references/roles.md"), "utf8")).length > 0);
  const installedDshSkill = join(environment.DSH_HOME!, "skills", "rolebox-config");
  assert.equal(
    await readFile(join(installedDshSkill, "SKILL.md"), "utf8"),
    await readFile(join(consumer, "node_modules/rolebox/skills/rolebox-config/SKILL.md"), "utf8"),
  );
  assert((await readFile(join(installedDshSkill, "references/configuration.md"), "utf8")).length > 0);
  for (const file of maps) {
    const mapPath = file.path;
    const map = JSON.parse(await readFile(join(consumer, "node_modules/rolebox", mapPath), "utf8")) as {
      sources?: unknown;
      sourcesContent?: unknown;
    };
    assert(Array.isArray(map.sources) && map.sources.length > 0, `${mapPath} must list sources`);
    assert(
      Array.isArray(map.sourcesContent) && map.sourcesContent.length === map.sources.length,
      `${mapPath} must embed sourcesContent (inlineSources) so the map is self-contained`,
    );
    assert(
      map.sourcesContent.every(content => typeof content === "string" && content.length > 0),
      `${mapPath} sourcesContent must contain the original source`,
    );
  }
  const codexRole = join(environment.CODEX_HOME!, "rolebox", "reviewer");
  await mkdir(codexRole, { recursive: true });
  await writeFile(join(codexRole, "role.yaml"), "name: Reviewer\ndescription: Reviews changes.\nprompt: Review with evidence.\nmodel: native-review-model\n");
  const agyRole = join(environment.ANTIGRAVITY_CONFIG_DIR!, "rolebox", "reviewer");
  await mkdir(agyRole, { recursive: true });
  await writeFile(join(agyRole, "role.yaml"), "name: Reviewer\ndescription: Reviews changes.\nprompt: Review with evidence.\nmodel: pro\n");
  const probe = join(consumer, "probe.mjs");
  await writeFile(probe, `
    import assert from "node:assert/strict";
    import { createRequire } from "node:module";
    import { spawn } from "node:child_process";
    import { createInterface } from "node:readline";
    import { readFile } from "node:fs/promises";
    import { join } from "node:path";
    import { pathToFileURL } from "node:url";
    import { startCodexMcpServer } from "rolebox/codex";
    import { startAntigravityMcpServer } from "rolebox/antigravity";
    const require = createRequire(import.meta.url);
    assert.equal(typeof startCodexMcpServer, "function");
    assert.equal(typeof startAntigravityMcpServer, "function");
    const manifest = require("rolebox/package.json");
    assert.equal(manifest.engines.node, ">=26.4.0");
    const rootModule = await import("rolebox");
    const serverModule = await import("rolebox/server");
    for (const entry of [rootModule.default, serverModule.default]) {
      assert.equal(entry.id, "rolebox");
      assert.equal(typeof entry.setup, "function");
      assert.equal("server" in entry, false);
      assert.equal("tui" in entry, false);
    }
    await import("rolebox/pi");
    await import("rolebox/dsh");
    console.log("packed ESM entries: PASS");
    for (const legacy of ["pi-extension.js", "dsh-plugin.js"]) {
      await assert.rejects(
        import(new URL("./node_modules/rolebox/dist/" + legacy, import.meta.url).href),
        (error) => Boolean(error && error.code === "ERR_MODULE_NOT_FOUND"),
        "legacy alias must not be published: " + legacy,
      );
    }
    console.log("packed legacy entry aliases absent: PASS");
    const packageUrl = pathToFileURL(require.resolve("rolebox/package.json"));
    const { darwinComputerUse } = await import(new URL("./dist/computer/drivers/darwin/index.js", packageUrl));
    const capture = darwinComputerUse.capturePlan({ path: "/tmp/capture.png", windowId: 42 }, {});
    assert.equal(typeof capture, "object");
    assert.match(capture.script, /function computerCaptureGeometry/);
    assert.match(capture.script, /function computerCompositeCapture/);
    assert.match(capture.script, /CGImageDestinationFinalize/);
    assert.equal(capture.argv.at(-1), capture.script);
    const { linuxComputerUse } = await import(new URL("./dist/computer/drivers/linux/index.js", packageUrl));
    const linuxEnvironment = { XDG_SESSION_TYPE: "x11", DISPLAY: ":0" };
    const linuxCapture = linuxComputerUse.capturePlan({ path: "/tmp/capture.png", windowId: 42 }, linuxEnvironment);
    assert.equal(typeof linuxCapture, "object");
    assert(linuxCapture.script.includes("read_geometry()"));
    assert.match(linuxCapture.script, /xrandr --listactivemonitors/);
    assert.equal(linuxCapture.argv[2], linuxCapture.script);
    const { win32ComputerUse } = await import(new URL("./dist/computer/drivers/win32/index.js", packageUrl));
    const windowsCapture = win32ComputerUse.capturePlan({ path: "capture.png", windowId: 42 }, {});
    assert.equal(typeof windowsCapture, "object");
    assert.match(windowsCapture.script, /public class RoleboxDisplayApi/);
    assert.match(windowsCapture.script, /Assert-RoleboxGeometry/);
    assert.match(windowsCapture.script, /CopyFromScreen/);
    assert.equal(windowsCapture.argv.at(-1), windowsCapture.script);
    console.log("packed native computer scripts: PASS");
    const child = spawn(process.execPath, ["node_modules/rolebox/dist/cli/main.js", "mcp"], { stdio: ["pipe", "pipe", "pipe"] });
    const waiting = new Map();
    const lines = createInterface({ input: child.stdout });
    lines.on("line", line => {
      const message = JSON.parse(line);
      if (waiting.has(message.id)) { waiting.get(message.id).resolve(message); waiting.delete(message.id); }
    });
    let diagnostic = "";
    child.stderr.on("data", chunk => { diagnostic += String(chunk); });
    const exited = new Promise(resolve => child.once("close", code => {
      for (const item of waiting.values()) item.reject(new Error("Packed MCP exited: " + diagnostic));
      resolve(code);
    }));
    const deadline = setTimeout(() => {
      for (const item of waiting.values()) item.reject(new Error("Packed MCP response timed out"));
      child.kill("SIGKILL");
    }, 15_000);
    const request = (id, method, params = {}) => new Promise((resolve, reject) => {
      waiting.set(id, { resolve, reject });
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\\n");
    });
    try {
      const initialized = await request(1, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "package-test", version: "1" } });
      assert(initialized.result.capabilities.tools);
      assert.deepEqual(initialized.result.capabilities.experimental["codex/sandbox-state"], {});
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\\n");
      const listed = await request(2, "tools/list");
      const names = new Set(listed.result.tools.map(tool => tool.name));
      for (const name of ["session_list", "session_read", "session_search", "session_info", "session_diff", "session_fork", "graph_declare", "graph_submit_outcome", "graph_status", "graph_audit", "graph_control"]) assert(names.has(name), "Missing packed Codex tool: " + name);
      const native = await readFile(join(process.env.CODEX_HOME, "agents", "rolebox--reviewer.toml"), "utf8");
      assert.match(native, /Review with evidence/);
      assert.deepEqual((await request(3, "ping")).result, {});
    } finally {
      child.stdin.end();
      assert.equal(await exited, 0);
      clearTimeout(deadline);
      lines.close();
    }
    console.log("packed Node MCP handshake, tool discovery and shutdown: PASS");
    const agyChild = spawn(process.execPath, ["node_modules/rolebox/dist/cli/main.js", "mcp", "--harness", "antigravity"], { stdio: ["pipe", "pipe", "pipe"] });
    const agyWaiting = new Map();
    const agyLines = createInterface({ input: agyChild.stdout });
    agyLines.on("line", line => {
      const message = JSON.parse(line);
      if (agyWaiting.has(message.id)) { agyWaiting.get(message.id).resolve(message); agyWaiting.delete(message.id); }
    });
    let agyDiagnostic = "";
    agyChild.stderr.on("data", chunk => { agyDiagnostic += String(chunk); });
    const agyExited = new Promise(resolve => agyChild.once("close", code => {
      for (const item of agyWaiting.values()) item.reject(new Error("Packed Antigravity MCP exited: " + agyDiagnostic));
      resolve(code);
    }));
    const agyDeadline = setTimeout(() => {
      for (const item of agyWaiting.values()) item.reject(new Error("Packed Antigravity MCP response timed out"));
      agyChild.kill("SIGKILL");
    }, 15_000);
    const agyRequest = (id, method, params = {}) => new Promise((resolve, reject) => {
      agyWaiting.set(id, { resolve, reject });
      agyChild.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\\n");
    });
    try {
      const agyInit = await agyRequest(1, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "package-test", version: "1" } });
      assert(agyInit.result.capabilities.tools);
      assert.equal(agyInit.result.capabilities.experimental, undefined);
      agyChild.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\\n");
      const agyListed = await agyRequest(2, "tools/list");
      const agyNames = new Set(agyListed.result.tools.map(tool => tool.name));
      for (const name of ["role_list", "role_current", "role_switch", "load_role_skill", "session_list", "session_read", "session_search", "session_info", "graph_declare", "graph_submit_outcome", "graph_wait", "graph_status", "graph_audit", "graph_control"]) assert(agyNames.has(name), "Missing packed Antigravity tool: " + name);
      const agyNative = await readFile(join(process.env.ANTIGRAVITY_CONFIG_DIR, "plugins", "rolebox", "agents", "rolebox--reviewer.md"), "utf8");
      assert.match(agyNative, /Review with evidence/);
      assert.match(agyNative, /model: pro/);
      assert.deepEqual((await agyRequest(3, "ping")).result, {});
    } finally {
      agyChild.stdin.end();
      assert.equal(await agyExited, 0);
      clearTimeout(agyDeadline);
      agyLines.close();
    }
    console.log("packed Antigravity MCP handshake, tool discovery and shutdown: PASS");
  `);
  process.stdout.write(command(process.execPath, [probe], consumer));
  const installedCli = join(consumer, "node_modules/rolebox/dist/cli/main.js");
  const help = command(process.execPath, [installedCli, "--help"], consumer);
  assert.match(help, /rolebox/i);
  assert.match(help, /host/);
  assert.doesNotMatch(help, /codex-desktop-(bridge|launcher)/);
  for (const [route, expected] of [
    [["host"], /codex/],
    [["host", "codex"], /desktop/],
    [["host", "codex", "desktop"], /prepare[\s\S]*probe/],
    [["host", "codex", "desktop", "prepare"], /--config[\s\S]*--output/],
    [["host", "codex", "desktop", "probe"], /--binding[\s\S]*--max-response-bytes/],
  ] as const) {
    assert.match(command(process.execPath, [installedCli, ...route, "--help"], consumer), expected);
  }
  console.log("packed host command discovery: PASS");
  if (process.platform !== "win32" && typeof process.execve === "function") {
    const desktopProbe = join(consumer, "desktop-launcher-probe.mjs");
    await cp(join(repository, "scripts/fixtures/packed-codex-desktop-launcher.mjs"), desktopProbe);
    process.stdout.write(command(process.execPath, [desktopProbe], consumer, 60_000));
  }
  const typeProbe = join(consumer, "probe.ts");
  await writeFile(typeProbe, `
    import tui from "rolebox/tui";
    import { startCodexMcpServer } from "rolebox/codex";
    import { startAntigravityMcpServer } from "rolebox/antigravity";
    import opencode from "rolebox";
    import server from "rolebox/server";
    import pi from "rolebox/pi";
    import dsh from "rolebox/dsh";
    import { name as clientName } from "rolebox/client";
    import type { RoleSwitchDockProps, SuggestDockProps, RoleboxRolesPanelProps } from "rolebox/client";
    const id: string = tui.id;
    const setup: unknown = tui.setup;
    const opencodeId: string = opencode.id;
    const opencodeSetup: unknown = opencode.setup;
    const serverId: string = server.id;
    const serverSetup: unknown = server.setup;
    // The package root and ./server both resolve to the v2 plugin module, and
    // the TUI module is the v2-only { id, setup } shape.
    // @ts-expect-error v1 TUI function is no longer exported
    void tui.tui;
    // @ts-expect-error v1 package-root server factory is no longer exported
    void opencode.server;
    const name: string = clientName;
    type ClientProps = RoleSwitchDockProps | SuggestDockProps | RoleboxRolesPanelProps;
    const props: ClientProps | undefined = undefined;
    void [id, setup, opencodeId, opencodeSetup, serverId, serverSetup, name, props, startCodexMcpServer, startAntigravityMcpServer, opencode, server, pi, dsh];
  `);
  command(process.execPath, [join(repository, "node_modules/typescript/bin/tsc"), "--noEmit", "--module", "NodeNext", "--moduleResolution", "NodeNext", "--target", "ES2022", "--strict", "--skipLibCheck", typeProbe], consumer);
  console.log("packed consumer declarations: PASS");
  const tuiProbe = join(consumer, "tui-probe.mjs");
  await writeFile(tuiProbe, 'import assert from "node:assert/strict"; import tui from "rolebox/tui"; assert.equal(tui.id, "rolebox-tui"); assert.equal(typeof tui.setup, "function"); assert.equal("tui" in tui, false); assert.equal("server" in tui, false); console.log("packed TUI import: PASS");');
  process.stdout.write(command(process.execPath, ["--experimental-ffi", tuiProbe], consumer));
  console.log("packed Node CLI and npm install lifecycle: PASS");
} catch (error) {
  verificationError = error;
  throw error;
} finally {
  await rm(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(error => {
    throw verificationError === undefined ? error : new AggregateError([verificationError, error], "Package acceptance and cleanup failed");
  });
}
