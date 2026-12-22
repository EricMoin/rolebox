import { workerTaskToolAllowed } from "../../../../graph/host/tool-binding.ts";
import { roleToolRule } from "../../../role-tool-rule.ts";
import { resolveDshSessionContext, type DshContextAgent, type DshContextOptions } from "./session-context.ts";

export function directoryGuidance(options: DshContextOptions, agent: DshContextAgent): string {
  const name = options.names?.().get("hashline_read");
  if (!name || !options.tools(agent).includes(name)) return "";
  const { worker, role } = resolveDshSessionContext(options, agent);
  if (roleToolRule(role?.config.tools, name, "hashline_read") === false ||
      (worker && !workerTaskToolAllowed(name, worker.declaredTools, worker.inheritedTools))) return "";
  const broker = worker?.toolPresentation && worker.toolPresentation.mode !== "native"
    ? "graph_worker_tools" : options.primaryDiscovery?.(agent)?.name;
  return `List files with ${name} (filePath ".", depth 2) before guessing paths or retrying missing reads.` +
    (broker ? ` If hidden, describe it with ${broker}.` : "");
}

export interface DshAssembledSection {
  readonly name: string;
  readonly text: string;
  readonly complete?: boolean;
  readonly retire?: boolean;
  readonly replacement?: string;
}

// DSH exposes the rendered section but not its owner. A profile can reuse the
// same name, so only change the filesystem plugin's stock wording.
const readGuidance = [
  "Use the read tool — not shell commands like cat, sed, head, or tail — to inspect text files. Use offset and limit to read a line range or continue a large file.",
  "Use the read tool — not shell commands like cat — to inspect text files. Use offset and limit to continue reading large files.",
];
const editGuidance = [
  "Read a file before editing it unless you just created or edited it in this session.",
  "Read a file before editing it (the default fs-observation-policy requires it), unless you just created or edited it in this session.",
];
const writeGuidance = [
  "Read an existing file before overwriting it with write",
  "Read an existing file before overwriting it with write (the default fs-observation-policy requires it)",
];
const preferEdit = " and prefer edit for targeted changes";

export function filterNativeFileGuidance(section: DshAssembledSection, keep: { read: boolean; edit: boolean; write: boolean }): DshAssembledSection {
  if (section.complete || section.retire || section.replacement !== undefined) return section;
  let text = section.text;
  if (section.name === "tool:read" && !keep.read && readGuidance.includes(text)) text = "";
  if (section.name === "tool:edit" && !keep.edit && editGuidance.includes(text)) text = "";
  if (section.name === "tool:write") {
    const base = writeGuidance.find(prefix => text === prefix + "." || text === prefix + preferEdit + ".");
    if (base !== undefined) {
      if (!keep.write) text = "";
      else if (!keep.edit) text = base + ".";
    }
  }
  // Incremental hosts use empty text to withdraw previously admitted guidance.
  return text === section.text ? section : { ...section, text };
}
