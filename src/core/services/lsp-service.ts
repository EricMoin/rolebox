import type { PluginService, ServiceHealth } from "../service.ts";
import { SERVICE_NAMES, type ServiceName } from "../service-names.ts";
import type { PluginContext } from "../context.ts";
import type { ToolContributor } from "../tool-registry.ts";
import { LspClientManager } from "../../lsp/client-manager.ts";
import { LspDocumentManager } from "../../lsp/document-manager.ts";
import { createAllLspTools } from "../../lsp/index.ts";
import { createSubLogger, formatError } from "../../logger.ts";

const log = createSubLogger(SERVICE_NAMES.lsp);

export class LspService implements PluginService, ToolContributor {
  readonly name: ServiceName = SERVICE_NAMES.lsp;
  readonly dependencies: readonly ServiceName[] = [];

  private lspClientManager?: LspClientManager;
  private lspDocManager?: LspDocumentManager;

  async init(ctx: PluginContext): Promise<void> {
    // Re-init starts a fresh generation: shut down any previous managers first.
    await this.dispose();
    this.lspClientManager = new LspClientManager(ctx.directory);
    this.lspDocManager = new LspDocumentManager();
  }

  async dispose(): Promise<void> {
    const client = this.lspClientManager;
    const docs = this.lspDocManager;
    this.lspClientManager = undefined;
    this.lspDocManager = undefined;
    if (docs && client) {
      try { docs.closeAll(client); }
      catch (err) {
        log.warn("Failed to close LSP documents during dispose", {
          error: formatError(err).message,
        });
      }
    }
    if (client) {
      try { await client.shutdownAll(); }
      catch (err) {
        log.warn("Failed to shut down LSP clients during dispose", {
          error: formatError(err).message,
        });
      }
    }
  }

  getTools(): Record<string, ReturnType<typeof createAllLspTools>[string]> {
    const client = this.lspClientManager;
    const docs = this.lspDocManager;
    if (!client || !docs) return {};
    return createAllLspTools(client, docs);
  }

  getLspClientManager(): LspClientManager {
    if (!this.lspClientManager) {
      throw new Error("LspService is not initialized — no LspClientManager");
    }
    return this.lspClientManager;
  }

  getLspDocumentManager(): LspDocumentManager {
    if (!this.lspDocManager) {
      throw new Error("LspService is not initialized — no LspDocumentManager");
    }
    return this.lspDocManager;
  }

  // ── Health ───────────────────────────────────────────────────

  health(): ServiceHealth {
    if (!this.lspClientManager) {
      return { status: "degraded", detail: "LSP client manager not initialized" };
    }
    // Check server statuses
    const servers = this.lspClientManager.servers;
    if (servers.size === 0) {
      return { status: "healthy", detail: "no LSP servers configured" };
    }
    let deadCount = 0;
    let failedCount = 0;
    for (const [, state] of servers) {
      if (state.status === "dead") deadCount++;
      if (state.status === "failed") failedCount++;
    }
    if (failedCount > 0 && failedCount === servers.size) {
      return { status: "unhealthy", detail: `all ${failedCount} LSP servers failed` };
    }
    if (deadCount > 0) {
      return { status: "degraded", detail: `${deadCount}/${servers.size} LSP servers dead` };
    }
    return { status: "healthy" };
  }
}
