import { promises as dns } from "node:dns";
import { request as httpRequest } from "node:http";
import type { IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { connect } from "node:net";

/** Keep printable ASCII-ish text only and cap the length (banners are untrusted input). */
export function cleanText(value: string, max = 160): string {
  return (
    value
      // eslint-disable-next-line no-control-regex -- stripping control characters is the point.
      .replace(/[\u0000-\u001f\u007f]+/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, max)
  );
}

const ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
};

export function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, entity: string) => {
    if (entity.startsWith("#x") || entity.startsWith("#X")) {
      const code = Number.parseInt(entity.slice(2), 16);
      return code > 31 && code < 0x110000 ? String.fromCodePoint(code) : "";
    }
    if (entity.startsWith("#")) {
      const code = Number(entity.slice(1));
      return code > 31 && code < 0x110000 ? String.fromCodePoint(code) : "";
    }
    return ENTITIES[entity.toLowerCase()] ?? match;
  });
}

export function extractTitle(html: string): string | null {
  const match = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  if (!match) return null;
  const title = cleanText(decodeEntities(match[1] ?? ""), 120);
  return title === "" ? null : title;
}

/** The SSH identification line ("SSH-2.0-OpenSSH_9.6p1 Ubuntu-3ubuntu13"), or null. */
export function sshBanner(host: string, port: number, timeoutMs: number): Promise<string | null> {
  return new Promise((resolve) => {
    const socket = connect({ host, port });
    let data = "";
    let settled = false;
    const done = (value: string | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(value);
    };
    const timer = setTimeout(() => {
      done(null);
    }, timeoutMs);
    socket.setEncoding("latin1");
    socket.on("data", (chunk: string) => {
      data += chunk;
      const line = data.split(/\r?\n/).find((l) => l.startsWith("SSH-"));
      if (line !== undefined) done(cleanText(line, 160));
      else if (data.length > 2048) done(null);
    });
    socket.once("error", () => {
      done(null);
    });
    socket.once("end", () => {
      done(null);
    });
  });
}

export interface HttpHint {
  title: string | null;
  server: string | null;
  status: number;
}

/**
 * GET / on the device and read the page title and Server header. Redirects are NEVER followed
 * (a Location is reported, not fetched), at most 64 KiB is read, and nothing but a fixed GET is
 * sent. Self-signed HTTPS is accepted because only a title is read and nothing is sent back.
 */
export function httpHint(
  host: string,
  port: number,
  scheme: "http" | "https",
  timeoutMs: number,
): Promise<HttpHint | null> {
  return new Promise((resolve) => {
    let settled = false;
    const done = (value: HttpHint | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      req.destroy();
      resolve(value);
    };
    const options = {
      host,
      port,
      method: "GET",
      path: "/",
      headers: {
        host: port === (scheme === "https" ? 443 : 80) ? host : `${host}:${String(port)}`,
        "user-agent": "PitikaConsole-discovery",
        accept: "text/html,*/*;q=0.5",
      },
      timeout: timeoutMs,
    };
    const onResponse = (response: IncomingMessage): void => {
      const status = response.statusCode ?? 0;
      const serverHeader = response.headers.server;
      const server = typeof serverHeader === "string" ? cleanText(serverHeader, 100) : null;
      if (status >= 300 && status < 400) {
        const location = response.headers.location;
        done({
          title: typeof location === "string" ? `Redirects to ${cleanText(location, 100)}` : null,
          server,
          status,
        });
        return;
      }
      let body = "";
      response.setEncoding("utf8");
      response.on("data", (chunk: string) => {
        body += chunk;
        if (body.length > 64 * 1024 || /<\/title>/i.test(body)) {
          done({ title: extractTitle(body), server, status });
        }
      });
      response.on("end", () => {
        done({ title: extractTitle(body), server, status });
      });
      response.on("error", () => {
        done({ title: extractTitle(body), server, status });
      });
    };
    const req =
      scheme === "https"
        ? httpsRequest({ ...options, rejectUnauthorized: false }, onResponse)
        : httpRequest(options, onResponse);
    const timer = setTimeout(() => {
      done(null);
    }, timeoutMs);
    req.on("error", () => {
      done(null);
    });
    req.on("timeout", () => {
      done(null);
    });
    req.end();
  });
}

/** PTR lookup with a short timeout; null when there is no name. */
export async function reverseDns(ip: string, timeoutMs: number): Promise<string | null> {
  const resolver = new dns.Resolver({ timeout: timeoutMs, tries: 1 });
  try {
    const names = await resolver.reverse(ip);
    const name = names[0];
    return name === undefined ? null : cleanText(name.replace(/\.$/, ""), 253);
  } catch {
    return null;
  }
}

export interface HintProbes {
  sshBanner: typeof sshBanner;
  httpHint: typeof httpHint;
  reverseDns: typeof reverseDns;
}

export const defaultHintProbes: HintProbes = { sshBanner, httpHint, reverseDns };
