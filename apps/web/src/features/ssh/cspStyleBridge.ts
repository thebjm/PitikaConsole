/**
 * xterm.js writes its renderer and scrollbar CSS into `<style>` elements it creates at runtime.
 * PitikaConsole's CSP is `style-src 'self'`, so the browser refuses to apply those elements.
 * Rather than weaken the policy with 'unsafe-inline', this bridge copies the text of every
 * `<style>` element under the terminal host into a constructable stylesheet adopted by the
 * document. Constructable stylesheets are created from script (which CSP already trusts), not
 * parsed from markup, so they are not subject to the inline-style check.
 *
 * The blocked elements still produce one CSP console report each when xterm creates them;
 * that is expected and harmless.
 */
export interface StyleBridge {
  /** Re-copy the current styles now (also runs automatically on every DOM change). */
  sync: () => void;
  dispose: () => void;
}

export function supportsAdoptedStyleSheets(doc: Document = document): boolean {
  return (
    typeof CSSStyleSheet !== "undefined" &&
    "replaceSync" in CSSStyleSheet.prototype &&
    Array.isArray((doc as Document & { adoptedStyleSheets?: unknown }).adoptedStyleSheets)
  );
}

export function bridgeInlineStyles(host: HTMLElement, doc: Document = document): StyleBridge {
  if (!supportsAdoptedStyleSheets(doc)) {
    return { sync: () => undefined, dispose: () => undefined };
  }
  const sheet = new CSSStyleSheet();
  doc.adoptedStyleSheets = [...doc.adoptedStyleSheets, sheet];
  let last = "";
  let scheduled = false;

  const sync = (): void => {
    scheduled = false;
    const text = Array.from(host.querySelectorAll("style"))
      .map((el) => el.textContent)
      .join("\n");
    if (text === last) return;
    last = text;
    try {
      sheet.replaceSync(text);
    } catch {
      // A rule the browser cannot parse: keep the previous rules.
    }
  };

  const observer = new MutationObserver(() => {
    if (scheduled) return;
    scheduled = true;
    queueMicrotask(sync);
  });
  observer.observe(host, { childList: true, subtree: true, characterData: true });
  sync();

  return {
    sync,
    dispose: () => {
      observer.disconnect();
      doc.adoptedStyleSheets = doc.adoptedStyleSheets.filter((s) => s !== sheet);
    },
  };
}
