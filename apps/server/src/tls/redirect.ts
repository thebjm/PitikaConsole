import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";

/** Host header → bare host name (no port), or null when it is not a plausible host. */
export function redirectHost(header: string | undefined): string | null {
  if (header === undefined) return null;
  const value = header.trim();
  const ipv6 = /^\[([0-9A-Fa-f:.]+)\](?::\d+)?$/.exec(value);
  if (ipv6?.[1] !== undefined) return `[${ipv6[1]}]`;
  const host = /^([A-Za-z0-9.-]{1,253})(?::\d+)?$/.exec(value)?.[1];
  return host ?? null;
}

/** Where a plain-HTTP request should go on the HTTPS port. */
export function redirectLocation(
  hostHeader: string | undefined,
  url: string | undefined,
  httpsPort: number,
): string | null {
  const host = redirectHost(hostHeader);
  if (host === null) return null;
  const path = url !== undefined && url.startsWith("/") && !url.startsWith("//") ? url : "/";
  return `https://${host}${httpsPort === 443 ? "" : `:${String(httpsPort)}`}${path}`;
}

/**
 * A tiny plain-HTTP listener that only sends people to HTTPS (PITIKA_HTTP_REDIRECT_PORT). It never
 * serves content or reads a body.
 */
export async function startHttpRedirect(options: {
  host: string;
  port: number;
  httpsPort: number;
}): Promise<{ close: () => Promise<void>; port: number }> {
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    const location = redirectLocation(request.headers.host, request.url, options.httpsPort);
    if (location === null) {
      response.writeHead(400, { "content-type": "text/plain" }).end("Bad Host header\n");
      return;
    }
    response
      .writeHead(308, { location, "content-type": "text/plain", connection: "close" })
      .end(`Use ${location}\n`);
  });
  server.requestTimeout = 10_000;
  server.headersTimeout = 10_000;
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, options.host, () => {
      resolve();
    });
  });
  const address = server.address();
  return {
    port: typeof address === "object" && address !== null ? address.port : options.port,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
        server.closeAllConnections();
      }),
  };
}
