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

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function unwrapConversationResponse(response: unknown): AntigravityConversation | null {
  const record = asRecord(response);
  if (!record) return null;
  const wrapped = asRecord(record.conversation);
  if (wrapped && typeof wrapped.id === "string" && wrapped.id.length > 0) {
    return wrapped as unknown as AntigravityConversation;
  }
  if (typeof record.id === "string" && record.id.length > 0) {
    return record as unknown as AntigravityConversation;
  }
  return null;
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
    const fetchImpl: FetchLike | undefined = options.fetch ?? globalThis.fetch;
    if (typeof fetchImpl !== "function") {
      throw new Error("Antigravity ConversationService client requires a fetch implementation");
    }
    this.fetchImpl = fetchImpl;
    const timeoutMs = options.timeoutMs ?? 15_000;
    if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      throw new Error("Antigravity ConversationService timeoutMs must be a positive finite number");
    }
    this.timeoutMs = timeoutMs;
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

  private async rpc(
    method: string,
    body: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const address = this.address;
    const token = this.csrfToken;
    if (!address || !token) {
      throw new Error(
        "Antigravity ConversationService is unavailable: ANTIGRAVITY_LS_ADDRESS and ANTIGRAVITY_CSRF_TOKEN must be set in the environment.",
      );
    }

    const url = `http://${address}/product.v1.ConversationService/${method}`;
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(new Error("ConversationService request timed out")),
      this.timeoutMs,
    );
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
      return raw ? JSON.parse(raw) : {};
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

    const response = await this.rpc("CreateConversation", payload, signal);
    const conversation = unwrapConversationResponse(response);
    if (!conversation?.id) {
      throw new Error("Antigravity ConversationService/CreateConversation returned no conversation ID");
    }
    return conversation;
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

    const rawResponse = await this.rpc("ListConversations", payload, signal);
    const response = asRecord(rawResponse);
    const conversations: AntigravityConversation[] = [];
    if (response && Array.isArray(response.conversations)) {
      for (const item of response.conversations) {
        const conversation = asRecord(item);
        if (!conversation || typeof conversation.id !== "string" || conversation.id.length === 0) {
          continue;
        }
        conversations.push(conversation as unknown as AntigravityConversation);
      }
    }
    return {
      conversations,
      ...(response &&
      typeof response.nextPageToken === "string" &&
      response.nextPageToken.length > 0
        ? { nextPageToken: response.nextPageToken }
        : {}),
    };
  }

  async getConversation(
    conversationId: string,
    signal?: AbortSignal,
  ): Promise<AntigravityConversation | null> {
    const response = await this.rpc("GetConversation", { conversationId }, signal);
    return unwrapConversationResponse(response);
  }

  async updateConversation(
    conversationId: string,
    annotations: AntigravityConversationAnnotations,
    signal?: AbortSignal,
  ): Promise<AntigravityConversation | null> {
    const response = await this.rpc(
      "UpdateConversation",
      { conversationId, annotations },
      signal,
    );
    return unwrapConversationResponse(response);
  }

  async deleteConversation(conversationId: string, signal?: AbortSignal): Promise<void> {
    await this.rpc("DeleteConversation", { conversationId }, signal);
  }
}
