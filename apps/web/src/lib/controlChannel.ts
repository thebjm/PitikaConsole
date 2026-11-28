import { API_ROUTES, WsServerMessageSchema } from "@pitikaconsole/shared";
import { platform } from "../platform";
import { apiClient } from "./api";
import { useControlChannelStore } from "../stores/controlChannel";

const PING_INTERVAL_MS = 15_000;
const MAX_BACKOFF_MS = 30_000;

/**
 * Keeps the control WebSocket open with ping/pong and exponential-backoff reconnects.
 * Returns a stop function. Session tunnels (SSH, guacd) get their own sockets in later phases.
 */
export function startControlChannel(
  createSocket: (url: string) => WebSocket = (url) => new WebSocket(url),
): () => void {
  const store = useControlChannelStore.getState();
  let socket: WebSocket | null = null;
  let stopped = false;
  let attempt = 0;
  let pingTimer: ReturnType<typeof setInterval> | undefined;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  const pending = new Map<string, number>();

  const connect = (): void => {
    store.setStatus(attempt === 0 ? "connecting" : "reconnecting");
    socket = createSocket(apiClient.wsUrl(API_ROUTES.ws, platform.getPageOrigin()));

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
      if (!parsed.success || parsed.data.type !== "pong") return;
      const sentAt = pending.get(parsed.data.id);
      if (sentAt !== undefined) {
        pending.delete(parsed.data.id);
        store.setLatency(Math.round(performance.now() - sentAt));
      }
    });

    socket.addEventListener("close", () => {
      clearInterval(pingTimer);
      pending.clear();
      socket = null;
      if (stopped) {
        store.setStatus("closed");
        return;
      }
      attempt += 1;
      store.setStatus("reconnecting");
      const delay = Math.min(MAX_BACKOFF_MS, 1000 * 2 ** Math.min(attempt - 1, 5));
      retryTimer = setTimeout(connect, delay);
    });
  };

  connect();

  return () => {
    stopped = true;
    clearInterval(pingTimer);
    clearTimeout(retryTimer);
    socket?.close(1000, "client closed");
    store.setStatus("closed");
  };
}
