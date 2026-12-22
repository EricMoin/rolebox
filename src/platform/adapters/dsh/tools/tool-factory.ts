/**
 * DSH tool factory adapter — implements IToolFactory by compiling canonical
 * rolebox tool definitions (zod args + ToolResult) into register-ready
 * `@deepseek-ai/dsh-tools` `ToolDefinition` inputs (`DshToolDefinition`).
 *
 * ── Module layout ───────────────────────────────────────────────────────────
 * The structural contract types live in ./tool-types.ts, zod → author DSL →
 * raw JSON Schema compilation in ./tool-schema.ts, canonical result/context and
 * image transport in ./tool-value.ts, native presentation projections in
 * ./tool-presentation.ts, and the reserved-name guard in
 * ./tool-reserved-name.ts. This module keeps the compile/execute orchestration
 * and re-exports the original public surface.
 *
 * ── register-ready raw JSON Schema (parameters AND output.schema) ───────────
 * The dsh plugin registers each compiled tool via `ctx.tools.register(def)`
 * DIRECTLY — it does NOT wrap the definition in `defineTool()` (the adapter
 * MUST NOT value-import `@deepseek-ai/dsh-tools`; type-only imports erase at
 * build time). `register()` performs NO `parameters` compilation, so BOTH
 * `parameters` and `output.schema` are emitted as standard JSON Schema (the
 * enforced raw subset, §3.3). See ./tool-schema.ts for the full contract basis.
 *
 * ── Imports ────────────────────────────────────────────────────────────────
 * `@deepseek-ai/dsh-tools` IS a declared devDependency of this repo
 * (`package.json`), so its TYPES may be imported type-only — such an import is
 * erased at build time, and the dsh host provides the module at runtime, at the
 * `package.json` pin. The RUNTIME rule still holds: this adapter consumes the
 * host structurally (ctx / service surface) and MUST NOT gain a runtime (value)
 * import of any host package. It emits structurally-compatible plain objects
 * and defines local structural types mirroring the documented DSL. The returned
 * object is opaque per `IToolFactory` ("only the platform runtime interprets
 * it"); the dsh plugin layer registers it directly with
 * `ctx.tools.register(compiled)`.
 *
 * MUST NOT value-import any package from the opencode platform SDK or the
 * deepseek dsh-tools SDK — the host surface is consumed structurally, and a
 * runtime (value) dependency on a host package is the line never crossed.
 */

import { createHash } from "node:crypto";
import { z } from "zod";
import type { IToolFactory } from "../../../ports/tool-factory.ts";
import {
  formatArgCorrection,
  withDeprecation,
} from "../../../tool-factory-helpers.ts";
import type { DshAttachmentService } from "./attachment.ts";
import {
  assetLoaderKindOf,
  attachAssetLoadDescriptor,
  inferredAssetLoad,
  normalizeAssetLoadName,
  normalizeReportedAssetLoad,
} from "./asset-load-observation.ts";
import type { DshFileObservationReporter } from "./file-observation.ts";
import { dslParameterMapToJsonSchema, zodShapeToDsh } from "./tool-schema.ts";
import {
  DSH_IMAGE_ATTACHMENT_REFS_KEY,
  normalizeCanonicalResult,
  saveImageAttachments,
  toCanonicalContext,
  toContentWithImages,
  toTextContent,
} from "./tool-value.ts";
import {
  DSH_RESERVED_RUN_CODE_NAME,
  DshReservedToolNameError,
} from "./tool-reserved-name.ts";
import { DSH_TOOL_PRESENTATION } from "./tool-presentation.ts";
import type {
  CanonicalAssetLoadObservation,
  CanonicalToolDef,
  CanonicalToolContext,
} from "../../../types.ts";
import type { DshToolDefinition, DshToolRunContext } from "./tool-types.ts";

// Preserve the tool-factory module's original public surface.
export { verifyZodSchemaContract, dslParameterMapToJsonSchema } from "./tool-schema.ts";
export { DSH_IMAGE_ATTACHMENT_REFS_KEY } from "./tool-value.ts";
export {
  DSH_RESERVED_RUN_CODE_NAME,
  DshReservedToolNameError,
} from "./tool-reserved-name.ts";
export { DSH_TOOL_PRESENTATION } from "./tool-presentation.ts";
export type { DshToolPresentation } from "./tool-presentation.ts";
export type {
  DshArrayValueSchema,
  DshBooleanValueSchema,
  DshGenericCallView,
  DshGenericResultView,
  DshIntegerValueSchema,
  DshJsonSchema,
  DshJsonValueSchema,
  DshNullValueSchema,
  DshNumberValueSchema,
  DshObjectValueSchema,
  DshOneOfValueSchema,
  DshParameterPropertySpec,
  DshParameterSchemaSpec,
  DshPresentResult,
  DshStringValueSchema,
  DshToolCallKind,
  DshToolCallView,
  DshToolDefinition,
  DshToolResultView,
  DshToolRunContext,
  DshValueSchemaAnnotations,
  DshValueSchemaSpec,
} from "./tool-types.ts";

/** Requested asset name from parsed/raw args (own `name` string only). */
function requestedAssetName(args: unknown): string {
  if (args === null || typeof args !== "object" || Array.isArray(args)) return "unknown";
  const record = args as Record<string, unknown>;
  return Object.hasOwn(record, "name") && typeof record.name === "string" ? record.name : "unknown";
}

// ── Factory ──────────────────────────────────────────────────────────────────

/**
 * IToolFactory adapter for the dsh platform.
 *
 * Compiles CanonicalToolDefs into register-ready definitions
 * (`DshToolDefinition`, the structural mirror of the harness `ToolDefinition`
 * register input — NOT `defineTool()` options): zod args → standard JSON
 * Schema `parameters`, the raw annotation-only `{}` for `output.schema`, a
 * render that emits the canonical text and (when an attachment service is
 * configured) one `ImageBlock` per saved image ref, and an execute that maps
 * `exec.signal` → `context.abort`, returns the canonical ToolResult, and
 * commits image attachments through that service.
 *
 * Prefer compileAll() over compile(): dsh tool definitions require a `name`,
 * which only the record key provides (same constraint as the Pi adapter).
 */
export interface DshToolFactoryOptions {
  memoryContext?: (exec: DshToolRunContext, name: string) => Pick<CanonicalToolContext, "agent" | "directory" | "worktree">;
  /**
   * The mounted harness image-attachment service, in the structural shape of
   * DshAttachmentService (the dsh entry resolves it per call through
   * `attachmentsProvider`). When present, `execute` saves every canonical
   * image attachment through `saveImage` and `output.render` emits one dsh
   * `ImageBlock` per saved ref; when absent the adapter keeps its text-only
   * output exactly — no throw, no placeholder, no fabricated ref.
   */
  attachments?: DshAttachmentService;
  /**
   * Per-execution attachment-service probe (late-mount aware). Wins over the
   * static `attachments` value so a service mounted after plugin boot is still
   * observed without recompiling the registered tool definitions.
   */
  attachmentsProvider?: () => DshAttachmentService | undefined;
  /**
   * Per-execution file-observation reporter (late-mount aware). When a host
   * filesystem service is mounted, the resolved reporter is installed as the
   * canonical context's optional `observeFile` port so a tool that really
   * read/wrote a file (hashline) emits a real host `fs/observed` event with
   * the host's own target + version and the original DSH run context as actor.
   * Absent / no file system → the port stays undefined and tool behavior is
   * unchanged.
   */
  fileObservationProvider?: () => DshFileObservationReporter | undefined;
}

export class DshToolFactory implements IToolFactory {
  /**
   * Optional durable image-attachment service resolver (see
   * {@link DshToolFactoryOptions.attachments} / `attachmentsProvider`). The
   * compiled execute closures resolve it per call so a late-mounted host
   * service is observed without recompiling tools.
   */
  readonly #resolveAttachments: () => DshAttachmentService | undefined;
  readonly #imageCapable: boolean;
  readonly #memoryContext: DshToolFactoryOptions["memoryContext"];
  readonly #resolveFileObservation: () => DshFileObservationReporter | undefined;

  constructor(options: DshToolFactoryOptions = {}) {
    const staticAttachments = options.attachments;
    this.#resolveAttachments =
      options.attachmentsProvider ?? (() => staticAttachments);
    this.#imageCapable =
      options.attachments !== undefined || options.attachmentsProvider !== undefined;
    this.#memoryContext = options.memoryContext;
    this.#resolveFileObservation = options.fileObservationProvider ?? (() => undefined);
  }

  compile<Args extends z.ZodRawShape>(def: CanonicalToolDef<Args>): unknown {
    // compile() receives no name (CanonicalToolDef carries none); compileAll()
    // supplies it from the record key. "" marks "name unknown to the factory".
    return this.#compileNamed("", def);
  }

  compileAll(defs: Record<string, CanonicalToolDef>): Record<string, unknown> {
    const result: Record<string, unknown> = {};
    for (const [name, def] of Object.entries(defs)) {
      result[name] = this.#compileNamed(name, def);
    }
    return result;
  }

  /** Internal — compile one canonical def with an explicit tool name. */
  #compileNamed<Args extends z.ZodRawShape>(
    name: string,
    def: CanonicalToolDef<Args>,
  ): DshToolDefinition {
    // Registration-time guard: dsh reserves `run_code` unconditionally for its
    // PTC/code-mode transport and register() throws on the collision (dsh
    // packages/core/tools/src/index.ts:1044-1046). Refuse before registration
    // with a named rolebox error rather than letting the host throw a bare
    // Error mid-registration.
    if (name === DSH_RESERVED_RUN_CODE_NAME) {
      throw new DshReservedToolNameError(name);
    }
    // Compile the author DSL to register-ready raw JSON Schema — register()
    // does not run defineTool()'s parameter compiler, so we must. See
    // ./tool-schema.ts and dslParameterMapToJsonSchema().
    const parameters = dslParameterMapToJsonSchema(zodShapeToDsh(def.args));
    // Compiled once per tool (not per call) — the SAME zod object root drives
    // incoming-args validation in execute().
    const argsSchema = z.object(def.args);
    // Per compiled tool and agent. Remember only an opaque digest, never reuse
    // a result or prevent a retry after a workspace or page change.
    const previousFailure = new WeakMap<object, string>();
    const memoryContext = this.#memoryContext;
    // Optional native-presentation surface. Absent for tools rolebox has no
    // truthful view for — they fall back to dsh's generic presentation. Members
    // are spread individually so an entry declaring only some of them never
    // emits the others as `undefined` placeholders.
    const presentation = DSH_TOOL_PRESENTATION[name];
    // Image transport: the execute closure resolves the service per call
    // (late-mount aware); render is pure and only emits image blocks for refs
    // the execute actually parked on the value.
    const resolveAttachments = this.#resolveAttachments;
    const imageCapable = this.#imageCapable;
    const resolveFileObservation = this.#resolveFileObservation;
    // Structured asset-load telemetry is only installed for the four exact
    // published rolebox loader names; every other tool keeps its exact value
    // shape and adds no metadata.
    const assetLoader = assetLoaderKindOf(name);

    return {
      name,
      description: withDeprecation(def.description, def.deprecated),
      parameters,
      output: {
        // ToolResult is heterogeneous (string | {title?, output, metadata?,
        // attachments?}) — the raw-subset annotation-only schema `{}`
        // (unconstrained JSON, contract §3.3) is the honest declaration.
        // MUST NOT use the DSL `{type:"json"}` node here: the real dsh-tools
        // register() validates `output.schema` with assertSupportedJsonSchema
        // (raw JSON-schema subset, §3.3) and rejects `"json"` as an
        // unsupported raw type — that rejection blocks a clean `dsh` boot
        // (observed in a live dsh boot test).
        schema: {},
        // Text-only without an attachment service — byte-identical to the
        // behavior before image transport existed. With one, the same text
        // blocks come first, followed by an `ImageBlock` per ref the execute
        // saved (never a ref the value does not actually carry).
        render: imageCapable
          ? (_args, value) => toContentWithImages(value)
          : (_args, value) => toTextContent(value),
        ...(presentation?.presentationMeta
          ? { presentationMeta: presentation.presentationMeta }
          : {}),
      },
      ...(presentation?.isConcurrencySafe
        ? { isConcurrencySafe: presentation.isConcurrencySafe }
        : {}),
      ...(presentation?.presentCall ? { presentCall: presentation.presentCall } : {}),
      ...(presentation?.presentResult
        ? { presentResult: presentation.presentResult }
        : {}),
      async execute(args, exec) {
        // Honor exec.signal: surface caller cancellation before invoking the
        // canonical body and forward the signal as context.abort.
        if (exec.signal.aborted) {
          throw exec.signal.reason ?? new Error("tool call aborted");
        }
        // Validate the raw incoming args against the compiled zod root: the
        // dsh host does NOT parse `parameters` (they are raw JSON Schema for
        // the wire), so without this every canonical tool ran with required
        // args unenforced, `.default()` values unapplied, and `.min()`/.enum()
        // unrun — a missing required arg surfaced as a raw TypeError. On
        // failure most tools return a correction string. Tools with explicit
        // failure reporting throw so the host also records isError.
        // Non-strict parsing strips unknown keys.
        // This deliberately diverges from the Pi path (src/hooks/tool-before.ts:104
        // uses `.strict()`) to keep the blast radius minimal — dsh callers may
        // pass extra keys, and rejecting them would turn valid calls into new
        // failures. `parsed.data` carries applied defaults and coerced types.
        const parsed = argsSchema.safeParse(args);
        if (!parsed.success) {
          const correction = formatArgCorrection(parsed.error.issues, args);
          if (name.startsWith("browse_") || name === "interactive_terminal" || name === "hashline_read") {
            throw new Error(`[invalid_arguments] ${correction}`);
          }
          if (assetLoader === undefined) return correction;
          return attachAssetLoadDescriptor(correction, {
            kind: assetLoader.kind,
            name: normalizeAssetLoadName(requestedAssetName(args)),
            ok: false,
            error: "invalid-arguments",
          });
        }
        const context = toCanonicalContext(exec);
        if ((name.startsWith("memory_") || name === "context_assemble") && memoryContext) {
          Object.assign(context, memoryContext(exec, name));
        }
        // File observation bridge: resolve the reporter per execute (late-mount
        // aware) and hand the canonical tool an optional port that reports only
        // what really happened. The ORIGINAL DSH run context is the actor, so
        // the host event carries the real session, tool name and call id.
        const observeFile = resolveFileObservation();
        if (observeFile !== undefined) {
          context.observeFile = async (event) => {
            try {
              await observeFile(exec, event);
            } catch {
              /* observation is evidence, never a tool failure */
            }
          };
        }
        // Asset-load observation bridge: capture the structured outcome the
        // canonical loader reports for this call only (never shared across
        // calls, never changing the returned value).
        let reportedAssetLoad: CanonicalAssetLoadObservation | undefined;
        if (assetLoader !== undefined) {
          context.observeAssetLoad = (event) => {
            if (reportedAssetLoad === undefined) reportedAssetLoad = event;
          };
        }
        const result = await def.execute(parsed.data, context);
        // DSH marks every resolved value as success, even canonical error envelopes.
        let failure: string | undefined;
        if ((name.startsWith("browse_") || name === "interactive_terminal") &&
            typeof result !== "string" && result.metadata?.error === true) {
          failure = `[${result.metadata.code}] ${result.output}`;
        }
        if ((name === "hashline_read" || name === "hashline_edit") &&
            typeof result === "string" && /^Error(:| reading file:)/.test(result)) {
          failure = result;
        }
        if (failure !== undefined) {
          if (exec.agent) {
            const key = createHash("sha256").update(JSON.stringify([parsed.data, failure])).digest("hex");
            const repeated = previousFailure.get(exec.agent) === key;
            previousFailure.set(exec.agent, key);
            if (repeated) failure += "\nSame request failed again. Check the prerequisite or change the arguments before retrying.";
          }
          throw new Error(failure);
        }
        if (exec.agent) previousFailure.delete(exec.agent);
        const assetDescriptor = assetLoader === undefined
          ? undefined
          : reportedAssetLoad !== undefined
            ? normalizeReportedAssetLoad(assetLoader, reportedAssetLoad, requestedAssetName(parsed.data))
            : inferredAssetLoad(assetLoader, requestedAssetName(parsed.data), result);
        // Canonical tools whose body returns a JSON-object string (e.g. the
        // graph tools' `json(...)`) must stay byte-identical as MODEL-VISIBLE
        // text (toTextContent prefers `.output`) while ALSO resolving to a
        // structured value for Code Mode callers (`created.graph_id`). When
        // the string parses to a plain non-array object with no own `output`
        // key, wrap it as `{ output: <original string>, ...parsed }` — the
        // spread cannot clobber `output` because we checked the key is absent,
        // so rendered text is unchanged. Confined to the dsh adapter:
        // src/graph/tools/index.ts `json()` is untouched because
        // opencode/Pi render it as text.
        const value = normalizeCanonicalResult(result);
        // Image transport: with a mounted attachment service, commit every
        // canonical image attachment NOW — the ref must exist before the host
        // appends the result — and park the refs on the value for the pure
        // render above. Without a service, or with no saveable image, the value
        // is returned exactly as today (no extra key, no fabricated ref).
        const attachments = resolveAttachments();
        if (attachments !== undefined) {
          const refs = await saveImageAttachments(attachments, value);
          if (refs.length > 0) {
            const withRefs = {
              ...(value as Record<string, unknown>),
              [DSH_IMAGE_ATTACHMENT_REFS_KEY]: refs,
            };
            return assetDescriptor === undefined
              ? withRefs
              : attachAssetLoadDescriptor(withRefs, assetDescriptor);
          }
        }
        if (name === "browse_screenshot" && typeof result !== "string" && result.attachments?.length) {
          return { ...result, output: result.output + "\nImage not attached in this host. Use DOM measurements or a supported image reader." };
        }
        return assetDescriptor === undefined
          ? value // canonical ToolResult — lossless JSON
          : attachAssetLoadDescriptor(value, assetDescriptor);
      },
    };
  }
}
