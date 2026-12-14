/**
 * The helper script PitikaConsole puts at the top of every proxied HTML page.
 *
 * Proxied pages run in a sandboxed frame with an opaque origin (so they cannot reach
 * PitikaConsole's own API or cookies). The helper makes ordinary device UIs work there anyway:
 *
 * - URLs built at runtime (fetch, XHR, WebSocket, EventSource, sendBeacon, window.open,
 *   element src/href/action) that point at the device or at "/..." are sent through the
 *   proxy prefix.
 * - Inside a web tab the page's own address is rewritten to the device path ("/ada/auth",
 *   not "/proxy/<id>/<token>/ada/auth") before any device script runs, and pushState /
 *   replaceState keep it that way, so single-page apps that route by location.pathname
 *   show the right page instead of blank / "not found". Navigations to that address are
 *   handed back to the tab by the server's escape page, which reloads them via the proxy.
 * - document.cookie and localStorage / sessionStorage, which throw in an opaque origin, are
 *   replaced by versions backed by the server-side cookie jar and a small server-side store.
 * - The page's address and title are reported to the web tab (for its address bar), and the
 *   tab's back / forward / reload buttons are carried out here.
 *
 * Plain ES2017 without dependencies. Kept as a string so the server can serve it inline.
 */

export interface ShimConfig {
  /** "/proxy/<connectionId>/<token>" */
  prefix: string;
  /** Device origin, e.g. "https://192.168.1.1". */
  origin: string;
  cookies: { name: string; value: string; path: string; secure: boolean }[];
  local: Record<string, string>;
  session: Record<string, string>;
}

const SHIM_SOURCE = String.raw`(function (C) {
  "use strict";
  if (window.__pitikaShim) return;
  window.__pitikaShim = true;
  var W = window, D = document, P = C.prefix, T = new URL(C.origin);
  var INTERNAL = P + "/__pitika__";
  var APP_HOST = location.host;
  var APP_ORIGIN = location.protocol + "//" + location.host;
  var WS_ORIGIN = (location.protocol === "https:" ? "wss:" : "ws:") + "//" + location.host;
  var SKIP = /^(?:javascript|data|blob|about|mailto|tel|sms):/i;
  var OrigXHR = W.XMLHttpRequest, origOpen = OrigXHR.prototype.open;

  function targetPath() {
    var p = location.pathname;
    return p.indexOf(P) === 0 ? p.slice(P.length) || "/" : p;
  }
  function targetDoc() { return T.origin + targetPath() + location.search; }
  function sameTargetScheme(u) {
    var s = u.protocol;
    return s === T.protocol || (s === "ws:" && T.protocol === "http:") || (s === "wss:" && T.protocol === "https:");
  }
  function resolve(s) {
    try { return new URL(s, targetDoc()); } catch (e) { return null; }
  }
  /** Path through the proxy for a URL on the device (or a stray "/..." on this host), else null. */
  function proxied(s) {
    if (s == null) return null;
    s = String(s);
    if (s === "" || s.charAt(0) === "#" || SKIP.test(s)) return null;
    if (s.indexOf(P + "/") === 0 || s === P) return null;
    var u = resolve(s);
    if (!u) return null;
    if (u.host === T.host && sameTargetScheme(u)) return P + u.pathname + u.search + u.hash;
    if (u.host === APP_HOST && u.pathname.indexOf(P) !== 0) return P + u.pathname + u.search + u.hash;
    if (u.host === APP_HOST) return null;
    return null;
  }
  function toProxy(s) { var p = proxied(s); return p === null ? s : p; }
  // The device path for a URL the page navigates to with pushState/replaceState, so the
  // address the app routes by never contains the proxy prefix. Foreign URLs pass through
  // unchanged (the browser then throws, exactly as it would on the device itself).
  function devicePathOf(s) {
    if (s == null || s === "") return s;
    s = String(s);
    if (s.charAt(0) === "#" || SKIP.test(s)) return s;
    var u = resolve(s);
    if (!u) return s;
    if (u.host === APP_HOST) {
      var p = u.pathname;
      if (p === P) p = "/";
      else if (p.indexOf(P + "/") === 0) p = p.slice(P.length);
      return p + u.search + u.hash;
    }
    if (u.host === T.host && sameTargetScheme(u)) return u.pathname + u.search + u.hash;
    return s;
  }
  // Show the device path in the framed page's address from the start. Only when framed:
  // a proxy page opened in its own browser tab keeps the prefix, so reloading it works.
  if (W.parent !== W && (location.pathname === P || location.pathname.indexOf(P + "/") === 0)) {
    try {
      history.replaceState(history.state, "", targetPath() + location.search + location.hash);
    } catch (e) {}
  }
  function toWs(s) {
    var p = proxied(s);
    if (p === null) {
      var u = resolve(String(s));
      if (u && u.host === APP_HOST && u.pathname.indexOf(P) === 0) return WS_ORIGIN + u.pathname + u.search;
      return s;
    }
    return WS_ORIGIN + p;
  }

  // ---------- cookies ----------
  var cookies = C.cookies || [];
  function readCookieHeader(value) {
    if (!value) return;
    try {
      var bin = atob(value.replace(/-/g, "+").replace(/_/g, "/"));
      var esc = "";
      for (var i = 0; i < bin.length; i++) esc += "%" + ("0" + bin.charCodeAt(i).toString(16)).slice(-2);
      cookies = JSON.parse(decodeURIComponent(esc));
    } catch (e) {}
  }
  function pathMatch(req, cp) {
    if (req === cp) return true;
    if (req.indexOf(cp) !== 0) return false;
    return cp.charAt(cp.length - 1) === "/" || req.charAt(cp.length) === "/";
  }
  var cookieWorks = true;
  try { void D.cookie; } catch (e) { cookieWorks = false; }
  if (!cookieWorks) {
    try {
      Object.defineProperty(D, "cookie", {
        configurable: true,
        get: function () {
          var path = targetPath(), secure = T.protocol === "https:";
          return cookies
            .filter(function (c) { return pathMatch(path, c.path) && (!c.secure || secure); })
            .sort(function (a, b) { return b.path.length - a.path.length; })
            .map(function (c) { return c.name === "" ? c.value : c.name + "=" + c.value; })
            .join("; ");
        },
        set: function (value) {
          try {
            var x = new OrigXHR();
            origOpen.call(x, "POST", INTERNAL + "/cookie?path=" + encodeURIComponent(targetPath()), false);
            x.setRequestHeader("Content-Type", "text/plain");
            x.send(String(value));
            if (x.status === 200) cookies = JSON.parse(x.responseText);
          } catch (e) {}
        }
      });
    } catch (e) {}
  }

  // ---------- localStorage / sessionStorage ----------
  function makeStorage(initial, kind) {
    var store = Object.create(null), timer = null, k;
    for (k in initial) store[k] = String(initial[k]);
    function flush() {
      timer = null;
      try {
        var x = new OrigXHR();
        origOpen.call(x, "POST", INTERNAL + "/storage?kind=" + kind, true);
        x.setRequestHeader("Content-Type", "text/plain");
        x.send(JSON.stringify(store));
      } catch (e) {}
    }
    function persist() { if (timer === null) timer = setTimeout(flush, 250); }
    W.addEventListener("pagehide", function () {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
        try { navigator.sendBeacon(INTERNAL + "/storage?kind=" + kind, JSON.stringify(store)); } catch (e) {}
      }
    });
    var api = {
      getItem: function (key) { key = String(key); return key in store ? store[key] : null; },
      setItem: function (key, value) { store[String(key)] = String(value); persist(); },
      removeItem: function (key) { delete store[String(key)]; persist(); },
      clear: function () { store = Object.create(null); persist(); },
      key: function (i) { var keys = Object.keys(store); return i < keys.length ? keys[i] : null; }
    };
    Object.defineProperty(api, "length", { get: function () { return Object.keys(store).length; } });
    return new Proxy(api, {
      get: function (t, p) { if (p in t) return t[p]; return typeof p === "string" && p in store ? store[p] : undefined; },
      set: function (t, p, v) { if (p in t) return true; store[p] = String(v); persist(); return true; },
      has: function (t, p) { return p in t || p in store; },
      deleteProperty: function (t, p) { delete store[p]; persist(); return true; },
      ownKeys: function () { return Object.keys(store); },
      getOwnPropertyDescriptor: function (t, p) {
        return p in store ? { value: store[p], writable: true, enumerable: true, configurable: true } : undefined;
      }
    });
  }
  [["localStorage", C.local, "local"], ["sessionStorage", C.session, "session"]].forEach(function (s) {
    var works = true;
    try { void W[s[0]].length; } catch (e) { works = false; }
    if (!works) {
      try { Object.defineProperty(W, s[0], { configurable: true, value: makeStorage(s[1] || {}, s[2]) }); } catch (e) {}
    }
  });

  // ---------- network ----------
  if (W.fetch) {
    var origFetch = W.fetch;
    W.fetch = function (input, init) {
      try {
        if (typeof input === "string" || input instanceof URL) input = toProxy(String(input));
        else if (input && input.url) {
          var next = toProxy(input.url);
          if (next !== input.url) input = new Request(next, input);
        }
      } catch (e) {}
      return origFetch.call(this, input, init).then(function (r) {
        try { readCookieHeader(r.headers.get("x-pitika-cookies")); } catch (e) {}
        return r;
      });
    };
  }
  OrigXHR.prototype.open = function (method, url) {
    var args = Array.prototype.slice.call(arguments);
    try { args[1] = toProxy(String(url)); } catch (e) {}
    var x = this;
    x.addEventListener("readystatechange", function () {
      if (x.readyState === 2) { try { readCookieHeader(x.getResponseHeader("x-pitika-cookies")); } catch (e) {} }
    });
    return origOpen.apply(this, args);
  };
  if (W.WebSocket) {
    var OrigWS = W.WebSocket;
    var PatchedWS = function (url, protocols) {
      return protocols === undefined ? new OrigWS(toWs(url)) : new OrigWS(toWs(url), protocols);
    };
    PatchedWS.prototype = OrigWS.prototype;
    ["CONNECTING", "OPEN", "CLOSING", "CLOSED"].forEach(function (k) { PatchedWS[k] = OrigWS[k]; });
    W.WebSocket = PatchedWS;
  }
  if (W.EventSource) {
    var OrigES = W.EventSource;
    var PatchedES = function (url, opts) { return new OrigES(toProxy(String(url)), opts); };
    PatchedES.prototype = OrigES.prototype;
    W.EventSource = PatchedES;
  }
  if (navigator.sendBeacon) {
    var origBeacon = navigator.sendBeacon.bind(navigator);
    navigator.sendBeacon = function (url, data) { return origBeacon(toProxy(String(url)), data); };
  }
  [["Worker"], ["SharedWorker"]].forEach(function (pair) {
    var Orig = W[pair[0]];
    if (!Orig) return;
    var Patched = function (url, opts) {
      return opts === undefined ? new Orig(toProxy(String(url))) : new Orig(toProxy(String(url)), opts);
    };
    Patched.prototype = Orig.prototype;
    W[pair[0]] = Patched;
  });
  var origWinOpen = W.open;
  W.open = function (url) {
    var args = Array.prototype.slice.call(arguments);
    if (url != null && url !== "") args[0] = toProxy(String(url));
    return origWinOpen.apply(W, args);
  };

  // Frame-busting stand-in: device scripts are rewritten so top.location
  // assignments and reads point here (see rewriteScript). Navigating the top window is
  // blocked by the sandbox and the error stops old UIs rendering (Trellix ePO,
  // Trend Micro DDI). Going to another device page loads it in this tab; going to the
  // page already shown asks the tab to reload it once (some logon pages only render
  // after that navigation, and the tab guards against a reload loop); anything else
  // opens in a new browser tab.
  function topNavigate(value) {
    var u = resolve(String(value));
    if (!u) return;
    if (u.host !== T.host && u.host !== APP_HOST) {
      try { origWinOpen.call(W, u.href, "_blank"); } catch (e) {}
      return;
    }
    var path = devicePathOf(u.href);
    var here = targetPath() + location.search;
    if (path.indexOf(here + "#") === 0 && path !== here + location.hash) {
      location.hash = path.slice(here.length + 1);
      return;
    }
    if (W.parent === W) { location.href = P + path; return; }
    try {
      W.parent.postMessage({ type: "pitika-web", kind: "navigate", path: P + path }, APP_ORIGIN);
    } catch (e) {}
  }
  var topLocation = {
    assign: topNavigate,
    replace: topNavigate,
    reload: function () { location.reload(); },
    toString: function () { return location.href; }
  };
  ["href", "pathname", "search", "hash", "origin", "host", "hostname", "port", "protocol"]
    .forEach(function (name) {
      var def = { get: function () { return name === "origin" ? T.origin : location[name]; } };
      if (name === "href") def.set = topNavigate;
      Object.defineProperty(topLocation, name, def);
    });
  W.__pitikaTopLocation = topLocation;

  // ---------- history + address bar ----------
  function report() {
    try {
      W.parent.postMessage({ type: "pitika-web", kind: "location",
        path: location.pathname + location.search + location.hash, title: D.title }, APP_ORIGIN);
    } catch (e) {}
  }
  ["pushState", "replaceState"].forEach(function (name) {
    var orig = history[name];
    history[name] = function (state, title, url) {
      var result = url == null ? orig.call(history, state, title) : orig.call(history, state, title, devicePathOf(url));
      report();
      return result;
    };
  });
  W.addEventListener("popstate", report);
  W.addEventListener("hashchange", report);
  W.addEventListener("load", report);
  if (D.readyState !== "loading") report(); else D.addEventListener("DOMContentLoaded", report);
  W.addEventListener("message", function (event) {
    if (event.source !== W.parent || event.origin !== APP_ORIGIN) return;
    var data = event.data;
    if (!data || data.type !== "pitika-web") return;
    if (data.kind === "back") history.back();
    else if (data.kind === "forward") history.forward();
    else if (data.kind === "reload") location.reload();
  });

  // ---------- elements ----------
  var URL_ATTRS = { src: 1, href: 1, action: 1, formaction: 1, poster: 1, data: 1 };
  var origSetAttr = Element.prototype.setAttribute;
  // Dojo's back-button helper (Trellix DAM and other old Dojo UIs): the page frames
  // iframe_history.html and that page reads window.parent.dojo. Two sandboxed documents
  // have different opaque origins, so the read is blocked and Dojo alerts twice on every
  // load. Give it a tiny srcdoc stand-in instead: its script tries the same
  // notification, the blocked access is caught, and nothing alerts.
  var HISTORY_SRCDOC = "<script>try{var p=window.parent;" +
    "if(p&&p!==window&&p.dojo&&p.dojo.back&&p.dojo.back._iframeLoaded){" +
    "document.title=p.document.title;p.dojo.back._iframeLoaded(null,window.location);}}" +
    "catch(e){}<\/script>";
  function isHistoryFrame(el, value) {
    return !!el && el.tagName === "IFRAME" &&
      /iframe_history\.html(?:[?#]|$)/i.test(String(value));
  }
  function useHistorySrcdoc(el) {
    origSetAttr.call(el, "srcdoc", HISTORY_SRCDOC);
    el.removeAttribute("src");
  }
  // Dojo writes that iframe with document.write, which the parser loads before any
  // observer can swap it, so rewrite the markup on its way in.
  ["write", "writeln"].forEach(function (name) {
    var orig = D[name];
    if (!orig) return;
    D[name] = function () {
      var args = Array.prototype.map.call(arguments, function (part) {
        return String(part).replace(
          /<iframe\b[^>]*iframe_history\.html[^>]*>/gi,
          function (tag) {
            return tag.replace(
              /\ssrc\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/i,
              ' srcdoc="' + HISTORY_SRCDOC.replace(/"/g, "&quot;") + '"',
            );
          },
        );
      });
      return orig.apply(D, args);
    };
  });
  Element.prototype.setAttribute = function (name, value) {
    var n = String(name).toLowerCase();
    if (n === "src" && isHistoryFrame(this, value)) { useHistorySrcdoc(this); return; }
    if (URL_ATTRS[n] && this.namespaceURI === "http://www.w3.org/1999/xhtml") {
      return origSetAttr.call(this, name, toProxy(String(value)));
    }
    return origSetAttr.call(this, name, value);
  };
  [["HTMLImageElement", "src"], ["HTMLScriptElement", "src"], ["HTMLLinkElement", "href"],
   ["HTMLAnchorElement", "href"], ["HTMLAreaElement", "href"], ["HTMLIFrameElement", "src"],
   ["HTMLFrameElement", "src"], ["HTMLFormElement", "action"], ["HTMLSourceElement", "src"],
   ["HTMLMediaElement", "src"], ["HTMLEmbedElement", "src"], ["HTMLObjectElement", "data"],
   ["HTMLInputElement", "src"], ["HTMLInputElement", "formAction"], ["HTMLButtonElement", "formAction"],
   ["HTMLTrackElement", "src"]].forEach(function (pair) {
    var proto = W[pair[0]] && W[pair[0]].prototype;
    if (!proto) return;
    var desc = Object.getOwnPropertyDescriptor(proto, pair[1]);
    if (!desc || !desc.set) return;
    Object.defineProperty(proto, pair[1], {
      configurable: true, enumerable: desc.enumerable, get: desc.get,
      set: function (value) {
        if (pair[0] === "HTMLIFrameElement" && isHistoryFrame(this, value)) {
          useHistorySrcdoc(this);
          return;
        }
        desc.set.call(this, toProxy(String(value)));
      }
    });
  });
  function fixElement(el) {
    if (!el || el.nodeType !== 1 || !el.getAttribute) return;
    if (isHistoryFrame(el, el.getAttribute("src") || "")) { useHistorySrcdoc(el); return; }
    for (var name in URL_ATTRS) {
      var v = el.getAttribute(name);
      if (v !== null) {
        var p = proxied(v);
        if (p !== null) origSetAttr.call(el, name, p);
      }
    }
  }
  if (W.MutationObserver) {
    new MutationObserver(function (records) {
      for (var i = 0; i < records.length; i++) {
        var added = records[i].addedNodes;
        for (var j = 0; j < added.length; j++) {
          var node = added[j];
          fixElement(node);
          if (node.querySelectorAll) {
            var inner = node.querySelectorAll("[src],[href],[action],[formaction],[poster],[data]");
            for (var k = 0; k < inner.length; k++) fixElement(inner[k]);
          }
        }
      }
    }).observe(D.documentElement || D, { childList: true, subtree: true });
  }
  D.addEventListener("click", function (event) {
    var el = event.target;
    while (el && el.nodeType === 1 && el.tagName !== "A" && el.tagName !== "AREA") el = el.parentNode;
    if (!el || el.nodeType !== 1) return;
    fixElement(el);
    var target = (el.getAttribute("target") || "").toLowerCase();
    if ((target === "_top" || target === "_parent") && W.parent === W.top) {
      // The sandbox does not let the page navigate PitikaConsole itself; load it in this tab.
      var href = el.getAttribute("href");
      if (href && !SKIP.test(href)) {
        var path = href.indexOf(P + "/") === 0 ? href : proxied(href);
        if (path === null) return;
        event.preventDefault();
        try { W.parent.postMessage({ type: "pitika-web", kind: "navigate", path: path }, APP_ORIGIN); } catch (e) {}
      }
    }
  }, true);
  D.addEventListener("submit", function (event) { fixElement(event.target); }, true);
})`;

/** JSON safe to place inside a <script> element and an ASCII-only (latin1) document. */
export function scriptJson(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/[\u007f-\uffff]/g, (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

/** The `<script>` element inserted at the top of proxied HTML pages. */
export function shimTag(config: ShimConfig): string {
  return `<script data-pitika="shim">${SHIM_SOURCE}(${scriptJson(config)});</script>`;
}

export { SHIM_SOURCE };
