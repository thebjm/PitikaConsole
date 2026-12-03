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

const ticketed = (onEvent?: (message: unknown) => void) => ({
  createSocket: factory,
  getTicket: () => Promise.resolve("t-1"),
  ...(onEvent ? { onEvent } : {}),
});

describe("startControlChannel", () => {
  it("fetches a ticket, connects to the same-origin ws URL, pings and records latency", async () => {
    const stop = startControlChannel(ticketed());
    await vi.advanceTimersByTimeAsync(0);
    const socket = sockets[0];
    if (!socket) throw new Error("no socket");
    expect(socket.url).toBe(`ws://${window.location.host}/api/v1/ws?ticket=t-1`);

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

  it("forwards server events such as device status", async () => {
    const events: unknown[] = [];
    const stop = startControlChannel(ticketed((message) => events.push(message)));
    await vi.advanceTimersByTimeAsync(0);
    const status = {
      type: "device.status",
      deviceId: "0190a0a0-0000-7000-8000-000000000001",
      status: "online",
      checkedAt: "2026-11-28T12:00:00.000Z",
      latencyMs: 3,
    };
    sockets[0]?.receive(status);
    sockets[0]?.receive({ type: "vault.state", locked: true });
    // An older server's message without per-service data still parses (empty list).
    expect(events).toEqual([
      { ...status, services: [], alertsIgnored: false },
      { type: "vault.state", locked: true },
    ]);
    stop();
  });

  it("reconnects with back-off and a fresh ticket after the socket drops", async () => {
    const getTicket = vi.fn(() => Promise.resolve("t-n"));
    const stop = startControlChannel({ createSocket: factory, getTicket });
    await vi.advanceTimersByTimeAsync(0);
    sockets[0]?.open();
    sockets[0]?.close();
    expect(useControlChannelStore.getState().status).toBe("reconnecting");
    expect(sockets).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(1000);
    expect(sockets).toHaveLength(2);
    expect(getTicket).toHaveBeenCalledTimes(2);
    stop();
  });

  it("retries when no ticket can be obtained (signed out or server down)", async () => {
    const getTicket = vi.fn(() => Promise.reject(new Error("401")));
    const stop = startControlChannel({ createSocket: factory, getTicket });
    await vi.advanceTimersByTimeAsync(0);
    expect(sockets).toHaveLength(0);
    expect(useControlChannelStore.getState().status).toBe("reconnecting");
    stop();
  });
});
