/**
 * Server-side cookie jar for one device, kept per PitikaConsole sign-in and connection.
 *
 * Proxied pages run in a sandboxed (opaque-origin) frame, so the browser cannot keep the
 * device's cookies for them. The proxy keeps them here instead: Set-Cookie headers from the
 * device are stored and sent back on later requests, and the browser never sees them. That also
 * isolates every connection's cookies from each other and from PitikaConsole's own session.
 * Memory only: device logins are forgotten on sign-out or server restart.
 */

export interface StoredCookie {
  name: string;
  value: string;
  path: string;
  /** Epoch ms; null = until sign-out. */
  expires: number | null;
  secure: boolean;
  httpOnly: boolean;
}

const MAX_COOKIES = 200;
const MAX_COOKIE_BYTES = 4096;

function defaultPath(requestPath: string): string {
  if (!requestPath.startsWith("/")) return "/";
  const last = requestPath.lastIndexOf("/");
  return last <= 0 ? "/" : requestPath.slice(0, last);
}

/** RFC 6265 §5.1.4 path-match. */
export function pathMatches(requestPath: string, cookiePath: string): boolean {
  if (requestPath === cookiePath) return true;
  if (!requestPath.startsWith(cookiePath)) return false;
  return cookiePath.endsWith("/") || requestPath[cookiePath.length] === "/";
}

/** The device's host matches a Domain attribute (or there is none). */
function domainMatches(host: string, domain: string): boolean {
  const wanted = domain.replace(/^\./, "").toLowerCase();
  const actual = host.toLowerCase();
  return actual === wanted || actual.endsWith(`.${wanted}`);
}

export class CookieJar {
  private readonly cookies = new Map<string, StoredCookie>();

  constructor(private readonly now: () => number = Date.now) {}

  private key(cookie: Pick<StoredCookie, "name" | "path">): string {
    return `${cookie.name}\u0000${cookie.path}`;
  }

  /**
   * Store one Set-Cookie header value. `fromScript` is document.cookie: such cookies can never
   * be HttpOnly and may not replace an HttpOnly one.
   */
  set(header: string, url: URL, fromScript = false): void {
    if (header.length > MAX_COOKIE_BYTES) return;
    const [pair = "", ...attributes] = header.split(";");
    const eq = pair.indexOf("=");
    const name = (eq === -1 ? "" : pair.slice(0, eq)).trim();
    const value = (eq === -1 ? pair : pair.slice(eq + 1)).trim();
    if (name === "" && value === "") return;
    let path: string | null = null;
    let expires: number | null = null;
    let maxAge: number | null = null;
    let secure = false;
    let httpOnly = false;
    for (const attribute of attributes) {
      const at = attribute.indexOf("=");
      const key = (at === -1 ? attribute : attribute.slice(0, at)).trim().toLowerCase();
      const val = at === -1 ? "" : attribute.slice(at + 1).trim();
      if (key === "path" && val.startsWith("/")) path = val;
      else if (key === "expires") {
        const ms = Date.parse(val);
        if (!Number.isNaN(ms)) expires = ms;
      } else if (key === "max-age" && /^-?\d+$/.test(val)) maxAge = Number(val);
      else if (key === "domain" && val !== "" && !domainMatches(url.hostname, val)) return;
      else if (key === "secure") secure = true;
      else if (key === "httponly") httpOnly = true;
    }
    if (secure && url.protocol !== "https:" && url.protocol !== "wss:") return;
    if (fromScript) httpOnly = false;
    const cookie: StoredCookie = {
      name,
      value,
      path: path ?? defaultPath(url.pathname),
      expires: maxAge !== null ? this.now() + maxAge * 1000 : expires,
      secure,
      httpOnly,
    };
    const key = this.key(cookie);
    const existing = this.cookies.get(key);
    if (fromScript && existing?.httpOnly === true) return;
    if (cookie.expires !== null && cookie.expires <= this.now()) {
      this.cookies.delete(key);
      return;
    }
    this.cookies.delete(key);
    if (this.cookies.size >= MAX_COOKIES) {
      const oldest = this.cookies.keys().next().value;
      if (oldest !== undefined) this.cookies.delete(oldest);
    }
    this.cookies.set(key, cookie);
  }

  private live(): StoredCookie[] {
    const now = this.now();
    const result: StoredCookie[] = [];
    for (const [key, cookie] of this.cookies) {
      if (cookie.expires !== null && cookie.expires <= now) this.cookies.delete(key);
      else result.push(cookie);
    }
    return result;
  }

  /** Cookies to send for a request, most specific path first (as browsers do). */
  matching(url: URL, { scriptVisibleOnly = false } = {}): StoredCookie[] {
    const secureChannel = url.protocol === "https:" || url.protocol === "wss:";
    return this.live()
      .filter((cookie) => pathMatches(url.pathname, cookie.path))
      .filter((cookie) => !cookie.secure || secureChannel)
      .filter((cookie) => !scriptVisibleOnly || !cookie.httpOnly)
      .sort((a, b) => b.path.length - a.path.length);
  }

  /** The Cookie request header for `url`, or null when there is nothing to send. */
  header(url: URL): string | null {
    const cookies = this.matching(url);
    if (cookies.length === 0) return null;
    return cookies.map((c) => (c.name === "" ? c.value : `${c.name}=${c.value}`)).join("; ");
  }

  /** Cookies a page script may read (not HttpOnly), with their paths, for document.cookie. */
  scriptCookies(): { name: string; value: string; path: string; secure: boolean }[] {
    return this.live()
      .filter((cookie) => !cookie.httpOnly)
      .map(({ name, value, path, secure }) => ({ name, value, path, secure }));
  }

  get size(): number {
    return this.live().length;
  }
}
