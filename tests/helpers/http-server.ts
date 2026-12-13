import { createServer, type IncomingMessage } from "node:http";

/** Forward the incoming Node headers to the Fetch `Request`. */
function toFetchHeaders(request: IncomingMessage): Headers {
  const headers = new Headers();
  for (const [name, value] of Object.entries(request.headers)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const entry of value) headers.append(name, entry);
      continue;
    }
    headers.set(name, value);
  }
  return headers;
}

/** Buffer the incoming request body (GET/HEAD cannot carry a Fetch body). */
async function readRequestBody(request: IncomingMessage): Promise<Buffer | undefined> {
  const method = (request.method ?? "GET").toUpperCase();
  if (method === "GET" || method === "HEAD") {
    request.resume();
    return undefined;
  }
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  return chunks.length === 0 ? undefined : Buffer.concat(chunks);
}

export async function serve(fetch: (request: Request) => Response | Promise<Response>) {
  const server = createServer(async (request, response) => {
    try {
      const body = await readRequestBody(request);
      const url = `http://${request.headers.host ?? "127.0.0.1"}${request.url ?? "/"}`;
      const init: RequestInit = {
        method: request.method ?? "GET",
        headers: toFetchHeaders(request),
        ...(body === undefined ? {} : { body: Uint8Array.from(body) }),
      };
      const result = await fetch(new Request(url, init));
      response.writeHead(result.status, Object.fromEntries(result.headers));
      response.end(Buffer.from(await result.arrayBuffer()));
    } catch (error) {
      if (!response.headersSent) {
        response.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
      }
      response.end(String(error));
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => { server.off("error", reject); resolve(); });
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("HTTP fixture did not bind a TCP port");
  return {
    port: address.port,
    async stop(force = false) {
      const closed = new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
      if (force) server.closeAllConnections();
      else server.closeIdleConnections();
      await closed;
    },
  };
}
