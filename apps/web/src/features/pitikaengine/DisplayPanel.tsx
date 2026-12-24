import { useEffect, useRef, useState } from "react";
import type { IDockviewPanelProps } from "dockview-react";
import { API_ROUTES } from "@pitikaconsole/shared";
import type { EngineStatus } from "@pitikaconsole/shared";
import { CanvasSurface, DisplayClient, attachInput } from "@pitikaconsole/display";
import type { DisplayCursor, DisplayTransfer } from "@pitikaconsole/display";
import { Button } from "../../components/ui";
import { apiClient } from "../../lib/api";
import { createSessionWithSignIn } from "../../lib/signIn";
import { platform } from "../../platform";
import { KEY_ACTIONS } from "../remote/remote";
import { RecBadge } from "../recordings/RecBadge";
import { SessionFloatingBar, SessionViewButtons } from "../session-view/SessionView";
import { isViewShortcut, useSessionView } from "../session-view/useSessionView";
import { EngineAudio } from "./engineAudio";
import { useTerminalsStore } from "../../stores/terminals";
import type { SessionKind } from "../../stores/terminals";
import type { TunnelPhase } from "../ssh/tunnel";

/** The built-in PitikaEngine test display (admins, E0). */
export interface DemoDisplayParams {
  demo: true;
}

/** A saved connection opened through PitikaEngine as a display (VNC from E2). */
export interface ConnectionDisplayParams {
  demo?: false;
  connectionId: string;
  label: string;
  protocol: string;
  engine: "pitika";
  /** The connection is view-only (the server and engine drop input too; this is for the UI). */
  viewOnly?: boolean;
}

export type DisplayPanelParams = DemoDisplayParams | ConnectionDisplayParams;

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

/** The remote pointer image as a CSS cursor (falls back to the default arrow). */
function cssCursor(cursor: DisplayCursor): string {
  if (cursor.width === 0 || cursor.height === 0) return "default";
  try {
    const canvas = document.createElement("canvas");
    canvas.width = cursor.width;
    canvas.height = cursor.height;
    const context = canvas.getContext("2d");
    if (context === null) return "default";
    const image = context.createImageData(cursor.width, cursor.height);
    image.data.set(cursor.rgba);
    context.putImageData(image, 0, 0);
    return `url(${canvas.toDataURL("image/png")}) ${String(cursor.hotX)} ${String(cursor.hotY)}, default`;
  } catch {
    return "default";
  }
}

/** Where a session comes from: the test display or a saved connection (with sign-in prompts). */
async function createSession(
  params: DisplayPanelParams,
  size: { width: number; height: number },
): Promise<{ token: string; sessionId: string; recording: boolean }> {
  if (params.demo === true) {
    const created = await apiClient.createEngineDemo(size);
    return { token: created.token, sessionId: created.sessionId, recording: false };
  }
  const created = await createSessionWithSignIn(
    params.connectionId,
    `${params.protocol.toUpperCase()}: ${params.label}`,
  );
  return {
    token: created.token,
    sessionId: created.session.id,
    recording: created.session.recording === true,
  };
}

/** Save a received file through the browser's normal download. */
function saveFile(name: string, data: Blob): void {
  const url = URL.createObjectURL(data);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = name;
  anchor.rel = "noopener";
  anchor.click();
  setTimeout(() => {
    URL.revokeObjectURL(url);
  }, 30_000);
}

function kib(bytes: number): string {
  return `${String(Math.round(bytes / 1024))} KiB`;
}

/**
 * A PitikaEngine display sub-tab drawn by @pitikaconsole/display: the built-in test display
 * (Settings → PitikaEngine → Open test display) or a saved VNC or RDP connection whose
 * Engine is PitikaEngine. The picture is scaled to fit the tab; special keys, clipboard, Focus
 * and Full screen work like the Classic remote tab. Credentials never reach the browser.
 */
export function DisplayPanel({ api, params }: IDockviewPanelProps<DisplayPanelParams>) {
  const demo = params.demo === true;
  const viewOnly = !demo && params.viewOnly === true;
  const label = demo
    ? "PitikaEngine test display"
    : `${params.protocol.toUpperCase()} · ${params.label}`;
  const rootRef = useRef<HTMLDivElement>(null);
  const viewportRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const clientRef = useRef<DisplayClient | null>(null);
  const [phase, setPhase] = useState<Phase>("starting");
  const [sessionId, setSessionId] = useState<string | null>(null);
  const upsertTerminal = useTerminalsStore((s) => s.upsert);
  const removeTerminal = useTerminalsStore((s) => s.remove);
  const [message, setMessage] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [remoteClipboard, setRemoteClipboard] = useState<string | null>(null);
  const [clipText, setClipText] = useState("");
  const [attempt, setAttempt] = useState(0);
  const [cursor, setCursor] = useState("default");
  const [recording, setRecording] = useState(false);
  const [drive, setDrive] = useState(false);
  const [transfers, setTransfers] = useState<DisplayTransfer[]>([]);
  const [remoteImage, setRemoteImage] = useState<Uint8Array<ArrayBuffer> | null>(null);
  const [dragging, setDragging] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const view = useSessionView(api, rootRef);
  const toggleViewRef = useRef(view.toggleFocus);
  useEffect(() => {
    toggleViewRef.current = view.toggleFocus;
  }, [view.toggleFocus]);

  useEffect(() => {
    const canvas = canvasRef.current;
    const viewport = viewportRef.current;
    if (canvas === null || viewport === null) return;
    // StrictMode runs this effect twice in development: everything below is undone by the
    // cleanup, and a session created after the cleanup is closed straight away.
    let cancelled = false;
    let detach: (() => void) | null = null;
    let resizeTimer: ReturnType<typeof setTimeout> | undefined;
    const surface = new CanvasSurface(canvas);
    setPhase("starting");
    setMessage(null);
    setNotice(null);
    setCursor("default");
    setDrive(false);
    setRemoteImage(null);
    const audio = new EngineAudio();
    const wakeAudio = () => {
      audio.resume();
    };
    canvas.addEventListener("pointerdown", wakeAudio);
    canvas.addEventListener("keydown", wakeAudio);
    const size = viewportSize(viewport);
    const onShortcut = (event: KeyboardEvent) => {
      if (!isViewShortcut(event)) return;
      event.preventDefault();
      toggleViewRef.current();
    };
    canvas.addEventListener("keydown", onShortcut);
    void createSession(params, size)
      .then((created) => {
        if (cancelled) {
          if (!demo) void apiClient.closeSession(created.sessionId).catch(() => undefined);
          return;
        }
        setRecording(created.recording);
        setSessionId(created.sessionId);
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
            if (status.state === "ready") {
              setPhase("ready");
              setNotice(status.notice ?? null);
              setDrive(status.drive === true);
            }
            if (status.state === "closed") {
              setPhase("closed");
              setMessage(status.message ?? "Disconnected.");
            }
          },
          onClipboard: (text) => {
            setRemoteClipboard(text);
            setRemoteImage(null);
          },
          onClipboardImage: (png) => {
            setRemoteImage(png);
            setRemoteClipboard(null);
          },
          onAudio: ({ rate, channels, pcm }) => {
            audio.play(rate, channels, pcm);
          },
          onDownload: ({ name, data }) => {
            saveFile(name, data);
          },
          onTransfer: (transfer) => {
            setTransfers((list) => {
              const at = list.findIndex((t) => t.key === transfer.key);
              if (at === -1) return [...list, transfer];
              const next = [...list];
              next[at] = transfer;
              return next;
            });
          },
          onCursor: (next) => {
            setCursor(cssCursor(next));
          },
          onClose: () => {
            setPhase("closed");
          },
        });
        clientRef.current = client;
        client.connect();
        detach = attachInput(canvas, client, {
          remoteSize: () => ({ width: surface.width, height: surface.height }),
          enabled: () => !viewOnly,
          passThrough: (event) => isViewShortcut(event),
        });
        canvas.focus();
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        setPhase("closed");
        setMessage(error instanceof Error ? error.message : "Could not start the session.");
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
      canvas.removeEventListener("keydown", onShortcut);
      canvas.removeEventListener("pointerdown", wakeAudio);
      canvas.removeEventListener("keydown", wakeAudio);
      audio.close();
      detach?.();
      clientRef.current?.close();
      clientRef.current = null;
    };
    // params are fixed for the life of the tab; `attempt` reconnects.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [attempt]);

  // Status bar session count (PitikaEngine tabs count like Classic ones).
  useEffect(() => {
    if (demo) return;
    const kind: SessionKind =
      params.protocol === "vnc" ? "vnc" : params.protocol === "telnet" ? "telnet" : "rdp";
    const mapped: TunnelPhase = phase === "starting" ? "requesting" : phase;
    upsertTerminal({ panelId: api.id, kind, title: label, phase: mapped, sessionId });
  }, [api.id, demo, label, params, phase, sessionId, upsertTerminal]);
  useEffect(
    () => () => {
      removeTerminal(api.id);
    },
    [api.id, removeTerminal],
  );

  const ready = phase === "ready";
  const statusText =
    phase === "starting"
      ? "Starting"
      : phase === "connecting"
        ? "Connecting"
        : ready
          ? "Connected"
          : "Disconnected";
  const button = "!px-2 !py-0.5 text-xs";
  const immersive = view.mode !== "normal";

  const sendKeys = (keys: readonly number[]) => {
    clientRef.current?.combo(keys);
    canvasRef.current?.focus();
  };
  const keyButtons =
    demo || viewOnly
      ? null
      : KEY_ACTIONS.map((action) => (
          <Button
            key={action.label}
            className={button}
            disabled={!ready}
            title={action.title}
            onClick={() => {
              sendKeys(action.keys);
            }}
          >
            {action.label}
          </Button>
        ));
  /** Send a picture (PNG) to the remote clipboard; other image types are converted to PNG. */
  const sendImage = (blob: Blob) => {
    const toPng =
      blob.type === "image/png"
        ? Promise.resolve(blob)
        : createImageBitmap(blob).then(
            (bitmap) =>
              new Promise<Blob>((resolve, reject) => {
                const canvas = document.createElement("canvas");
                canvas.width = bitmap.width;
                canvas.height = bitmap.height;
                canvas.getContext("2d")?.drawImage(bitmap, 0, 0);
                canvas.toBlob((png) => {
                  if (png === null) reject(new Error("no png"));
                  else resolve(png);
                }, "image/png");
              }),
          );
    void toPng
      .then((png) => png.arrayBuffer())
      .then((bytes) => {
        if (clientRef.current?.clipboardImage(new Uint8Array(bytes)) !== true) {
          setMessage("That picture is too large for the clipboard (limit 8 MiB).");
        }
      })
      .catch(() => {
        setMessage("Could not read that picture.");
      });
  };
  const pasteFromBrowser = () => {
    const clipboard = navigator.clipboard as Clipboard | undefined;
    // Pictures first (RDP only), then text.
    if (
      params.demo !== true &&
      params.protocol === "rdp" &&
      typeof clipboard?.read === "function"
    ) {
      void clipboard
        .read()
        .then(async (items) => {
          for (const item of items) {
            const type = item.types.find((t) => t.startsWith("image/"));
            if (type !== undefined) {
              sendImage(await item.getType(type));
              return;
            }
          }
          const text = await clipboard.readText();
          if (text !== "") clientRef.current?.clipboard(text);
        })
        .catch(() => {
          pasteText();
        });
      return;
    }
    pasteText();
  };
  const uploadFiles = (files: FileList | null) => {
    if (files === null) return;
    for (const file of Array.from(files)) void clientRef.current?.upload(file);
    if (fileRef.current !== null) fileRef.current.value = "";
    canvasRef.current?.focus();
  };
  const pasteText = () => {
    const read = (navigator.clipboard as Clipboard | undefined)?.readText();
    if (read === undefined) {
      setMessage("This browser cannot read its clipboard here. Type the text in the box instead.");
      return;
    }
    void read
      .then((text) => {
        if (text !== "") clientRef.current?.clipboard(text);
      })
      .catch(() => {
        setMessage(
          "The browser did not allow reading its clipboard. Type the text in the box instead.",
        );
      });
  };

  return (
    <div
      ref={rootRef}
      className="relative flex h-full flex-col bg-white dark:bg-slate-950"
      data-testid="engine-display"
      data-view-mode={view.mode}
    >
      {immersive ? null : (
        <div className="flex flex-wrap items-center gap-2 border-b border-slate-200 px-3 py-1.5 text-xs dark:border-slate-800">
          <span
            role="status"
            className={ready ? "text-emerald-600 dark:text-emerald-400" : "text-slate-500"}
          >
            {statusText}
          </span>
          <span className="truncate font-semibold">{label}</span>
          {demo ? null : (
            <span className="rounded bg-sky-100 px-1.5 py-0.5 text-sky-800 dark:bg-sky-900 dark:text-sky-200">
              PitikaEngine
            </span>
          )}
          {recording && phase !== "closed" ? <RecBadge /> : null}
          {viewOnly ? (
            <span
              className="rounded bg-amber-100 px-1.5 py-0.5 text-amber-800 dark:bg-amber-900 dark:text-amber-200"
              data-testid="view-only-badge"
            >
              View only
            </span>
          ) : null}
          {notice !== null ? (
            <span
              className="rounded bg-amber-100 px-1.5 py-0.5 text-amber-800 dark:bg-amber-900 dark:text-amber-200"
              data-testid="engine-notice"
            >
              {notice}
            </span>
          ) : null}
          {demo ? (
            <span className="text-slate-500">
              Move or click: dots · key: colour square · right-click or Esc: redraw
            </span>
          ) : null}
          <span className="ml-auto flex flex-wrap items-center gap-1">
            {keyButtons}
            {demo ? null : <SessionViewButtons view={view} className={button} />}
            {viewOnly ? null : (
              <>
                <textarea
                  aria-label="Clipboard text to send"
                  rows={1}
                  className="w-40 resize-y rounded border border-slate-300 bg-transparent px-1.5 py-0.5 dark:border-slate-700"
                  value={clipText}
                  onChange={(event) => {
                    setClipText(event.target.value);
                  }}
                  placeholder="Clipboard text"
                />
                <Button
                  className={button}
                  disabled={!ready || clipText === ""}
                  onClick={() => {
                    clientRef.current?.clipboard(clipText);
                  }}
                >
                  Send clipboard
                </Button>
                {demo ? null : (
                  <Button
                    className={button}
                    disabled={!ready}
                    onClick={pasteFromBrowser}
                    title="Send this computer's clipboard to the remote one"
                  >
                    Paste
                  </Button>
                )}
                {drive ? (
                  <>
                    <Button
                      className={button}
                      disabled={!ready}
                      onClick={() => fileRef.current?.click()}
                      title="Upload into the PitikaConsole drive on the remote computer (or drop files on the screen). Files you put in its Download folder come back here."
                    >
                      Upload
                    </Button>
                    <input
                      ref={fileRef}
                      type="file"
                      multiple
                      hidden
                      data-testid="engine-upload-input"
                      onChange={(event) => {
                        uploadFiles(event.target.files);
                      }}
                    />
                  </>
                ) : null}
              </>
            )}
            {phase === "closed" ? (
              <Button
                className={button}
                onClick={() => {
                  setAttempt((n) => n + 1);
                }}
              >
                Reconnect
              </Button>
            ) : null}
            <Button
              className={button}
              onClick={() => {
                api.close();
              }}
            >
              Close
            </Button>
          </span>
        </div>
      )}
      <SessionFloatingBar view={view} label={label}>
        {keyButtons}
      </SessionFloatingBar>
      {remoteClipboard !== null && !immersive ? (
        <p
          className="flex items-center gap-2 border-b border-slate-200 px-3 py-1 text-xs dark:border-slate-800"
          data-testid="engine-clipboard"
        >
          <span className="truncate">Remote clipboard: {remoteClipboard}</span>
          <Button
            className={button}
            onClick={() => {
              void (navigator.clipboard as Clipboard | undefined)
                ?.writeText(remoteClipboard)
                .catch(() => undefined);
            }}
          >
            Copy
          </Button>
        </p>
      ) : null}
      {remoteImage !== null && !immersive ? (
        <p
          className="flex items-center gap-2 border-b border-slate-200 px-3 py-1 text-xs dark:border-slate-800"
          data-testid="engine-clipboard-image"
        >
          <span className="truncate">
            Remote clipboard: picture ({kib(remoteImage.byteLength)})
          </span>
          <Button
            className={button}
            onClick={() => {
              const png = new Blob([remoteImage], { type: "image/png" });
              const write =
                typeof ClipboardItem === "undefined"
                  ? undefined
                  : (navigator.clipboard as Clipboard | undefined)?.write([
                      new ClipboardItem({ "image/png": png }),
                    ]);
              if (write === undefined) {
                setMessage("This browser cannot copy pictures here. Use Save instead.");
                return;
              }
              void write.catch(() => {
                setMessage("The browser did not allow copying the picture. Use Save instead.");
              });
            }}
          >
            Copy picture
          </Button>
          <Button
            className={button}
            onClick={() => {
              saveFile("remote-clipboard.png", new Blob([remoteImage], { type: "image/png" }));
            }}
          >
            Save
          </Button>
        </p>
      ) : null}
      {transfers.length > 0 && !immersive ? (
        <div
          className="border-b border-slate-200 px-3 py-1 text-xs dark:border-slate-800"
          data-testid="engine-transfers"
        >
          <ul className="max-h-24 overflow-y-auto">
            {transfers.map((t) => (
              <li key={t.key} className="flex gap-2">
                <span>{t.direction === "upload" ? "Upload" : "Download"}</span>
                <span className="truncate font-medium">{t.name}</span>
                <span className="text-slate-500">
                  {t.state === "running"
                    ? `${kib(t.done)} of ${kib(t.size)}`
                    : t.state === "done"
                      ? "done"
                      : `failed${t.message !== undefined ? `: ${t.message}` : ""}`}
                </span>
              </li>
            ))}
          </ul>
          {transfers.every((t) => t.state !== "running") ? (
            <button
              type="button"
              className="mt-1 text-slate-500 underline hover:text-slate-900 dark:hover:text-slate-100"
              onClick={() => {
                setTransfers([]);
              }}
            >
              Clear
            </button>
          ) : null}
        </div>
      ) : null}
      {message !== null && !immersive ? (
        <p role="alert" className="px-3 py-1 text-xs text-amber-700 dark:text-amber-400">
          {message}
        </p>
      ) : null}
      <div
        ref={viewportRef}
        className={`relative min-h-0 flex-1 bg-black ${dragging ? "outline outline-2 outline-sky-500" : ""}`}
        onDragOver={(event) => {
          if (!drive || !ready || viewOnly) return;
          event.preventDefault();
          setDragging(true);
        }}
        onDragLeave={() => {
          setDragging(false);
        }}
        onDrop={(event) => {
          setDragging(false);
          if (!drive || !ready || viewOnly) return;
          event.preventDefault();
          uploadFiles(event.dataTransfer.files);
        }}
        onPaste={(event) => {
          // Ctrl+V on the remote screen with a picture on this computer's clipboard (RDP).
          if (demo || viewOnly || !ready || params.protocol !== "rdp") return;
          const file = Array.from(event.clipboardData.files).find((f) =>
            f.type.startsWith("image/"),
          );
          if (file !== undefined) sendImage(file);
        }}
      >
        <canvas
          ref={canvasRef}
          tabIndex={0}
          aria-label={demo ? "PitikaEngine test display" : `Remote screen: ${label}`}
          style={{ cursor }}
          className="h-full w-full touch-none object-contain outline-none"
        />
      </div>
    </div>
  );
}
