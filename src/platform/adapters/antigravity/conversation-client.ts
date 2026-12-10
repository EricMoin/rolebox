/**
 * Antigravity `ConversationService` Connect HTTP+JSON client.
 *
 * Speaks the documented Connect protocol exposed by the local Antigravity
 * language server:
 *   POST http://${ANTIGRAVITY_LS_ADDRESS}/product.v1.ConversationService/<Method>
 *   Headers:
 *     Content-Type: application/json
 *     Connect-Protocol-Version: 1
 *     x-antigravity-csrf-token: ${ANTIGRAVITY_CSRF_TOKEN}
 */

export type AntigravityRunState =
  | "RUN_STATE_IDLE"
  | "RUN_STATE_RUNNING"
  | "RUN_STATE_CANCELLING"
  | (string & {});

export interface AntigravityConversationMetadata {
  createTime?: string;
  projectId?: string;
  environmentId?: string;
  parentConversationId?: string;
  rootConversationId?: string;
  tags?: string[];
}

export interface AntigravityConversationAnnotations {
  title?: string;
  tags?: string[];
  archived?: boolean;
  pinned?: boolean;
  starred?: boolean;
  conversationGroupId?: string;
}

export interface AntigravityConversationState {
  summary?: string;
  runState?: AntigravityRunState;
  updateTime?: string;
}

export interface AntigravityConversation {
  id: string;
  metadata?: AntigravityConversationMetadata;
  annotations?: AntigravityConversationAnnotations;
  state?: AntigravityConversationState;
}

export interface CreateConversationRequest {
  projectId?: string;
  environmentId?: string;
  title?: string;
  tags?: string[];
  model?: string;
  prompt?: Array<{ text: string }>;
}

export interface ListConversationsRequest {
  pageSize?: number;
  pageToken?: string;
  projectId?: string;
  parentConversationId?: string;
  tags?: string[];
  includeArchived?: boolean;
}

export interface ListConversationsResponse {
  conversations: AntigravityConversation[];
  nextPageToken?: string;
}

export type FetchLike = (
  input: string,
  init?: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    signal?: AbortSignal;
  },
) => Promise<{
  ok: boolean;
  status: number;
  statusText: string;
  text(): Promise<string>;
}>;

export interface AntigravityConversationClientOptions {
  /** Override `ANTIGRAVITY_LS_ADDRESS` (`host:port`, no scheme). */
  address?: string;
  /** Override `ANTIGRAVITY_CSRF_TOKEN`. */
  csrfToken?: string;
  /** Override default `ANTIGRAVITY_PROJECT_ID`. */
  projectId?: string;
  /** Override environment lookup (defaults to `process.env`). */
  env?: Readonly<Record<string, string | undefined>>;
  /** Injectable HTTP fetch implementation (defaults to global `fetch`). */
  fetch?: FetchLike;
  /** Per-request timeout in milliseconds (default 15_000). */
  timeoutMs?: number;
}

/** Structured HTTP failure from a ConversationService Connect call. */
export class AntigravityHttpError extends Error {
  readonly method: string;
  readonly status: number;
  readonly statusText: string;

  constructor(method: string, status: number, statusText: string, body: string) {
    super(
      `Antigravity ConversationService/${method} failed (HTTP ${status} ${statusText}): ${body || "empty response"}`,
    );
    this.name = "AntigravityHttpError";
    this.method = method;
    this.status = status;
    this.statusText = statusText;
  }
}

export class AntigravityConversationClient {
  private readonly env: Readonly<Record<string, string | undefined>>;
  private readonly explicitAddress?: string;
  private readonly explicitCsrfToken?: string;
  private readonly explicitProjectId?: string;
  private readonly fetchImpl: FetchLike;
  private readonly timeoutMs: number;

  constructor(options: AntigravityConversationClientOptions = {}) {
    this.env = options.env ?? process.env;
    this.explicitAddress = options.address;
    this.explicitCsrfToken = options.csrfToken;
    this.explicitProjectId = options.projectId;
    this.fetchImpl = options.fetch ?? (globalThis.fetch as unknown as FetchLike);
    this.timeoutMs = options.timeoutMs ?? 15_000;
  }

  get address(): string | undefined {
    const raw = this.explicitAddress ?? this.env.ANTIGRAVITY_LS_ADDRESS;
    const trimmed = raw?.trim();
    return trimmed ? trimmed : undefined;
  }

  get csrfToken(): string | undefined {
    const raw = this.explicitCsrfToken ?? this.env.ANTIGRAVITY_CSRF_TOKEN;
    const trimmed = raw?.trim();
    return trimmed ? trimmed : undefined;
  }

  get defaultProjectId(): string | undefined {
    const raw = this.explicitProjectId ?? this.env.ANTIGRAVITY_PROJECT_ID;
    const trimmed = raw?.trim();
    return trimmed ? trimmed : undefined;
  }

  /** Whether both LS address and CSRF token are available for ConversationService calls. */
  get configured(): boolean {
    return this.address !== undefined && this.csrfToken !== undefined;
  }

  private async rpc<T>(method: string, body: Record<string, unknown>, signal?: AbortSignal): Promise<T> {
    const address = this.address;
    const token = this.csrfToken;
    if (!address || !token) {
      throw new Error(
        "Antigravity ConversationService is unavailable: ANTIGRAVITY_LS_ADDRESS and ANTIGRAVITY_CSRF_TOKEN must be set in the environment.",
      );
    }

    const url = `http://${address}/product.v1.ConversationService/${method}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error("ConversationService request timed out")), this.timeoutMs);
    timer.unref();

    const onAbort = () => controller.abort(signal?.reason);
    if (signal) {
      if (signal.aborted) controller.abort(signal.reason);
      else signal.addEventListener("abort", onAbort, { once: true });
    }

    try {
      const response = await this.fetchImpl(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Connect-Protocol-Version": "1",
          "x-antigravity-csrf-token": token,
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });

      const raw = await response.text();
      if (!response.ok) {
        throw new AntigravityHttpError(method, response.status, response.statusText, raw);
      }
      return (raw ? JSON.parse(raw) : {}) as T;
    } finally {
      clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onAbort);
    }
  }

  async createConversation(
    request: CreateConversationRequest = {},
    signal?: AbortSignal,
  ): Promise<AntigravityConversation> {
    const payload: Record<string, unknown> = {};
    const projectId = request.projectId ?? this.defaultProjectId;
    if (projectId) payload.projectId = projectId;
    if (request.environmentId && projectId) payload.environmentId = request.environmentId;
    if (request.title) payload.title = request.title;
    if (request.tags && request.tags.length > 0) payload.tags = request.tags;
    if (request.model) payload.model = request.model;
    if (request.prompt && request.prompt.length > 0) payload.prompt = request.prompt;

    const response = await this.rpc<{ conversation?: AntigravityConversation }>(
      "CreateConversation",
      payload,
      signal,
    );
    if (!response.conversation?.id) {
      throw new Error("Antigravity ConversationService/CreateConversation returned no conversation ID");
    }
    return response.conversation;
  }

  async listConversations(
    request: ListConversationsRequest = {},
    signal?: AbortSignal,
  ): Promise<ListConversationsResponse> {
    const payload: Record<string, unknown> = {};
    if (request.pageSize !== undefined) payload.pageSize = request.pageSize;
    if (request.pageToken !== undefined) payload.pageToken = request.pageToken;
    if (request.projectId !== undefined) payload.projectId = request.projectId;
    if (request.parentConversationId !== undefined) {
      payload.parentConversationId = request.parentConversationId;
    }
    if (request.tags !== undefined) payload.tags = request.tags;
    if (request.includeArchived !== undefined) payload.includeArchived = request.includeArchived;

    const response = await this.rpc<{
      conversations?: AntigravityConversation[];
      nextPageToken?: string;
    }>("ListConversations", payload, signal);

    return {
      conversations: Array.isArray(response.conversations) ? response.conversations : [],
      ...(typeof response.nextPageToken === "string" && response.nextPageToken.length > 0
        ? { nextPageToken: response.nextPageToken }
        : {}),
    };
  }

  async getConversation(
    conversationId: string,
    signal?: AbortSignal,
  ): Promise<AntigravityConversation | null> {
    const response = await this.rpc<
      AntigravityConversation | { conversation?: AntigravityConversation }
    >("GetConversation", { conversationId }, signal);
    if ("conversation" in response && response.conversation?.id) {
      return response.conversation;
    }
    if ("id" in response && typeof response.id === "string" && response.id.length > 0) {
      return response as AntigravityConversation;
    }
    return null;
  }

  async updateConversation(
    conversationId: string,
    annotations: AntigravityConversationAnnotations,
    signal?: AbortSignal,
  ): Promise<AntigravityConversation | null> {
    const response = await this.rpc<
      AntigravityConversation | { conversation?: AntigravityConversation }
    >("UpdateConversation", { conversationId, annotations }, signal);
    if ("conversation" in response && response.conversation?.id) {
      return response.conversation;
    }
    if ("id" in response && typeof response.id === "string" && response.id.length > 0) {
      return response as AntigravityConversation;
    }
    return null;
  }

  async deleteConversation(conversationId: string, signal?: AbortSignal): Promise<void> {
    await this.rpc("DeleteConversation", { conversationId }, signal);
  }
}
