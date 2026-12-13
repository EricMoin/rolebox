import { z } from "zod";
import { defineTool } from "../ports/tool-factory.ts";
import type { CanonicalToolContext, CanonicalToolDef, ToolAttachment, ToolResult } from "../types.ts";
import { WorkerToolAccessError, type WorkerToolSession } from "./session.ts";
import { MAX_CALLS, MAX_RESULT_BYTES, MAX_SOURCE_BYTES, MAX_TIMEOUT_MS, WorkerCodeError } from "./code.ts";
import type { Awaitable } from "./types.ts";

export interface WorkerCapabilityToolOptions {
  resolveSession(context: CanonicalToolContext): Awaitable<WorkerToolSession | undefined>;
  formatResult?(result: unknown): ToolResult;
  discoveryOnly?: boolean;
}

export function createWorkerCapabilityTools(options: WorkerCapabilityToolOptions): Record<string, CanonicalToolDef> {
  const format = options.formatResult ?? formatWorkerToolResult;
  const directory = z.object({
    action: z.enum(["list", "search", "describe"], {
      error: "must be list, search or describe. Use describe to load a tool, then call its native name directly.",
    }),
    query: z.string().max(4096).optional(),
    source: z.string().max(1024).optional(),
    offset: z.number().int().min(0).optional(),
    limit: z.number().int().min(1).max(100).optional(),
    name: z.string().min(1).max(1024).optional(),
  });
  const invocationDirectory = directory.extend({
    action: z.enum(["list", "search", "describe", "call"]),
    arguments: z.record(z.string(), z.unknown()).optional(),
  });
  const directorySchema = options.discoveryOnly ? directory : invocationDirectory;
  const codeArgs = {
    source: z.string().min(1).max(MAX_SOURCE_BYTES).describe("Async JavaScript body. Use await tools.call(name, args), tools[name](args), tools.list(query), tools.describe(name), emit(value), and return. Imports and timers are unavailable. Execution uses a disposable process, not an OS sandbox."),
    timeoutMs: z.number().int().min(1).max(MAX_TIMEOUT_MS).optional(),
    maxResultBytes: z.number().int().min(1).max(MAX_RESULT_BYTES).optional(),
    maxCalls: z.number().int().min(1).max(MAX_CALLS).optional(),
  };
  return {
    graph_worker_tools: defineTool({
      description: options.discoveryOnly
        ? "Find this worker's authorized host tools. Use list or search for names. Describe an exact name to expose its schema, then use the native tool directly on the next step."
        : "Discover this worker's authorized host tools. list/search return compact pages; describe returns the full schema and activates a native tool when supported. call invokes the named tool through the host's normal permission and execution pipeline. Discovery never grants additional permissions.",
      args: directorySchema.shape,
      async execute(input, context) {
        try {
          const args: z.infer<typeof invocationDirectory> = directorySchema.parse(input);
          const session = await options.resolveSession(context);
          if (!session || session.presentation.mode === "native") throw new WorkerToolAccessError("Tool discovery is not enabled for this worker");
          context.abort.throwIfAborted();
          switch (args.action) {
            case "list": case "search":
              return format(await session.list({ query: args.query, source: args.source, offset: args.offset, limit: args.limit }));
            case "describe":
              if (!args.name) throw new TypeError("describe requires name");
              return format(await session.describe(args.name));
            case "call":
              if (!args.name) throw new TypeError("call requires name");
              return format(await session.call(args.name, args.arguments ?? {}, { signal: context.abort }));
          }
        } catch (error) { return failure(error); }
      },
    }),
    graph_worker_code: defineTool({
      description: "Compose authorized host tool calls in asynchronous JavaScript. Filter intermediate results in code and use emit(result) to retain rich content. The script process is terminated on timeout/cancellation; in-flight tools receive cancellation through the host with a 1s grace period. Unsettled calls are reported explicitly. Await every host call before returning. This executor is not an OS security sandbox.",
      args: codeArgs,
      async execute(input, context) {
        try {
          const args = z.object(codeArgs).parse(input);
          const session = await options.resolveSession(context);
          if (!session) throw new WorkerToolAccessError("Code execution is not enabled for this worker");
          return format(await session.runCode(args.source, { ...args, signal: context.abort }));
        } catch (error) { return failure(error); }
      },
    }),
  };
}

/** Maximum recursion depth for attachment collection in nested payloads. */
const MAX_ATTACHMENT_DEPTH = 16;

function stringifyResult(value: unknown): string {
  try {
    return JSON.stringify(value) ?? "null";
  } catch {
    return "[unserializable result]";
  }
}

/** Retain native payloads for adapters, alongside portable text and media attachments. */
export function formatWorkerToolResult(value: unknown): ToolResult {
  const attachments: ToolAttachment[] = [];
  collectAttachments(value, attachments, new WeakSet(), 0);
  return {
    output: typeof value === "string" ? value : stringifyResult(value),
    metadata: { nativeResult: value, ...(hasToolError(value) ? { error: true } : {}) },
    ...(attachments.length ? { attachments } : {}),
  };
}

function hasToolError(value: unknown): boolean {
  if (value === null || typeof value !== "object") return false;
  const object = value as Record<string, unknown>;
  if (object.isError === true) return true;
  if (object.metadata && typeof object.metadata === "object" && (object.metadata as Record<string, unknown>).error === true) return true;
  return false;
}

function collectAttachments(
  value: unknown,
  attachments: ToolAttachment[],
  seen: WeakSet<object>,
  depth: number,
): void {
  if (depth > MAX_ATTACHMENT_DEPTH) return;
  if (value === null || typeof value !== "object") return;
  if (seen.has(value)) return;
  seen.add(value);
  const object = value as Record<string, unknown>;
  if (Array.isArray(object.attachments)) {
    for (const item of object.attachments) {
      if (item?.type === "file" && typeof item.mime === "string" && typeof item.url === "string") attachments.push(item);
    }
  }
  if (Array.isArray(object.content)) {
    for (const item of object.content) {
      if ((item?.type === "image" || item?.type === "audio") && typeof item.data === "string" && typeof item.mimeType === "string") {
        attachments.push({ type: "file", mime: item.mimeType, url: `data:${item.mimeType};base64,${item.data}` });
      } else if (item?.type === "resource" && typeof item.resource?.blob === "string" && typeof item.resource?.mimeType === "string") {
        attachments.push({ type: "file", mime: item.resource.mimeType, url: `data:${item.resource.mimeType};base64,${item.resource.blob}` });
      } else if (item?.type === "resource_link" && typeof item.uri === "string" && typeof item.mimeType === "string") {
        attachments.push({ type: "file", mime: item.mimeType, url: item.uri,
          ...(typeof item.name === "string" ? { filename: item.name } : {}),
        });
      }
    }
  }
  if ("emitted" in object && Array.isArray(object.emitted)) {
    for (const item of object.emitted) collectAttachments(item, attachments, seen, depth + 1);
    collectAttachments(object.value, attachments, seen, depth + 1);
  }
}

function failure(error: unknown): ToolResult {
  return { output: `Error: ${error instanceof Error ? error.message : String(error)}`, metadata: { error: true, ...(error instanceof WorkerCodeError ? { code: error.code, pendingCalls: error.pendingCalls } : {}) } };
}
