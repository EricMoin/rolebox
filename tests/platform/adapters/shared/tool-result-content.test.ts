import { describe, expect, it } from "vitest";
import {
  imageAttachmentBlocks,
  structuredToolResultBlocks,
} from "../../../../src/platform/adapters/shared/tool-result-content.ts";

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

describe("shared tool-result content blocks", () => {
  it("keeps valid image attachments in order after the text block", () => {
    const attachments = [
      { type: "file" as const, mime: "application/pdf", url: "data:application/pdf;base64,AAAA" },
      { type: "file" as const, mime: "image/png", url: `data:image/png;base64,${PNG}` },
      { type: "file" as const, mime: "image/png", url: "https://example.test/x.png" },
      { type: "file" as const, mime: "image/png", url: "data:image/jpeg;base64,/9j/4AAQ" },
    ];
    expect(structuredToolResultBlocks({ output: "two images", attachments })).toEqual([
      { type: "text", text: "two images" },
      { type: "image", data: PNG, mimeType: "image/png" },
      { type: "image", data: "/9j/4AAQ", mimeType: "image/jpeg" },
    ]);
    expect(imageAttachmentBlocks(undefined)).toEqual([]);
    expect(structuredToolResultBlocks({ output: "plain" })).toEqual([
      { type: "text", text: "plain" },
    ]);
  });

  it("skips non-image, non-data-URI and malformed attachments", () => {
    expect(imageAttachmentBlocks([
      { type: "file" as const, mime: "application/pdf", url: "data:application/pdf;base64,AAAA" },
      { type: "file" as const, mime: "image/png", url: "data:image/png,AAAA" },
      { type: "file" as const, mime: "image/png", url: "data:image/png;base64" },
      { type: "file" as const, mime: "image/png", url: "" },
      { type: "file" as const, mime: "image/png", url: "data:image/png;base64,AA A" },
    ])).toEqual([]);
  });
});
