/**
 * Shared tool-result content blocks for the Pi and Codex adapters.
 *
 * Both hosts accept the same inline model-facing result vocabulary: a text
 * block plus optional base64 image blocks. The conversion boundary is part of
 * the model-visible contract, so it lives here instead of being duplicated in
 * each host factory:
 *
 * - only `type: "file"` attachments whose `mime` starts with `image/` AND
 *   whose `url` is a base64 image data URI are converted;
 * - every other attachment (PDFs included) and every malformed data URI is
 *   skipped silently;
 * - blocks keep attachment order and always come after the text block;
 * - metadata never rides the content blocks.
 */

import type { ToolAttachment } from "../../types.ts";
import { parseImageDataUri } from "../../tool-factory-helpers.ts";

/** One model-visible text content block. */
export interface TextContentBlock {
  type: "text";
  text: string;
}

/** One inline base64 image content block (bare payload, no data-URI header). */
export interface ImageContentBlock {
  type: "image";
  data: string;
  mimeType: string;
}

/** Model-facing content block shared by Pi results and MCP results. */
export type ToolResultContentBlock = TextContentBlock | ImageContentBlock;

/**
 * Convert canonical image attachments into inline image content blocks.
 * Non-image and malformed attachments are skipped in order.
 */
export function imageAttachmentBlocks(
  attachments: readonly ToolAttachment[] | undefined,
): ImageContentBlock[] {
  const blocks: ImageContentBlock[] = [];
  for (const attachment of attachments ?? []) {
    if (attachment.type !== "file" || !attachment.mime.startsWith("image/")) continue;
    const image = parseImageDataUri(attachment.url);
    if (!image) continue;
    blocks.push({ type: "image", data: image.data, mimeType: image.mimeType });
  }
  return blocks;
}

/**
 * Build the text-first content block list for a structured canonical result.
 * The text block is always present; image attachments follow it.
 */
export function structuredToolResultBlocks(result: {
  output: string;
  attachments?: readonly ToolAttachment[];
}): ToolResultContentBlock[] {
  return [
    { type: "text", text: result.output },
    ...imageAttachmentBlocks(result.attachments),
  ];
}

/**
 * Extract the joined text of a host tool result's content blocks. Accepts a
 * plain string, a string array, or an array of `{ type: "text", text }`
 * blocks (the shape both Pi and DSH use); non-text blocks are skipped.
 */
export function toolResultContentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.flatMap((block) => {
    if (typeof block === "string") return [block];
    if (!block || typeof block !== "object") return [];
    const item = block as { type?: unknown; text?: unknown };
    return item.type === "text" && typeof item.text === "string" ? [item.text] : [];
  }).join("\n");
}

/**
 * The shared text projection of a tool result for after-the-fact hooks and
 * function observation: the joined text content, prefixed with an error marker
 * when the tool reported an error.
 */
export function normalizedToolResultOutput(content: unknown, isError: boolean): string {
  const text = toolResultContentText(content);
  return isError ? `[tool error]\n${text}` : text;
}
