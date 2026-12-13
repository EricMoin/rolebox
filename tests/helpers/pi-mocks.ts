/**
 * Shared Pi adapter fixtures.
 *
 * These replace the hand-copied `createMockPi` / `createMockInner` /
 * `createMockLogger` helpers in the Pi entry/platform test slices. Methods are
 * Vitest `vi.fn()` mocks, and the `on` registrations can be inspected through
 * the fixture maps or invoked with `invoke`/`emit` (including unsubscribing via
 * the returned disposer, like the host's ExtensionAPI).
 */

import { vi, type Mock } from "vitest";

import type { ISessionClient } from "../../src/platform/ports/session-client.ts";
import type { ILogObj, Logger } from "../../src/logger.ts";

type CompatLogger = Logger<ILogObj>;

// ── Pi ExtensionAPI mock ────────────────────────────────────────────────────

export type MockPiHandler = (...args: any[]) => any;

export interface MockPiApi {
  readonly on: Mock<(event: string, handler: MockPiHandler) => () => void>;
  readonly registerTool: Mock<(toolDef: { name: string } & Record<string, unknown>, ...rest: unknown[]) => void>;
  readonly registerCommand: Mock<(name: string, options?: unknown) => void>;
  readonly registerShortcut: Mock<(shortcut: string, options?: unknown) => void>;
  readonly appendEntry: Mock<(customType: string, data?: unknown) => void>;
  readonly setModel: Mock<(model: unknown) => Promise<boolean>>;
  readonly getAllTools: Mock<() => unknown[]>;
  readonly setActiveTools: Mock<(names: string[]) => void>;
  readonly sendMessage: Mock<(message: any, options?: any) => void>;
  readonly sendUserMessage: Mock<(content: string, options?: any) => void>;
  readonly ctx: Record<string, unknown> & { sessionDir?: string };
  readonly sessionDir?: string;
}

export interface MockPiOptions {
  /** Sets `pi.ctx.sessionDir` (and top-level `pi.sessionDir`). */
  readonly sessionDir?: string;
  /** Extra fields merged into `pi.ctx`. */
  readonly ctx?: Record<string, unknown>;
  /** Initial return value of `pi.getAllTools()`. */
  readonly tools?: unknown[];
  /** Result returned by `pi.setModel()`. Defaults to `true`. */
  readonly setModelResult?: boolean;
}

export interface MockPiFixture {
  readonly pi: MockPiApi;
  /** Latest handler registered per event (including host-style events). */
  readonly handlers: Map<string, MockPiHandler>;
  /** Every handler registered per event, in registration order. */
  readonly allHandlers: Map<string, MockPiHandler[]>;
  /** Names of tools passed to `pi.registerTool`. */
  readonly registeredTools: string[];
  /** Full tool definition bags passed to `pi.registerTool`. */
  readonly registeredToolDefs: Array<{ name: string } & Record<string, unknown>>;
  readonly registeredCommands: Array<{ name: string; options: unknown }>;
  readonly registeredShortcuts: Array<{ shortcut: string; options: unknown }>;
  readonly appendedEntries: Array<{ customType: string; data: unknown }>;
  /** Invoke the latest handler registered for `event`. Throws if none exists. */
  invoke(event: string, ...args: any[]): unknown;
  /** Invoke every handler for `event` in registration order and await results. */
  emit(event: string, ...args: any[]): Promise<unknown[]>;
}

export function createMockPi(options: MockPiOptions | string = {}): MockPiFixture {
  const opts: MockPiOptions = typeof options === "string" ? { sessionDir: options } : options;
  const handlers = new Map<string, MockPiHandler>();
  const allHandlers = new Map<string, MockPiHandler[]>();
  const registeredTools: string[] = [];
  const registeredToolDefs: Array<{ name: string } & Record<string, unknown>> = [];
  const registeredCommands: Array<{ name: string; options: unknown }> = [];
  const registeredShortcuts: Array<{ shortcut: string; options: unknown }> = [];
  const appendedEntries: Array<{ customType: string; data: unknown }> = [];
  const ctx: Record<string, unknown> & { sessionDir?: string } = {
    ...(opts.ctx ?? {}),
    ...(opts.sessionDir === undefined ? {} : { sessionDir: opts.sessionDir }),
  };
  let fields: readonly unknown[] = opts.tools ?? [];

  const removeHandler = (event: string, handler: MockPiHandler): void => {
    const list = allHandlers.get(event);
    if (list === undefined) return;
    const index = list.indexOf(handler);
    if (index !== -1) list.splice(index, 1);
    if (list.length === 0) {
      allHandlers.delete(event);
      if (handlers.get(event) === handler) handlers.delete(event);
    } else if (handlers.get(event) === handler) {
      handlers.set(event, list[list.length - 1]!);
    }
  };

  const pi: MockPiApi = {
    on: vi.fn<(event: string, handler: MockPiHandler) => () => void>((event, handler) => {
      handlers.set(event, handler);
      const list = allHandlers.get(event);
      if (list === undefined) allHandlers.set(event, [handler]);
      else list.push(handler);
      return () => removeHandler(event, handler);
    }),
    registerTool: vi.fn((toolDef: { name: string } & Record<string, unknown>) => {
      registeredToolDefs.push(toolDef);
      if (typeof toolDef.name === "string") registeredTools.push(toolDef.name);
    }),
    registerCommand: vi.fn((name: string, commandOptions?: unknown) => {
      registeredCommands.push({ name, options: commandOptions });
    }),
    registerShortcut: vi.fn((shortcut: string, shortcutOptions?: unknown) => {
      registeredShortcuts.push({ shortcut, options: shortcutOptions });
    }),
    appendEntry: vi.fn((customType: string, data?: unknown) => {
      appendedEntries.push({ customType, data });
    }),
    setModel: vi.fn(async () => opts.setModelResult ?? true),
    getAllTools: vi.fn(() => [...fields]),
    setActiveTools: vi.fn((names: string[]) => {
      fields = [...names];
    }),
    sendMessage: vi.fn((_message: any, _options?: any) => {}),
    sendUserMessage: vi.fn((_content: string, _options?: any) => {}),
    ctx,
    ...(opts.sessionDir === undefined ? {} : { sessionDir: opts.sessionDir }),
  };

  return {
    pi,
    handlers,
    allHandlers,
    registeredTools,
    registeredToolDefs,
    registeredCommands,
    registeredShortcuts,
    appendedEntries,
    invoke(event, ...args) {
      const handler = handlers.get(event);
      if (handler === undefined) {
        throw new Error(`No Pi extension handler registered for "${event}"`);
      }
      return handler(...args);
    },
    async emit(event, ...args) {
      const list = [...(allHandlers.get(event) ?? [])];
      const results: unknown[] = [];
      for (const handler of list) {
        results.push(await handler(...args));
      }
      return results;
    },
  };
}

// ── Inner ISessionClient mock ───────────────────────────────────────────────

export interface MockInnerSession {
  readonly processes: Map<string, unknown>;
  hasSession(id: string): boolean;
  readonly list: Mock<ISessionClient["list"]>;
  readonly get: Mock<ISessionClient["get"]>;
  readonly messages: Mock<ISessionClient["messages"]>;
  readonly children: Mock<ISessionClient["children"]>;
  readonly todo: Mock<ISessionClient["todo"]>;
  readonly diff: Mock<ISessionClient["diff"]>;
  readonly fork: Mock<ISessionClient["fork"]>;
  readonly status: Mock<ISessionClient["status"]>;
  readonly prompt: Mock<ISessionClient["prompt"]>;
  readonly promptSync: Mock<ISessionClient["promptSync"]>;
  readonly create: Mock<ISessionClient["create"]>;
  readonly abort: Mock<ISessionClient["abort"]>;
}

export function createMockInner(processIds: readonly string[] = []): MockInnerSession {
  const processes = new Map<string, unknown>();
  for (const id of processIds) {
    processes.set(id, { proc: null, messages: [], exitCode: 0 });
  }
  return {
    processes,
    hasSession: (id: string) => processes.has(id),
    list: vi.fn<ISessionClient["list"]>(async (_directory?: string) => []),
    get: vi.fn<ISessionClient["get"]>(async (_id: string, _directory?: string) => null),
    messages: vi.fn<ISessionClient["messages"]>(
      async (_id: string, _options?: { directory?: string; limit?: number }) => [],
    ),
    children: vi.fn<ISessionClient["children"]>(async (_id: string, _directory?: string) => []),
    todo: vi.fn<ISessionClient["todo"]>(async (_id: string, _directory?: string) => []),
    diff: vi.fn<ISessionClient["diff"]>(
      async (_id: string, _options?: { directory?: string; messageID?: string }) => [],
    ),
    fork: vi.fn<ISessionClient["fork"]>(
      async (_id: string, _options?: { directory?: string; messageID?: string }) => null,
    ),
    status: vi.fn<ISessionClient["status"]>(async (_id: string, _directory?: string) => null),
    prompt: vi.fn<ISessionClient["prompt"]>(async (id: string) => ({ id })),
    promptSync: vi.fn<ISessionClient["promptSync"]>(
      async (_id: string) => ({ parts: [{ type: "text", text: "response" }] }),
    ),
    create: vi.fn<ISessionClient["create"]>(
      async (_options: { directory: string; agent?: string; parentID?: string }) => null,
    ),
    abort: vi.fn<ISessionClient["abort"]>(async (_id: string) => true),
  };
}

// ── Logger mock ─────────────────────────────────────────────────────────────

export interface MockLogger {
  readonly debug: Mock<CompatLogger["debug"]>;
  readonly info: Mock<CompatLogger["info"]>;
  readonly warn: Mock<CompatLogger["warn"]>;
  readonly error: Mock<CompatLogger["error"]>;
  readonly fatal: Mock<CompatLogger["fatal"]>;
  readonly silly: Mock<CompatLogger["silly"]>;
  readonly trace: Mock<CompatLogger["trace"]>;
  readonly getSubLogger: Mock<CompatLogger["getSubLogger"]>;
  readonly attachTransport: Mock<CompatLogger["attachTransport"]>;
}

export function createMockLogger(): MockLogger {
  const logger: MockLogger = {
    debug: vi.fn<CompatLogger["debug"]>(),
    info: vi.fn<CompatLogger["info"]>(),
    warn: vi.fn<CompatLogger["warn"]>(),
    error: vi.fn<CompatLogger["error"]>(),
    fatal: vi.fn<CompatLogger["fatal"]>(),
    silly: vi.fn<CompatLogger["silly"]>(),
    trace: vi.fn<CompatLogger["trace"]>(),
    getSubLogger: vi.fn<CompatLogger["getSubLogger"]>(() => logger),
    attachTransport: vi.fn<CompatLogger["attachTransport"]>(() => () => {}),
  };
  return logger;
}
