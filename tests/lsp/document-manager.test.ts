import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LspDocumentManager } from "../../src/lsp/document-manager.ts";
import { LspDocumentSyncCancelledError, LspDocumentTooLargeError } from "../../src/lsp/errors.ts";
import type { LspClientManager } from "../../src/lsp/client-manager.ts";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function createMockClient(): LspClientManager {
  return {
    directory: "/tmp",
    servers: new Map(),
    detectedLanguages: [],
    messageIdCounter: 0,
    buffers: new Map(),
    notify: vi.fn(() => {}),
    request: vi.fn(() => Promise.resolve({})),
    startServer: vi.fn(() => Promise.resolve()),
    restartServer: vi.fn(() => Promise.resolve()),
    shutdown: vi.fn(() => Promise.resolve()),
    shutdownAll: vi.fn(() => Promise.resolve()),
    getDiagnostics: vi.fn(() => []),
    forgetDocument: vi.fn(),
    getAllDiagnostics: vi.fn(() => new Map()),
    getRunningServers: vi.fn(() => []),
    getServerCapabilities: vi.fn(() => null),
  } as unknown as LspClientManager;
}

// ---------------------------------------------------------------------------
// getUri
// ---------------------------------------------------------------------------

describe("getUri", () => {
  let mgr: LspDocumentManager;

  beforeEach(() => {
    mgr = new LspDocumentManager();
  });

  it("converts an absolute path to file:// URI on Unix", () => {
    const uri = mgr.getUri("/home/user/project/file.ts");
    expect(uri).toMatch(/^file:\/\//);
    expect(uri).toContain("file.ts");
  });

  it("encodes special characters in path segments", () => {
    const uri = mgr.getUri("/home/user/my project/file.ts");
    expect(uri).toContain("my%20project");
  });

  it.skipIf(process.platform === "win32")("produces a valid URI that includes the filename", () => {
    // The input is a POSIX-shaped absolute path. On Windows the same literal
    // resolves drive-relative (e.g. file:///C:/absolute/path/to/test.ts), so the
    // exact-match expectation is only meaningful on POSIX platforms.
    const uri = mgr.getUri("/absolute/path/to/test.ts");
    expect(uri).toBe("file:///absolute/path/to/test.ts");
  });

  it("resolves relative paths to absolute", () => {
    const uri = mgr.getUri("relative/path.ts");
    // URI must be absolute (path.resolve is called internally)
    expect(uri.startsWith("file://")).toBe(true);
    expect(uri.endsWith("relative/path.ts")).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// isOpen / getContent
// ---------------------------------------------------------------------------

describe("isOpen / getContent", () => {
  let mgr: LspDocumentManager;

  beforeEach(() => {
    mgr = new LspDocumentManager();
  });

  it("returns false for unopened documents", () => {
    expect(mgr.isOpen("file:///unopened.ts")).toBe(false);
  });

  it("returns undefined for unopened document content", () => {
    expect(mgr.getContent("file:///unopened.ts")).toBeUndefined();
  });

  it("returns open status after tracked via internal state", () => {
    const uri = "file:///test.ts";
    mgr.openDocuments.set(uri, { version: 1, content: "hello", open: true });
    expect(mgr.isOpen(uri)).toBe(true);
    expect(mgr.getContent(uri)).toBe("hello");
  });

  it("returns false for documents that were closed", () => {
    const uri = "file:///test.ts";
    mgr.openDocuments.set(uri, { version: 1, content: "hello", open: false });
    expect(mgr.isOpen(uri)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// sync
// ---------------------------------------------------------------------------

describe("sync", () => {
  let tmpDir: string;
  let mgr: LspDocumentManager;
  let client: LspClientManager;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "lsp-doc-test-"));
    mgr = new LspDocumentManager();
    client = createMockClient();
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("sends didOpen for a new file", async () => {
    const filePath = join(tmpDir, "test.ts");
    writeFileSync(filePath, "content", "utf-8");

    await mgr.sync(filePath, client, "typescript");

    const uri = mgr.getUri(filePath);
    expect(client.notify).toHaveBeenCalledTimes(1);
    const notifyCall = (client.notify as ReturnType<typeof vi.fn<(...args: any[]) => any>>).mock.calls[0]!;
    expect(notifyCall[0]).toBe("textDocument/didOpen");
    expect(notifyCall[1].textDocument.uri).toBe(uri);
    expect(notifyCall[1].textDocument.languageId).toBe("typescript");
    expect(notifyCall[1].textDocument.version).toBe(1);
    expect(notifyCall[1].textDocument.text).toBe("content");

    expect(mgr.isOpen(uri)).toBe(true);
    expect(mgr.getContent(uri)).toBe("content");
  });

  it("sends didChange when content has changed", async () => {
    const filePath = join(tmpDir, "test.ts");
    writeFileSync(filePath, "v1", "utf-8");

    // First sync opens the document
    await mgr.sync(filePath, client, "typescript");

    // Modify the file
    writeFileSync(filePath, "v2", "utf-8");

    // Reset notify mock to track only the second call
    (client.notify as ReturnType<typeof vi.fn<(...args: any[]) => any>>).mockReset();

    // Second sync should send didChange
    await mgr.sync(filePath, client, "typescript");

    const uri = mgr.getUri(filePath);
    expect(client.notify).toHaveBeenCalledTimes(1);
    const notifyCall = (client.notify as ReturnType<typeof vi.fn<(...args: any[]) => any>>).mock.calls[0]!;
    expect(notifyCall[0]).toBe("textDocument/didChange");
    expect(notifyCall[1].textDocument.uri).toBe(uri);
    expect(notifyCall[1].textDocument.version).toBe(2);
    expect(notifyCall[1].contentChanges[0].text).toBe("v2");

    expect(mgr.getContent(uri)).toBe("v2");
  });

  it("does not send didChange when content is identical", async () => {
    const filePath = join(tmpDir, "test.ts");
    writeFileSync(filePath, "same", "utf-8");

    // First sync opens
    await mgr.sync(filePath, client, "typescript");
    expect(client.notify).toHaveBeenCalledTimes(1);

    (client.notify as ReturnType<typeof vi.fn<(...args: any[]) => any>>).mockReset();

    // Second sync with same content
    await mgr.sync(filePath, client, "typescript");

    expect(client.notify).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// close / closeAll
// ---------------------------------------------------------------------------

describe("close / closeAll", () => {
  let mgr: LspDocumentManager;
  let client: LspClientManager;

  beforeEach(() => {
    mgr = new LspDocumentManager();
    client = createMockClient();
  });

  it("sends didClose for a single document", () => {
    // Derive the key from the same getUri call close() uses internally so the
    // lookup matches on every platform (POSIX vs Windows drive-relative paths).
    const uri = mgr.getUri("/test.ts");
    mgr.openDocuments.set(uri, { version: 1, content: "hello", open: true });

    mgr.close("/test.ts", client);

    expect(mgr.isOpen(uri)).toBe(false);
    expect(client.notify).toHaveBeenCalledWith("textDocument/didClose", {
      textDocument: { uri },
    });
  });

  it("does nothing when closing a non-open document", () => {
    mgr.close("/nonexistent.ts", client);
    expect(client.notify).not.toHaveBeenCalled();
  });

  it("sends didClose for all open documents", () => {
    mgr.openDocuments.set("file:///a.ts", { version: 1, content: "a", open: true });
    mgr.openDocuments.set("file:///b.ts", { version: 1, content: "b", open: true });

    mgr.closeAll(client);

    expect(client.notify).toHaveBeenCalledTimes(2);
    expect(mgr.openDocuments.size).toBe(0);
  });

  it("does nothing when closing all with no open documents", () => {
    mgr.closeAll(client);
    expect(client.notify).not.toHaveBeenCalled();
  });
});


describe("bounded document retention", () => {
  let tmpDir: string;
  let client: LspClientManager;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "lsp-doc-bounded-"));
    client = createMockClient();
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("evicts the least-recently-used document past the count budget and closes it", async () => {
    const mgr = new LspDocumentManager({ maxDocuments: 3, maxTotalBytes: 1024 });
    const uris: string[] = [];
    for (let index = 0; index < 4; index++) {
      const filePath = join(tmpDir, `file-${index}.ts`);
      writeFileSync(filePath, `content-${index}`, "utf-8");
      await mgr.sync(filePath, client, "typescript");
      uris.push(mgr.getUri(filePath));
    }
    expect(mgr.openDocuments.size).toBe(3);
    expect(mgr.isOpen(uris[0]!)).toBe(false);
    expect(mgr.isOpen(uris[3]!)).toBe(true);
    expect(client.notify).toHaveBeenCalledWith("textDocument/didClose", { textDocument: { uri: uris[0] } });
    expect(client.forgetDocument).toHaveBeenCalledWith(uris[0]);
  });

  it("enforces the byte budget and refreshes LRU order on unchanged sync", async () => {
    const mgr = new LspDocumentManager({ maxDocuments: 10, maxTotalBytes: 20 });
    const files = ["x", "y", "z", "w"].map((name) => {
      const filePath = join(tmpDir, `${name}.ts`);
      writeFileSync(filePath, name.repeat(8), "utf-8");
      return filePath;
    });
    const [x, y, z, w] = files as [string, string, string, string];
    await mgr.sync(x, client, "typescript");
    await mgr.sync(y, client, "typescript");
    await mgr.sync(z, client, "typescript");
    expect(mgr.isOpen(mgr.getUri(x))).toBe(false);
    expect(mgr.isOpen(mgr.getUri(y))).toBe(true);
    expect(mgr.isOpen(mgr.getUri(z))).toBe(true);
    // Touch y (unchanged content) so z becomes the least-recently-used document.
    await mgr.sync(y, client, "typescript");
    await mgr.sync(w, client, "typescript");
    expect(mgr.isOpen(mgr.getUri(z))).toBe(false);
    expect(mgr.isOpen(mgr.getUri(y))).toBe(true);
    expect(mgr.isOpen(mgr.getUri(w))).toBe(true);
    const total = [...mgr.openDocuments.values()].reduce((sum, doc) => sum + Buffer.byteLength(doc.content, "utf8"), 0);
    expect(total).toBeLessThanOrEqual(20);
  });

  it("rejects a single document larger than the byte budget before starting the server", async () => {
    const mgr = new LspDocumentManager({ maxTotalBytes: 16 });
    const filePath = join(tmpDir, "huge.ts");
    writeFileSync(filePath, "x".repeat(17), "utf-8");

    await expect(mgr.sync(filePath, client, "typescript")).rejects.toBeInstanceOf(LspDocumentTooLargeError);
    expect(client.startServer).not.toHaveBeenCalled();
    expect(client.notify).not.toHaveBeenCalled();
    expect(mgr.openDocuments.size).toBe(0);
    expect(mgr.isOpen(mgr.getUri(filePath))).toBe(false);
  });

  it("accepts a document exactly at the byte budget", async () => {
    const mgr = new LspDocumentManager({ maxTotalBytes: 4 });
    const filePath = join(tmpDir, "exact.ts");
    writeFileSync(filePath, "abcd", "utf-8");

    await mgr.sync(filePath, client, "typescript");
    expect(mgr.isOpen(mgr.getUri(filePath))).toBe(true);
    expect(mgr.getContent(mgr.getUri(filePath))).toBe("abcd");
  });

  it("keeps the previous snapshot when an update exceeds the byte budget", async () => {
    const mgr = new LspDocumentManager({ maxTotalBytes: 8 });
    const filePath = join(tmpDir, "growing.ts");
    writeFileSync(filePath, "12345678", "utf-8");
    await mgr.sync(filePath, client, "typescript");
    const uri = mgr.getUri(filePath);
    (client.notify as ReturnType<typeof vi.fn<(...args: any[]) => any>>).mockClear();

    writeFileSync(filePath, "123456789", "utf-8");
    await expect(mgr.sync(filePath, client, "typescript")).rejects.toBeInstanceOf(LspDocumentTooLargeError);
    expect(mgr.getContent(uri)).toBe("12345678");
    expect(mgr.openDocuments.get(uri)?.version).toBe(1);
    expect(client.notify).not.toHaveBeenCalled();
  });

  it("serializes concurrent sync operations for the same document", async () => {
    const mgr = new LspDocumentManager();
    let releaseFirstStart!: () => void;
    const firstStart = new Promise<void>((resolve) => { releaseFirstStart = resolve; });
    let startCalls = 0;
    (client as unknown as { startServer: ReturnType<typeof vi.fn> }).startServer = vi.fn(() => {
      startCalls++;
      return startCalls === 1 ? firstStart : Promise.resolve();
    });
    const filePath = join(tmpDir, "serial.ts");
    writeFileSync(filePath, "v1", "utf-8");

    const first = mgr.sync(filePath, client, "typescript");
    await vi.waitFor(() => expect(client.startServer).toHaveBeenCalledTimes(1));
    writeFileSync(filePath, "v2", "utf-8");
    const second = mgr.sync(filePath, client, "typescript");
    await Promise.resolve();
    await Promise.resolve();
    expect(client.startServer).toHaveBeenCalledTimes(1);
    expect(client.notify).not.toHaveBeenCalled();

    releaseFirstStart();
    await Promise.all([first, second]);
    const uri = mgr.getUri(filePath);
    expect(mgr.getContent(uri)).toBe("v2");
    expect(mgr.openDocuments.get(uri)?.version).toBe(2);
    const calls = (client.notify as ReturnType<typeof vi.fn<(...args: any[]) => any>>).mock.calls;
    expect(calls.map((call) => call[0])).toEqual(["textDocument/didOpen", "textDocument/didChange"]);
    expect(calls[0]![1].textDocument.text).toBe("v1");
    expect(calls[1]![1].textDocument.version).toBe(2);
    expect(calls[1]![1].contentChanges[0].text).toBe("v2");
  });

  it("cancels a pending sync when the document is closed during server startup", async () => {
    const mgr = new LspDocumentManager();
    let releaseStart!: () => void;
    (client as unknown as { startServer: ReturnType<typeof vi.fn> }).startServer = vi.fn(
      () => new Promise<void>((resolve) => { releaseStart = resolve; }),
    );
    const filePath = join(tmpDir, "closing.ts");
    writeFileSync(filePath, "content", "utf-8");

    const pending = mgr.sync(filePath, client, "typescript");
    await vi.waitFor(() => expect(client.startServer).toHaveBeenCalledTimes(1));
    mgr.close(filePath, client);
    releaseStart();

    await expect(pending).rejects.toBeInstanceOf(LspDocumentSyncCancelledError);
    const uri = mgr.getUri(filePath);
    expect(mgr.isOpen(uri)).toBe(false);
    expect(mgr.getContent(uri)).toBeUndefined();
    expect(client.notify).not.toHaveBeenCalled();
  });

  it("closeAll cancels pending syncs that have not opened yet", async () => {
    const mgr = new LspDocumentManager();
    let releaseStart!: () => void;
    (client as unknown as { startServer: ReturnType<typeof vi.fn> }).startServer = vi.fn(
      () => new Promise<void>((resolve) => { releaseStart = resolve; }),
    );
    const filePath = join(tmpDir, "closing-all.ts");
    writeFileSync(filePath, "content", "utf-8");

    const pending = mgr.sync(filePath, client, "typescript");
    await vi.waitFor(() => expect(client.startServer).toHaveBeenCalledTimes(1));
    mgr.closeAll(client);
    releaseStart();

    await expect(pending).rejects.toBeInstanceOf(LspDocumentSyncCancelledError);
    expect(mgr.openDocuments.size).toBe(0);
    expect(client.notify).not.toHaveBeenCalled();
  });
});
