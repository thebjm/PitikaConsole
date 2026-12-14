import { useCallback, useEffect, useRef, useState } from "react";
import type { IDockviewPanelProps } from "dockview-react";
import { API_ROUTES } from "@pitikaconsole/shared";
import type { Protocol } from "@pitikaconsole/shared";
import type RemoteClientNs from "@pitikaconsole/remote-client";
import { Button, Dialog } from "../../components/ui";
import { apiClient } from "../../lib/api";
import { createSessionWithSignIn } from "../../lib/signIn";
import { platform } from "../../platform";
import { useTerminalsStore } from "../../stores/terminals";
import type { TunnelPhase } from "../ssh/tunnel";
import { SessionFloatingBar, SessionViewButtons } from "../session-view/SessionView";
import { useSessionView } from "../session-view/useSessionView";
import { loadRemoteClient } from "./loadRemoteClient";
import {
  KEYSYM,
  KEY_ACTIONS,
  browserTimezone,
  describeStatus,
  fitScale,
  isTransientStatus,
  keysymForChar,
  nextRemoteSize,
  tunnelData,
} from "./remote";
import type { RemoteSize } from "./remote";
import { sendFileOverStream } from "./upload";
import { RecBadge } from "../recordings/RecBadge";

type Client = RemoteClientNs.Client;
type Tunnel = RemoteClientNs.WebSocketTunnel;

/** RemoteClient.Tunnel.State values. */
const TUNNEL_OPEN = 1;
const TUNNEL_CLOSED = 2;
const TUNNEL_UNSTABLE = 3;

export interface RemotePanelParams {
  connectionId: string;
  protocol: Protocol;
  /** e.g. "win11 (192.168.1.50:3389)". */
  label?: string;
}

type Phase = "idle" | "requesting" | "connecting" | "ready" | "closed";

const PHASE_LABEL: Record<Phase, string> = {
  idle: "Starting",
  requesting: "Starting session",
  connecting: "Connecting",
  ready: "Connected",
  closed: "Disconnected",
};

const MAX_AUTO_RECONNECTS = 5;
/** Wait for the layout to settle before asking the remote desktop to resize. */
const RESIZE_DEBOUNCE_MS = 400;

interface Transfer {
  id: number;
  name: string;
  direction: "up" | "down";
  bytes: number;
  total: number | null;
  state: "running" | "done" | "failed";
  message?: string;
}

/**
 * An RDP, VNC or Telnet sub-tab. @pitikaconsole/remote-client draws the remote screen and sends input;
 * the server holds the credentials and talks to engine, so the browser only ever gets a
 * single-use tunnel token.
 */
export function RemotePanel({ params, api }: IDockviewPanelProps<RemotePanelParams>) {
  const { connectionId, protocol } = params;
  const label = params.label ?? protocol.toUpperCase();
  const upsertTerminal = useTerminalsStore((s) => s.upsert);
  const removeTerminal = useTerminalsStore((s) => s.remove);

  const rootRef = useRef<HTMLDivElement>(null);
  const viewportRef = useRef<HTMLDivElement>(null);
  const displayRef = useRef<HTMLDivElement>(null);
  const typingRef = useRef<HTMLInputElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const clientRef = useRef<Client | null>(null);
  const tunnelRef = useRef<Tunnel | null>(null);
  /** Last size the remote desktop was asked for (connect or `size`). */
  const sentSizeRef = useRef<RemoteSize | null>(null);
  /** Uploads run one at a time so stream indexes and acks never get mixed up. */
  const uploadQueue = useRef<Promise<void>>(Promise.resolve());
  /** Stops the running/queued uploads when the connection goes away. */
  const uploadAborts = useRef(new Set<() => void>());
  const remoteRef = useRef<typeof RemoteClientNs | null>(null);
  const keyboardRef = useRef<RemoteClientNs.Keyboard | null>(null);
  const generation = useRef(0);
  const disposed = useRef(false);
  const wasReady = useRef(false);
  const attempts = useRef(0);
  const reconnectTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const fitRef = useRef(true);
  const transferSeq = useRef(0);

  const [phase, setPhase] = useState<Phase>("idle");
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [recording, setRecording] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [remoteName, setRemoteName] = useState<string | null>(null);
  const [fit, setFit] = useState(true);
  const [clipboardOpen, setClipboardOpen] = useState(false);
  const [clipboardText, setClipboardText] = useState("");
  const [required, setRequired] = useState<string[] | null>(null);
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [transfers, setTransfers] = useState<Transfer[]>([]);
  const [maxUpload, setMaxUpload] = useState<number | null>(null);
  const [unstable, setUnstable] = useState(false);
  const [keysOpen, setKeysOpen] = useState(false);
  const view = useSessionView(api, rootRef);
  const toggleViewRef = useRef(view.toggleFocus);
  useEffect(() => {
    toggleViewRef.current = view.toggleFocus;
  }, [view.toggleFocus]);

  const updateTransfer = useCallback((id: number, patch: Partial<Transfer>) => {
    setTransfers((list) => list.map((t) => (t.id === id ? { ...t, ...patch } : t)));
  }, []);

  /** Scale the remote display to the tab (fit) or show it 1:1 with scrollbars. */
  const rescale = useCallback(() => {
    const client = clientRef.current;
    const viewport = viewportRef.current;
    if (!client || !viewport) return;
    const display = client.getDisplay();
    const scale = fitRef.current
      ? fitScale(
          viewport.clientWidth,
          viewport.clientHeight,
          display.getWidth(),
          display.getHeight(),
        )
      : 1;
    display.scale(scale);
  }, []);

  const abortUploads = useCallback(() => {
    for (const abort of [...uploadAborts.current]) abort();
    uploadAborts.current.clear();
  }, []);

  const teardown = useCallback(() => {
    clearTimeout(reconnectTimer.current);
    abortUploads();
    const client = clientRef.current;
    clientRef.current = null;
    const tunnel = tunnelRef.current;
    tunnelRef.current = null;
    if (tunnel) {
      tunnel.onerror = null;
      tunnel.onstatechange = null;
    }
    if (keyboardRef.current) {
      keyboardRef.current.onkeydown = null;
      keyboardRef.current.onkeyup = null;
      keyboardRef.current.reset();
    }
    if (client) {
      client.onstatechange = null;
      client.onerror = null;
      client.disconnect();
    }
    displayRef.current?.replaceChildren();
  }, [abortUploads]);

  const startRef = useRef<() => void>(() => undefined);

  const start = useCallback(async () => {
    teardown();
    const myGeneration = ++generation.current;
    const stale = () => disposed.current || myGeneration !== generation.current;
    wasReady.current = false;
    setError(null);
    setRequired(null);
    setPhase("requesting");
    let created;
    let RemoteClient: typeof RemoteClientNs;
    try {
      [created, RemoteClient] = await Promise.all([
        createSessionWithSignIn(connectionId, "Remote desktop"),
        remoteRef.current ? Promise.resolve(remoteRef.current) : loadRemoteClient(),
      ]);
    } catch (err) {
      if (stale()) return;
      setPhase("closed");
      setError(err instanceof Error ? err.message : "Could not start the session");
      return;
    }
    remoteRef.current = RemoteClient;
    if (stale()) {
      // The tab closed (or StrictMode's throw-away mount ended) while the request was in flight.
      void apiClient.closeSession(created.session.id).catch(() => undefined);
      return;
    }
    setSessionId(created.session.id);
    setRecording(created.session.recording === true);
    setPhase("connecting");

    const tunnel = new RemoteClient.WebSocketTunnel(
      apiClient.wsUrl(API_ROUTES.remoteTunnel, platform.getPageOrigin()),
    );
    const client = new RemoteClient.Client(tunnel);
    clientRef.current = client;
    tunnelRef.current = tunnel;
    const display = client.getDisplay();
    const element = display.getElement();
    displayRef.current?.replaceChildren(element);

    // Mouse and touch on the display; keyboard on the focusable viewport.
    const mouse = new RemoteClient.Mouse(element);
    mouse.onEach(["mousedown", "mousemove", "mouseup"], (event) => {
      if (clientRef.current === client) client.sendMouseState(event.state, true);
    });
    const touch = new RemoteClient.Mouse.Touchscreen(element);
    touch.onEach(["mousedown", "mousemove", "mouseup"], (event) => {
      if (clientRef.current === client) client.sendMouseState(event.state, true);
    });
    const keyboard = keyboardRef.current;
    if (keyboard) {
      keyboard.onkeydown = (keysym) => {
        const mods = keyboard.modifiers as RemoteClientNs.Keyboard.ModifierState | undefined;
        if (keysym === KEYSYM.enter && mods?.ctrl === true && mods.alt) {
          // Ctrl+Alt+Enter toggles Focus mode. Ctrl and Alt already went to the remote
          // computer, so let go of them there too.
          keyboard.reset();
          toggleViewRef.current();
          return false;
        }
        clientRef.current?.sendKeyEvent(1, keysym);
        return false;
      };
      keyboard.onkeyup = (keysym) => {
        clientRef.current?.sendKeyEvent(0, keysym);
      };
    }

    display.onresize = () => {
      rescale();
    };
    client.onname = (name) => {
      setRemoteName(name);
    };
    // One end per connection attempt: the server's `error` instruction, the tunnel closing and
    // the client's DISCONNECTED state can all report the same failure.
    let ended = false;
    const failed = (code: number, message: string | undefined) => {
      if (stale() || ended) return;
      ended = true;
      setPhase("closed");
      setUnstable(false);
      keyboardRef.current?.reset();
      abortUploads();
      const text = describeStatus(code, message);
      if (wasReady.current && isTransientStatus(code) && attempts.current < MAX_AUTO_RECONNECTS) {
        attempts.current += 1;
        const delay = 1000 * 2 ** (attempts.current - 1);
        setNotice(
          `${text} Reconnecting in ${String(delay / 1000)} s (attempt ${String(attempts.current)} of ${String(MAX_AUTO_RECONNECTS)}).`,
        );
        reconnectTimer.current = setTimeout(() => {
          startRef.current();
        }, delay);
        return;
      }
      setError(text);
    };
    const closedQuietly = () => {
      if (stale() || ended) return;
      ended = true;
      setPhase("closed");
      setUnstable(false);
      keyboardRef.current?.reset();
      abortUploads();
      if (wasReady.current) setNotice("The connection was closed.");
    };
    client.onstatechange = (state) => {
      if (stale()) return;
      // 3 CONNECTED, 5 DISCONNECTED (RemoteClient.Client.State).
      if (state === 3) {
        wasReady.current = true;
        attempts.current = 0;
        setPhase("ready");
        setNotice(null);
        rescale();
        viewportRef.current?.focus();
      } else if (state === 5) {
        closedQuietly();
      }
    };
    client.onerror = (status) => {
      failed(status.code, status.message);
    };
    // RemoteClient.Client never looks at its tunnel's health: without these, a dropped WebSocket
    // (server restart, network, engine crash) left the tab saying "Connected" over a frozen
    // picture.
    tunnel.onerror = (status) => {
      failed(status.code, status.message);
    };
    tunnel.onstatechange = (state) => {
      if (stale()) return;
      if (state === TUNNEL_UNSTABLE) setUnstable(true);
      else if (state === TUNNEL_OPEN) setUnstable(false);
      else if (state === TUNNEL_CLOSED) closedQuietly();
    };
    client.onrequired = (parameters) => {
      setAnswers({});
      setRequired(parameters.filter((p) => ["username", "password", "domain"].includes(p)));
    };
    client.onclipboard = (stream, mimetype) => {
      if (!mimetype.startsWith("text/")) {
        stream.sendAck("Only text is supported", 0x0100);
        return;
      }
      const reader = new RemoteClient.StringReader(stream);
      let text = "";
      reader.ontext = (chunk) => {
        text += chunk;
      };
      reader.onend = () => {
        setClipboardText(text);
        // Works when the page has focus and permission; otherwise the Clipboard panel shows it.
        void platform.clipboard.writeText(text).catch(() => undefined);
      };
    };
    client.onfile = (stream, mimetype, filename) => {
      const id = ++transferSeq.current;
      setTransfers((list) => [
        ...list,
        { id, name: filename, direction: "down", bytes: 0, total: null, state: "running" },
      ]);
      const reader = new RemoteClient.BlobReader(stream, mimetype);
      reader.onprogress = () => {
        updateTransfer(id, { bytes: reader.getLength() });
      };
      reader.onend = () => {
        const blob = reader.getBlob();
        updateTransfer(id, { bytes: blob.size, state: "done" });
        const url = URL.createObjectURL(blob);
        const anchor = document.createElement("a");
        anchor.href = url;
        anchor.download = filename;
        anchor.rel = "noopener";
        anchor.click();
        setTimeout(() => {
          URL.revokeObjectURL(url);
        }, 30_000);
      };
      // engine sends the first block only after this acknowledgement.
      stream.sendAck("Ready", 0);
    };

    const viewport = viewportRef.current;
    const width = viewport?.clientWidth ?? 1024;
    const height = viewport?.clientHeight ?? 768;
    sentSizeRef.current = nextRemoteSize(null, width, height);
    try {
      client.connect(tunnelData(created.token, width, height, browserTimezone()));
    } catch {
      setPhase("closed");
      setError("Could not open the remote session tunnel.");
    }
  }, [abortUploads, connectionId, rescale, teardown, updateTransfer]);

  useEffect(() => {
    startRef.current = () => {
      void start();
    };
  }, [start]);

  // Panel lifetime = session lifetime. StrictMode mounts twice in development: the connect is
  // deferred by a tick so the throw-away first mount never opens a session.
  useEffect(() => {
    disposed.current = false;
    const viewport = viewportRef.current;
    let observer: ResizeObserver | null = null;
    let resizeTimer: ReturnType<typeof setTimeout> | undefined;
    let releaseKeys: () => void = () => undefined;
    const kickoff = setTimeout(() => {
      void loadRemoteClient()
        .then((RemoteClient) => {
          if (disposed.current || !viewport) return;
          remoteRef.current = RemoteClient;
          keyboardRef.current = new RemoteClient.Keyboard(viewport);
          // Keys held while focus leaves the session would stay "down" on the remote side.
          const release = () => {
            keyboardRef.current?.reset();
          };
          viewport.addEventListener("blur", release);
          window.addEventListener("blur", release);
          releaseKeys = () => {
            viewport.removeEventListener("blur", release);
            window.removeEventListener("blur", release);
          };
          startRef.current();
        })
        .catch(() => {
          if (disposed.current) return;
          setPhase("closed");
          setError("The remote desktop viewer failed to load. Reload the page.");
        });
      observer = new ResizeObserver(() => {
        clearTimeout(resizeTimer);
        resizeTimer = setTimeout(() => {
          const client = clientRef.current;
          if (client && viewport) {
            // RDP follows the tab (display-update); VNC/Telnet ignore it and we scale instead.
            // Only real size changes are sent: each one re-lays out the remote desktop.
            const next = nextRemoteSize(
              sentSizeRef.current,
              viewport.clientWidth,
              viewport.clientHeight,
            );
            if (next) {
              sentSizeRef.current = next;
              client.sendSize(next.width, next.height);
            }
          }
          rescale();
        }, RESIZE_DEBOUNCE_MS);
      });
      if (viewport) observer.observe(viewport);
    }, 0);
    return () => {
      disposed.current = true;
      generation.current += 1;
      clearTimeout(kickoff);
      clearTimeout(resizeTimer);
      observer?.disconnect();
      releaseKeys();
      teardown();
      keyboardRef.current = null;
    };
  }, [rescale, teardown]);

  useEffect(() => {
    void apiClient
      .remoteInfo()
      .then((info) => {
        setMaxUpload(info.maxUploadBytes);
      })
      .catch(() => undefined);
  }, []);

  // Status bar session count.
  useEffect(() => {
    const mapped: TunnelPhase = phase;
    upsertTerminal({
      panelId: api.id,
      kind: protocol === "vnc" ? "vnc" : protocol === "telnet" ? "telnet" : "rdp",
      title: label,
      phase: mapped,
      sessionId,
    });
  }, [api.id, protocol, label, phase, sessionId, upsertTerminal]);
  useEffect(
    () => () => {
      removeTerminal(api.id);
    },
    [api.id, removeTerminal],
  );

  const ready = phase === "ready";
  const closed = phase === "closed";

  // Entering or leaving Focus/Full screen: keep typing going to the remote computer. The
  // ResizeObserver then sends one size update once the new layout has settled.
  useEffect(() => {
    const frame = requestAnimationFrame(() => {
      viewportRef.current?.focus();
    });
    return () => {
      cancelAnimationFrame(frame);
    };
  }, [view.mode]);

  /** Keyboard input goes to the viewport; hand focus back after any toolbar action. */
  const focusSession = () => {
    requestAnimationFrame(() => {
      viewportRef.current?.focus();
    });
  };

  const sendKeys = (keys: number[]) => {
    const client = clientRef.current;
    if (!client) return;
    for (const key of keys) client.sendKeyEvent(1, key);
    for (const key of [...keys].reverse()) client.sendKeyEvent(0, key);
    viewportRef.current?.focus();
  };

  const sendClipboard = (text: string) => {
    const client = clientRef.current;
    const RemoteClient = remoteRef.current;
    if (!client || !RemoteClient) return;
    const writer = new RemoteClient.StringWriter(client.createClipboardStream("text/plain"));
    writer.sendText(text);
    writer.sendEnd();
    setNotice("Clipboard sent to the remote computer. Paste there with Ctrl+V.");
    focusSession();
  };

  const pasteFromBrowser = () => {
    platform.clipboard.readText().then(
      (text) => {
        setClipboardText(text);
        sendClipboard(text);
      },
      () => {
        setClipboardOpen(true);
        setNotice("The browser did not allow clipboard access. Paste into the box and press Send.");
      },
    );
  };

  const uploadOne = (file: File, id: number): Promise<void> =>
    new Promise((resolve) => {
      const client = clientRef.current;
      const RemoteClient = remoteRef.current;
      if (!client || !RemoteClient) {
        updateTransfer(id, { state: "failed", message: "Not connected" });
        resolve();
        return;
      }
      const stream = client.createFileStream(file.type || "application/octet-stream", file.name);
      const writer = new RemoteClient.ArrayBufferWriter(stream);
      const settle = (patch: Partial<Transfer>) => {
        uploadAborts.current.delete(abort);
        updateTransfer(id, patch);
        resolve();
      };
      const handle = sendFileOverStream(
        writer,
        file,
        {
          onProgress: (bytes) => {
            updateTransfer(id, { bytes });
          },
          onDone: () => {
            settle({ bytes: file.size, state: "done" });
          },
          onError: (status, reason) => {
            settle({
              state: "failed",
              message: status ? describeStatus(status.code, reason) : reason,
            });
          },
        },
        { blobBytes: writer.blobLength },
      );
      const abort = () => {
        handle.cancel();
        settle({ state: "failed", message: "Interrupted: the connection closed" });
      };
      uploadAborts.current.add(abort);
    });

  const upload = (files: FileList | null) => {
    if (!files || !clientRef.current || !remoteRef.current) return;
    for (const file of Array.from(files)) {
      const id = ++transferSeq.current;
      if (maxUpload !== null && file.size > maxUpload) {
        setTransfers((list) => [
          ...list,
          {
            id,
            name: file.name,
            direction: "up",
            bytes: 0,
            total: file.size,
            state: "failed",
            message: "Larger than the server's upload limit",
          },
        ]);
        continue;
      }
      setTransfers((list) => [
        ...list,
        { id, name: file.name, direction: "up", bytes: 0, total: file.size, state: "running" },
      ]);
      uploadQueue.current = uploadQueue.current.then(() => uploadOne(file, id));
    }
    if (fileRef.current) fileRef.current.value = "";
    focusSession();
  };

  const typeText = (text: string) => {
    for (const char of text) {
      const keysym = keysymForChar(char);
      clientRef.current?.sendKeyEvent(1, keysym);
      clientRef.current?.sendKeyEvent(0, keysym);
    }
  };

  const submitRequired = () => {
    const client = clientRef.current;
    const RemoteClient = remoteRef.current;
    if (!client || !RemoteClient || !required) return;
    for (const name of required) {
      const writer = new RemoteClient.StringWriter(
        client.createArgumentValueStream("text/plain", name),
      );
      writer.sendText(answers[name] ?? "");
      writer.sendEnd();
    }
    setRequired(null);
    setAnswers({});
  };

  const reconnect = () => {
    attempts.current = 0;
    setNotice(null);
    startRef.current();
  };

  const disconnect = () => {
    generation.current += 1;
    teardown();
    setPhase("closed");
    setNotice("Disconnected.");
  };

  const toolbarButton = "!px-2 !py-0.5 text-xs";
  const immersive = view.mode !== "normal";

  const keyButtons = KEY_ACTIONS.map((action) => (
    <Button
      key={action.label}
      className={toolbarButton}
      disabled={!ready}
      title={action.title}
      onClick={() => {
        sendKeys(action.keys);
      }}
    >
      {action.label}
    </Button>
  ));

  return (
    <div
      ref={rootRef}
      className="relative flex h-full flex-col bg-white dark:bg-slate-950"
      data-testid="remote-panel"
      data-view-mode={view.mode}
    >
      {immersive ? null : (
        <>
          <div className="flex flex-wrap items-center gap-2 border-b border-slate-200 px-2 py-1 text-xs dark:border-slate-800">
            <span
              data-testid="remote-status"
              className={`font-medium ${ready && !unstable ? "text-emerald-600 dark:text-emerald-400" : closed ? "text-rose-600 dark:text-rose-400" : "text-amber-600 dark:text-amber-400"}`}
            >
              {ready && unstable ? "Connection unstable" : PHASE_LABEL[phase]}
            </span>
            {recording && !closed ? <RecBadge /> : null}
            <span className="truncate text-slate-500">
              {protocol.toUpperCase()} · {label}
              {remoteName ? ` · ${remoteName}` : ""}
            </span>
            <div className="ml-auto flex flex-wrap gap-1">
              {closed ? (
                <Button className={toolbarButton} onClick={reconnect}>
                  Reconnect
                </Button>
              ) : null}
              <Button
                className={toolbarButton}
                aria-pressed={fit}
                title={
                  fit
                    ? "Showing the whole screen; click for 1:1 pixels"
                    : "Fit the screen to the tab"
                }
                onClick={() => {
                  fitRef.current = !fit;
                  setFit(!fit);
                  rescale();
                  focusSession();
                }}
              >
                {fit ? "Fit" : "1:1"}
              </Button>
              <SessionViewButtons view={view} className={toolbarButton} />
              <Button
                className={toolbarButton}
                disabled={!ready}
                aria-expanded={clipboardOpen}
                onClick={() => {
                  setClipboardOpen((v) => !v);
                }}
              >
                Clipboard
              </Button>
              <Button
                className={toolbarButton}
                disabled={!ready}
                onClick={pasteFromBrowser}
                title="Send this computer's clipboard to the remote one"
              >
                Paste
              </Button>
              {protocol === "rdp" ? (
                <Button
                  className={toolbarButton}
                  disabled={!ready}
                  onClick={() => fileRef.current?.click()}
                  title="Upload into the redirected PitikaConsole drive (needs drive redirection on the connection)"
                >
                  Upload
                </Button>
              ) : null}
              <Button
                className={toolbarButton}
                disabled={!ready}
                title="Show the on-screen keyboard (touch devices)"
                onClick={() => typingRef.current?.focus()}
              >
                Keyboard
              </Button>
              {!closed ? (
                <Button variant="ghost" className={toolbarButton} onClick={disconnect}>
                  Disconnect
                </Button>
              ) : null}
            </div>
          </div>
          <div
            className="flex flex-wrap items-center gap-1 border-b border-slate-200 px-2 py-1 text-xs dark:border-slate-800"
            role="toolbar"
            aria-label="Special keys"
          >
            {keyButtons}
            <input
              ref={typingRef}
              aria-label="Type on the remote computer"
              placeholder="Type here (touch keyboard)"
              autoCapitalize="off"
              autoCorrect="off"
              spellCheck={false}
              disabled={!ready}
              className="ml-auto w-44 rounded border border-slate-300 bg-white px-2 py-0.5 text-xs text-slate-900 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
              onKeyDown={(e) => {
                if (e.key === "Enter") sendKeys([KEYSYM.enter]);
                else if (e.key === "Backspace") sendKeys([KEYSYM.backspace]);
                else return;
                e.preventDefault();
              }}
              onChange={(e) => {
                typeText(e.target.value);
                e.target.value = "";
              }}
            />
          </div>
        </>
      )}
      {protocol === "rdp" ? (
        <input
          ref={fileRef}
          type="file"
          multiple
          hidden
          data-testid="remote-upload"
          onChange={(e) => {
            upload(e.target.files);
          }}
        />
      ) : null}
      <div className="relative min-h-0 flex-1">
        <div
          ref={viewportRef}
          tabIndex={0}
          data-testid="remote-viewport"
          data-session-keys
          aria-label={`Remote screen of ${label}`}
          className={`absolute inset-0 bg-slate-900 outline-none focus-visible:ring-2 focus-visible:ring-sky-500 ${fit ? "overflow-hidden" : "overflow-auto"}`}
          onMouseDown={() => viewportRef.current?.focus()}
        >
          <div ref={displayRef} className="inline-block" data-testid="remote-display" />
        </div>
        {/* Messages, the clipboard box and transfers float over the screen: if they took
            space from it, every one of them would resize the remote desktop. */}
        <div
          className={`pointer-events-none absolute inset-x-2 z-20 flex flex-col items-stretch gap-1 sm:left-auto sm:w-[28rem] ${immersive ? "top-8" : "top-2"}`}
          data-testid="remote-overlays"
        >
          {error && closed ? (
            <div
              role="alert"
              className="pointer-events-auto rounded border border-rose-300 bg-rose-50 px-3 py-2 text-xs text-rose-800 shadow dark:border-rose-900 dark:bg-rose-950 dark:text-rose-200"
            >
              {error}
            </div>
          ) : null}
          {notice ? (
            <div
              role="status"
              className="pointer-events-auto flex items-start gap-2 rounded border border-slate-300 bg-white/95 px-3 py-1 text-xs text-slate-700 shadow dark:border-slate-700 dark:bg-slate-900/95 dark:text-slate-300"
            >
              <span className="flex-1">{notice}</span>
              <button
                type="button"
                aria-label="Dismiss"
                className="text-slate-500 hover:text-slate-900 dark:hover:text-slate-100"
                onClick={() => {
                  setNotice(null);
                  focusSession();
                }}
              >
                ×
              </button>
            </div>
          ) : null}
          {view.fullscreenError ? (
            <div
              role="status"
              className="pointer-events-auto rounded border border-amber-300 bg-amber-50 px-3 py-1 text-xs text-amber-800 shadow dark:border-amber-800 dark:bg-amber-950 dark:text-amber-200"
            >
              {view.fullscreenError}
            </div>
          ) : null}
          {clipboardOpen ? (
            <div
              className="pointer-events-auto flex items-start gap-2 rounded border border-slate-300 bg-white/95 p-2 text-xs shadow dark:border-slate-700 dark:bg-slate-900/95"
              data-testid="remote-clipboard"
            >
              <textarea
                aria-label="Remote clipboard"
                value={clipboardText}
                rows={3}
                onChange={(e) => {
                  setClipboardText(e.target.value);
                }}
                className="min-w-0 flex-1 rounded border border-slate-300 bg-white px-2 py-1 font-mono text-xs text-slate-900 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
              />
              <div className="flex flex-col gap-1">
                <Button
                  className={toolbarButton}
                  onClick={() => {
                    sendClipboard(clipboardText);
                  }}
                >
                  Send
                </Button>
                <Button
                  className={toolbarButton}
                  onClick={() => {
                    void platform.clipboard.writeText(clipboardText).then(
                      () => {
                        setNotice("Copied to this computer's clipboard.");
                      },
                      () => {
                        setNotice("The browser did not allow clipboard access.");
                      },
                    );
                  }}
                >
                  Copy here
                </Button>
                <Button
                  variant="ghost"
                  className={toolbarButton}
                  onClick={() => {
                    setClipboardOpen(false);
                    focusSession();
                  }}
                >
                  Close
                </Button>
              </div>
            </div>
          ) : null}
          {transfers.length > 0 ? (
            <div
              className="pointer-events-auto rounded border border-slate-300 bg-white/95 px-3 py-1 text-xs shadow dark:border-slate-700 dark:bg-slate-900/95"
              data-testid="remote-transfers"
            >
              <ul className="max-h-24 overflow-y-auto">
                {transfers.map((t) => (
                  <li key={t.id} className="flex gap-2">
                    <span>{t.direction === "up" ? "Upload" : "Download"}</span>
                    <span className="truncate font-medium">{t.name}</span>
                    <span className="text-slate-500">
                      {t.state === "running"
                        ? `${String(Math.round(t.bytes / 1024))} KiB${t.total ? ` of ${String(Math.round(t.total / 1024))} KiB` : ""}`
                        : t.state === "done"
                          ? "done"
                          : `failed${t.message ? `: ${t.message}` : ""}`}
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
                    focusSession();
                  }}
                >
                  Clear
                </button>
              ) : null}
            </div>
          ) : null}
        </div>
      </div>
      <SessionFloatingBar view={view} label={`${protocol.toUpperCase()} · ${label}`}>
        <span
          className={
            ready && !unstable ? "text-emerald-400" : closed ? "text-rose-400" : "text-amber-400"
          }
          data-testid="remote-floating-status"
        >
          {ready && unstable ? "Unstable" : PHASE_LABEL[phase]}
        </span>
        {recording && !closed ? <RecBadge /> : null}
        {closed ? (
          <Button className={toolbarButton} onClick={reconnect}>
            Reconnect
          </Button>
        ) : null}
        <Button
          className={toolbarButton}
          aria-expanded={keysOpen}
          onClick={() => {
            setKeysOpen((v) => !v);
          }}
        >
          Keys
        </Button>
        <Button
          className={toolbarButton}
          disabled={!ready}
          aria-expanded={clipboardOpen}
          onClick={() => {
            setClipboardOpen((v) => !v);
          }}
        >
          Clipboard
        </Button>
        {protocol === "rdp" ? (
          <Button
            className={toolbarButton}
            disabled={!ready}
            onClick={() => fileRef.current?.click()}
          >
            Upload
          </Button>
        ) : null}
        {keysOpen ? (
          <div
            role="toolbar"
            aria-label="Special keys (floating)"
            className="flex basis-full flex-wrap justify-center gap-1"
          >
            {keyButtons}
          </div>
        ) : null}
      </SessionFloatingBar>
      <Dialog
        open={required !== null && required.length > 0}
        title="Sign in to the remote computer"
        onClose={() => {
          setRequired(null);
        }}
      >
        <div className="space-y-2 text-sm">
          <p className="text-xs text-slate-500">
            The remote computer asked for credentials. They go to it through the server and are not
            saved.
          </p>
          {(required ?? []).map((name) => (
            <label key={name} className="block text-xs">
              <span className="capitalize">{name}</span>
              <input
                type={name === "password" ? "password" : "text"}
                autoComplete="off"
                value={answers[name] ?? ""}
                onChange={(e) => {
                  setAnswers((a) => ({ ...a, [name]: e.target.value }));
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter") submitRequired();
                }}
                className="mt-1 block w-full rounded border border-slate-300 bg-white px-2 py-1 text-sm text-slate-900 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
              />
            </label>
          ))}
          <div className="flex justify-end gap-2">
            <Button variant="primary" onClick={submitRequired}>
              Sign in
            </Button>
          </div>
        </div>
      </Dialog>
    </div>
  );
}
