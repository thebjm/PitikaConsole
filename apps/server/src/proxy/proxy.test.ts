import { describe, expect, it } from "vitest";
import { CookieJar, pathMatches } from "./cookie-jar.js";
import {
  rewriteCss,
  rewriteHtml,
  rewriteKind,
  rewriteLinkHeader,
  rewriteRefresh,
  rewriteScript,
  rewriteSrcset,
} from "./rewrite.js";
import { scriptJson, shimTag } from "./shim.js";
import { ProxyUrlMapper } from "./url-map.js";

const PREFIX = "/proxy/c1/tok";
const map = new ProxyUrlMapper(new URL("http://192.168.1.1:8080"), PREFIX);
const https = new ProxyUrlMapper(new URL("https://nas.local"), PREFIX);

describe("ProxyUrlMapper", () => {
  it("rewrites absolute and root-relative URLs on the target into the prefix", () => {
    expect(map.toProxy("/login?x=1#a")).toBe(`${PREFIX}/login?x=1#a`);
    expect(map.toProxy("http://192.168.1.1:8080/a/b")).toBe(`${PREFIX}/a/b`);
    expect(map.toProxy("//192.168.1.1:8080/c")).toBe(`${PREFIX}/c`);
    expect(map.toProxy("ws://192.168.1.1:8080/ws")).toBe(`${PREFIX}/ws`);
    expect(https.toProxy("wss://nas.local/socket")).toBe(`${PREFIX}/socket`);
    expect(https.toProxy("https://NAS.local:443/x")).toBe(`${PREFIX}/x`);
  });

  it("leaves relative, foreign and special URLs alone", () => {
    for (const value of [
      "img/a.png",
      "../up",
      "?q=1",
      "#frag",
      "",
      "javascript:void(0)",
      "data:image/png;base64,AA",
      "mailto:a@b",
      "https://evil.example/x",
      "//evil.example/x",
      "http://192.168.1.1/other-port",
      "https://192.168.1.1:8080/other-scheme",
      `${PREFIX}/already`,
    ]) {
      expect(map.toProxy(value)).toBe(value);
    }
  });

  it("resolves relative URLs against the document when its device URL is known", () => {
    const doc = new URL("http://192.168.1.1:8080/ada/auth");
    expect(map.toProxy("assets/app.js", doc)).toBe(`${PREFIX}/ada/assets/app.js`);
    expect(map.toProxy("../shared/x.css?v=2", doc)).toBe(`${PREFIX}/shared/x.css?v=2`);
    expect(map.toProxy("./here", doc)).toBe(`${PREFIX}/ada/here`);
    expect(map.toProxy("?page=2", doc)).toBe(`${PREFIX}/ada/auth?page=2`);
    expect(map.toProxy("#route", doc)).toBe("#route");
    const root = new URL("http://192.168.1.1:8080/signin");
    expect(map.toProxy("assets/app.js", root)).toBe(`${PREFIX}/assets/app.js`);
  });

  it("maps request paths to the target origin only", () => {
    const cases: [string, string][] = [
      ["", "http://192.168.1.1:8080/"],
      ["/a/b?c=d", "http://192.168.1.1:8080/a/b?c=d"],
      ["//evil.example/x", "http://192.168.1.1:8080//evil.example/x"],
      ["/http://evil.example/", "http://192.168.1.1:8080/http://evil.example/"],
      ["/%2F%2Fevil.example", "http://192.168.1.1:8080/%2F%2Fevil.example"],
      ["/../../etc/passwd", "http://192.168.1.1:8080/etc/passwd"],
      ["/@evil.example", "http://192.168.1.1:8080/@evil.example"],
      ["/x#frag", "http://192.168.1.1:8080/x"],
    ];
    for (const [rest, expected] of cases) {
      const url = map.toTarget(rest);
      expect(url?.href, rest).toBe(expected);
      expect(url?.origin).toBe("http://192.168.1.1:8080");
    }
    // A backslash path is normalised by URL into a path on the same origin, never a host.
    expect(map.toTarget("/\\evil.example/")?.origin).toBe("http://192.168.1.1:8080");
  });

  it("maps redirects and referers", () => {
    expect(map.pathFor(new URL("http://192.168.1.1:8080/next?a=1"))).toBe(`${PREFIX}/next?a=1`);
    expect(map.pathFor(new URL("http://evil.example/"))).toBeNull();
    expect(map.fromProxy(`http://app:5174${PREFIX}/page?x=1`)).toBe(
      "http://192.168.1.1:8080/page?x=1",
    );
    expect(map.fromProxy("http://app:5174/api/v1/me")).toBeNull();
    expect(map.fromProxy(`http://app:5174${PREFIX}/__pitika__/cookie`)).toBeNull();
  });
});

describe("rewriteHtml", () => {
  it("rewrites URL attributes, srcset, style, meta refresh, and injects the helper first", () => {
    const html =
      '<!doctype html><html><head><meta charset="utf-8"><title>/not-a-url</title>' +
      '<link rel="stylesheet" href="/style.css" integrity="sha384-abc">' +
      '<script src="http://192.168.1.1:8080/app.js"></script>' +
      '<meta http-equiv="refresh" content="5; url=/next">' +
      "<style>body{background:url('/bg.png')}</style></head>" +
      "<body><a href='/a'>A</a><a href=\"https://evil.example/\">E</a>" +
      '<img src=/logo.png srcset="/s.png 1x, /l.png 2x" style="background:url(/x.png)">' +
      '<form action="/login" method="post"><button formaction="/alt">go</button></form>' +
      "<script>var u = '/api/data'; if (a < b) {}</script>" +
      "<!-- <a href='/commented'> --></body></html>";
    const out = rewriteHtml(html, map, "<script>SHIM</script>");
    expect(out.indexOf("<script>SHIM</script>")).toBe(out.indexOf("<head>") + "<head>".length);
    expect(out).toContain(`href="${PREFIX}/style.css"`);
    expect(out).not.toContain("integrity");
    expect(out).toContain(`src="${PREFIX}/app.js"`);
    expect(out).toContain(`content="5; url=${PREFIX}/next"`);
    expect(out).toContain(`url('${PREFIX}/bg.png')`);
    expect(out).toContain(`href='${PREFIX}/a'`);
    expect(out).toContain('href="https://evil.example/"');
    expect(out).toContain(`src="${PREFIX}/logo.png"`);
    expect(out).toContain(`srcset="${PREFIX}/s.png 1x, ${PREFIX}/l.png 2x"`);
    expect(out).toContain(`style="background:url(${PREFIX}/x.png)"`);
    expect(out).toContain(`action="${PREFIX}/login"`);
    expect(out).toContain(`formaction="${PREFIX}/alt"`);
    // Script contents, titles and comments are not touched.
    expect(out).toContain("var u = '/api/data'; if (a < b) {}");
    expect(out).toContain("<title>/not-a-url</title>");
    expect(out).toContain("<a href='/commented'>");
  });

  it("rewrites relative subresources against the document, keeping relative links relative", () => {
    const doc = new URL("http://192.168.1.1:8080/ada/auth");
    const html =
      '<html><head><script src="assets/app.js"></script>' +
      '<link href="assets/app.css" rel="stylesheet">' +
      "<style>a{background:url(img/bg.png)}</style></head>" +
      '<body><img src="img/logo.png" srcset="img/s.png 1x">' +
      '<a href="dashboard">relative link</a><a href="#/route">hash link</a>' +
      '<form action="login" method="post"></form><iframe src="inner"></iframe></body></html>';
    const out = rewriteHtml(html, map, "", doc);
    expect(out).toContain(`src="${PREFIX}/ada/assets/app.js"`);
    expect(out).toContain(`href="${PREFIX}/ada/assets/app.css"`);
    expect(out).toContain(`url(${PREFIX}/ada/img/bg.png)`);
    expect(out).toContain(`src="${PREFIX}/ada/img/logo.png"`);
    expect(out).toContain(`srcset="${PREFIX}/ada/img/s.png 1x"`);
    expect(out).toContain('href="dashboard"');
    expect(out).toContain('href="#/route"');
    expect(out).toContain(`action="${PREFIX}/ada/login"`);
    expect(out).toContain(`src="${PREFIX}/ada/inner"`);
  });

  it("resolves relative URLs against a device <base href>, and leaves a foreign base alone", () => {
    const doc = new URL("http://192.168.1.1:8080/ada/auth");
    const withBase = rewriteHtml(
      '<html><head><base href="/ada/"><script src="assets/app.js"></script></head></html>',
      map,
      "",
      doc,
    );
    expect(withBase).toContain(`<base href="${PREFIX}/ada/">`);
    expect(withBase).toContain(`src="${PREFIX}/ada/assets/app.js"`);
    const foreign = rewriteHtml(
      '<html><head><base href="https://cdn.example/app/"><script src="app.js"></script></head></html>',
      map,
      "",
      doc,
    );
    expect(foreign).toContain('<base href="https://cdn.example/app/">');
    expect(foreign).toContain('<script src="app.js">');
  });

  it("injects into documents without a head and keeps bytes intact", () => {
    expect(rewriteHtml("<p>hi</p>", map, "<i>S</i>")).toBe("<i>S</i><p>hi</p>");
    expect(rewriteHtml("<html><body>x</body></html>", map, "<i>S</i>")).toBe(
      "<html><i>S</i><body>x</body></html>",
    );
    expect(rewriteHtml("plain", map, "<i>S</i>")).toBe("<i>S</i>plain");
    const utf8 = Buffer.from('<a href="/ü">größe €</a>', "utf8").toString("latin1");
    const out = Buffer.from(rewriteHtml(utf8, map), "latin1").toString("utf8");
    expect(out).toBe(`<a href="${PREFIX}/ü">größe €</a>`);
  });

  it("handles unquoted values, > inside quotes and broken markup", () => {
    expect(rewriteHtml('<a title="a>b" href=/x>t</a>', map)).toBe(
      `<a title="a>b" href="${PREFIX}/x">t</a>`,
    );
    expect(rewriteHtml("<a href='/x", map)).toBe("<a href='/x");
    expect(rewriteHtml("1 < 2 <3", map)).toBe("1 < 2 <3");
  });
});

describe("CSS and header rewriting", () => {
  it("rewrites url() and @import", () => {
    expect(rewriteCss('@import "/base.css"; a{b:url("/i.png")} c{d:url(img.png)}', map)).toBe(
      `@import "${PREFIX}/base.css"; a{b:url("${PREFIX}/i.png")} c{d:url(img.png)}`,
    );
    expect(
      rewriteCss("a{b:url(img.png)}", map, new URL("http://192.168.1.1:8080/ada/assets/app.css")),
    ).toBe(`a{b:url(${PREFIX}/ada/assets/img.png)}`);
  });
  it("rewrites srcset, Refresh and Link", () => {
    expect(rewriteSrcset("/a.png 1x,b.png 2x", map)).toBe(`${PREFIX}/a.png 1x,b.png 2x`);
    expect(rewriteRefresh("0;url=/home", map)).toBe(`0;url=${PREFIX}/home`);
    expect(rewriteLinkHeader("</app.css>; rel=preload", map)).toBe(
      `<${PREFIX}/app.css>; rel=preload`,
    );
  });
  it("only rewrites HTML, CSS and JavaScript", () => {
    expect(rewriteKind("text/html; charset=utf-8")).toBe("html");
    expect(rewriteKind("text/css")).toBe("css");
    expect(rewriteKind("application/javascript")).toBe("script");
    expect(rewriteKind("text/javascript; charset=utf-8")).toBe("script");
    expect(rewriteKind("application/json")).toBeNull();
    expect(rewriteKind(undefined)).toBeNull();
  });
  it("points frame-busting top location assignments at the shim stand-in", () => {
    // Trellix ePO splash screen and Trend Micro DDI logon bundle patterns.
    expect(rewriteScript("if(top!=self){top.location.href=self.location.href;}")).toBe(
      "if(false){__pitikaTopLocation.href=self.location.href;}",
    );
    expect(rewriteScript('window.top.location.href="/";')).toBe(
      'window.__pitikaTopLocation.href="/";',
    );
    expect(rewriteScript("top.location = '/login';")).toBe("__pitikaTopLocation.href = '/login';");
    expect(rewriteScript("window.top.location.replace(url)")).toBe(
      "window.__pitikaTopLocation.replace(url)",
    );
    // Parent assignments are frame-busting too, and property reads throw cross-origin.
    expect(rewriteScript("if(window.top.location.href!==location.href)go();")).toBe(
      "if(window.__pitikaTopLocation.href!==location.href)go();",
    );
    expect(rewriteScript("var p=parent.location.pathname;")).toBe(
      "var p=__pitikaTopLocation.pathname;",
    );
    expect(rewriteScript("parent.location = '/login'; window.parent.location.replace(u);")).toBe(
      "__pitikaTopLocation.href = '/login'; window.__pitikaTopLocation.replace(u);",
    );
    expect(rewriteScript("frame.top.location.href='/x'; a.parent.location='/y';")).toBe(
      "frame.top.location.href='/x'; a.parent.location='/y';",
    );
    expect(rewriteScript("if(top.location==='/x'){}")).toBe("if(top.location==='/x'){}");
    // Framed checks answer as if top-level (DDI renders nothing when framed).
    expect(rewriteScript("if(window.top!==window.self)hide();")).toBe("if(false)hide();");
    expect(rewriteScript("if(top!=self)hide();")).toBe("if(false)hide();");
    expect(rewriteScript("var framed=self!==window.top;")).toBe("var framed=false;");
    expect(rewriteScript("if(window.parent===window)show();")).toBe("if(true)show();");
  });
  it("rewrites frame-busting inline scripts but not JSON data blocks", () => {
    const html =
      "<script>top.location.href=self.location.href;</script>" +
      '<script type="application/json">{"x":"top.location"}</script>';
    const out = rewriteHtml(html, map, "", new URL("http://192.168.1.1:8080/"));
    expect(out).toContain("__pitikaTopLocation.href=self.location.href;");
    expect(out).toContain('{"x":"top.location"}');
  });
});

describe("CookieJar", () => {
  const base = new URL("http://192.168.1.1/admin/index.html");

  it("stores, matches by path and expires cookies", () => {
    let now = 1_000_000;
    const jar = new CookieJar(() => now);
    jar.set("sid=abc; Path=/; HttpOnly", base);
    jar.set("pref=dark; Max-Age=10", base);
    jar.set("deep=1; Path=/admin/sub", base);
    expect(jar.header(new URL("http://192.168.1.1/admin/x"))).toBe("pref=dark; sid=abc");
    expect(jar.header(new URL("http://192.168.1.1/admin/sub/y"))).toBe(
      "deep=1; pref=dark; sid=abc",
    );
    expect(jar.header(new URL("http://192.168.1.1/other"))).toBe("sid=abc");
    expect(jar.scriptCookies().map((c) => c.name)).toEqual(["pref", "deep"]);
    now += 11_000;
    expect(jar.header(new URL("http://192.168.1.1/admin/x"))).toBe("sid=abc");
    jar.set("sid=; Max-Age=0; Path=/", base);
    expect(jar.header(new URL("http://192.168.1.1/admin/x"))).toBeNull();
  });

  it("refuses foreign domains, insecure Secure cookies and script overwrites of HttpOnly", () => {
    const jar = new CookieJar();
    jar.set("a=1; Domain=evil.example", base);
    jar.set("b=1; Secure", base);
    jar.set("c=1; HttpOnly; Path=/", base);
    jar.set("c=2; Path=/", base, true);
    expect(jar.header(new URL("http://192.168.1.1/"))).toBe("c=1");
    const secure = new CookieJar();
    secure.set("b=1; Secure", new URL("https://nas.local/"));
    expect(secure.header(new URL("https://nas.local/"))).toBe("b=1");
  });

  it("path-matches like RFC 6265", () => {
    expect(pathMatches("/admin", "/admin")).toBe(true);
    expect(pathMatches("/admin/x", "/admin")).toBe(true);
    expect(pathMatches("/administrator", "/admin")).toBe(false);
    expect(pathMatches("/admin/x", "/admin/")).toBe(true);
  });
});

describe("shim", () => {
  it("embeds config safely inside a script element", () => {
    expect(scriptJson({ a: "</script><b>&ü" })).toBe(
      '{"a":"\\u003c/script\\u003e\\u003cb\\u003e\\u0026\\u00fc"}',
    );
    const tag = shimTag({
      prefix: PREFIX,
      origin: "http://192.168.1.1:8080",
      cookies: [],
      local: { k: "</script>" },
      session: {},
    });
    expect(tag.startsWith('<script data-pitika="shim">')).toBe(true);
    expect(tag.match(/<\/script>/g)?.length).toBe(1);
    // Pure ASCII, so it survives the byte-preserving latin1 round trip.
    expect(/^[\x20-\x7e\n\r\t]*$/.test(tag)).toBe(true);
    // Dojo's iframe_history.html helper is replaced by a quiet srcdoc stand-in, so
    // old Dojo UIs (Trellix DAM) do not alert about cross-origin parent access on load.
    expect(tag).toContain("iframe_history");
    expect(tag).toContain("_iframeLoaded");
    expect(tag).toContain("__pitikaTopLocation");
  });
});
