import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startControlChannel } from "./controlChannel";
import { useControlChannelStore } from "../stores/controlChannel";

/** Just enough of WebSocket for the control channel: event listeners, send and close. */
class FakeSocket extends EventTarget {
  readonly sent: string[] = [];
  constructor(readonly url: string) {
    super();
  }
  send(data: string): void {
    this.sent.push(data);
  }
  close(): void {
    this.dispatchEvent(new Event("close"));
  }
  open(): void {
    this.dispatchEvent(new Event("open"));
  }
  receive(data: unknown): void {
    this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(data) }));
  }
}

let sockets: FakeSocket[] = [];
const factory = (url: string): WebSocket => {
  const socket = new FakeSocket(url);
  sockets.push(socket);
  return socket as unknown as WebSocket;
};

beforeEach(() => {
  vi.useFakeTimers();
  sockets = [];
  useControlChannelStore.setState({ status: "connecting", latencyMs: null });
});

afterEach(() => {
  vi.useRealTimers();
});

describe("startControlChannel", () => {
  it("connects to the same-origin ws URL, pings and records latency", () => {
    const stop = startControlChannel(factory);
    const socket = sockets[0];
    if (!socket) throw new Error("no socket");
    expect(socket.url).toBe(`ws://${window.location.host}/api/v1/ws`);

    socket.open();
    expect(useControlChannelStore.getState().status).toBe("open");

    vi.advanceTimersByTime(15_000);
    const ping = JSON.parse(socket.sent[0] ?? "{}") as { type: string; id: string };
    expect(ping.type).toBe("ping");

    socket.receive({ type: "pong", id: ping.id, serverTime: new Date().toISOString() });
    expect(useControlChannelStore.getState().latencyMs).not.toBeNull();

    stop();
    expect(useControlChannelStore.getState().status).toBe("closed");
  });

  it("reconnects with back-off after the socket drops", () => {
    const stop = startControlChannel(factory);
    sockets[0]?.open();
    sockets[0]?.close();
    expect(useControlChannelStore.getState().status).toBe("reconnecting");
    expect(sockets).toHaveLength(1);

    vi.advanceTimersByTime(1000);
    expect(sockets).toHaveLength(2);
    stop();
  });
});
