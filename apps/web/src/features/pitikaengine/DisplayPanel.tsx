import { useEffect, useRef, useState } from "react";
import type { IDockviewPanelProps } from "dockview-react";
import { API_ROUTES } from "@pitikaconsole/shared";
import type { EngineStatus } from "@pitikaconsole/shared";
import { CanvasSurface, DisplayClient, attachInput } from "@pitikaconsole/display";
import { Button } from "../../components/ui";
import { apiClient } from "../../lib/api";
import { platform } from "../../platform";

export interface DisplayPanelParams {
  /** The built-in PitikaEngine test display (admins). The only kind in E0. */
  demo: true;
}

type Phase = "starting" | "connecting" | "ready" | "closed";

const RESIZE_DEBOUNCE_MS = 400;

function viewportSize(element: HTMLElement | null): { width: number; height: number } {
  const rect = element?.getBoundingClientRect();
  const width = Math.round(rect?.width ?? 0);
  const height = Math.round(rect?.height ?? 0);
  return {
    width: Math.max(320, Math.min(4096, width || 1024)),
    height: Math.max(240, Math.min(4096, height || 768)),
  };
}

/**
 * A PitikaEngine display sub-tab drawn by @pitikaconsole/display. In E0 it only shows the built-in
 * test display (Settings → PitikaEngine (beta) → Open test display), which proves the pipeline
 * browser → server → pitika-engine → server → browser without any remote computer.
 */
export function DisplayPanel({ api }: IDockviewPanelProps<DisplayPanelParams>) {
  const viewportRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const clientRef = useRef<DisplayClient | null>(null);
  const [phase, setPhase] = useState<Phase>("starting");
  const [message, setMessage] = useState<string | null>(null);
  const [remoteClipboard, setRemoteClipboard] = useState<string | null>(null);
  const [clipText, setClipText] = useState("");
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const canvas = canvasRef.current;
    const viewport = viewportRef.current;
    if (canvas === null || viewport === null) return;
    // StrictMode runs this effect twice in development: everything below is undone by the
    // cleanup, and a session whose tunnel never opens simply expires on the server.
    let cancelled = false;
    let detach: (() => void) | null = null;
    let resizeTimer: ReturnType<typeof setTimeout> | undefined;
    const surface = new CanvasSurface(canvas);
    setPhase("starting");
    setMessage(null);
    const size = viewportSize(viewport);
    void apiClient
      .createEngineDemo(size)
      .then((created) => {
        if (cancelled) return;
        const url = new URL(apiClient.wsUrl(API_ROUTES.engineTunnel, platform.getPageOrigin()));
        url.searchParams.set("token", created.token);
        url.searchParams.set("width", String(size.width));
        url.searchParams.set("height", String(size.height));
        url.searchParams.set("dpi", String(Math.round(96 * (window.devicePixelRatio || 1))));
        const client = new DisplayClient({
          url: url.toString(),
          surface,
          onStatus: (status: EngineStatus) => {
            if (status.state === "connecting") setPhase("connecting");
            if (status.state === "ready") setPhase("ready");
            if (status.state === "closed") {
              setPhase("closed");
              setMessage(status.message ?? "Disconnected.");
            }
          },
          onClipboard: (text) => {
            setRemoteClipboard(text);
          },
          onClose: () => {
            setPhase("closed");
          },
        });
        clientRef.current = client;
        client.connect();
        detach = attachInput(canvas, client, {
          remoteSize: () => ({ width: surface.width, height: surface.height }),
        });
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        setPhase("closed");
        setMessage(error instanceof Error ? error.message : "Could not start the test display.");
      });
    const observer = new ResizeObserver(() => {
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => {
        const next = viewportSize(viewport);
        clientRef.current?.resize(next.width, next.height);
      }, RESIZE_DEBOUNCE_MS);
    });
    observer.observe(viewport);
    return () => {
      cancelled = true;
      clearTimeout(resizeTimer);
      observer.disconnect();
      detach?.();
      clientRef.current?.close();
      clientRef.current = null;
    };
  }, [attempt]);

  const statusText =
    phase === "starting"
      ? "Starting"
      : phase === "connecting"
        ? "Connecting"
        : phase === "ready"
          ? "Connected"
          : "Disconnected";

  return (
    <div className="flex h-full flex-col" data-testid="engine-display">
      <div className="flex flex-wrap items-center gap-2 border-b border-slate-200 px-3 py-1.5 text-xs dark:border-slate-800">
        <span className="font-semibold">PitikaEngine test display</span>
        <span
          role="status"
          className={
            phase === "ready" ? "text-emerald-600 dark:text-emerald-400" : "text-slate-500"
          }
        >
          {statusText}
        </span>
        <span className="text-slate-500">
          Move or click: dots · key: colour square · right-click or Esc: redraw
        </span>
        <span className="ml-auto flex items-center gap-1">
          <input
            aria-label="Clipboard text to send"
            className="w-40 rounded border border-slate-300 bg-transparent px-1.5 py-0.5 dark:border-slate-700"
            value={clipText}
            onChange={(event) => {
              setClipText(event.target.value);
            }}
            placeholder="Clipboard text"
          />
          <Button
            disabled={phase !== "ready" || clipText === ""}
            onClick={() => {
              clientRef.current?.clipboard(clipText);
            }}
          >
            Send clipboard
          </Button>
          {phase === "closed" ? (
            <Button
              onClick={() => {
                setAttempt((n) => n + 1);
              }}
            >
              Reconnect
            </Button>
          ) : null}
          <Button
            onClick={() => {
              api.close();
            }}
          >
            Close
          </Button>
        </span>
      </div>
      {remoteClipboard !== null ? (
        <p
          className="border-b border-slate-200 px-3 py-1 text-xs dark:border-slate-800"
          data-testid="engine-clipboard"
        >
          Remote clipboard: {remoteClipboard}
        </p>
      ) : null}
      {message !== null ? (
        <p role="alert" className="px-3 py-1 text-xs text-amber-700 dark:text-amber-400">
          {message}
        </p>
      ) : null}
      <div ref={viewportRef} className="relative min-h-0 flex-1 bg-black">
        <canvas
          ref={canvasRef}
          tabIndex={0}
          aria-label="PitikaEngine test display"
          className="h-full w-full touch-none object-contain outline-none"
        />
      </div>
    </div>
  );
}
