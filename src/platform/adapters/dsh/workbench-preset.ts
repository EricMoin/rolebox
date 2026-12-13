import { isDeepStrictEqual } from "node:util";
import { createSubLogger } from "../../../logger.ts";
import { dshAgentPreset, workbenchPresetId as presetId } from "./preset-discovery.ts";
import { filterNativeFileGuidance, type DshAssembledSection } from "./context/native-file-guidance.ts";

const presetModule = "@deepseek-ai/dsh-agent-preset";
const guidance = [
  "Rolebox Workbench. Handle small tasks directly when your role permits. To use a tool whose schema is missing, search the session's tool directory and describe its exact name.",
  "If you received a graph node's attempt handoff, carry out that node's task with the task tools available to your assigned role. " +
    "Follow the handoff to submit a declared outcome with graph_submit_outcome. Stop once the host accepts it.",
  "In the coordinating session, use graph_declare with available role IDs for bounded work with dependencies, review gates or explicit outcomes.",
  "When coordinating ongoing collaboration between top-level roles, use team_list_roles to discover peers. With an active top-level role, use team_create and team_add to form a team. " +
    "If you are already a team member, publish your results to that team with team_send_event.",
].join("\n");

export interface WorkbenchFileTools {
  read?: string;
  edit?: string;
}

function fileGuidance({ read, edit }: WorkbenchFileTools): string {
  if (!read) return "";
  return [
    `When your role permits direct access to local text files, use ${read} to inspect them. Use offset and limit for large files.`,
    edit && `For targeted changes, use ${edit} when available. Pass the version and LINE#HASH anchors from ${read}. Read again after a version conflict.`,
    "Use the available DSH file tools when hashline is unavailable, for images, or when the workspace requires DSH's filesystem backend, sandbox or file observation. Use DSH read when a native mutation needs a prior read.",
  ].filter(Boolean).join("\n");
}

const canonicalFileTools = { read: "hashline_read", edit: "hashline_edit" };

export interface WorkbenchRow {
  id?: string;
  name: string;
  config?: unknown;
  [key: string]: unknown;
}

function keepDelegationRow(row: WorkbenchRow): boolean {
  if (row.name === "@deepseek-ai/dsh-tool-subagent-control" ||
      row.name === "@deepseek-ai/dsh-tool-subagent-control/list-agents") return false;
  const subagent = row.name === "@deepseek-ai/dsh-tool-subagent";
  if (!subagent && row.name !== "@deepseek-ai/dsh-tool-workflow") return true;
  // Profiles can reuse the same DSH plugin to publish a separately named tool.
  const config = row.config as { toolName?: unknown; __jsExpr?: string } | undefined;
  if (config?.__jsExpr !== undefined) return true;
  const name = config?.toolName ?? (subagent ? "subagent" : "workflow");
  return subagent ? name !== "subagent" && name !== "subagent_fork" : name !== "workflow";
}

export function buildWorkbenchPreset(source: readonly WorkbenchRow[], fileTools: WorkbenchFileTools = canonicalFileTools) {
  // The host may assign row IDs. Give its registry an independent tree, with
  // Cordis expression objects still intact for evaluation in the new scope.
  const plugins = structuredClone(source);
  for (const row of plugins) {
    if (row.id === "delegation" && (row.name === "cordis:group" || row.name === "@deepseek-ai/cordis-plugin-group") &&
        Array.isArray(row.config)) {
      row.config = row.config.filter(keepDelegationRow);
    }
    if (row.name === "@deepseek-ai/dsh-persona" && row.config && typeof row.config === "object") {
      const persona = row.config as { complete?: unknown; suffix?: unknown };
      if (!persona.complete && (persona.suffix == null || typeof persona.suffix === "string")) {
        persona.suffix = [persona.suffix, guidance, fileGuidance(fileTools)].filter(Boolean).join("\n\n");
      }
    }
  }
  return { id: presetId, name: "Rolebox Workbench", order: 20, plugins,
    description: "Role graphs, persistent teams and anchored local text edits." };
}

interface PresetEntry {
  options: { name: string; config?: { id?: string; plugins?: WorkbenchRow[] } };
  disabled: boolean;
  ctx?: { baseUrl?: string };
  parent: { tree: { ctx: { baseUrl?: string } } };
}

type Unregister = () => Promise<void>;
interface Definition {
  id: string;
  plugins: readonly WorkbenchRow[];
  name?: string;
  description?: string;
  order?: number;
}
interface Registry {
  register(preset: Definition): Promise<Unregister>;
}
interface PresetContext {
  loader: { entries(): Iterable<PresetEntry> };
  agentPresets: Registry;
  extend(properties: { baseUrl?: string }): PresetContext;
  on(event: "internal/get", handler: (
    consumer: { fiber: { entry?: PresetEntry } }, name: string, error: Error, next: () => unknown,
  ) => unknown): unknown;
  on(event: "internal/status", handler: (fiber: { entry?: PresetEntry }) => void): unknown;
  on(event: "system-prompt/assemble", handler: (
    presentation: PromptPresentation, context: { agent?: unknown; scope?: unknown }, next: () => Promise<PromptPresentation>,
  ) => Promise<PromptPresentation>): unknown;
}

interface PromptPresentation {
  sections: DshAssembledSection[];
}

/** A child of the rolebox plugin. Cordis runs it only on preset-capable hosts. */
export const workbenchPresetPlugin = {
  name: "rolebox-workbench-preset",
  inject: ["loader", "agentPresets"],
  async apply(ctx: PresetContext, fileTools: WorkbenchFileTools = canonicalFileTools) {
    const log = createSubLogger("dsh-workbench");
    let installed: { baseUrl?: string; plugins: readonly WorkbenchRow[]; unregister: Unregister } | undefined;
    let stopped = false;
    let pending = Promise.resolve();

    async function withdraw() {
      await installed?.unregister();
      installed = undefined;
    }

    async function reconcile() {
      if (stopped) return;
      const declarations = [...ctx.loader.entries()].filter(entry => entry.options.name === presetModule && !entry.disabled);
      // An enabled declaration belongs to the profile even if mounting it fails.
      const custom = declarations.some(entry => entry.options.config?.id === presetId);
      const standard = declarations.find(entry => entry.options.config?.id === "standard");
      const source = custom ? undefined : standard?.options.config?.plugins;
      const baseUrl = standard?.ctx?.baseUrl ?? standard?.parent.tree.ctx.baseUrl;
      if (installed && installed.baseUrl === baseUrl && isDeepStrictEqual(installed.plugins, source)) return;
      await withdraw();
      if (!Array.isArray(source) || stopped) return;
      const snapshot = structuredClone(source);
      const preset = buildWorkbenchPreset(snapshot, fileTools);
      const owner = baseUrl === undefined ? ctx : ctx.extend({ baseUrl });
      const unregister = await owner.agentPresets.register(preset);
      installed = { baseUrl, plugins: snapshot, unregister };
    }

    function enqueue(action: () => Promise<void>) {
      const result = pending.then(action);
      pending = result.catch(error => {
        log.warn("DSH Workbench preset update failed", { error: String(error) });
      });
      return result;
    }

    const replacement = fileGuidance(fileTools);
    if (replacement) {
      ctx.on("system-prompt/assemble", async (_presentation, context, next) => {
        const assembled = await next();
        if (dshAgentPreset({ agent: context.agent ?? context.scope }) !== presetId) return assembled;
        // The effective persona can belong to a profile override or a retained
        // preset revision. Only withdraw guidance when its replacement is present.
        if (!assembled.sections.some(section => section.name === "deployment:persona-suffix" &&
            !section.retire && section.text.includes(replacement))) return assembled;
        const keep = { read: false, edit: !fileTools.edit, write: true };
        return { ...assembled, sections: assembled.sections.map(section => filterNativeFileGuidance(section, keep)) };
      });
    }

    // DSH reserves the ID at the start of register(), but returns its disposer
    // after every child plugin has loaded. A profile save can arrive in between.
    // Only the overriding declaration waits, using its own scoped registry.
    ctx.on("internal/get", (consumer, key, _error, next) => {
      const service = next();
      if (key !== "agentPresets") return service;
      const row = consumer.fiber.entry?.options;
      if (row?.name !== presetModule || row.config?.id !== presetId) return service;
      return new Proxy(service as Registry, {
        get(registry, method) {
          if (method !== "register") return Reflect.get(registry, method);
          return async (definition: Definition) => {
            if (definition.id === presetId) await enqueue(withdraw);
            return registry.register(definition);
          };
        },
      });
    });

    // Loader rows can activate in either order, and a profile reload can
    // replace Standard. Never wait for the entire loader from inside its row.
    ctx.on("internal/status", fiber => {
      if (fiber.entry?.options.name === presetModule) void enqueue(reconcile);
    });
    void enqueue(reconcile);
    await pending;
    return async () => {
      stopped = true;
      await enqueue(withdraw);
    };
  },
};
