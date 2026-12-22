import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { spawn } from "node:child_process";
import { createServer, type Server } from "node:http";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { dump, load } from "js-yaml";

const WORKER = fileURLToPath(
  new URL("../fixtures/registry-config-worker.ts", import.meta.url),
);

const ENV_KEYS = [
  "ROLEBOX_CONFIG_DIR",
  "ROLEBOX_DATA_DIR",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
] as const;

let root: string;
let configDir: string;
let savedEnv: Record<string, string | undefined>;
let server: Server;
let baseUrl: string;

function runWorker(args: string[]): Promise<{ code: number | null; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      ["--import", import.meta.resolve("tsx"), WORKER, ...args],
      { env: process.env, stdio: ["ignore", "ignore", "pipe"] },
    );
    let stderr = "";
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stderr }));
  });
}

async function waitForFile(path: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!existsSync(path)) {
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for ${path}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function configPath(): string {
  return join(configDir, "config.yaml");
}

function writeConfig(document: unknown): void {
  mkdirSync(configDir, { recursive: true });
  writeFileSync(configPath(), dump(document), "utf-8");
}

function readConfig(): {
  registries: Array<Record<string, unknown>>;
  copilot?: unknown;
  computerUse?: unknown;
} {
  return load(readFileSync(configPath(), "utf-8")) as {
    registries: Array<Record<string, unknown>>;
    copilot?: unknown;
    computerUse?: unknown;
  };
}

function expectNoConfigTransactionArtifacts(): void {
  expect(existsSync(`${configPath()}.lock`)).toBe(false);
  expect(readdirSync(configDir).filter((name) => name.includes(".tmp-"))).toEqual([]);
}

const UNRELATED_KEYS = {
  copilot: { draft: { enabled: true, model: "example-model" } },
  computerUse: false,
};

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "rolebox-registry-concurrency-"));
  configDir = join(root, "config");
  savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  process.env.ROLEBOX_CONFIG_DIR = configDir;
  process.env.ROLEBOX_DATA_DIR = join(root, "data");
  process.env.XDG_CONFIG_HOME = join(root, "xdg-config");
  process.env.XDG_DATA_HOME = join(root, "xdg-data");

  server = createServer((request, response) => {
    const name = decodeURIComponent((request.url ?? "").split("/")[1] ?? "registry");
    if (!name || name.includes("..")) {
      response.statusCode = 404;
      response.end("not found");
      return;
    }
    const yaml = [
      `name: ${name}`,
      "description: Test registry",
      `url: ${baseUrl}/${name}/registry.yaml`,
      "roles: {}",
      "",
    ].join("\n");
    setTimeout(() => {
      response.setHeader("content-type", "text/yaml");
      response.end(yaml);
    }, 60);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("local registry test server did not bind a TCP port");
  }
  baseUrl = `http://127.0.0.1:${address.port}`;

  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(async () => {
  vi.restoreAllMocks();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  for (const key of ENV_KEYS) {
    const value = savedEnv[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(root, { recursive: true, force: true });
});

describe("registry config concurrency", () => {
  it("serializes concurrent add operations without losing registrations or unrelated keys", async () => {
    writeConfig({
      registries: [
        {
          name: "oh-my-role",
          url: "https://github.com/EricMoin/oh-my-role",
          default: true,
        },
      ],
      ...UNRELATED_KEYS,
    });

    const workers = ["w0", "w1", "w2", "w3"];
    const addedNames: string[] = [];
    const results = await Promise.all(
      workers.map((worker) => {
        const args = ["add"];
        for (let index = 0; index < 2; index++) {
          const name = `${worker}-registry-${index}`;
          addedNames.push(name);
          args.push(name, `${baseUrl}/${name}/registry.yaml`);
        }
        return runWorker(args);
      }),
    );
    for (const result of results) {
      expect(result.code, result.stderr).toBe(0);
    }

    const parsed = readConfig();
    const names = parsed.registries.map((entry) => String(entry.name));
    for (const name of addedNames) expect(names).toContain(name);
    expect(new Set(names).size).toBe(names.length);
    expect(parsed.copilot).toEqual(UNRELATED_KEYS.copilot);
    expect(parsed.computerUse).toBe(UNRELATED_KEYS.computerUse);
    expectNoConfigTransactionArtifacts();
  }, 30_000);

  it("reloads fresh config after an add fetch so a concurrent locked update is preserved", async () => {
    writeConfig({
      registries: [
        {
          name: "oh-my-role",
          url: "https://github.com/EricMoin/oh-my-role",
          default: true,
        },
      ],
      ...UNRELATED_KEYS,
    });
    const marker = join(root, "slow-add.marker");
    const slowWorker = runWorker([
      "slow-add",
      marker,
      "2000",
      "slow-added",
      "https://github.com/example/slow-added",
    ]);
    await waitForFile(marker);

    const { registryAddFn } = await import("../../../src/cli/commands/registry.ts");
    await registryAddFn(`${baseUrl}/during-add/registry.yaml`, { name: "during-add" });
    const slow = await slowWorker;
    expect(slow.code, slow.stderr).toBe(0);

    const parsed = readConfig();
    const names = parsed.registries.map((entry) => String(entry.name));
    expect(names).toEqual(
      expect.arrayContaining(["oh-my-role", "slow-added", "during-add"]),
    );
    expect(parsed.copilot).toEqual(UNRELATED_KEYS.copilot);
    expect(parsed.computerUse).toBe(UNRELATED_KEYS.computerUse);
    expectNoConfigTransactionArtifacts();
  }, 30_000);

  it("serializes remove with a concurrent locked update and preserves unrelated keys", async () => {
    writeConfig({
      registries: [
        {
          name: "oh-my-role",
          url: "https://github.com/EricMoin/oh-my-role",
          default: true,
        },
        { name: "remove-me", url: "https://github.com/example/remove-me" },
      ],
      ...UNRELATED_KEYS,
    });
    const marker = join(root, "slow-remove.marker");
    const slowWorker = runWorker([
      "slow-add",
      marker,
      "2000",
      "slow-added",
      "https://github.com/example/slow-added",
    ]);
    await waitForFile(marker);

    const { registryRemoveFn } = await import("../../../src/cli/commands/registry.ts");
    registryRemoveFn("remove-me");
    const slow = await slowWorker;
    expect(slow.code, slow.stderr).toBe(0);

    const parsed = readConfig();
    const names = parsed.registries.map((entry) => String(entry.name));
    expect(names).toContain("oh-my-role");
    expect(names).toContain("slow-added");
    expect(names).not.toContain("remove-me");
    expect(parsed.copilot).toEqual(UNRELATED_KEYS.copilot);
    expect(parsed.computerUse).toBe(UNRELATED_KEYS.computerUse);
    expectNoConfigTransactionArtifacts();
  }, 30_000);

  it("serializes default selection with a concurrent locked update and preserves unrelated keys", async () => {
    writeConfig({
      registries: [
        {
          name: "oh-my-role",
          url: "https://github.com/EricMoin/oh-my-role",
          default: true,
        },
        { name: "winner", url: "https://github.com/example/winner" },
      ],
      ...UNRELATED_KEYS,
    });
    const marker = join(root, "slow-default.marker");
    const slowWorker = runWorker([
      "slow-add",
      marker,
      "2000",
      "slow-added",
      "https://github.com/example/slow-added",
    ]);
    await waitForFile(marker);

    const { registryDefaultFn } = await import("../../../src/cli/commands/registry.ts");
    registryDefaultFn("winner");
    const slow = await slowWorker;
    expect(slow.code, slow.stderr).toBe(0);

    const parsed = readConfig();
    const names = parsed.registries.map((entry) => String(entry.name));
    expect(names).toContain("slow-added");
    expect(
      parsed.registries
        .filter((entry) => entry.default === true)
        .map((entry) => String(entry.name)),
    ).toEqual(["winner"]);
    expect(parsed.copilot).toEqual(UNRELATED_KEYS.copilot);
    expect(parsed.computerUse).toBe(UNRELATED_KEYS.computerUse);
    expectNoConfigTransactionArtifacts();
  }, 30_000);

  it("preserves a concurrent locked registry change while registry update validates its manifest", async () => {
    const targetUrl = `${baseUrl}/updatable/registry.yaml`;
    writeConfig({
      registries: [
        {
          name: "oh-my-role",
          url: "https://github.com/EricMoin/oh-my-role",
          default: true,
        },
        { name: "updatable", url: targetUrl },
      ],
      ...UNRELATED_KEYS,
    });
    const marker = join(root, "slow-update.marker");
    const slowWorker = runWorker([
      "slow-add",
      marker,
      "2000",
      "slow-added",
      "https://github.com/example/slow-added",
    ]);
    await waitForFile(marker);

    const { registryUpdateFn } = await import("../../../src/cli/commands/registry.ts");
    await registryUpdateFn("updatable", { ref: "v2" });
    const slow = await slowWorker;
    expect(slow.code, slow.stderr).toBe(0);

    const parsed = readConfig();
    expect(parsed.registries).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: "updatable", url: targetUrl, ref: "v2" }),
      expect.objectContaining({ name: "slow-added" }),
    ]));
    expect(parsed.copilot).toEqual(UNRELATED_KEYS.copilot);
    expect(parsed.computerUse).toBe(UNRELATED_KEYS.computerUse);
    expectNoConfigTransactionArtifacts();
  }, 30_000);

  it("preserves a concurrent locked registry change while registry ref validates its manifest", async () => {
    const targetUrl = `${baseUrl}/refable/registry.yaml`;
    writeConfig({
      registries: [
        {
          name: "oh-my-role",
          url: "https://github.com/EricMoin/oh-my-role",
          default: true,
        },
        { name: "refable", url: targetUrl },
      ],
      ...UNRELATED_KEYS,
    });
    const marker = join(root, "slow-ref.marker");
    const slowWorker = runWorker([
      "slow-add",
      marker,
      "2000",
      "slow-added",
      "https://github.com/example/slow-added",
    ]);
    await waitForFile(marker);

    const { registryRefFn } = await import("../../../src/cli/commands/registry.ts");
    await registryRefFn("refable", "v3");
    const slow = await slowWorker;
    expect(slow.code, slow.stderr).toBe(0);

    const parsed = readConfig();
    expect(parsed.registries).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: "refable", url: targetUrl, ref: "v3" }),
      expect.objectContaining({ name: "slow-added" }),
    ]));
    expect(parsed.copilot).toEqual(UNRELATED_KEYS.copilot);
    expect(parsed.computerUse).toBe(UNRELATED_KEYS.computerUse);
    expectNoConfigTransactionArtifacts();
  }, 30_000);

  it("rejects a stale registry update when the same source changes during manifest validation", async () => {
    const targetUrl = `${baseUrl}/target/registry.yaml`;
    writeConfig({
      registries: [
        {
          name: "oh-my-role",
          url: "https://github.com/EricMoin/oh-my-role",
          default: true,
        },
        { name: "target", url: targetUrl },
      ],
      ...UNRELATED_KEYS,
    });
    const marker = join(root, "slow-set-ref.marker");
    const slowWorker = runWorker([
      "slow-set-ref",
      marker,
      "2000",
      "target",
      "concurrent",
    ]);
    await waitForFile(marker);

    const { registryUpdateFn } = await import("../../../src/cli/commands/registry.ts");
    await expect(registryUpdateFn("target", { ref: "stale" })).rejects.toThrow(
      "Registry 'target' changed while updating; retry the command.",
    );
    const slow = await slowWorker;
    expect(slow.code, slow.stderr).toBe(0);

    const parsed = readConfig();
    const target = parsed.registries.find((entry) => entry.name === "target");
    expect(target).toMatchObject({ url: targetUrl, ref: "concurrent" });
    expect(target?.ref).not.toBe("stale");
    expect(parsed.copilot).toEqual(UNRELATED_KEYS.copilot);
    expect(parsed.computerUse).toBe(UNRELATED_KEYS.computerUse);
    expectNoConfigTransactionArtifacts();
  }, 30_000);
});
