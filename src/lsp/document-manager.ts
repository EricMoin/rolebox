// ---------------------------------------------------------------------------
// LSP Document Manager — tracks open documents and synchronizes content
// changes with LSP servers via didOpen / didChange / didClose notifications.
// ---------------------------------------------------------------------------

import { readFileSync, statSync } from "node:fs";
import { fileUri } from "./uri.ts";
import { createSubLogger } from "../logger.ts";
import type { LspClientManager } from "./client-manager.ts";
import type { LspServerState } from "./types.ts";
import { LspDocumentSyncCancelledError, LspDocumentTooLargeError } from "./errors.ts";

const log = createSubLogger("lsp:doc");

/** Default maximum number of documents kept synchronized with a server. */
export const MAX_OPEN_DOCUMENTS = 32;
/** Default maximum retained document content (UTF-8 bytes). */
export const MAX_OPEN_DOCUMENT_BYTES = 4 * 1024 * 1024;

export interface LspDocumentManagerOptions {
  maxDocuments?: number;
  maxTotalBytes?: number;
}

interface DocumentUriState {
  tail: Promise<void>;
  generation: number;
  pending: number;
}

export class LspDocumentManager {
  readonly openDocuments: Map<string, { version: number; content: string; open: boolean }> = new Map();
  private readonly documentServers = new Map<string, LspServerState | undefined>();
  private readonly uriStates = new Map<string, DocumentUriState>();
  private readonly maxDocuments: number;
  private readonly maxTotalBytes: number;

  constructor(options: LspDocumentManagerOptions = {}) {
    this.maxDocuments = Math.max(1, Math.floor(options.maxDocuments ?? MAX_OPEN_DOCUMENTS));
    this.maxTotalBytes = Math.max(1, Math.floor(options.maxTotalBytes ?? MAX_OPEN_DOCUMENT_BYTES));
  }

  // -----------------------------------------------------------------------
  // sync — ensure the server has the latest content for a file
  // -----------------------------------------------------------------------

  /**
   * Synchronize a file with its language server. Operations for the same URI
   * are serialized. A `close` issued after `sync` was called invalidates that
   * pending sync instead of letting it reopen the document after `didClose`.
   * Documents larger than the configured byte budget are refused before any
   * server notification.
   */
  async sync(filePath: string, client: LspClientManager, languageId: string): Promise<void> {
    const uri = this.getUri(filePath);
    const state = this.getUriState(uri);
    const generation = state.generation;
    state.pending++;

    const run = state.tail.then(() => this.syncLocked(filePath, uri, client, languageId, state, generation));
    state.tail = run.then(() => undefined, () => undefined);

    try {
      await run;
    } finally {
      state.pending--;
      this.releaseUriStateIfIdle(uri, state);
    }
  }

  private async syncLocked(
    filePath: string,
    uri: string,
    client: LspClientManager,
    languageId: string,
    state: DocumentUriState,
    generation: number,
  ): Promise<void> {
    if (state.generation !== generation) {
      throw new LspDocumentSyncCancelledError(uri);
    }

    const { size } = statSync(filePath);
    if (size > this.maxTotalBytes) {
      throw new LspDocumentTooLargeError(filePath, size, this.maxTotalBytes);
    }
    const content = readFileSync(filePath, "utf-8");
    const contentBytes = Buffer.byteLength(content, "utf8");
    if (contentBytes > this.maxTotalBytes) {
      throw new LspDocumentTooLargeError(filePath, contentBytes, this.maxTotalBytes);
    }

    await client.startServer(languageId);
    if (state.generation !== generation) {
      throw new LspDocumentSyncCancelledError(uri);
    }
    const server = client.servers.get(languageId);
    const existing = this.openDocuments.get(uri);

    if (!existing || !existing.open || this.documentServers.get(uri) !== server) {
      server?.closedDocuments?.delete(uri);
      server?.diagnosticCache.delete(uri);
      server?.documentVersions?.set(uri, 1);
      client.notify(
        "textDocument/didOpen",
        {
          textDocument: {
            uri,
            languageId,
            version: 1,
            text: content,
          },
        },
        languageId,
      );
      this.setRecentDocument(uri, { version: 1, content, open: true });
      this.documentServers.set(uri, server);
      this.enforceBudget(uri, client);
      return;
    }

    if (existing.content !== content) {
      const version = existing.version + 1;
      server?.diagnosticCache.delete(uri);
      server?.documentVersions?.set(uri, version);
      client.notify(
        "textDocument/didChange",
        {
          textDocument: { uri, version },
          contentChanges: [{ text: content }],
        },
        languageId,
      );
      this.setRecentDocument(uri, { version, content, open: true });
    } else {
      // Refresh LRU order even when the content is unchanged.
      this.setRecentDocument(uri, existing);
    }
    this.enforceBudget(uri, client);
  }

  // -----------------------------------------------------------------------
  // close — notify the server that a document is no longer open
  // -----------------------------------------------------------------------

  close(filePath: string, client: LspClientManager): void {
    const uri = this.getUri(filePath);
    this.closeUri(uri, client);
  }

  closeAll(client: LspClientManager): void {
    const uris = new Set([...this.openDocuments.keys(), ...this.uriStates.keys()]);
    for (const uri of uris) {
      this.closeUri(uri, client);
    }
  }

  // -----------------------------------------------------------------------
  // URI helpers
  // -----------------------------------------------------------------------

  getUri(filePath: string): string {
    return fileUri(filePath);
  }

  isOpen(uri: string): boolean {
    const doc = this.openDocuments.get(uri);
    return doc?.open === true;
  }

  getContent(uri: string): string | undefined {
    return this.openDocuments.get(uri)?.content;
  }

  /** Synchronized document version, or undefined when the URI is not open. */
  getVersion(uri: string): number | undefined {
    const doc = this.openDocuments.get(uri);
    return doc?.open ? doc.version : undefined;
  }

  // -----------------------------------------------------------------------
  // Private
  // -----------------------------------------------------------------------

  private getUriState(uri: string): DocumentUriState {
    let state = this.uriStates.get(uri);
    if (!state) {
      state = { tail: Promise.resolve(), generation: 0, pending: 0 };
      this.uriStates.set(uri, state);
    }
    return state;
  }

  private releaseUriStateIfIdle(uri: string, state: DocumentUriState): void {
    if (state.pending === 0 && !this.openDocuments.has(uri) && this.uriStates.get(uri) === state) {
      this.uriStates.delete(uri);
    }
  }

  private setRecentDocument(
    uri: string,
    document: { version: number; content: string; open: boolean },
  ): void {
    // Map iteration order is insertion order; re-inserting keeps the newest at the end.
    this.openDocuments.delete(uri);
    this.openDocuments.set(uri, document);
  }

  private totalOpenBytes(): number {
    let total = 0;
    for (const document of this.openDocuments.values()) {
      total += Buffer.byteLength(document.content, "utf8");
    }
    return total;
  }

  /** Evict least-recently-used documents past the count/byte budget. */
  private enforceBudget(keepUri: string, client: LspClientManager): void {
    let total = this.totalOpenBytes();
    while (
      this.openDocuments.size > 1 &&
      (this.openDocuments.size > this.maxDocuments || total > this.maxTotalBytes)
    ) {
      let oldestUri: string | undefined;
      for (const uri of this.openDocuments.keys()) {
        if (uri !== keepUri) {
          oldestUri = uri;
          break;
        }
      }
      if (oldestUri === undefined) break;
      const removed = this.openDocuments.get(oldestUri);
      log.debug("evicting least-recently-used document", { uri: oldestUri });
      this.closeUri(oldestUri, client);
      total -= Buffer.byteLength(removed?.content ?? "", "utf8");
    }
  }

  private closeUri(uri: string, client: LspClientManager): void {
    const state = this.uriStates.get(uri);
    if (state) state.generation++;

    const existing = this.openDocuments.get(uri);
    if (!existing) {
      if (state) this.releaseUriStateIfIdle(uri, state);
      return;
    }

    client.notify("textDocument/didClose", { textDocument: { uri } });
    client.forgetDocument?.(uri);
    this.openDocuments.delete(uri);
    this.documentServers.delete(uri);
    if (state) this.releaseUriStateIfIdle(uri, state);
  }
}
