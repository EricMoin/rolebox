import { randomUUID } from "node:crypto";
import type { Context } from "@deepseek-ai/cordis";
import { SessionId, type Session } from "@deepseek-ai/dsh-session";
import PersistedSessionDataService from "@deepseek-ai/dsh-session-data-persisted";
import SessionStore from "@deepseek-ai/dsh-session-store";

interface DataLike {
  flush(): Promise<void>;
  close(): Promise<void>;
}

interface DataWithFork extends DataLike {
  fork(id: SessionId, options: { at: number; meta?: Record<string, unknown> }): Promise<DataWithFork>;
}

interface StoreLike {
  prepare(data: DataLike, options: { mode: "create" }): Session;
  enter(session: Session): () => void;
  announce(session: Session): void;
}

interface DataServiceLike {
  create(id: SessionId, meta?: Record<string, unknown>): Promise<DataWithFork>;
}

export async function mountDshSessionHost(ctx: Context): Promise<{ dispose(): Promise<void> }> {
  const data = await ctx.plugin(PersistedSessionDataService as never, {} as never);
  const store = await ctx.plugin(SessionStore as never, {} as never);
  return {
    async dispose() {
      await store.dispose();
      await data.dispose();
    },
  };
}

export async function createDshSession(
  ctx: Context,
  id: SessionId = SessionId(randomUUID()),
  meta?: Record<string, unknown>,
): Promise<{ session: Session; data: DataWithFork; dispose(): Promise<void> }> {
  const store = ctx.sessions as unknown as StoreLike;
  const sessionData = (ctx as unknown as { get(name: string): unknown }).get("sessionData") as DataServiceLike;
  const data = await sessionData.create(id, meta);
  const session = store.prepare(data, { mode: "create" });
  await data.flush();
  const detach = store.enter(session);
  try {
    store.announce(session);
  } catch (error) {
    detach();
    await data.close();
    throw error;
  }
  return {
    session,
    data,
    dispose: async () => {
      await data.close();
      detach();
    },
  };
}

export async function forkDshSession(
  ctx: Context,
  source: Session,
  at: number,
  childId: SessionId = SessionId(randomUUID()),
  meta?: Record<string, unknown>,
): Promise<{ session: Session; data: DataWithFork; dispose(): Promise<void> }> {
  const sourceData = (source as unknown as { readonlyView(): DataWithFork }).readonlyView();
  const data = await sourceData.fork(childId, { at, ...(meta ? { meta } : {}) });
  const store = ctx.sessions as unknown as StoreLike;
  const session = store.prepare(data, { mode: "create" });
  await data.flush();
  const detach = store.enter(session);
  try {
    store.announce(session);
  } catch (error) {
    detach();
    await data.close();
    throw error;
  }
  return {
    session,
    data,
    dispose: async () => {
      await data.close();
      detach();
    },
  };
}
