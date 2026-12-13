/**
 * Shared canonical tool result shapes.
 *
 * Defined in utils so capture-artifact primitives and pure tool helpers can use
 * them without depending upward on the platform layer; `platform/types.ts`
 * re-exports the same types for existing consumers.
 */

export type ToolAttachment = {
  type: "file";
  mime: string;
  url: string;
  filename?: string;
};

export type ToolResult =
  | string
  | {
      title?: string;
      output: string;
      metadata?: Record<string, unknown>;
      attachments?: ToolAttachment[];
    };
