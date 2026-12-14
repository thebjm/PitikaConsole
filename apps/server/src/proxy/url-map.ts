/**
 * Maps URLs between the device ("target") and the PitikaConsole reverse proxy.
 *
 * A web session proxies exactly one origin, the one saved on its connection. Its pages are served
 * under `<prefix>/<path>` where prefix is `/proxy/<connectionId>/<token>`. Only URLs on the
 * target origin are rewritten into the prefix; every other URL is left alone (the browser loads
 * it directly, never through PitikaConsole), so the proxy can never be pointed at another host.
 */

/** Path segment reserved for PitikaConsole's own helper endpoints inside a proxied site. */
export const INTERNAL_SEGMENT = "__pitika__";

const SKIP_SCHEMES = /^(?:javascript|data|blob|mailto|tel|about|chrome|file|sms|geo):/i;
const HAS_SCHEME = /^[a-z][a-z0-9+.-]*:/i;

export class ProxyUrlMapper {
  readonly origin: string;
  private readonly host: string;
  private readonly scheme: string;

  constructor(
    target: URL,
    /** e.g. "/proxy/<connectionId>/<token>" (no trailing slash). */
    readonly prefix: string,
  ) {
    this.origin = target.origin;
    this.host = target.host;
    this.scheme = target.protocol;
  }

  /** True for an absolute http(s)/ws(s) URL on the target origin. */
  isTarget(url: URL): boolean {
    if (url.host !== this.host) return false;
    const scheme = url.protocol;
    if (scheme === this.scheme) return true;
    // ws: pairs with http:, wss: with https:.
    return (
      (scheme === "ws:" && this.scheme === "http:") ||
      (scheme === "wss:" && this.scheme === "https:")
    );
  }

  /**
   * Rewrite a URL found in a page, header or script so it goes through the proxy. Relative URLs
   * ("img/a.png", "?q") are only rewritten when `base` (the device URL of the document or
   * stylesheet they were found in) is given: the framed page's own address is the device path
   * (the shim strips the proxy prefix, so single-page apps route correctly), which means a
   * relative subresource would otherwise resolve outside the proxy. "#x" always stays.
   */
  toProxy(raw: string, base?: URL): string {
    const value = raw.trim();
    if (value === "" || value.startsWith("#") || SKIP_SCHEMES.test(value)) return raw;
    if (value.startsWith(this.prefix + "/") || value === this.prefix) return raw;
    if (value.startsWith("//") || value.startsWith("\\\\") || value.startsWith("/\\")) {
      return this.absoluteToProxy(`${this.scheme}${value.replace(/\\/g, "/")}`, raw);
    }
    if (value.startsWith("/")) return `${this.prefix}${value}`;
    if (HAS_SCHEME.test(value)) return this.absoluteToProxy(value, raw);
    if (base === undefined) return raw;
    // Resolve against the base by hand, not with URL, so non-ASCII bytes (the document is
    // handled as latin1) survive exactly as the device sent them.
    const suffixAt = value.search(/[?#]/);
    const pathPart = (suffixAt === -1 ? value : value.slice(0, suffixAt)).replace(/\\/g, "/");
    const suffix = suffixAt === -1 ? "" : value.slice(suffixAt);
    if (pathPart === "") return `${this.prefix}${base.pathname}${suffix}`;
    const merged = pathPart.startsWith("/")
      ? pathPart
      : `${base.pathname.slice(0, base.pathname.lastIndexOf("/") + 1)}${pathPart}`;
    const segments: string[] = [];
    for (const segment of merged.split("/")) {
      if (segment === ".") continue;
      if (segment === "..") segments.pop();
      else segments.push(segment);
    }
    let path = segments.join("/");
    if (!path.startsWith("/")) path = `/${path}`;
    if ((merged.endsWith("/.") || merged.endsWith("/..")) && !path.endsWith("/")) path += "/";
    return `${this.prefix}${path}${suffix}`;
  }

  private absoluteToProxy(value: string, raw: string): string {
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      return raw;
    }
    if (!this.isTarget(url)) return raw;
    return `${this.prefix}${url.pathname}${url.search}${url.hash}`;
  }

  /**
   * The target URL for the part of a proxy request path after the prefix. Always on the target
   * origin: the path is appended to the origin as text, never resolved as a URL, so "//evil",
   * "/\\evil", "http://evil" or "%2F%2Fevil" can only ever become a path on the device.
   */
  toTarget(rest: string): URL | null {
    let path = rest === "" ? "/" : rest;
    if (!path.startsWith("/")) path = `/${path}`;
    const hashAt = path.indexOf("#");
    if (hashAt !== -1) path = path.slice(0, hashAt);
    let url: URL;
    try {
      url = new URL(`${this.origin}${path}`);
    } catch {
      return null;
    }
    return url.origin === this.origin ? url : null;
  }

  /** The proxy path for a target URL (for redirects); null when it is not on the target. */
  pathFor(url: URL): string | null {
    return this.isTarget(url) ? `${this.prefix}${url.pathname}${url.search}${url.hash}` : null;
  }

  /** Map a proxy URL (as the browser sees it, e.g. a Referer) back to the device URL. */
  fromProxy(value: string): string | null {
    let url: URL;
    try {
      url = new URL(value, "http://placeholder.invalid");
    } catch {
      return null;
    }
    const path = url.pathname;
    if (path !== this.prefix && !path.startsWith(`${this.prefix}/`)) return null;
    const rest = path.slice(this.prefix.length) || "/";
    if (rest.startsWith(`/${INTERNAL_SEGMENT}`)) return null;
    return `${this.origin}${rest}${url.search}`;
  }
}
