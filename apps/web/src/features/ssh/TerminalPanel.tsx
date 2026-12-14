import { useCallback, useEffect, useRef, useState } from "react";
import type { IDockviewPanelProps } from "dockview-react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { SearchAddon } from "@xterm/addon-search";
import { WebLinksAddon } from "@xterm/addon-web-links";
import "@xterm/xterm/css/xterm.css";
import { Button, Dialog } from "../../components/ui";
import { platform } from "../../platform";
import { terminalTheme } from "../../lib/terminalThemes";
import { usePreferencesStore } from "../../stores/preferences";
import { useThemeStore } from "../../stores/theme";
import { useTerminalsStore } from "../../stores/terminals";
import { useWorkspaceStore } from "../../stores/workspace";
import { SessionFloatingBar, SessionViewButtons } from "../session-view/SessionView";
import { isViewShortcut, useSessionView } from "../session-view/useSessionView";
import { RecBadge } from "../recordings/RecBadge";
import { bridgeInlineStyles } from "./cspStyleBridge";
import { EngineTerminalTunnel } from "../pitikaengine/terminalTunnel";
import { terminalKind } from "./terminalKind";
import { SshTunnel, initialTunnelState, isUnexpectedDrop } from "./tunnel";
import type { TunnelState } from "./tunnel";

export interface TerminalPanelParams {
  connectionId: string;
  /** Shown in the toolbar and the Files tab title, e.g. "pve-01 (192.168.1.10:22)". */
  label?: string;
  /**
   * "pitika": a terminal carried by PitikaEngine (Telnet connections whose Engine is set to
   * PitikaEngine). Unset: an SSH session.
   */
  engine?: "pitika";
  /** The connection's protocol for PitikaEngine terminals, e.g. "telnet". */
  protocol?: string;
}

const MAX_AUTO_RECONNECTS = 5;

const PHASE_LABEL: Record<TunnelState["phase"], string> = {
  idle: "Starting",
  requesting: "Starting session",
  connecting: "Connecting",
  authenticating: "Signing in",
  hostkey: "Waiting for host key decision",
  ready: "Connected",
  closed: "Disconnected",
};

/** xterm.js sub-tab bridged to the server's SSH tunnel. */
export function TerminalPanel({ params, api }: IDockviewPanelProps<TerminalPanelParams>) {
  const { connectionId } = params;
  const pitika = params.engine === "pitika";
  const kind = terminalKind(params);
  const label = params.label ?? kind;
  const theme = useThemeStore((s) => s.theme);
  const terminalPrefs = usePreferencesStore((s) => s.prefs.terminal);
  const openPanel = useWorkspaceStore((s) => s.openPanel);
  const upsertTerminal = useTerminalsStore((s) => s.upsert);
  const removeTerminal = useTerminalsStore((s) => s.remove);

  const rootRef = useRef<HTMLDivElement>(null);
  const hostRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const searchRef = useRef<SearchAddon | null>(null);
  const tunnelRef = useRef<SshTunnel | EngineTerminalTunnel | null>(null);
  // Read by the key handler (set up once), so it follows the current session.
  const clipboardAllowed = useRef(true);
  const reconnectTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const attempts = useRef(0);
  const wasReady = useRef(false);

  const [state, setState] = useState<TunnelState>(initialTunnelState);
  const [notice, setNotice] = useState<string | null>(null);
  const [findOpen, setFindOpen] = useState(false);
  const [findText, setFindText] = useState("");
  const view = useSessionView(api, rootRef);
  const toggleViewRef = useRef(view.toggleFocus);
  useEffect(() => {
    toggleViewRef.current = view.toggleFocus;
  }, [view.toggleFocus]);
  // Keep typing in the terminal when entering or leaving Focus/Full screen.
  useEffect(() => {
    const frame = requestAnimationFrame(() => {
      termRef.current?.focus();
    });
    return () => {
      cancelAnimationFrame(frame);
    };
  }, [view.mode]);

  const startRef = useRef<() => void>(() => undefined);

  const start = useCallback(() => {
    const term = termRef.current;
    if (!term) return;
    clearTimeout(reconnectTimer.current);
    tunnelRef.current?.close();
    wasReady.current = false;
    const Tunnel = pitika ? EngineTerminalTunnel : SshTunnel;
    const tunnel = new Tunnel({
      connectionId,
      title: kind,
      onData: (bytes) => {
        term.write(bytes);
      },
      onState: (next) => {
        setState(next);
        clipboardAllowed.current = next.clipboard !== false;
        if (next.phase === "ready") {
          wasReady.current = true;
          attempts.current = 0;
          setNotice(null);
          term.focus();
        }
        if (next.phase === "closed") {
          const why = next.exit
            ? `session ended${next.exit.code !== null ? ` (exit ${String(next.exit.code)})` : ""}`
            : (next.error?.message ?? "disconnected");
          term.write(`\r\n\x1b[2m[${why}]\x1b[0m\r\n`);
          if (
            isUnexpectedDrop(next) &&
            wasReady.current &&
            attempts.current < MAX_AUTO_RECONNECTS
          ) {
            attempts.current += 1;
            const delay = 1000 * 2 ** (attempts.current - 1);
            setNotice(
              `Connection lost. Reconnecting in ${String(delay / 1000)} s (attempt ${String(attempts.current)} of ${String(MAX_AUTO_RECONNECTS)}).`,
            );
            reconnectTimer.current = setTimeout(() => {
              startRef.current();
            }, delay);
          }
        }
      },
    });
    tunnelRef.current = tunnel;
    void tunnel.connect(term.cols, term.rows);
  }, [connectionId, pitika, kind]);
  useEffect(() => {
    startRef.current = start;
  }, [start]);

  // Terminal lifetime = panel lifetime. React StrictMode mounts twice in development: the
  // connect is deferred by a tick so the throw-away first mount never opens a session.
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const term = new Terminal({
      cursorBlink: true,
      fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace',
      fontSize: usePreferencesStore.getState().prefs.terminal.fontSize,
      scrollback: 5000,
      allowProposedApi: false,
      theme: terminalTheme(
        usePreferencesStore.getState().prefs.terminal.theme,
        useThemeStore.getState().theme,
      ),
    });
    const styles = bridgeInlineStyles(host);
    const fit = new FitAddon();
    const search = new SearchAddon();
    term.loadAddon(fit);
    term.loadAddon(search);
    term.loadAddon(
      new WebLinksAddon((event, uri) => {
        event.preventDefault();
        window.open(uri, "_blank", "noopener,noreferrer");
      }),
    );
    term.open(host);
    termRef.current = term;
    fitRef.current = fit;
    searchRef.current = search;

    const safeFit = () => {
      try {
        if (host.clientWidth > 0 && host.clientHeight > 0) fit.fit();
      } catch {
        // Not laid out yet.
      }
    };
    safeFit();

    const input = term.onData((data) => {
      tunnelRef.current?.send(data);
    });
    const resize = term.onResize(({ cols, rows }) => {
      tunnelRef.current?.resize(cols, rows);
    });
    term.attachCustomKeyEventHandler((event) => {
      if (event.type === "keydown" && isViewShortcut(event)) {
        toggleViewRef.current();
        return false;
      }
      if (event.type !== "keydown" || !event.ctrlKey || !event.shiftKey) return true;
      if ((event.code === "KeyC" || event.code === "KeyV") && !clipboardAllowed.current) {
        setNotice("Clipboard sharing is turned off for this connection.");
        return false;
      }
      if (event.code === "KeyC") {
        const selection = term.getSelection();
        if (selection) void platform.clipboard.writeText(selection).catch(() => undefined);
        return false;
      }
      if (event.code === "KeyV") {
        void platform.clipboard
          .readText()
          .then((text) => {
            term.paste(text);
          })
          .catch(() => {
            setNotice("The browser did not allow clipboard access. Use Ctrl+V or right-click.");
          });
        return false;
      }
      if (event.code === "KeyF") {
        setFindOpen(true);
        return false;
      }
      return true;
    });

    // Clipboard sharing off (PitikaEngine connections can say so): block the browser's own copy
    // and paste too (Ctrl+C/V on a selection, right-click menu), not only the toolbar buttons.
    const blockClipboard = (event: Event) => {
      if (clipboardAllowed.current) return;
      event.preventDefault();
      event.stopImmediatePropagation();
    };
    host.addEventListener("copy", blockClipboard, true);
    host.addEventListener("cut", blockClipboard, true);
    host.addEventListener("paste", blockClipboard, true);

    let frame = 0;
    const observer = new ResizeObserver(() => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(safeFit);
    });
    observer.observe(host);

    const kickoff = setTimeout(() => {
      safeFit();
      startRef.current();
    }, 0);

    return () => {
      clearTimeout(kickoff);
      clearTimeout(reconnectTimer.current);
      cancelAnimationFrame(frame);
      observer.disconnect();
      host.removeEventListener("copy", blockClipboard, true);
      host.removeEventListener("cut", blockClipboard, true);
      host.removeEventListener("paste", blockClipboard, true);
      input.dispose();
      resize.dispose();
      tunnelRef.current?.close();
      tunnelRef.current = null;
      term.dispose();
      styles.dispose();
      termRef.current = null;
    };
  }, []);

  // Settings changes apply to open terminals right away (font size refits the grid).
  useEffect(() => {
    const term = termRef.current;
    if (!term) return;
    term.options.theme = terminalTheme(terminalPrefs.theme, theme);
    if (term.options.fontSize !== terminalPrefs.fontSize) {
      term.options.fontSize = terminalPrefs.fontSize;
      const host = hostRef.current;
      if (host && host.clientWidth > 0 && host.clientHeight > 0) fitRef.current?.fit();
    }
  }, [theme, terminalPrefs.theme, terminalPrefs.fontSize]);

  useEffect(() => {
    upsertTerminal({
      panelId: api.id,
      kind: "ssh",
      title: label,
      phase: state.phase,
      sessionId: state.sessionId,
    });
  }, [api.id, label, state.phase, state.sessionId, upsertTerminal]);
  useEffect(
    () => () => {
      removeTerminal(api.id);
    },
    [api.id, removeTerminal],
  );

  const reconnect = () => {
    attempts.current = 0;
    setNotice(null);
    termRef.current?.write("\r\n\x1b[2m[reconnecting]\x1b[0m\r\n");
    start();
  };

  const copy = () => {
    const selection = termRef.current?.getSelection();
    if (!selection) {
      setNotice("Select text in the terminal first.");
      return;
    }
    platform.clipboard.writeText(selection).then(
      () => {
        setNotice("Copied.");
      },
      () => {
        setNotice("The browser did not allow clipboard access.");
      },
    );
  };

  const paste = () => {
    platform.clipboard.readText().then(
      (text) => {
        termRef.current?.paste(text);
        termRef.current?.focus();
      },
      () => {
        setNotice("The browser did not allow clipboard access. Use Ctrl+V in the terminal.");
      },
    );
  };

  const openFiles = () => {
    if (!state.sessionId) return;
    openPanel({
      id: `sftp:${state.sessionId}`,
      component: "sftp",
      title: `Files: ${label}`,
      params: { sessionId: state.sessionId, label },
    });
  };

  const find = (backwards = false) => {
    if (findText === "") return;
    if (backwards) searchRef.current?.findPrevious(findText);
    else searchRef.current?.findNext(findText);
  };

  const ready = state.phase === "ready";
  const clipboardOn = state.clipboard !== false;
  const closed = state.phase === "closed";
  const mismatch = state.error?.code === "hostkey_mismatch" ? state.error : null;

  return (
    <div
      ref={rootRef}
      className="relative flex h-full flex-col bg-white dark:bg-slate-950"
      data-testid="terminal-panel"
      data-view-mode={view.mode}
    >
      <div
        hidden={view.mode !== "normal"}
        className="flex flex-wrap items-center gap-2 border-b border-slate-200 px-2 py-1 text-xs dark:border-slate-800"
      >
        <span
          data-testid="terminal-status"
          className={`font-medium ${ready ? "text-emerald-600 dark:text-emerald-400" : closed ? "text-rose-600 dark:text-rose-400" : "text-amber-600 dark:text-amber-400"}`}
        >
          {PHASE_LABEL[state.phase]}
        </span>
        {state.recording && !closed ? <RecBadge /> : null}
        <span className="truncate text-slate-500">{label}</span>
        <div className="ml-auto flex flex-wrap gap-1">
          {closed ? (
            <Button className="!px-2 !py-0.5 text-xs" onClick={reconnect}>
              Reconnect
            </Button>
          ) : null}
          {pitika ? null : (
            <Button className="!px-2 !py-0.5 text-xs" disabled={!ready} onClick={openFiles}>
              Files
            </Button>
          )}
          <Button
            className="!px-2 !py-0.5 text-xs"
            disabled={!clipboardOn}
            onClick={copy}
            title="Copy selection (Ctrl+Shift+C)"
          >
            Copy
          </Button>
          <Button
            className="!px-2 !py-0.5 text-xs"
            disabled={!ready || !clipboardOn}
            onClick={paste}
            title="Paste (Ctrl+Shift+V)"
          >
            Paste
          </Button>
          <Button
            className="!px-2 !py-0.5 text-xs"
            onClick={() => {
              setFindOpen((v) => !v);
            }}
            title="Find (Ctrl+Shift+F)"
          >
            Find
          </Button>
          <SessionViewButtons view={view} className="!px-2 !py-0.5 text-xs" />
          {!closed ? (
            <Button
              variant="ghost"
              className="!px-2 !py-0.5 text-xs"
              onClick={() => {
                clearTimeout(reconnectTimer.current);
                tunnelRef.current?.close();
                tunnelRef.current = null;
                setState((s) => ({ ...s, phase: "closed" }));
                termRef.current?.write("\r\n\x1b[2m[disconnected]\x1b[0m\r\n");
              }}
            >
              Disconnect
            </Button>
          ) : null}
        </div>
      </div>
      {findOpen ? (
        <div className="flex items-center gap-2 border-b border-slate-200 px-2 py-1 dark:border-slate-800">
          <input
            aria-label="Find in terminal"
            autoFocus
            value={findText}
            onChange={(e) => {
              setFindText(e.target.value);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") find(e.shiftKey);
              if (e.key === "Escape") {
                setFindOpen(false);
                searchRef.current?.clearDecorations();
                termRef.current?.focus();
              }
            }}
            className="w-48 rounded border border-slate-300 bg-white px-2 py-0.5 text-xs text-slate-900 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
          />
          <Button
            className="!px-2 !py-0.5 text-xs"
            onClick={() => {
              find(true);
            }}
          >
            Previous
          </Button>
          <Button
            className="!px-2 !py-0.5 text-xs"
            onClick={() => {
              find();
            }}
          >
            Next
          </Button>
        </div>
      ) : null}
      {mismatch ? (
        <div
          role="alert"
          className="border-b border-rose-300 bg-rose-50 px-3 py-2 text-xs text-rose-800 dark:border-rose-900 dark:bg-rose-950 dark:text-rose-200"
        >
          <p className="font-semibold">Host key changed. The connection was refused.</p>
          <p className="mt-1">{mismatch.message}</p>
          <p className="mt-1 font-mono break-all">Trusted: {mismatch.expected ?? "?"}</p>
          <p className="font-mono break-all">Offered: {mismatch.received ?? "?"}</p>
          <p className="mt-1">
            If the device was reinstalled or its keys were rotated, an admin can forget the old key
            under Sessions &amp; host keys in the user menu, then reconnect and check the new
            fingerprint.
          </p>
        </div>
      ) : state.error && closed && state.error.code !== "connection_lost" ? (
        <div
          role="alert"
          className="border-b border-rose-300 bg-rose-50 px-3 py-2 text-xs text-rose-800 dark:border-rose-900 dark:bg-rose-950 dark:text-rose-200"
        >
          {state.error.message}
        </div>
      ) : null}
      {notice ? (
        <div role="status" className="px-3 py-1 text-xs text-slate-600 dark:text-slate-400">
          {notice}
        </div>
      ) : null}
      <div
        ref={hostRef}
        className="min-h-0 flex-1 p-1"
        data-testid="terminal-host"
        data-session-keys
      />
      <SessionFloatingBar view={view} label={`${kind} · ${label}`}>
        <span className={ready ? "text-emerald-400" : closed ? "text-rose-400" : "text-amber-400"}>
          {PHASE_LABEL[state.phase]}
        </span>
        {state.recording && !closed ? <RecBadge /> : null}
        {closed ? (
          <Button className="!px-2 !py-0.5 text-xs" onClick={reconnect}>
            Reconnect
          </Button>
        ) : null}
        <Button className="!px-2 !py-0.5 text-xs" disabled={!ready || !clipboardOn} onClick={paste}>
          Paste
        </Button>
        <Button
          className="!px-2 !py-0.5 text-xs"
          onClick={() => {
            setFindOpen((v) => !v);
          }}
        >
          Find
        </Button>
      </SessionFloatingBar>
      <Dialog
        open={state.prompt !== null}
        title={state.prompt?.role === "jump" ? "Trust the jump host?" : "Trust this host?"}
        onClose={() => {
          if (tunnelRef.current?.current.prompt) tunnelRef.current.answerHostKey(false);
        }}
      >
        {state.prompt ? (
          <div className="space-y-3 text-sm">
            <p>
              This is the first connection to{" "}
              <strong>
                {state.prompt.host}:{state.prompt.port}
              </strong>
              {state.prompt.role === "jump" ? " (jump host)" : ""}. Check that the fingerprint
              matches the device before trusting it.
            </p>
            <p className="text-xs text-slate-500">{state.prompt.algorithm}</p>
            <p className="rounded bg-slate-100 p-2 font-mono text-xs break-all dark:bg-slate-800">
              {state.prompt.fingerprint}
            </p>
            <p className="text-xs text-slate-500">
              On the device: <code>ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub</code>
            </p>
            <div className="flex justify-end gap-2">
              <Button
                onClick={() => {
                  tunnelRef.current?.answerHostKey(false);
                }}
              >
                Reject
              </Button>
              <Button
                variant="primary"
                onClick={() => {
                  tunnelRef.current?.answerHostKey(true);
                }}
              >
                Trust and connect
              </Button>
            </div>
          </div>
        ) : null}
      </Dialog>
    </div>
  );
}
