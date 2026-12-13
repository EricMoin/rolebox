import { describe, expect, it, vi } from "vitest";
import {
  AntigravityConversationClient,
  type FetchLike,
} from "../../../../src/platform/adapters/antigravity/conversation-client.ts";

function jsonResponse(body: unknown): Awaited<ReturnType<FetchLike>> {
  return {
    ok: true,
    status: 200,
    statusText: "OK",
    text: async () => JSON.stringify(body),
  };
}

describe("AntigravityConversationClient list response validation", () => {
  it("keeps only addressable conversation objects from ListConversations", async () => {
    const fetch = vi.fn<FetchLike>(async () =>
      jsonResponse({
        conversations: [
          null,
          42,
          [],
          { id: "" },
          { id: 123 },
          { id: "c1", annotations: { title: "One" } },
          { id: "c2" },
        ],
        nextPageToken: "page-2",
      }),
    );
    const client = new AntigravityConversationClient({
      address: "127.0.0.1:9",
      csrfToken: "token",
      fetch,
    });
    const response = await client.listConversations();
    expect(response).toEqual({
      conversations: [
        { id: "c1", annotations: { title: "One" } },
        { id: "c2" },
      ],
      nextPageToken: "page-2",
    });
  });
});
