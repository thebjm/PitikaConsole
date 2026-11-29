import { useEffect, useMemo, useRef, useState } from "react";
import {
  API_ROUTES,
  SUDO_PASSWORD_ERROR_CODES,
  parseServiceLogMessage,
} from "@pitikaconsole/shared";
import type { ServiceErrorCode, ServiceItem } from "@pitikaconsole/shared";
import { Button } from "../../components/ui";
import { apiClient } from "../../lib/api";
import { errorMessage } from "../../lib/errors";
import { platform } from "../../platform";

const LINE_CAPS = [500, 2000, 10000] as const;

type LogState =
  | { phase: "starting" }
  | { phase: "connecting"; message?: string }
  | { phase: "streaming" }
  | { phase: "ended"; reason: string }
  | { phase: "error"; message: string; code?: ServiceErrorCode };

export interface LogViewerProps {
  connectionId: string;
  item: ServiceItem;
  onClose: () => void;
  /** For tests: replaces `new WebSocket(url)`. */
  createSocket?: (url: string) => WebSocket;
}

/**
 * Live log tail for one service. One single-use ticket per open; the WebSocket closes when the
 * viewer unmounts (tab closed, other service picked), which stops the remote command.
 */
export function LogViewer({ connectionId, item, onClose, createSocket }: LogViewerProps) {
  const [state, setState] = useState<LogState>({ phase: "starting" });
  const [lines, setLines] = useState<string[]>([]);
  const [dropped, setDropped] = useState(0);
  const [following, setFollowing] = useState(true);
  const [filter, setFilter] = useState("");
  const [cap, setCap] = useState<number>(2000);
  const [attempt, setAttempt] = useState(0);
  const capRef = useRef(cap);
  const followingRef = useRef(following);
  useEffect(() => {
    capRef.current = cap;
    followingRef.current = following;
  }, [cap, following]);
  /** Lines that arrived while paused; shown when following resumes. */
  const pausedRef = useRef<string[]>([]);
  const [pausedCount, setPausedCount] = useState(0);
  const scrollRef = useRef<HTMLDivElement>(null);
  /**
   * A sudo password typed after "sudo needs a password": handed to the next ticket request (a
   * POST body, never the WebSocket URL) and cleared as soon as that request starts.
   */
  const sudoPasswordRef = useRef<string | null>(null);
  const sudoInput = useRef<HTMLInputElement>(null);
  // Drop an unused password when the viewer goes away (not on re-runs: a new attempt needs it).
  useEffect(
    () => () => {
      sudoPasswordRef.current = null;
    },
    [],
  );
  const needsSudo =
    state.phase === "error" &&
    state.code !== undefined &&
    SUDO_PASSWORD_ERROR_CODES.includes(state.code);

  useEffect(() => {
    let cancelled = false;
    let socket: WebSocket | null = null;
    const append = (incoming: string[]) => {
      if (!followingRef.current) {
        pausedRef.current = [...pausedRef.current, ...incoming].slice(-capRef.current);
        setPausedCount(pausedRef.current.length);
        return;
      }
      setLines((current) => {
        const next = current.concat(incoming);
        return next.length > capRef.current ? next.slice(next.length - capRef.current) : next;
      });
    };
    // Deferred start: under React StrictMode (dev) the first mount is torn down at once, and
    // this avoids spending (and auditing) a ticket for it.
    const timer = setTimeout(() => {
      void (async () => {
        try {
          setState({ phase: "connecting" });
          const sudoPassword = sudoPasswordRef.current ?? undefined;
          sudoPasswordRef.current = null;
          const ticket = await apiClient.createServiceLogTicket(
            connectionId,
            item.id,
            sudoPassword,
          );
          if (cancelled) return;
          const url = new URL(apiClient.wsUrl(API_ROUTES.logsTunnel, platform.getPageOrigin()));
          url.searchParams.set("token", ticket.token);
          socket = (createSocket ?? ((u: string) => new WebSocket(u)))(url.toString());
          socket.addEventListener("message", (event: MessageEvent<unknown>) => {
            if (typeof event.data !== "string") return;
            const parsed = parseServiceLogMessage(event.data);
            if (!parsed.ok) return;
            const message = parsed.message;
            if (message.type === "lines") append(message.lines);
            else if (message.type === "dropped") setDropped((d) => d + message.count);
            else if (message.type === "status") {
              setState(
                message.state === "streaming"
                  ? { phase: "streaming" }
                  : {
                      phase: "connecting",
                      ...(message.message ? { message: message.message } : {}),
                    },
              );
            } else if (message.type === "error")
              setState({ phase: "error", message: message.message, code: message.code });
            else
              setState((s) =>
                s.phase === "error" ? s : { phase: "ended", reason: message.reason },
              );
          });
          socket.addEventListener("close", () => {
            if (cancelled) return;
            setState((s) =>
              s.phase === "error" || s.phase === "ended"
                ? s
                : { phase: "ended", reason: "connection closed" },
            );
          });
        } catch (error) {
          if (!cancelled) setState({ phase: "error", message: errorMessage(error) });
        }
      })();
    }, 0);
    return () => {
      cancelled = true;
      clearTimeout(timer);
      if (socket && socket.readyState <= WebSocket.OPEN) socket.close(1000);
    };
  }, [connectionId, item.id, attempt, createSocket]);

  useEffect(() => {
    if (!following) return;
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [lines, following]);

  const submitSudo = () => {
    const field = sudoInput.current;
    if (!field || field.value === "") return;
    sudoPasswordRef.current = field.value;
    field.value = "";
    setState({ phase: "starting" });
    setAttempt((a) => a + 1);
  };

  const resume = () => {
    const held = pausedRef.current;
    pausedRef.current = [];
    setPausedCount(0);
    if (held.length > 0) {
      setLines((current) => current.concat(held).slice(-capRef.current));
    }
    setFollowing(true);
  };

  const visible = useMemo(() => {
    const needle = filter.trim().toLowerCase();
    return needle === "" ? lines : lines.filter((line) => line.toLowerCase().includes(needle));
  }, [lines, filter]);

  const status =
    state.phase === "streaming"
      ? following
        ? "Live"
        : `Paused${pausedCount > 0 ? ` (${String(pausedCount)} new)` : ""}`
      : state.phase === "connecting"
        ? (state.message ?? "Connecting…")
        : state.phase === "starting"
          ? "Starting…"
          : state.phase === "ended"
            ? `Ended: ${state.reason}`
            : "Error";

  return (
    <section
      aria-label={`Logs of ${item.name}`}
      className="flex min-h-0 flex-1 flex-col border-t border-slate-200 dark:border-slate-800"
    >
      <div className="flex flex-wrap items-center gap-2 px-3 py-2 text-xs">
        <span className="font-semibold">Logs · {item.name}</span>
        <span
          data-testid="log-status"
          className={
            state.phase === "error"
              ? "text-rose-600 dark:text-rose-400"
              : state.phase === "streaming" && following
                ? "text-emerald-600 dark:text-emerald-400"
                : "text-slate-500"
          }
        >
          {status}
        </span>
        {dropped > 0 ? (
          <span className="text-amber-700 dark:text-amber-400">
            {String(dropped)} lines skipped (rate limit)
          </span>
        ) : null}
        <input
          aria-label="Filter log lines"
          placeholder="Filter…"
          value={filter}
          onChange={(e) => {
            setFilter(e.target.value);
          }}
          className="ml-auto w-40 rounded border border-slate-300 bg-white px-2 py-0.5 dark:border-slate-700 dark:bg-slate-950"
        />
        <select
          aria-label="Line limit"
          value={cap}
          onChange={(e) => {
            const next = Number(e.target.value);
            setCap(next);
            setLines((current) => current.slice(-next));
          }}
          className="rounded border border-slate-300 bg-white px-1 py-0.5 dark:border-slate-700 dark:bg-slate-950"
        >
          {LINE_CAPS.map((n) => (
            <option key={n} value={n}>
              Keep {n.toLocaleString()} lines
            </option>
          ))}
        </select>
        {following ? (
          <Button
            className="!px-2 !py-0.5 text-xs"
            onClick={() => {
              setFollowing(false);
            }}
          >
            Pause
          </Button>
        ) : (
          <Button className="!px-2 !py-0.5 text-xs" onClick={resume}>
            Follow
          </Button>
        )}
        <Button
          className="!px-2 !py-0.5 text-xs"
          onClick={() => {
            setLines([]);
            setDropped(0);
          }}
        >
          Clear
        </Button>
        {state.phase === "ended" || state.phase === "error" ? (
          <Button
            className="!px-2 !py-0.5 text-xs"
            onClick={() => {
              setState({ phase: "starting" });
              setAttempt((a) => a + 1);
            }}
          >
            Reconnect
          </Button>
        ) : null}
        <Button
          className="!px-2 !py-0.5 text-xs"
          variant="ghost"
          onClick={onClose}
          aria-label="Close logs"
        >
          Close
        </Button>
      </div>
      {state.phase === "error" ? (
        <p role="alert" className="px-3 pb-2 text-xs text-rose-600 dark:text-rose-400">
          {state.message}
        </p>
      ) : null}
      {needsSudo ? (
        <div className="flex flex-wrap items-center gap-2 px-3 pb-2 text-xs">
          <input
            ref={sudoInput}
            type="password"
            name="sudo-password"
            autoComplete="off"
            spellCheck={false}
            aria-label="sudo password for logs"
            placeholder="sudo password"
            className="w-56 rounded border border-slate-300 bg-white px-2 py-0.5 dark:border-slate-700 dark:bg-slate-950"
            onKeyDown={(e) => {
              if (e.key === "Enter") submitSudo();
            }}
          />
          <Button className="!px-2 !py-0.5 text-xs" variant="primary" onClick={submitSudo}>
            Show logs
          </Button>
          <span className="text-slate-500">Used once for journalctl, not saved.</span>
        </div>
      ) : null}
      <div
        ref={scrollRef}
        data-testid="log-lines"
        onWheel={(e) => {
          if (e.deltaY < 0 && following) setFollowing(false);
        }}
        className="min-h-[8rem] flex-1 overflow-auto bg-slate-950 px-3 py-2 font-mono text-xs leading-5 text-slate-100"
      >
        {visible.length === 0 ? (
          <p className="text-slate-500">
            {lines.length === 0 ? "No log lines yet." : "No lines match the filter."}
          </p>
        ) : (
          visible.map((line, index) => (
            <div key={index} className="whitespace-pre-wrap break-all">
              {line}
            </div>
          ))
        )}
      </div>
    </section>
  );
}
