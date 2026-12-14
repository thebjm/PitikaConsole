import { request as httpRequest } from "node:http";
import type { IncomingHttpHeaders, IncomingMessage, OutgoingHttpHeaders } from "node:http";
import { request as httpsRequest } from "node:https";
import { pipeline, Transform } from "node:stream";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";
import WebSocket from "ws";
import type { RawData } from "ws";
import { PROXY_PREFIX } from "@pitikaconsole/shared";
import type { AppContext } from "../context.js";
import { isOriginAllowed } from "../context.js";
import { VaultLockedError } from "../vault/vault.js";
import {
  rewriteCss,
  rewriteHtml,
  rewriteKind,
  rewriteLinkHeader,
  rewriteRefresh,
  rewriteScript,
} from "./rewrite.js";
import { MAX_STORAGE_BYTES } from "./session-manager.js";
import type { WebSessionRecord } from "./session-manager.js";
import { shimTag } from "./shim.js";
import { INTERNAL_SEGMENT } from "./url-map.js";

declare module "fastify" {
  interface FastifyRequest {
    webSession?: WebSessionRecord;
  }
}

/**
 * Sandbox for everything served under /proxy/: the page gets an opaque origin, so it cannot read
 * PitikaConsole's cookies, storage, DOM or API even though it is served from the same host.
 * No allow-same-origin and no allow-top-navigation.
 */
export const PROXY_SANDBOX =
  "sandbox allow-scripts allow-forms allow-popups allow-modals allow-downloads " +
  "allow-pointer-lock allow-presentation";
/**
 * No frame-ancestors: a device page that frames its own pages (a frameset, an embedded
 * login frame) has an opaque-origin ancestor once sandboxed, and no frame-ancestors value
 * matches an opaque ancestor, so 'self' silently blanks those inner frames. Framing a
 * proxied page still needs its unguessable per-tab token URL, and the tab ends on close,
 * sign-out or idle.
 */
export const PROXY_CSP = PROXY_SANDBOX;

const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "http2-settings",
]);

/** Request headers never sent to a device. */
const DROP_REQUEST = new Set([
  ...HOP_BY_HOP,
  "host",
  "cookie",
  "origin",
  "referer",
  "authorization",
  "x-csrf-token",
  "x-forwarded-for",
  "x-forwarded-host",
  "x-forwarded-proto",
  "x-forwarded-port",
  "x-real-ip",
  "forwarded",
  "accept-encoding",
  "content-length",
  "expect",
  "sec-websocket-key",
  "sec-websocket-version",
  "sec-websocket-extensions",
  "sec-websocket-protocol",
]);

/** Response headers never sent to the browser. */
const DROP_RESPONSE = new Set([
  ...HOP_BY_HOP,
  "set-cookie",
  "set-cookie2",
  "x-frame-options",
  "content-security-policy",
  "content-security-policy-report-only",
  "x-content-security-policy",
  "x-webkit-csp",
  "strict-transport-security",
  "public-key-pins",
  "public-key-pins-report-only",
  "expect-ct",
  "clear-site-data",
  "service-worker-allowed",
  "alt-svc",
  "report-to",
  "reporting-endpoints",
  "nel",
  "cross-origin-opener-policy",
  "cross-origin-embedder-policy",
  "cross-origin-resource-policy",
  "origin-agent-cluster",
  "access-control-allow-origin",
  "access-control-allow-credentials",
  "access-control-allow-methods",
  "access-control-allow-headers",
  "access-control-expose-headers",
  "access-control-max-age",
  "permissions-policy",
  "feature-policy",
  "referrer-policy",
]);

const NO_BODY_STATUS = new Set([204, 205, 304]);
const OTHER_METHODS = ["POST", "PUT", "PATCH", "DELETE", "OPTIONS"] as const;
const COOKIE_HEADER = "x-pitika-cookies";

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function securityHeaders(): OutgoingHttpHeaders {
  return {
    "content-security-policy": PROXY_CSP,
    "referrer-policy": "no-referrer",
    // The page runs in an opaque origin, so its own subresources are "cross-origin" to it.
    "cross-origin-resource-policy": "cross-origin",
    "x-robots-tag": "noindex",
  };
}

/** CORS for the sandboxed (Origin: null) page talking to its own proxy path. */
function corsHeaders(request: FastifyRequest): OutgoingHttpHeaders {
  if (request.headers.origin !== "null") return {};
  return {
    "access-control-allow-origin": "null",
    "access-control-allow-credentials": "true",
    "access-control-expose-headers": "*, " + COOKIE_HEADER,
    vary: "Origin",
  };
}

/** A small self-contained page shown in the tab instead of device content. */
function infoPage(title: string, message: string, extraHtml = ""): string {
  return (
    `<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtml(title)}</title>` +
    `<style>body{font:14px system-ui,sans-serif;background:#0b1220;color:#e2e8f0;` +
    `display:flex;min-height:90vh;align-items:center;justify-content:center;margin:0}` +
    `main{max-width:36rem;padding:1.5rem;border:1px solid #1e293b;border-radius:.75rem;` +
    `background:#0f172a}h1{font-size:1.1rem;margin:0 0 .75rem}p{color:#94a3b8;line-height:1.5}` +
    `a{color:#38bdf8;word-break:break-all}</style></head><body><main>` +
    `<h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p>${extraHtml}</main></body></html>`
  );
}

function sendPage(
  reply: FastifyReply,
  request: FastifyRequest,
  status: number,
  title: string,
  message: string,
  extraHtml = "",
): void {
  const body = infoPage(title, message, extraHtml);
  reply.hijack();
  const res = reply.raw;
  if (res.headersSent) {
    res.destroy();
    return;
  }
  res.writeHead(status, {
    ...securityHeaders(),
    ...corsHeaders(request),
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    "content-length": Buffer.byteLength(body),
  });
  res.end(request.method === "HEAD" ? undefined : body);
}

/** Where the request path goes inside the tab: everything after `/proxy/<id>/<token>`. */
function restOf(request: FastifyRequest, record: WebSessionRecord): string {
  const url = request.raw.url ?? "";
  return url.slice(record.map.prefix.length);
}

function describeError(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === "string") return code;
  return error instanceof Error ? error.message.slice(0, 160) : "error";
}

const CERT_ERRORS = new Set([
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "CERT_HAS_EXPIRED",
  "ERR_TLS_CERT_ALTNAME_INVALID",
  "CERT_NOT_YET_VALID",
]);

function encodeCookies(record: WebSessionRecord): string {
  return Buffer.from(JSON.stringify(record.state.jar.scriptCookies()), "utf8").toString(
    "base64url",
  );
}

/** Headers for the request to the device. */
function upstreamHeaders(
  ctx: AppContext,
  request: FastifyRequest,
  record: WebSessionRecord,
  target: URL,
  ws: boolean,
): OutgoingHttpHeaders {
  const headers: OutgoingHttpHeaders = {};
  const incoming: IncomingHttpHeaders = request.headers;
  for (const [name, value] of Object.entries(incoming)) {
    const key = name.toLowerCase();
    if (value === undefined || DROP_REQUEST.has(key) || key.startsWith("sec-fetch-")) continue;
    if (key.startsWith("x-pitika")) continue;
    headers[key] = value;
  }
  headers.host = record.hostHeader ?? record.target.host;
  if (!ws) {
    const accepted = (incoming["accept-encoding"] ?? "")
      .split(",")
      .map((part) => part.trim().split(";")[0]?.toLowerCase() ?? "")
      .filter((part) => part === "gzip" || part === "deflate" || part === "br");
    if (accepted.length > 0) headers["accept-encoding"] = accepted.join(", ");
  }
  // Devices that check Origin / Referer against CSRF see their own address.
  if (incoming.origin !== undefined || request.method !== "GET") {
    headers.origin = record.target.origin;
  }
  const referer =
    typeof incoming.referer === "string" ? record.map.fromProxy(incoming.referer) : null;
  headers.referer = referer ?? `${record.target.origin}/`;
  const cookie = record.state.jar.header(target);
  if (cookie !== null) headers.cookie = cookie;
  const basic = ctx.web.basicAuth(record);
  if (basic !== null) {
    headers.authorization = basic;
  } else {
    // Interactive HTTP auth typed into the browser's own prompt for this tab.
    const own = incoming.authorization;
    if (typeof own === "string" && /^(?:basic|digest) /i.test(own)) headers.authorization = own;
  }
  return headers;
}

function rewriteResponseHeaders(
  upstream: IncomingMessage,
  record: WebSessionRecord,
  target: URL,
): OutgoingHttpHeaders {
  const headers: OutgoingHttpHeaders = {};
  const map = record.map;
  for (const [name, value] of Object.entries(upstream.headers)) {
    const key = name.toLowerCase();
    if (value === undefined || DROP_RESPONSE.has(key)) continue;
    if (key === "location" || key === "content-location") {
      const raw = Array.isArray(value) ? (value[0] ?? "") : value;
      headers[key] = redirectTarget(raw, target, record);
    } else if (key === "refresh") {
      headers[key] = rewriteRefresh(String(value), map, target);
    } else if (key === "link") {
      headers[key] = rewriteLinkHeader(
        Array.isArray(value) ? value.join(", ") : value,
        map,
        target,
      );
    } else {
      headers[key] = value;
    }
  }
  return headers;
}

/** Location on the device → proxy path; anywhere else → the "leaves this device" page. */
function redirectTarget(raw: string, base: URL, record: WebSessionRecord): string {
  let url: URL;
  try {
    url = new URL(raw, base);
  } catch {
    return `${record.map.prefix}/`;
  }
  const inside = record.map.pathFor(url);
  if (inside !== null) return inside;
  return `${record.map.prefix}/${INTERNAL_SEGMENT}/external?url=${encodeURIComponent(url.href)}`;
}

function decoderFor(encoding: string | undefined): Transform | null | "unsupported" {
  const value = (encoding ?? "").trim().toLowerCase();
  if (value === "" || value === "identity") return null;
  if (value === "gzip" || value === "x-gzip") return createGunzip();
  if (value === "deflate") return createInflate();
  if (value === "br") return createBrotliDecompress();
  return "unsupported";
}

/** Read the whole (decoded) body, or null when it grows past `limit`. */
function collect(stream: NodeJS.ReadableStream, limit: number): Promise<Buffer | null> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let done = false;
    stream.on("data", (chunk: Buffer) => {
      if (done) return;
      size += chunk.length;
      if (size > limit) {
        done = true;
        resolve(null);
        return;
      }
      chunks.push(chunk);
    });
    stream.on("end", () => {
      if (!done) resolve(Buffer.concat(chunks));
    });
    stream.on("error", (error) => {
      if (!done) reject(error instanceof Error ? error : new Error(String(error)));
    });
  });
}

/**
 * Rewrite a JavaScript body as it streams. Device bundles can be far larger than the
 * HTML/CSS rewrite limit (Radware's vendor chunk is over 8 MB decoded and failed to
 * load when scripts were buffered under that limit, 2026-12-14), and the patterns
 * rewritten are short, so hold back a tail that could contain a split pattern.
 */
function scriptRewriteStream(): Transform {
  let tail = "";
  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      const text = tail + chunk.toString("latin1");
      if (text.length <= 512) {
        tail = text;
        callback();
        return;
      }
      let cut = text.length - 256;
      const token = /\b(?:window|self|globalThis|top|parent)\b/g;
      let match: RegExpExecArray | null;
      let last = -1;
      while ((match = token.exec(text)) !== null) {
        if (match.index >= cut - 64 && match.index < cut) last = match.index;
        if (match.index >= cut) break;
      }
      if (last >= 0) cut = last;
      tail = text.slice(cut);
      callback(null, Buffer.from(rewriteScript(text.slice(0, cut)), "latin1"));
    },
    flush(callback) {
      callback(null, Buffer.from(rewriteScript(tail), "latin1"));
    },
  });
}

function charsetIsAsciiCompatible(contentType: string | undefined): boolean {
  const match = /charset\s*=\s*"?([^";\s]+)/i.exec(contentType ?? "");
  const charset = (match?.[1] ?? "").toLowerCase();
  return !charset.startsWith("utf-16") && !charset.startsWith("utf-32");
}

// ───────────── Internal endpoints (/__pitika__/...) ─────────────

function readSmallBody(request: FastifyRequest, limit: number): Promise<string | null> {
  return collect(request.raw, limit).then((body) => (body === null ? null : body.toString("utf8")));
}

async function handleInternal(
  request: FastifyRequest,
  reply: FastifyReply,
  record: WebSessionRecord,
  rest: string,
): Promise<void> {
  const ctx = request.server.ctx;
  const url = new URL(rest.slice(INTERNAL_SEGMENT.length + 1), "http://internal.invalid");
  const action = url.pathname;
  const json = (status: number, body: unknown) => {
    const text = JSON.stringify(body);
    reply.hijack();
    reply.raw.writeHead(status, {
      ...securityHeaders(),
      ...corsHeaders(request),
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "content-length": Buffer.byteLength(text),
    });
    reply.raw.end(text);
  };
  if (action === "/external" && request.method === "GET") {
    const destination = url.searchParams.get("url") ?? "";
    let safe: string | null = null;
    try {
      const parsed = new URL(destination);
      if (parsed.protocol === "http:" || parsed.protocol === "https:") safe = parsed.href;
    } catch {
      safe = null;
    }
    sendPage(
      reply,
      request,
      200,
      "This link leaves the device",
      `This web tab only shows ${record.target.origin}. The device sent you to another address, ` +
        "which PitikaConsole does not proxy.",
      safe === null
        ? ""
        : `<p><a href="${escapeHtml(safe)}" target="_blank" rel="noopener noreferrer">` +
            `Open ${escapeHtml(safe)} directly in a new browser tab</a></p>`,
    );
    return;
  }
  if (action === "/cookie" && request.method === "POST") {
    const body = await readSmallBody(request, 8192);
    if (body === null) {
      json(413, { error: "too large" });
      return;
    }
    const path = url.searchParams.get("path") ?? "/";
    const target = record.map.toTarget(path.startsWith("/") ? path : "/");
    if (target !== null) record.state.jar.set(body.split(/\r?\n/)[0] ?? "", target, true);
    ctx.web.activity(record, false);
    json(200, record.state.jar.scriptCookies());
    return;
  }
  if (action === "/storage" && request.method === "POST") {
    const kind = url.searchParams.get("kind");
    const body = await readSmallBody(request, MAX_STORAGE_BYTES);
    if (body === null) {
      json(413, { error: "too large" });
      return;
    }
    if (kind !== "local" && kind !== "session") {
      json(400, { error: "bad kind" });
      return;
    }
    let data: unknown;
    try {
      data = JSON.parse(body);
    } catch {
      json(400, { error: "bad json" });
      return;
    }
    if (data === null || typeof data !== "object" || Array.isArray(data)) {
      json(400, { error: "bad json" });
      return;
    }
    const clean: Record<string, string> = {};
    for (const [key, value] of Object.entries(data as Record<string, unknown>)) {
      if (typeof value === "string") clean[key] = value;
    }
    ctx.web.saveStorage(record, kind, clean);
    json(200, { ok: true });
    return;
  }
  sendPage(reply, request, 404, "Not found", "Unknown PitikaConsole helper.");
}

// ───────────── The proxy ─────────────

function isNavigation(request: FastifyRequest): boolean {
  const dest = request.headers["sec-fetch-dest"];
  const mode = request.headers["sec-fetch-mode"];
  if (dest === "iframe" || dest === "frame" || dest === "document" || mode === "navigate") {
    return true;
  }
  return request.method !== "GET" && request.method !== "HEAD" && request.method !== "OPTIONS";
}

async function proxyHttp(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  const ctx = request.server.ctx;
  const record = request.webSession;
  if (record === undefined) {
    sendPage(reply, request, 404, "Web tab closed", "Close this tab and open the device again.");
    return;
  }
  const rest = restOf(request, record);
  if (rest === "" || rest.startsWith("?")) {
    // `/proxy/<id>/<token>` itself: start page.
    reply.hijack();
    reply.raw.writeHead(302, {
      ...securityHeaders(),
      location: `${record.map.prefix}${record.startPath}`,
      "cache-control": "no-store",
      "content-length": 0,
    });
    reply.raw.end();
    return;
  }
  if (rest.startsWith(`/${INTERNAL_SEGMENT}/`)) {
    await handleInternal(request, reply, record, rest);
    return;
  }
  // Answer CORS preflights locally; the device never sees the sandbox's opaque origin.
  if (
    request.method === "OPTIONS" &&
    request.headers.origin === "null" &&
    request.headers["access-control-request-method"] !== undefined
  ) {
    reply.hijack();
    const askedHeaders = request.headers["access-control-request-headers"];
    reply.raw.writeHead(204, {
      ...securityHeaders(),
      ...corsHeaders(request),
      "access-control-allow-methods": request.headers["access-control-request-method"],
      ...(askedHeaders !== undefined ? { "access-control-allow-headers": askedHeaders } : {}),
      "access-control-max-age": "600",
      "content-length": 0,
    });
    reply.raw.end();
    return;
  }
  const target = record.map.toTarget(rest);
  if (target === null) {
    sendPage(reply, request, 400, "Bad address", "That address cannot be proxied.");
    return;
  }
  ctx.web.activity(record, isNavigation(request));
  let headers: OutgoingHttpHeaders;
  try {
    headers = upstreamHeaders(ctx, request, record, target, false);
  } catch (error) {
    if (error instanceof VaultLockedError) {
      sendPage(
        reply,
        request,
        423,
        "Vault locked",
        "This connection signs in with a saved credential, and the vault is locked. " +
          "Unlock the vault with your master password, then reload this tab.",
      );
      return;
    }
    throw error;
  }
  const hasBody =
    request.headers["content-length"] !== undefined ||
    request.headers["transfer-encoding"] !== undefined;
  const contentLength = Number(request.headers["content-length"] ?? "0");
  const maxUpload = ctx.config.webMaxUploadBytes;
  if (hasBody && contentLength > maxUpload) {
    sendPage(
      reply,
      request,
      413,
      "Upload too large",
      "The upload exceeds PITIKA_WEB_MAX_UPLOAD_MB.",
    );
    return;
  }
  if (
    hasBody &&
    Number.isFinite(contentLength) &&
    request.headers["content-length"] !== undefined
  ) {
    headers["content-length"] = String(contentLength);
  }
  reply.hijack();
  const res = reply.raw;
  const send = target.protocol === "https:" ? httpsRequest : httpRequest;
  let finished = false;
  const fail = (status: number, title: string, message: string) => {
    if (finished) return;
    finished = true;
    if (res.headersSent) {
      res.destroy();
      return;
    }
    const body = infoPage(title, message);
    res.writeHead(status, {
      ...securityHeaders(),
      ...corsHeaders(request),
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "content-length": Buffer.byteLength(body),
    });
    res.end(request.method === "HEAD" ? undefined : body);
  };
  const upstreamRequest = send(target, {
    method: request.method,
    headers,
    agent: record.agent,
    ...(target.protocol === "https:"
      ? { rejectUnauthorized: !record.ignoreCert, servername: tlsName(record) }
      : {}),
  });
  const responseTimer = setTimeout(() => {
    upstreamRequest.destroy(new Error("response timeout"));
    fail(504, "The device did not answer", `No response from ${record.target.origin} in time.`);
  }, ctx.config.webResponseTimeoutMs);
  responseTimer.unref();
  upstreamRequest.on("socket", (socket) => {
    if (socket.connecting) {
      const connectTimer = setTimeout(() => {
        upstreamRequest.destroy(new Error("connect timeout"));
        fail(
          504,
          "The device did not answer",
          `Could not connect to ${record.target.origin} in time.`,
        );
      }, ctx.config.webConnectTimeoutMs);
      connectTimer.unref();
      socket.once("connect", () => {
        clearTimeout(connectTimer);
      });
      socket.once("secureConnect", () => {
        clearTimeout(connectTimer);
      });
      socket.once("close", () => {
        clearTimeout(connectTimer);
      });
    }
  });
  upstreamRequest.on("error", (error) => {
    clearTimeout(responseTimer);
    const code = describeError(error);
    if (CERT_ERRORS.has(code)) {
      fail(
        502,
        "Untrusted certificate",
        `${record.target.origin} presented a certificate PitikaConsole does not trust (${code}). ` +
          'If this is your device\'s self-signed certificate, edit the connection and tick "Ignore certificate errors".',
      );
      return;
    }
    fail(502, "Cannot reach the device", `${record.target.origin} could not be reached (${code}).`);
  });
  res.on("close", () => {
    if (!finished) upstreamRequest.destroy();
  });

  upstreamRequest.on("response", (upstream) => {
    clearTimeout(responseTimer);
    void respond(request, res, record, target, upstream).then(
      () => {
        finished = true;
      },
      () => {
        finished = true;
        res.destroy();
      },
    );
  });

  if (hasBody && request.method !== "GET" && request.method !== "HEAD") {
    let sent = 0;
    request.raw.on("data", (chunk: Buffer) => {
      sent += chunk.length;
      if (sent > maxUpload) {
        upstreamRequest.destroy(new Error("upload too large"));
        fail(413, "Upload too large", "The upload exceeds PITIKA_WEB_MAX_UPLOAD_MB.");
        request.raw.destroy();
      }
    });
    request.raw.pipe(upstreamRequest);
  } else {
    upstreamRequest.end();
  }
}

/** SNI name: the Host override when set (name-based TLS), else the URL host (not for IPs). */
function tlsName(record: WebSessionRecord): string | undefined {
  const name = (record.hostHeader ?? record.target.hostname).replace(/:\d+$/, "");
  if (/^[\d.]+$/.test(name) || name.includes(":") || name.startsWith("[")) return undefined;
  return name;
}

async function respond(
  request: FastifyRequest,
  res: FastifyReply["raw"],
  record: WebSessionRecord,
  target: URL,
  upstream: IncomingMessage,
): Promise<void> {
  const ctx = request.server.ctx;
  const status = upstream.statusCode ?? 502;
  let cookiesChanged = false;
  const setCookie = upstream.headers["set-cookie"];
  if (setCookie !== undefined) {
    for (const header of setCookie) record.state.jar.set(header, target);
    cookiesChanged = true;
  }
  const headers = rewriteResponseHeaders(upstream, record, target);
  Object.assign(headers, securityHeaders(), corsHeaders(request));
  if (cookiesChanged) headers[COOKIE_HEADER] = encodeCookies(record);
  const contentType = upstream.headers["content-type"];
  const kind = rewriteKind(contentType);
  const noBody = request.method === "HEAD" || NO_BODY_STATUS.has(status);
  const decoder = decoderFor(upstream.headers["content-encoding"]);
  const declared = Number(upstream.headers["content-length"] ?? "NaN");
  const limit = ctx.config.webMaxRewriteBytes;

  // Scripts stream through the rewriter with no size limit (see scriptRewriteStream).
  if (
    kind === "script" &&
    !noBody &&
    decoder !== "unsupported" &&
    charsetIsAsciiCompatible(contentType)
  ) {
    const source = decoder === null ? upstream : upstream.pipe(decoder);
    if (decoder !== null) {
      upstream.on("error", (error) => {
        decoder.destroy(error);
      });
    }
    delete headers["content-encoding"];
    delete headers["content-length"];
    delete headers.etag;
    res.writeHead(status, headers);
    await new Promise<void>((resolve) => {
      pipeline(source, scriptRewriteStream(), res, () => {
        resolve();
      });
    });
    return;
  }
  const rewritable =
    kind !== null &&
    !noBody &&
    decoder !== "unsupported" &&
    charsetIsAsciiCompatible(contentType) &&
    !(Number.isFinite(declared) && declared > limit && decoder === null);

  if (!rewritable) {
    res.writeHead(status, headers);
    if (noBody) {
      upstream.resume();
      res.end();
      return;
    }
    await new Promise<void>((resolve) => {
      pipeline(upstream, res, () => {
        resolve();
      });
    });
    return;
  }

  const source = decoder === null ? upstream : upstream.pipe(decoder);
  if (decoder !== null) {
    upstream.on("error", (error) => {
      decoder.destroy(error);
    });
  }
  const body = await collect(source, limit);
  if (body === null) {
    // Too large to rewrite after all: the decoded part is gone, so ask the browser to retry
    // is not possible; end with a clear message instead of a half page.
    upstream.destroy();
    const message = infoPage(
      "Page too large",
      "This page is larger than PITIKA_WEB_MAX_REWRITE_MB and cannot be shown through the proxy.",
    );
    res.writeHead(502, {
      ...securityHeaders(),
      "content-type": "text/html; charset=utf-8",
      "content-length": Buffer.byteLength(message),
    });
    res.end(message);
    return;
  }
  const text = body.toString("latin1");
  let output: string;
  if (kind === "html") {
    const shim = shimTag({
      prefix: record.map.prefix,
      origin: record.target.origin,
      cookies: record.state.jar.scriptCookies(),
      local: record.state.local,
      session: record.session,
    });
    output = rewriteHtml(text, record.map, shim, target);
  } else {
    output = rewriteCss(text, record.map, target);
  }
  const bytes = Buffer.from(output, "latin1");
  delete headers["content-encoding"];
  delete headers["content-length"];
  delete headers.etag;
  headers["content-length"] = bytes.length;
  if (kind === "html") headers["cache-control"] = "no-store";
  res.writeHead(status, headers);
  res.end(bytes);
}

// ───────────── WebSocket relay ─────────────

function safeCloseCode(code: number): number {
  if (code === 1000 || (code >= 3000 && code <= 4999)) return code;
  if (code >= 1001 && code <= 1014 && code !== 1004 && code !== 1005 && code !== 1006) return code;
  return 1000;
}

function relayWebSocket(browser: WebSocket, request: FastifyRequest): void {
  const ctx = request.server.ctx;
  const record = request.webSession;
  if (record === undefined || record.closed) {
    browser.close(1008, "web tab closed");
    return;
  }
  const rest = restOf(request, record);
  const target = record.map.toTarget(rest);
  if (target === null) {
    browser.close(1008, "bad address");
    return;
  }
  target.protocol = record.target.protocol === "https:" ? "wss:" : "ws:";
  let headers: OutgoingHttpHeaders;
  try {
    headers = upstreamHeaders(ctx, request, record, target, true);
  } catch {
    browser.close(1011, "vault locked");
    return;
  }
  headers.origin = record.target.origin;
  const offered = (request.headers["sec-websocket-protocol"] ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter((value) => value !== "");
  ctx.web.activity(record, true);
  const upstream = new WebSocket(target, offered, {
    headers: headers as Record<string, string>,
    rejectUnauthorized: !record.ignoreCert,
    handshakeTimeout: ctx.config.webConnectTimeoutMs,
    followRedirects: false,
    perMessageDeflate: false,
    ...(target.protocol === "wss:" && tlsName(record) !== undefined
      ? { servername: tlsName(record) }
      : {}),
  });
  const pending: { data: RawData; binary: boolean }[] = [];
  let pendingBytes = 0;
  const handle = {
    close: () => {
      browser.close(1001, "web tab closed");
      upstream.terminate();
    },
  };
  record.sockets.add(handle);
  const cleanup = () => {
    record.sockets.delete(handle);
  };
  upstream.on("upgrade", (response) => {
    const setCookie = response.headers["set-cookie"];
    if (setCookie !== undefined) {
      for (const header of setCookie) record.state.jar.set(header, target);
    }
  });
  upstream.on("open", () => {
    for (const item of pending) upstream.send(item.data, { binary: item.binary });
    pending.length = 0;
    pendingBytes = 0;
  });
  browser.on("message", (data, binary) => {
    if (upstream.readyState === WebSocket.OPEN) {
      upstream.send(data, { binary });
      return;
    }
    if (upstream.readyState !== WebSocket.CONNECTING) return;
    const size = Array.isArray(data)
      ? data.reduce((n, part) => n + part.length, 0)
      : data instanceof ArrayBuffer
        ? data.byteLength
        : data.length;
    pendingBytes += size;
    if (pendingBytes > 1024 * 1024) {
      browser.close(1009, "too much data before the device answered");
      upstream.terminate();
      return;
    }
    pending.push({ data, binary });
  });
  upstream.on("message", (data, binary) => {
    if (browser.readyState === WebSocket.OPEN) browser.send(data, { binary });
  });
  browser.on("close", (code, reason) => {
    cleanup();
    if (upstream.readyState === WebSocket.OPEN) upstream.close(safeCloseCode(code), reason);
    else upstream.terminate();
  });
  upstream.on("close", (code, reason) => {
    cleanup();
    if (browser.readyState === WebSocket.OPEN) browser.close(safeCloseCode(code), reason);
  });
  upstream.on("unexpected-response", (_req, response) => {
    cleanup();
    response.resume();
    browser.close(1011, `device answered HTTP ${String(response.statusCode ?? 0)}`);
    upstream.terminate();
  });
  upstream.on("error", (error) => {
    cleanup();
    if (browser.readyState === WebSocket.OPEN || browser.readyState === WebSocket.CONNECTING) {
      browser.close(1011, describeError(error).slice(0, 100));
    }
  });
  browser.on("error", () => {
    upstream.terminate();
  });
}

// ───────────── Routes ─────────────

/** Paths outside /proxy/ that a framed device page may stray to ("escape" navigations). */
export function isFrameEscape(request: FastifyRequest): boolean {
  const dest = request.headers["sec-fetch-dest"];
  if (dest !== "iframe" && dest !== "frame") return false;
  if (request.method !== "GET") return false;
  const path = request.url.split("?")[0] ?? "";
  return !path.startsWith(`${PROXY_PREFIX}/`) && !path.startsWith("/api/");
}

/**
 * A device page inside a web tab navigated its frame to a root path ("/login") without the proxy
 * prefix. PitikaConsole itself is never framed (frame-ancestors 'none'), so this can only come
 * from a web tab: answer with a tiny sandboxed page that hands the path to the tab, which loads
 * it through the proxy.
 */
export const ESCAPE_PAGE =
  "<!doctype html><meta charset=utf-8><title>Loading</title><script>" +
  "parent.postMessage({type:'pitika-web',kind:'escape',path:location.pathname+location.search+location.hash}," +
  "location.protocol+'//'+location.host);</script>";
export const ESCAPE_CSP = "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'";

export const webProxyRoutes: FastifyPluginAsync<{ ctx: AppContext }> = async (app, { ctx }) => {
  // Bodies stream straight to the device: no parsing, our own size limit.
  app.removeAllContentTypeParsers();
  app.addContentTypeParser("*", (_request, _payload, done) => {
    done(null, undefined);
  });

  const preValidation = (
    request: FastifyRequest,
    reply: FastifyReply,
    proceed: (error?: Error) => void,
  ) => {
    const params = request.params as { connectionId?: string; token?: string };
    const record = ctx.web.resolve(params.connectionId ?? "", params.token ?? "");
    if (record === null) {
      if (request.ws) {
        void reply.code(404).send({ error: { code: "not_found", message: "Web tab closed" } });
        return;
      }
      sendPage(
        reply,
        request,
        404,
        "Web tab closed",
        "This web tab has ended (closed, idle for too long, or you signed out). " +
          "Open the device again from PitikaConsole.",
      );
      return;
    }
    if (request.ws) {
      const origin = request.headers.origin;
      if (
        origin !== undefined &&
        origin !== "null" &&
        !isOriginAllowed(request, ctx.config.allowedOrigins)
      ) {
        void reply
          .code(403)
          .send({ error: { code: "origin_not_allowed", message: "Origin not allowed" } });
        return;
      }
    }
    request.webSession = record;
    proceed();
  };

  for (const url of [
    `${PROXY_PREFIX}/:connectionId/:token`,
    `${PROXY_PREFIX}/:connectionId/:token/*`,
  ]) {
    app.route({
      method: "GET",
      url,
      helmet: false,
      preValidation,
      handler: proxyHttp,
      wsHandler: (socket, request) => {
        // eslint-disable-next-line @typescript-eslint/no-unsafe-class-instance-assignment
        relayWebSocket(socket, request);
      },
    });
    app.route({
      method: [...OTHER_METHODS],
      url,
      helmet: false,
      preValidation,
      handler: proxyHttp,
    });
  }
  await Promise.resolve();
};
