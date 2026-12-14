import { useCallback, useEffect, useRef, useState } from "react";
import type { KeyboardEvent } from "react";
import type { IDockviewPanelProps } from "dockview-react";
import type { WebSessionInfo } from "@pitikaconsole/shared";
import { Button } from "../../components/ui";
import { apiClient } from "../../lib/api";
import { platform } from "../../platform";
import { useTerminalsStore } from "../../stores/terminals";
import type { TunnelPhase } from "../ssh/tunnel";
import { SessionFloatingBar, SessionViewButtons } from "../session-view/SessionView";
import { useSessionView } from "../session-view/useSessionView";
import {
  EMPTY_HISTORY,
  WEB_FRAME_SANDBOX,
  addressToPath,
  devicePath,
  isWebFrameMessage,
  proxiedPath,
  recordVisit,
  step,
} from "./web";
import type { NavHistory } from "./web";

export interface WebPanelParams {
  connectionId: string;
  /** e.g. "router (https://192.168.1.1/)". */
  label?: string;
}

type Phase = "requesting" | "ready" | "closed";

/**
 * A device web UI in a sub-tab. The page is loaded through PitikaConsole's reverse proxy under a
 * per-tab capability path, inside a sandboxed frame with an opaque origin: the device page can
 * never read PitikaConsole's own cookies, storage or API. The address bar, back / forward and
 * reload act on that frame only.
 */
export function WebPanel({ params, api }: IDockviewPanelProps<WebPanelParams>) {
  const { connectionId } = params;
  const label = params.label ?? "Web";
  const upsertTerminal = useTerminalsStore((s) => s.upsert);
  const removeTerminal = useTerminalsStore((s) => s.remove);

  const rootRef = useRef<HTMLDivElement>(null);
  const frameRef = useRef<HTMLIFrameElement>(null);
  const generation = useRef(0);
  const disposed = useRef(false);
  const sessionRef = useRef<string | null>(null);
  const infoRef = useRef<WebSessionInfo | null>(null);
  const historyRef = useRef<NavHistory>(EMPTY_HISTORY);
  const expectedRef = useRef<string | null>(null);
  const lastSelfNavigateRef = useRef<{ path: string; at: number } | null>(null);

  const [phase, setPhase] = useState<Phase>("requesting");
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<WebSessionInfo | null>(null);
  const [src, setSrc] = useState<string | null>(null);
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [history, setHistory] = useState<NavHistory>(EMPTY_HISTORY);
  const [address, setAddress] = useState("");
  const [editing, setEditing] = useState(false);
  const [addressError, setAddressError] = useState<string | null>(null);
  const [pageTitle, setPageTitle] = useState<string | null>(null);
  const view = useSessionView(api, rootRef);
  const base = platform.getServerBaseUrl().replace(/\/$/, "");

  const updateHistory = useCallback((next: NavHistory) => {
    historyRef.current = next;
    setHistory(next);
  }, []);

  const closeServerSession = useCallback(() => {
    const id = sessionRef.current;
    sessionRef.current = null;
    if (id !== null) void apiClient.closeSession(id).catch(() => undefined);
  }, []);

  const start = useCallback(async () => {
    const myGeneration = ++generation.current;
    const stale = () => disposed.current || myGeneration !== generation.current;
    closeServerSession();
    setPhase("requesting");
    setError(null);
    let created;
    try {
      created = await apiClient.createSession(connectionId);
    } catch (err) {
      if (stale()) return;
      setPhase("closed");
      setError(err instanceof Error ? err.message : "Could not open the web tab");
      return;
    }
    if (stale()) {
      // The tab closed (or StrictMode's throw-away mount ended) while the request was in flight.
      void apiClient.closeSession(created.session.id).catch(() => undefined);
      return;
    }
    const web = created.web;
    if (web === undefined) {
      void apiClient.closeSession(created.session.id).catch(() => undefined);
      setPhase("closed");
      setError("The server did not return a web session.");
      return;
    }
    sessionRef.current = created.session.id;
    infoRef.current = web;
    expectedRef.current = null;
    updateHistory(EMPTY_HISTORY);
    setSessionId(created.session.id);
    setInfo(web);
    setAddress(`${web.targetOrigin}${web.startPath}`);
    setSrc(`${base}${proxiedPath(web.proxyBase, web.startPath)}`);
    setPhase("ready");
  }, [base, closeServerSession, connectionId, updateHistory]);

  // Panel lifetime = web session lifetime. StrictMode mounts twice in development: the request
  // is deferred by a tick so the throw-away first mount never opens a session.
  useEffect(() => {
    disposed.current = false;
    const kickoff = setTimeout(() => {
      void start();
    }, 0);
    return () => {
      disposed.current = true;
      generation.current += 1;
      clearTimeout(kickoff);
      closeServerSession();
    };
  }, [start, closeServerSession]);

  /** Load a device path in the frame without adding a browser history entry. */
  const go = useCallback(
    (path: string, expected: string | null = null) => {
      const web = infoRef.current;
      const frame = frameRef.current?.contentWindow;
      if (!web || !frame) return;
      expectedRef.current = expected;
      const url = `${base}${proxiedPath(web.proxyBase, path)}`;
      try {
        frame.location.replace(url);
      } catch {
        setSrc(url);
      }
    },
    [base],
  );

  // Messages from the proxied page: its address, or a navigation it could not make itself.
  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      const frame = frameRef.current;
      const web = infoRef.current;
      if (!frame || !web || event.source !== frame.contentWindow) return;
      if (!isWebFrameMessage(event.data)) return;
      const message = event.data;
      if (message.kind === "location") {
        const path = devicePath(web.proxyBase, message.path);
        updateHistory(recordVisit(historyRef.current, path, expectedRef.current));
        expectedRef.current = null;
        setAddress(`${web.targetOrigin}${path}`);
        setPageTitle(message.title !== undefined && message.title !== "" ? message.title : null);
        setAddressError(null);
      } else {
        const path = devicePath(web.proxyBase, message.path);
        const current = historyRef.current.entries[historyRef.current.index];
        if (path === current) {
          // A frame-busting page navigating the top window to itself: reload it once,
          // because some logon pages only render after that navigation, but ignore
          // repeats for a while so it cannot loop.
          const now = Date.now();
          const last = lastSelfNavigateRef.current;
          if (last !== null && last.path === path && now - last.at < 10_000) return;
          lastSelfNavigateRef.current = { path, at: now };
          go(path, path);
        } else {
          go(path);
        }
      }
    };
    window.addEventListener("message", onMessage);
    return () => {
      window.removeEventListener("message", onMessage);
    };
  }, [go, updateHistory]);

  const move = (delta: -1 | 1) => {
    const next = step(historyRef.current, delta);
    if (!next) return;
    updateHistory(next);
    const path = next.entries[next.index];
    if (path !== undefined) go(path, path);
  };
  const reload = () => {
    const path = historyRef.current.entries[historyRef.current.index] ?? info?.startPath ?? "/";
    go(path, path);
  };
  const home = () => {
    if (info) go(info.startPath);
  };
  const submitAddress = () => {
    if (!info) return;
    const result = addressToPath(address, info.targetOrigin);
    if ("error" in result) {
      setAddressError(result.error);
      return;
    }
    setAddressError(null);
    setEditing(false);
    go(result.path);
  };
  const onAddressKey = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Enter") {
      event.preventDefault();
      submitAddress();
    } else if (event.key === "Escape") {
      setEditing(false);
      setAddressError(null);
      const current = historyRef.current.entries[historyRef.current.index];
      if (info) setAddress(`${info.targetOrigin}${current ?? info.startPath}`);
    }
  };
  const openOutside = () => {
    if (!info) return;
    const current = historyRef.current.entries[historyRef.current.index] ?? info.startPath;
    window.open(`${base}${proxiedPath(info.proxyBase, current)}`, "_blank", "noopener,noreferrer");
  };

  // Status bar session count and Sessions panel.
  useEffect(() => {
    const mapped: TunnelPhase = phase === "requesting" ? "requesting" : phase;
    upsertTerminal({ panelId: api.id, kind: "web", title: label, phase: mapped, sessionId });
  }, [api.id, label, phase, sessionId, upsertTerminal]);
  useEffect(
    () => () => {
      removeTerminal(api.id);
    },
    [api.id, removeTerminal],
  );

  const button = "!px-2 !py-1 text-xs";
  const canBack = history.index > 0;
  const canForward = history.index >= 0 && history.index < history.entries.length - 1;

  return (
    <div
      ref={rootRef}
      className="flex h-full flex-col bg-white text-slate-900 dark:bg-slate-950 dark:text-slate-100"
    >
      {view.mode === "normal" ? (
        <div className="flex flex-wrap items-center gap-1 border-b border-slate-200 px-2 py-1 dark:border-slate-800">
          <Button
            className={button}
            onClick={() => {
              move(-1);
            }}
            disabled={!canBack}
            title="Back"
          >
            ←
          </Button>
          <Button
            className={button}
            onClick={() => {
              move(1);
            }}
            disabled={!canForward}
            title="Forward"
          >
            →
          </Button>
          <Button className={button} onClick={reload} disabled={phase !== "ready"} title="Reload">
            Reload
          </Button>
          <Button className={button} onClick={home} disabled={phase !== "ready"} title="Start page">
            Home
          </Button>
          <input
            aria-label="Address"
            value={address}
            disabled={phase !== "ready"}
            spellCheck={false}
            onFocus={() => {
              setEditing(true);
            }}
            onBlur={() => {
              setEditing(false);
            }}
            onChange={(e) => {
              setAddress(e.target.value);
            }}
            onKeyDown={onAddressKey}
            title={pageTitle ?? undefined}
            className={`min-w-0 flex-1 rounded border px-2 py-1 font-mono text-xs dark:bg-slate-900 ${
              addressError ? "border-rose-500" : "border-slate-300 dark:border-slate-700"
            } ${editing ? "" : "text-slate-600 dark:text-slate-300"}`}
          />
          <Button
            className={button}
            onClick={openOutside}
            disabled={phase !== "ready"}
            title="Open this page in a new browser tab (still through PitikaConsole, while this tab is open)"
          >
            New tab
          </Button>
          <SessionViewButtons view={view} className={button} />
          {phase === "closed" ? (
            <Button
              className={button}
              variant="primary"
              onClick={() => {
                void start();
              }}
            >
              Reopen
            </Button>
          ) : null}
        </div>
      ) : null}
      {addressError ? (
        <p role="alert" className="px-3 py-1 text-xs text-rose-600 dark:text-rose-400">
          {addressError}
        </p>
      ) : null}
      <div className="relative min-h-0 flex-1">
        <SessionFloatingBar view={view} label={label}>
          <Button className="!px-2 !py-0.5 text-xs" onClick={reload}>
            Reload
          </Button>
        </SessionFloatingBar>
        {src !== null && phase === "ready" ? (
          <iframe
            ref={frameRef}
            key={sessionId ?? "frame"}
            title={`${label} web page`}
            src={src}
            sandbox={WEB_FRAME_SANDBOX}
            referrerPolicy="no-referrer"
            allow="fullscreen; clipboard-write"
            // Canvas follows the app theme: pages that support dark mode (they render
            // with a transparent canvas when the schemes match) stay readable, and
            // light-only pages still paint their own opaque white background.
            className="h-full w-full border-0 bg-[Canvas]"
            data-testid="web-frame"
          />
        ) : (
          <div className="flex h-full items-center justify-center p-6 text-sm text-slate-500">
            {phase === "requesting" ? (
              <span>Opening {label}…</span>
            ) : (
              <div className="max-w-md text-center">
                <p role="alert" className="text-rose-600 dark:text-rose-400">
                  {error ?? "The web tab was closed."}
                </p>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
