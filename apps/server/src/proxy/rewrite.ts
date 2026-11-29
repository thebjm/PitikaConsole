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
export function rewriteCss(css: string, map: ProxyUrlMapper): string {
  return css
    .replace(/url\(\s*(["']?)([^"')]*?)\1\s*\)/gi, (match: string, quote: string, url: string) =>
      url === "" ? match : `url(${quote}${map.toProxy(url)}${quote})`,
    )
    .replace(
      /@import\s+(["'])([^"']+)\1/gi,
      (_match: string, quote: string, url: string) => `@import ${quote}${map.toProxy(url)}${quote}`,
    );
}

/** `img.png 1x, /big.png 2x` → each URL rewritten, descriptors kept. */
export function rewriteSrcset(value: string, map: ProxyUrlMapper): string {
  return value
    .split(",")
    .map((candidate) => {
      const match = /^(\s*)(\S+)(.*)$/s.exec(candidate);
      if (!match) return candidate;
      const [, lead = "", url = "", rest = ""] = match;
      return `${lead}${map.toProxy(url)}${rest}`;
    })
    .join(",");
}

/** `5; url=/next` (meta refresh / Refresh header). */
export function rewriteRefresh(value: string, map: ProxyUrlMapper): string {
  return value.replace(
    /^(\s*\d*\.?\d*\s*[;,]\s*(?:url\s*=\s*)?)(["']?)([^"']*)\2(\s*)$/i,
    (_m: string, lead: string, quote: string, url: string, tail: string) =>
      `${lead}${quote}${map.toProxy(url)}${quote}${tail}`,
  );
}

/** `<url>; rel=preload, <url2>; rel=next` (Link header). */
export function rewriteLinkHeader(value: string, map: ProxyUrlMapper): string {
  return value.replace(/<([^>]*)>/g, (_m: string, url: string) => `<${map.toProxy(url)}>`);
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

function rewriteTag(name: string, tag: string, map: ProxyUrlMapper): string {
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
      if (URL_ATTRIBUTES.has(attribute)) next = map.toProxy(value);
      else if (SRCSET_ATTRIBUTES.has(attribute)) next = rewriteSrcset(value, map);
      else if (attribute === "style") next = rewriteCss(value, map);
      else if (attribute === "content" && isRefresh) next = rewriteRefresh(value, map);
      if (next === null || next === value) return whole;
      const quote = dq !== undefined ? '"' : sq !== undefined ? "'" : '"';
      const safe = quote === '"' ? next.replace(/"/g, "&quot;") : next.replace(/'/g, "&#39;");
      return `${rawName}=${quote}${safe}${quote}`;
    },
  );
  return head + rewritten;
}

/**
 * Rewrite an HTML document and insert `inject` (PitikaConsole's helper script) as early as
 * possible: right after `<head>`, else after `<html>`, else at the very start.
 */
export function rewriteHtml(html: string, map: ProxyUrlMapper, inject = ""): string {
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
    out.push(rewriteTag(name, tag, map));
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
      out.push(name === "style" ? rewriteCss(content, map) : content);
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
export function rewriteKind(contentType: string | undefined): "html" | "css" | null {
  const type = (contentType ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  if (type === "text/html" || type === "application/xhtml+xml") return "html";
  if (type === "text/css") return "css";
  return null;
}
