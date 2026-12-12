import { useEffect, useRef, useState } from "react";
import type { IDockviewPanelProps } from "dockview-react";
import { useQuery } from "@tanstack/react-query";
import { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import type { Recording } from "@pitikaconsole/shared";
import { CanvasSurface } from "@pitikaconsole/display";
import { Button, ErrorText, SelectField } from "../../components/ui";
import { apiClient, queryKeys } from "../../lib/api";
import { terminalTheme } from "../../lib/terminalThemes";
import { usePreferencesStore } from "../../stores/preferences";
import { useThemeStore } from "../../stores/theme";
import { loadRemoteClient } from "../remote/loadRemoteClient";
import { bridgeInlineStyles } from "../ssh/cspStyleBridge";
import { CastPlayback, formatBytes, formatClock } from "./castPlayback";
import type { PlaybackState } from "./castPlayback";
import { PitikaPlayback } from "./pitikaPlayback";

export interface RecordingPanelParams {
  recordingId: string;
  label?: string;
}

const SPEEDS = [0.5, 1, 2, 4, 8];

/** Download the recording file with the session cookie (it is never put in a URL elsewhere). */
async function fetchRecording(id: string, signal: AbortSignal): Promise<Response> {
  const response = await fetch(apiClient.recordingFileUrl(id), {
    credentials: apiClient.baseUrl === "" ? "same-origin" : "include",
    signal,
  });
  if (!response.ok) {
    throw new Error(
      response.status === 404
        ? "The recording file is missing (removed, or its folder is not configured on the server)."
        : `Could not load the recording (HTTP ${String(response.status)}).`,
    );
  }
  return response;
}

interface Controls {
  playing: boolean;
  position: number;
  duration: number;
  speed: number;
  onPlay: () => void;
  onPause: () => void;
  onSeek: (seconds: number) => void;
  onSpeed: (speed: number) => void;
}

function PlayerControls(props: Controls) {
  return (
    <div className="flex flex-wrap items-center gap-2 border-t border-slate-200 p-2 text-sm dark:border-slate-800">
      <Button
        variant="primary"
        aria-label={props.playing ? "Pause" : "Play"}
        onClick={props.playing ? props.onPause : props.onPlay}
      >
        {props.playing ? "Pause" : "Play"}
      </Button>
      <input
        type="range"
        aria-label="Position"
        className="min-w-40 flex-1"
        min={0}
        max={Math.max(props.duration, 0.001)}
        step={0.1}
        value={props.position}
        onChange={(e) => {
          props.onSeek(Number(e.target.value));
        }}
      />
      <span className="font-mono text-xs tabular-nums text-slate-600 dark:text-slate-300">
        {formatClock(props.position)} / {formatClock(props.duration)}
      </span>
      <SelectField
        label="Speed"
        className="w-24 [&>label]:sr-only"
        value={String(props.speed)}
        onChange={(e) => {
          props.onSpeed(Number(e.target.value));
        }}
      >
        {SPEEDS.map((speed) => (
          <option key={speed} value={speed}>
            {speed}×
          </option>
        ))}
      </SelectField>
    </div>
  );
}

/** SSH recordings: asciicast v2 played into a read-only xterm.js terminal. */
function CastPlayer({ recording }: { recording: Recording }) {
  const hostRef = useRef<HTMLDivElement>(null);
  const playbackRef = useRef<CastPlayback | null>(null);
  const termRef = useRef<Terminal | null>(null);
  const [state, setState] = useState<PlaybackState | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [skipped, setSkipped] = useState(0);
  const theme = useThemeStore((s) => s.theme);
  const terminalPrefs = usePreferencesStore((s) => s.prefs.terminal);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    // Created and destroyed in this one effect, so StrictMode's double run is harmless.
    const controller = new AbortController();
    const term = new Terminal({
      disableStdin: true,
      convertEol: false,
      cursorBlink: false,
      scrollback: 5000,
      fontSize: usePreferencesStore.getState().prefs.terminal.fontSize,
      theme: terminalTheme(
        usePreferencesStore.getState().prefs.terminal.theme,
        useThemeStore.getState().theme,
      ),
    });
    termRef.current = term;
    term.open(host);
    const styles = bridgeInlineStyles(host);
    let unsubscribe = (): void => undefined;
    fetchRecording(recording.id, controller.signal)
      .then((response) => response.text())
      .then((text) => {
        if (controller.signal.aborted) return;
        const playback = new CastPlayback(text, {
          reset: (cols, rows) => {
            term.reset();
            term.resize(Math.max(2, cols), Math.max(1, rows));
          },
          write: (data) => {
            term.write(data);
          },
          resize: (cols, rows) => {
            term.resize(Math.max(2, cols), Math.max(1, rows));
          },
        });
        playbackRef.current = playback;
        setSkipped(playback.file.skippedLines);
        unsubscribe = playback.subscribe(setState);
        playback.play();
      })
      .catch((e: unknown) => {
        if (!controller.signal.aborted) setError(e);
      });
    return () => {
      controller.abort();
      unsubscribe();
      playbackRef.current?.dispose();
      playbackRef.current = null;
      termRef.current = null;
      term.dispose();
      styles.dispose();
    };
  }, [recording.id]);

  useEffect(() => {
    const term = termRef.current;
    if (!term) return;
    term.options.theme = terminalTheme(terminalPrefs.theme, theme);
    term.options.fontSize = terminalPrefs.fontSize;
  }, [theme, terminalPrefs.theme, terminalPrefs.fontSize]);

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <ErrorText error={error} />
      {skipped > 0 ? (
        <p className="px-3 py-1 text-xs text-amber-700 dark:text-amber-300">
          {skipped} unreadable line(s) skipped (the session may have ended abruptly).
        </p>
      ) : null}
      <div
        ref={hostRef}
        data-testid="cast-terminal"
        className="min-h-0 flex-1 overflow-auto bg-black p-1"
      />
      {state ? (
        <PlayerControls
          playing={state.playing}
          position={state.position}
          duration={state.duration}
          speed={state.speed}
          onPlay={() => playbackRef.current?.play()}
          onPause={() => playbackRef.current?.pause()}
          onSeek={(s) => playbackRef.current?.seek(s)}
          onSpeed={(s) => {
            playbackRef.current?.setSpeed(s);
          }}
        />
      ) : null}
    </div>
  );
}

/** PitikaEngine screen recordings (VNC/RDP on PitikaEngine, E4), drawn like a live session. */
function PitikaPlayer({ recording }: { recording: Recording }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const playbackRef = useRef<PitikaPlayback | null>(null);
  const [state, setState] = useState<PlaybackState | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [cutShort, setCutShort] = useState(false);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    // Created and destroyed in this one effect, so StrictMode's double run is harmless.
    const controller = new AbortController();
    let unsubscribe = (): void => undefined;
    fetchRecording(recording.id, controller.signal)
      .then((response) => response.arrayBuffer())
      .then((buffer) => {
        if (controller.signal.aborted) return;
        const playback = new PitikaPlayback(new Uint8Array(buffer), new CanvasSurface(canvas));
        playbackRef.current = playback;
        setCutShort(playback.file.cutShort);
        unsubscribe = playback.subscribe(setState);
        playback.play();
      })
      .catch((e: unknown) => {
        if (!controller.signal.aborted) setError(e);
      });
    return () => {
      controller.abort();
      unsubscribe();
      playbackRef.current?.dispose();
      playbackRef.current = null;
    };
  }, [recording.id]);

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <ErrorText error={error} />
      {cutShort ? (
        <p className="px-3 py-1 text-xs text-amber-700 dark:text-amber-300">
          The end of the recording is incomplete (the session may have ended abruptly).
        </p>
      ) : null}
      <div className="relative min-h-0 flex-1 bg-black">
        <canvas
          ref={canvasRef}
          data-testid="pitika-recording-screen"
          aria-label="Recorded screen"
          className="h-full w-full object-contain"
        />
      </div>
      {state ? (
        <PlayerControls
          playing={state.playing}
          position={state.position}
          duration={state.duration}
          speed={state.speed}
          onPlay={() => playbackRef.current?.play()}
          onPause={() => playbackRef.current?.pause()}
          onSeek={(s) => playbackRef.current?.seek(s)}
          onSpeed={(s) => {
            playbackRef.current?.setSpeed(s);
          }}
        />
      ) : null}
    </div>
  );
}

/** RDP/VNC/Telnet recordings made by engine, played with RemoteClient.SessionRecording. */
function RemotePlayer({ recording }: { recording: Recording }) {
  const hostRef = useRef<HTMLDivElement>(null);
  const playerRef = useRef<{ play(): void; pause(): void; seek(ms: number): void } | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [loading, setLoading] = useState(true);
  const [playing, setPlaying] = useState(false);
  const [position, setPosition] = useState(0);
  const [duration, setDuration] = useState(0);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const controller = new AbortController();
    // Cleanup always aborts, so "aborted" means "disposed" (a function keeps TS from narrowing it).
    const disposedNow = () => controller.signal.aborted;
    let cleanupPlayer = (): void => undefined;
    void (async () => {
      try {
        const [RemoteClient, response] = await Promise.all([
          loadRemoteClient(),
          fetchRecording(recording.id, controller.signal),
        ]);
        const blob = await response.blob();
        if (disposedNow()) return;
        const player = new RemoteClient.SessionRecording(blob);
        const display = player.getDisplay();
        const element = display.getElement();
        host.replaceChildren(element);
        const fit = (): void => {
          const width = display.getWidth();
          const height = display.getHeight();
          if (width > 0 && height > 0) {
            display.scale(Math.min(host.clientWidth / width, host.clientHeight / height, 1));
          }
        };
        display.onresize = fit;
        const observer = new ResizeObserver(fit);
        observer.observe(host);
        let timer: ReturnType<typeof setInterval> | undefined;
        player.onprogress = (total) => {
          setDuration(total / 1000);
        };
        player.onload = () => {
          setLoading(false);
          setDuration(player.getDuration() / 1000);
          player.play();
        };
        player.onerror = (message) => {
          setError(new Error(message || "The recording could not be played"));
        };
        player.onplay = () => {
          setPlaying(true);
          clearInterval(timer);
          timer = setInterval(() => {
            setPosition(player.getPosition() / 1000);
          }, 250);
        };
        player.onpause = () => {
          setPlaying(false);
          clearInterval(timer);
          setPosition(player.getPosition() / 1000);
        };
        player.onseek = (pos) => {
          setPosition(pos / 1000);
        };
        player.connect();
        playerRef.current = {
          play: () => {
            player.play();
          },
          pause: () => {
            player.pause();
          },
          seek: (ms) => {
            player.seek(ms);
          },
        };
        cleanupPlayer = () => {
          clearInterval(timer);
          observer.disconnect();
          player.pause();
          player.abort();
          player.disconnect();
          host.replaceChildren();
        };
      } catch (e) {
        if (!disposedNow()) {
          setLoading(false);
          setError(e);
        }
      }
    })();
    return () => {
      controller.abort();
      cleanupPlayer();
      playerRef.current = null;
    };
  }, [recording.id]);

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <ErrorText error={error} />
      {loading && error === null ? <p className="p-3 text-slate-500">Loading recording…</p> : null}
      <div
        ref={hostRef}
        data-testid="remote-player"
        className="flex min-h-0 flex-1 items-center justify-center overflow-hidden bg-black"
      />
      {!loading && error === null ? (
        <PlayerControls
          playing={playing}
          position={position}
          duration={duration}
          speed={1}
          onPlay={() => playerRef.current?.play()}
          onPause={() => playerRef.current?.pause()}
          onSeek={(s) => playerRef.current?.seek(Math.round(s * 1000))}
          onSpeed={() => undefined}
        />
      ) : null}
    </div>
  );
}

/** A recording opened in its own sub-tab. */
export function RecordingPanel({ params }: IDockviewPanelProps<RecordingPanelParams>) {
  const recording = useQuery({
    queryKey: queryKeys.recording(params.recordingId),
    queryFn: ({ signal }) => apiClient.getRecording(params.recordingId, signal),
  });
  const r = recording.data;
  return (
    <div className="flex h-full flex-col text-sm text-slate-800 dark:text-slate-200">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 border-b border-slate-200 px-3 py-2 dark:border-slate-800">
        <span className="font-semibold">Recording</span>
        {r ? (
          <>
            <span>
              {r.protocol.toUpperCase()} · {r.deviceName} ({r.host})
            </span>
            <span className="text-slate-500">
              {r.username} · {new Date(r.startedAt).toLocaleString()} · {formatBytes(r.sizeBytes)}
            </span>
            {r.status === "recording" ? (
              <span className="text-rose-600 dark:text-rose-400">still recording</span>
            ) : null}
            {r.status === "truncated" ? (
              <span className="text-amber-700 dark:text-amber-300">stopped at the size limit</span>
            ) : null}
          </>
        ) : null}
      </div>
      <ErrorText error={recording.error} />
      {r && r.status === "recording" && (r.format === "remote" || r.format === "pitika") ? (
        <p className="p-3 text-slate-500">
          RDP/VNC/Telnet recordings can be played once the session has ended.
        </p>
      ) : r && r.status === "missing" ? (
        <p className="p-3 text-slate-500">
          The remote engine did not leave a file for this session. Check the shared recordings
          folder (see docs/PHASE_6.md).
        </p>
      ) : r ? (
        r.format === "asciicast" ? (
          <CastPlayer recording={r} />
        ) : r.format === "pitika" ? (
          <PitikaPlayer recording={r} />
        ) : (
          <RemotePlayer recording={r} />
        )
      ) : null}
    </div>
  );
}
