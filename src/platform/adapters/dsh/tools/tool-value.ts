/**
 * Canonical ToolResult value/context mapping and image transport for the DSH
 * tool factory.
 *
 * ── Image transport ───────────────────────────────────────────────────────
 * dsh content blocks reference a stored image instead of carrying bytes
 * (`ImageBlock = { type: 'image'; attachment: ImageAttachmentRef }`,
 * `dsh-llm/lib/types/types.d.ts:54-58`), so a canonical attachment — a base64
 * `data:` URI — can never be rendered as-is. When the factory is constructed
 * WITH an attachment service (`DshToolFactoryOptions.attachments`, the
 * structural port in ./attachment.ts), the compiled `execute` commits every
 * canonical image attachment through it and parks the durable refs on the
 * returned value, and the pure `output.render` emits `[text, image, ...]` —
 * the same block order the harness `read_image` tool returns
 * (packages/fs/tool-fs/src/read-image.ts). When the service is absent the
 * adapter's output stays EXACTLY its text-only behavior: no throw, no
 * placeholder, no fabricated ref.
 *
 * @module
 */

import { parseImageDataUri } from "../../../tool-factory-helpers.ts";
import type { CanonicalToolContext } from "../../../types.ts";
import { isDshImageMediaType } from "./attachment.ts";
import type { DshAttachmentService, DshImageAttachmentRef } from "./attachment.ts";
import type { DshContentBlock } from "../contract-types.ts";
import type { DshToolRunContext } from "./tool-types.ts";

/**
 * Render a canonical ToolResult (string | {output, metadata, ...}) as native
 * text content. String results pass through; object results prefer `output`
 * and fall back to a JSON projection.
 */
export function toTextContent(value: unknown): DshContentBlock[] {
  if (typeof value === "string") return [{ type: "text", text: value }];
  if (value && typeof value === "object") {
    const output = (value as { output?: unknown }).output;
    if (typeof output === "string") return [{ type: "text", text: output }];
    return [{ type: "text", text: JSON.stringify(value) }];
  }
  return [{ type: "text", text: String(value) }];
}

/**
 * The own key under which the compiled `execute` parks the durable refs of the
 * image attachments it saved, so the PURE, synchronous `output.render` can
 * rebuild the identical content during live streaming AND on session-log
 * replay. Additive and non-canonical — `output.schema` stays the
 * annotation-only `{}` — and no other adapter reads it. Absent whenever no
 * image was saved (no service, no image attachment, or every attachment
 * malformed), so a value without it renders exactly today's text.
 */
export const DSH_IMAGE_ATTACHMENT_REFS_KEY = "imageAttachments";

/**
 * Structural validation of a ref before it may become an `ImageBlock`: dsh's
 * `ImageBlock.attachment` is a harness `ImageAttachmentRef` whose `mediaType`
 * is one of the four accepted raster types, so a replay-restored or
 * hand-written ref that is not one is dropped rather than emitted as a block
 * the client cannot resolve.
 */
function isImageAttachmentRef(value: unknown): value is DshImageAttachmentRef {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const ref = value as Partial<DshImageAttachmentRef>;
  return (
    typeof ref.attachmentId === "string" &&
    ref.attachmentId.length > 0 &&
    typeof ref.mediaType === "string" &&
    isDshImageMediaType(ref.mediaType) &&
    typeof ref.bytes === "number" &&
    typeof ref.width === "number" &&
    typeof ref.height === "number" &&
    (ref.name === undefined || typeof ref.name === "string")
  );
}

/** The image refs a compiled `execute` parked on a structured result value. */
function imageRefsFromValue(value: unknown): DshImageAttachmentRef[] {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return [];
  const refs = (value as Record<string, unknown>)[DSH_IMAGE_ATTACHMENT_REFS_KEY];
  return Array.isArray(refs) ? refs.filter(isImageAttachmentRef) : [];
}

/**
 * Render a structured result as its canonical text content followed by one dsh
 * `ImageBlock` per saved ref — `[{type:"text",…},{type:"image",attachment},…]`,
 * the same block order and shape the harness `read_image` tool uses
 * (`packages/fs/tool-fs/src/read-image.ts` `imageReadContent`). Only used when
 * an attachment service is configured; without one `render` stays text-only,
 * so no value can ever fabricate an image block.
 */
export function toContentWithImages(value: unknown): DshContentBlock[] {
  const content = toTextContent(value);
  for (const ref of imageRefsFromValue(value)) {
    content.push({ type: "image", attachment: ref });
  }
  return content;
}

/** The canonical `attachments` array of a structured ToolResult (defensive). */
function canonicalAttachmentsFromValue(value: unknown): unknown[] {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return [];
  const attachments = (value as { attachments?: unknown }).attachments;
  return Array.isArray(attachments) ? attachments : [];
}

/**
 * Persist every canonical image attachment of a structured ToolResult through
 * the mounted attachment service and return the durable refs, in order.
 *
 * The conversion boundary mirrors the pi and codex adapters: only a
 * `type: "file"` attachment whose `mime` starts with `image/` AND whose `url`
 * is a base64 `data:` URI is saved, and the URI's own media type must be one
 * of the four raster types the harness store accepts — `image/svg+xml` and
 * friends are skipped, never guessed at. Every other attachment — PDFs
 * included, which keep their existing text line — and every malformed data URI
 * is skipped silently.
 *
 * A rejection from the service PROPAGATES: the canonical text already promises
 * an image, and silently dropping it would leave the model believing it saw a
 * picture that never entered durable history. The host surfaces the rejection
 * as the tool call's failure.
 */
export async function saveImageAttachments(
  service: DshAttachmentService,
  value: unknown,
): Promise<DshImageAttachmentRef[]> {
  const refs: DshImageAttachmentRef[] = [];
  for (const entry of canonicalAttachmentsFromValue(value)) {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) continue;
    const attachment = entry as {
      type?: unknown;
      mime?: unknown;
      url?: unknown;
      filename?: unknown;
    };
    if (attachment.type !== "file") continue;
    if (typeof attachment.mime !== "string" || !attachment.mime.startsWith("image/")) continue;
    const image = parseImageDataUri(attachment.url);
    if (!image) continue;
    if (!isDshImageMediaType(image.mimeType)) continue;
    const name =
      typeof attachment.filename === "string" && attachment.filename.length > 0
        ? attachment.filename
        : undefined;
    refs.push(
      await service.saveImage({
        data: Buffer.from(image.data, "base64"),
        mediaType: image.mimeType,
        ...(name === undefined ? {} : { name }),
      }),
    );
  }
  return refs;
}

/**
 * Build a CanonicalToolContext from the dsh ToolRunContext.
 *
 * The canonical contract's `abort` is backed by the REQUIRED `exec.signal`
 * (contract §3.5: async tool bodies must observe or forward `exec.signal`).
 * Identity fields are extracted by convention with fallbacks (Pi-adapter
 * style): the agent's session id / call id stand in for session/message ids,
 * and the session header's `cwd` for directory/worktree.
 *
 * `metadata()` and `ask()` have NO dsh ToolRunContext equivalent — dsh gates
 * permissions via the `tools/pre-execute` ToolGuard pipeline, not per-call
 * callbacks — so they are documented no-ops.
 */
export function toCanonicalContext(exec: DshToolRunContext): CanonicalToolContext {
  const agent = exec.agent;
  const session = agent?.session;
  const cwd = session?.header?.cwd;
  return {
    sessionID: String(session?.id ?? agent?.id ?? exec.callId ?? exec.rootCallId ?? ""),
    messageID: String(exec.callId ?? exec.rootCallId ?? ""),
    agent: String(agent?.id ?? ""),
    directory: typeof cwd === "string" ? cwd : "",
    worktree: typeof cwd === "string" ? cwd : "",
    abort: exec.signal,
    metadata() {
      // No dsh ToolRunContext seam for per-call metadata — documented no-op.
    },
    async ask() {
      // dsh permission gating lives in the tools/pre-execute ToolGuard
      // pipeline, not in the tool body — documented no-op.
    },
  };
}

/**
 * Wrap a JSON-object string result as `{ output: <original string>, ...parsed }`
 * without altering model-visible text. Every other result shape passes through
 * unchanged.
 */
export function normalizeCanonicalResult(result: unknown): unknown {
  if (typeof result !== "string") return result;
  try {
    const parsed = JSON.parse(result) as unknown;
    if (
      parsed !== null &&
      typeof parsed === "object" &&
      !Array.isArray(parsed) &&
      !Object.prototype.hasOwnProperty.call(parsed, "output")
    ) {
      return { output: result, ...(parsed as Record<string, unknown>) };
    }
  } catch {
    // Not JSON — pass the original string through unchanged.
  }
  return result;
}
