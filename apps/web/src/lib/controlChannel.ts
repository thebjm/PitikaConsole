import { API_ROUTES, WsServerMessageSchema } from "@pitikaconsole/shared";
import type { WsServerMessage } from "@pitikaconsole/shared";
import { platform } from "../platform";
import { apiClient } from "./api";
import { useControlChannelStore } from "../stores/controlChannel";

const PING_INTERVAL_MS = 15_000;
const MAX_BACKOFF_MS = 30_000;

export interface ControlChannelOptions {
  createSocket?: (url: string) => WebSocket;
  /** Fetch a single-use ticket; the WebSocket handshake is refused without one. */
  getTicket?: () => Promise<string>;
  /** Server events other than pong (device status, vault state, inventory changes). */
  onEvent?: (message: WsServerMessage) => void;
}

/**
 * Keeps the control WebSocket open with ping/pong and exponential-backoff reconnects.
 * Every (re)connect first asks the API for a fresh single-use ticket, so the channel only
 * runs while the browser holds an authenticated session. Returns a stop function.
 */
export function startControlChannel(options: ControlChannelOptions = {}): () => void {
  const createSocket = options.createSocket ?? ((url: string) => new WebSocket(url));
  const getTicket = options.getTicket ?? (async () => (await apiClient.createWsTicket()).ticket);
  const store = useControlChannelStore.getState();
  let socket: WebSocket | null = null;
  let stopped = false;
  let attempt = 0;
  let pingTimer: ReturnType<typeof setInterval> | undefined;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  const pending = new Map<string, number>();

  const scheduleRetry = (): void => {
    if (stopped) return;
    attempt += 1;
    store.setStatus("reconnecting");
    const delay = Math.min(MAX_BACKOFF_MS, 1000 * 2 ** Math.min(attempt - 1, 5));
    retryTimer = setTimeout(() => {
      void connect();
    }, delay);
  };

  const open = (ticket: string): void => {
    const url = new URL(apiClient.wsUrl(API_ROUTES.ws, platform.getPageOrigin()));
    url.searchParams.set("ticket", ticket);
    socket = createSocket(url.toString());

    socket.addEventListener("open", () => {
      attempt = 0;
      store.setStatus("open");
      pingTimer = setInterval(() => {
        const id = crypto.randomUUID();
        pending.set(id, performance.now());
        socket?.send(JSON.stringify({ type: "ping", id }));
      }, PING_INTERVAL_MS);
    });

    socket.addEventListener("message", (event: MessageEvent) => {
      if (typeof event.data !== "string") return;
      let data: unknown;
      try {
        data = JSON.parse(event.data);
      } catch {
        return;
      }
      const parsed = WsServerMessageSchema.safeParse(data);
      if (!parsed.success) return;
      if (parsed.data.type === "pong") {
        const sentAt = pending.get(parsed.data.id);
        if (sentAt !== undefined) {
          pending.delete(parsed.data.id);
          store.setLatency(Math.round(performance.now() - sentAt));
        }
        return;
      }
      options.onEvent?.(parsed.data);
    });

    socket.addEventListener("close", () => {
      clearInterval(pingTimer);
      pending.clear();
      socket = null;
      if (stopped) {
        store.setStatus("closed");
        return;
      }
      scheduleRetry();
    });
  };

  const connect = async (): Promise<void> => {
    store.setStatus(attempt === 0 ? "connecting" : "reconnecting");
    let ticket: string;
    try {
      ticket = await getTicket();
    } catch {
      scheduleRetry();
      return;
    }
    if (stopped) return;
    open(ticket);
  };

  void connect();

  return () => {
    stopped = true;
    clearInterval(pingTimer);
    clearTimeout(retryTimer);
    socket?.close(1000, "client closed");
    store.setStatus("closed");
  };
}
