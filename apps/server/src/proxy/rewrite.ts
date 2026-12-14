import type { ProxyUrlMapper } from "./url-map.js";

/**
 * Rewriting of proxied HTML and CSS so the device's own absolute and root-relative URLs stay
 * inside the proxy prefix.
 *
 * Content is handled as "binary" (latin1) strings: every byte maps to one character and back, so
 * any ASCII-compatible charset (UTF-8, ISO-8859-x, Windows-125x...) survives byte for byte. Only
 * ASCII markup is inspected and only ASCII is inserted.
 */

const URL_ATTRIBUTES = new Set([
  "href",
  "src",
  "action",
  "formaction",
  "poster",
  "background",
  "data",
  "manifest",
  "longdesc",
  "cite",
  "codebase",
  "lowsrc",
  "dynsrc",
  "xlink:href",
]);
const SRCSET_ATTRIBUTES = new Set(["srcset", "imagesrcset"]);
/** Elements whose content is raw text: never parsed for tags. */
const RAW_TEXT = new Set(["script", "style", "textarea", "title", "xmp", "noembed", "plaintext"]);

const TAG_NAME = /^<(\/?)([a-zA-Z][a-zA-Z0-9:_-]*)/;
const ATTRIBUTE = /([^\s"'>/=]+)(\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;

/** Rewrite `url(...)` and `@import "..."` references in a stylesheet or style attribute. */
export function rewriteCss(css: string, map: ProxyUrlMapper, base?: URL): string {
  return css
    .replace(/url\(\s*(["']?)([^"')]*?)\1\s*\)/gi, (match: string, quote: string, url: string) =>
      url === "" ? match : `url(${quote}${map.toProxy(url, base)}${quote})`,
    )
    .replace(
      /@import\s+(["'])([^"']+)\1/gi,
      (_match: string, quote: string, url: string) =>
        `@import ${quote}${map.toProxy(url, base)}${quote}`,
    );
}

/** `img.png 1x, /big.png 2x` → each URL rewritten, descriptors kept. */
export function rewriteSrcset(value: string, map: ProxyUrlMapper, base?: URL): string {
  return value
    .split(",")
    .map((candidate) => {
      const match = /^(\s*)(\S+)(.*)$/s.exec(candidate);
      if (!match) return candidate;
      const [, lead = "", url = "", rest = ""] = match;
      return `${lead}${map.toProxy(url, base)}${rest}`;
    })
    .join(",");
}

/** `5; url=/next` (meta refresh / Refresh header). */
export function rewriteRefresh(value: string, map: ProxyUrlMapper, base?: URL): string {
  return value.replace(
    /^(\s*\d*\.?\d*\s*[;,]\s*(?:url\s*=\s*)?)(["']?)([^"']*)\2(\s*)$/i,
    (_m: string, lead: string, quote: string, url: string, tail: string) =>
      `${lead}${quote}${map.toProxy(url, base)}${quote}${tail}`,
  );
}

/** `<url>; rel=preload, <url2>; rel=next` (Link header). */
export function rewriteLinkHeader(value: string, map: ProxyUrlMapper, base?: URL): string {
  return value.replace(/<([^>]*)>/g, (_m: string, url: string) => `<${map.toProxy(url, base)}>`);
}

/** Find the `>` that closes a tag, skipping quoted attribute values. */
function tagEnd(html: string, from: number): number {
  let quote: string | null = null;
  for (let i = from; i < html.length; i += 1) {
    const ch = html[i];
    if (quote !== null) {
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === ">") {
      return i;
    }
  }
  return -1;
}

function rewriteTag(
  name: string,
  tag: string,
  map: ProxyUrlMapper,
  base: URL | undefined,
  documentUrl: URL | undefined,
): string {
  const nameEnd = TAG_NAME.exec(tag)?.[0].length ?? 0;
  const head = tag.slice(0, nameEnd);
  const body = tag.slice(nameEnd);
  let isRefresh = false;
  if (name === "meta") {
    for (const match of body.matchAll(ATTRIBUTE)) {
      if (
        match[1]?.toLowerCase() === "http-equiv" &&
        (match[3] ?? match[4] ?? match[5] ?? "").trim().toLowerCase() === "refresh"
      ) {
        isRefresh = true;
      }
    }
  }
  const rewritten = body.replace(
    ATTRIBUTE,
    (
      whole: string,
      rawName: string,
      assignment: string | undefined,
      dq: string | undefined,
      sq: string | undefined,
      bare: string | undefined,
    ) => {
      if (assignment === undefined) return whole;
      const attribute = rawName.toLowerCase();
      // SRI hashes cannot match a stylesheet whose URLs were rewritten.
      if (attribute === "integrity" && name === "link") return "";
      const value = dq ?? sq ?? bare ?? "";
      let next: string | null = null;
      // A relative link stays relative: it resolves against the device path the page sees, and
      // the resulting navigation is handed back to the tab (the "escape" page). Rewriting it
      // would also change the href single-page apps read when they intercept the click.
      // Relative subresources and form actions must be rewritten, or they would load outside
      // the proxy. The <base> href itself resolves against the document, not against itself.
      const relativeLink =
        (name === "a" || name === "area") &&
        attribute === "href" &&
        !value.startsWith("/") &&
        !/^[a-z][a-z0-9+.-]*:/i.test(value.trim());
      if (relativeLink) next = value;
      else if (URL_ATTRIBUTES.has(attribute))
        next = map.toProxy(value, name === "base" ? documentUrl : base);
      else if (SRCSET_ATTRIBUTES.has(attribute)) next = rewriteSrcset(value, map, base);
      else if (attribute === "style") next = rewriteCss(value, map, base);
      else if (attribute === "content" && isRefresh) next = rewriteRefresh(value, map, base);
      if (next === null || next === value) return whole;
      const quote = dq !== undefined ? '"' : sq !== undefined ? "'" : '"';
      const safe = quote === '"' ? next.replace(/"/g, "&quot;") : next.replace(/'/g, "&#39;");
      return `${rawName}=${quote}${safe}${quote}`;
    },
  );
  return head + rewritten;
}

/**
 * The base relative URLs in this document resolve against on the device: its <base href> when
 * that points at the device, the document URL itself otherwise, and undefined when the base
 * points elsewhere (relative URLs then belong to that other origin and are left alone).
 */
function effectiveBase(
  html: string,
  map: ProxyUrlMapper,
  documentUrl: URL | undefined,
): URL | undefined {
  if (documentUrl === undefined) return undefined;
  const withoutComments = html.replace(/<!--[\s\S]*?-->/g, "");
  const baseTag = /<base\b[^>]*>/i.exec(withoutComments)?.[0];
  if (baseTag === undefined) return documentUrl;
  for (const match of baseTag.matchAll(ATTRIBUTE)) {
    if (match[1]?.toLowerCase() !== "href") continue;
    const href = (match[3] ?? match[4] ?? match[5] ?? "").trim();
    if (href === "") return documentUrl;
    try {
      const resolved = new URL(href, documentUrl);
      return map.isTarget(resolved) ? resolved : undefined;
    } catch {
      return documentUrl;
    }
  }
  return documentUrl;
}

/** True for a <script> tag that runs JavaScript (not JSON data blocks and the like). */
function isScriptTag(tag: string): boolean {
  const type = /\btype\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(tag);
  if (type === null) return true;
  const value = (type[1] ?? type[2] ?? type[3] ?? "").trim().toLowerCase();
  return (
    value === "" ||
    value === "module" ||
    value.includes("javascript") ||
    value.includes("ecmascript")
  );
}

/**
 * Rewrite an HTML document and insert `inject` (PitikaConsole's helper script) as early as
 * possible: right after `<head>`, else after `<html>`, else at the very start. `documentUrl`
 * is the device URL the document came from, used to resolve its relative subresources.
 */
export function rewriteHtml(
  html: string,
  map: ProxyUrlMapper,
  inject = "",
  documentUrl?: URL,
): string {
  const base = effectiveBase(html, map, documentUrl);
  const out: string[] = [];
  let injectAt = -1;
  let injected = inject === "";
  let i = 0;
  const n = html.length;
  while (i < n) {
    const lt = html.indexOf("<", i);
    if (lt === -1) {
      out.push(html.slice(i));
      break;
    }
    out.push(html.slice(i, lt));
    if (html.startsWith("<!--", lt)) {
      const close = html.indexOf("-->", lt + 4);
      const end = close === -1 ? n : close + 3;
      out.push(html.slice(lt, end));
      i = end;
      continue;
    }
    const next = html[lt + 1];
    if (next === "!" || next === "?") {
      const close = html.indexOf(">", lt);
      const end = close === -1 ? n : close + 1;
      out.push(html.slice(lt, end));
      if (injectAt === -1 && !injected) injectAt = -2; // after the doctype, if nothing better
      if (injectAt === -2) injectAt = out.length;
      i = end;
      continue;
    }
    const match = TAG_NAME.exec(html.slice(lt, lt + 64));
    if (!match) {
      out.push("<");
      i = lt + 1;
      continue;
    }
    const closing = match[1] === "/";
    const name = (match[2] ?? "").toLowerCase();
    const close = tagEnd(html, lt + match[0].length);
    if (close === -1) {
      out.push(html.slice(lt));
      break;
    }
    const tag = html.slice(lt, close + 1);
    i = close + 1;
    if (closing) {
      out.push(tag);
      continue;
    }
    out.push(rewriteTag(name, tag, map, base, documentUrl));
    if (!injected && name === "head") {
      out.push(inject);
      injected = true;
    } else if (!injected && name === "html") {
      injectAt = out.length;
    } else if (!injected && name !== "meta" && name !== "base" && name !== "link") {
      // Content before any <head>: put the helper in front of this first element.
      if (injectAt < 0) {
        out.splice(out.length - 1, 0, inject);
      } else {
        out.splice(injectAt, 0, inject);
      }
      injected = true;
    }
    if (RAW_TEXT.has(name) && !tag.endsWith("/>")) {
      const endTag = html.toLowerCase().indexOf(`</${name}`, i);
      const end = endTag === -1 ? n : endTag;
      const content = html.slice(i, end);
      if (name === "style") out.push(rewriteCss(content, map, base));
      else if (name === "script" && isScriptTag(tag)) out.push(rewriteScript(content));
      else out.push(content);
      i = end;
    }
  }
  if (!injected) {
    if (injectAt >= 0) out.splice(injectAt, 0, inject);
    else out.unshift(inject);
  }
  return out.join("");
}

/** Content types the proxy rewrites; everything else streams through unchanged. */
export function rewriteKind(contentType: string | undefined): "html" | "css" | "script" | null {
  const type = (contentType ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  if (type === "text/html" || type === "application/xhtml+xml") return "html";
  if (type === "text/css") return "css";
  if (
    type === "text/javascript" ||
    type === "application/javascript" ||
    type === "application/x-javascript" ||
    type === "text/ecmascript" ||
    type === "application/ecmascript"
  ) {
    return "script";
  }
  return null;
}

/**
 * Old appliance UIs frame-bust: `if (top != self) top.location.href = self.location.href`
 * (Trellix ePO's splash screen, Trend Micro DDI's logon bundle). In a PitikaConsole tab
 * that top navigation is blocked by the sandbox and the uncaught error stops the page
 * rendering at all. Point those assignments at the shim's stand-in instead: navigating
 * to the page already shown reloads it once (tab-side loop guard), and navigating
 * elsewhere loads that device page in the tab. Assignments, replace/assign calls and property reads on the global
 * top/parent location are rewritten; other objects are left alone.
 */
export function rewriteScript(text: string): string {
  return (
    text
      .replace(
        /\b(?:window|self|globalThis)\.(?:top|parent)(?:\.window)?\.location(?:\.href)?(?=\s*(?:\+=|=(?![=>])))/g,
        "window.__pitikaTopLocation.href",
      )
      .replace(
        /(?<![\w$.])(?:top|parent)(?:\.window)?\.location(?:\.href)?(?=\s*(?:\+=|=(?![=>])))/g,
        "__pitikaTopLocation.href",
      )
      .replace(
        /\b(?:window|self|globalThis)\.(?:top|parent)(?:\.window)?\.location\.(replace|assign)\s*\(/g,
        "window.__pitikaTopLocation.$1(",
      )
      .replace(
        /(?<![\w$.])(?:top|parent)(?:\.window)?\.location\.(replace|assign)\s*\(/g,
        "__pitikaTopLocation.$1(",
      )
      // Reads too: cross-origin top.location.href throws ("Unsafe attempt to load URL
      // from frame..."), which blanked ePO again when only assignments were rewritten
      // (2026-12-14). The stand-in reports this page's own device address.
      .replace(
        /\b(?:window|self|globalThis)\.(?:top|parent)(?:\.window)?\.location\.(href|pathname|search|hash|host|hostname|port|protocol|origin)\b/g,
        "window.__pitikaTopLocation.$1",
      )
      .replace(
        /(?<![\w$.])(?:top|parent)(?:\.window)?\.location\.(href|pathname|search|hash|host|hostname|port|protocol|origin)\b/g,
        "__pitikaTopLocation.$1",
      )
      // Framed checks: some logon pages render nothing at all when framed, with no
      // error (Trend Micro DDI, 2026-12-14). Answer as if this page were top-level.
      .replace(
        /\b(?:window|self|globalThis)\.(?:top|parent)\s*!==?\s*(?:window|self)(?:\.self)?\b/g,
        "false",
      )
      .replace(
        /\b(?:window|self)(?:\.self)?\s*!==?\s*(?:window|self|globalThis)\.(?:top|parent)\b/g,
        "false",
      )
      .replace(/(?<![\w$.])top\s*!==?\s*(?:self|window)\b/g, "false")
      .replace(/(?<![\w$.])(?:self|window)\s*!==?\s*top\b/g, "false")
      .replace(
        /\b(?:window|self|globalThis)\.(?:top|parent)\s*===?\s*(?:window|self)(?:\.self)?\b/g,
        "true",
      )
      .replace(
        /\b(?:window|self)(?:\.self)?\s*===?\s*(?:window|self|globalThis)\.(?:top|parent)\b/g,
        "true",
      )
      .replace(/(?<![\w$.])top\s*===?\s*(?:self|window)\b/g, "true")
      .replace(/(?<![\w$.])(?:self|window)\s*===?\s*top\b/g, "true")
  );
}
