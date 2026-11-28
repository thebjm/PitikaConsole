import { describe, expect, it, vi } from "vitest";
import type { CreateSessionResponse } from "@pitikaconsole/shared";
import { SshTunnel, chunkInput, isUnexpectedDrop } from "./tunnel";
import type { TunnelState } from "./tunnel";

class FakeSocket extends EventTarget {
  readonly sent: (string | Uint8Array)[] = [];
  readyState = 0;
  binaryType = "blob";
  closedWith: number | null = null;
  constructor(readonly url: string) {
    super();
  }
  send(data: string | Uint8Array): void {
    this.sent.push(data);
  }
  close(code = 1000): void {
    this.closedWith = code;
    this.serverClose(code);
  }
  open(): void {
    this.readyState = 1;
    this.dispatchEvent(new Event("open"));
  }
  control(data: unknown): void {
    this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(data) }));
  }
  bytes(text: string): void {
    this.dispatchEvent(
      new MessageEvent("message", { data: new TextEncoder().encode(text).buffer }),
    );
  }
  serverClose(code: number): void {
    this.readyState = 3;
    const event = new Event("close") as Event & { code: number };
    Object.defineProperty(event, "code", { value: code });
    this.dispatchEvent(event);
  }
  text(): string[] {
    return this.sent.filter((d): d is string => typeof d === "string");
  }
}

const session: CreateSessionResponse = {
  session: {
    id: "11111111-1111-4111-8111-111111111111",
    protocol: "ssh",
    connectionId: "22222222-2222-4222-8222-222222222222",
    deviceId: "33333333-3333-4333-8333-333333333333",
    deviceName: "pve-01",
    host: "192.168.77.10",
    port: 22,
    userId: "44444444-4444-4444-8444-444444444444",
    username: "admin",
    state: "pending",
    createdAt: "2026-11-28T15:00:00.000Z",
    readyAt: null,
    jumpHost: null,
    sftpOpen: false,
  },
  token: "t".repeat(43),
  expiresAt: "2026-11-28T15:00:30.000Z",
};

function setup(createSession = () => Promise.resolve(session)) {
  const sockets: FakeSocket[] = [];
  const states: TunnelState[] = [];
  const output: string[] = [];
  const tunnel = new SshTunnel({
    connectionId: session.session.connectionId,
    createSession,
    createSocket: (url) => {
      const socket = new FakeSocket(url);
      sockets.push(socket);
      return socket as unknown as WebSocket;
    },
    onData: (bytes) => output.push(new TextDecoder().decode(bytes)),
    onState: (state) => states.push(state),
  });
  return { tunnel, sockets, states, output, last: () => states[states.length - 1] };
}

describe("SshTunnel", () => {
  it("opens the tunnel with the token and size, handles a host key prompt and bridges bytes", async () => {
    const t = setup();
    await t.tunnel.connect(120.4, 33);
    const socket = t.sockets[0];
    if (!socket) throw new Error("no socket");
    const url = new URL(socket.url);
    expect(url.pathname).toBe("/api/v1/tunnels/ssh");
    expect(url.protocol).toBe("ws:");
    expect(url.searchParams.get("token")).toBe(session.token);
    expect(url.searchParams.get("cols")).toBe("120");
    expect(url.searchParams.get("rows")).toBe("33");
    expect(socket.binaryType).toBe("arraybuffer");
    socket.open();

    socket.control({
      type: "hostkey.prompt",
      role: "target",
      host: "192.168.77.10",
      port: 22,
      algorithm: "ssh-ed25519",
      fingerprint: "SHA256:abc",
    });
    expect(t.last()).toMatchObject({ phase: "hostkey", prompt: { fingerprint: "SHA256:abc" } });
    t.tunnel.answerHostKey(true);
    expect(JSON.parse(socket.text().at(-1) ?? "")).toEqual({
      type: "hostkey.answer",
      accept: true,
    });
    expect(t.last()?.prompt).toBeNull();

    // Input before ready is dropped (nothing to send it to).
    t.tunnel.send("early");
    expect(socket.sent.filter((d) => typeof d !== "string")).toHaveLength(0);

    socket.control({ type: "status", state: "ready" });
    expect(t.last()?.phase).toBe("ready");
    socket.bytes("hello\r\n");
    expect(t.output).toEqual(["hello\r\n"]);
    t.tunnel.send("ls\r");
    const binary = socket.sent.filter((d): d is Uint8Array => typeof d !== "string");
    expect(new TextDecoder().decode(binary[0])).toBe("ls\r");
    t.tunnel.resize(200, 50);
    expect(JSON.parse(socket.text().at(-1) ?? "")).toEqual({
      type: "resize",
      cols: 200,
      rows: 50,
    });

    socket.control({ type: "exit", code: 0, signal: null });
    socket.serverClose(1000);
    expect(t.last()).toMatchObject({ phase: "closed", exit: { code: 0 }, error: null });
    expect(isUnexpectedDrop(t.last() as TunnelState)).toBe(false);
  });

  it("keeps the server's error (e.g. host key mismatch) and does not treat it as a drop", async () => {
    const t = setup();
    await t.tunnel.connect(80, 24);
    const socket = t.sockets[0];
    if (!socket) throw new Error("no socket");
    socket.open();
    socket.control({
      type: "error",
      code: "hostkey_mismatch",
      message: "The host key CHANGED",
      expected: "SHA256:old",
      received: "SHA256:new",
    });
    socket.serverClose(4500);
    expect(t.last()).toMatchObject({
      phase: "closed",
      closeCode: 4500,
      error: { code: "hostkey_mismatch", expected: "SHA256:old", received: "SHA256:new" },
    });
    expect(isUnexpectedDrop(t.last() as TunnelState)).toBe(false);
  });

  it("reports an unexplained drop as connection_lost and a sign-out as session_ended", async () => {
    const t = setup();
    await t.tunnel.connect(80, 24);
    t.sockets[0]?.open();
    t.sockets[0]?.serverClose(1006);
    expect(t.last()?.error?.code).toBe("connection_lost");
    expect(isUnexpectedDrop(t.last() as TunnelState)).toBe(true);

    const u = setup();
    await u.tunnel.connect(80, 24);
    u.sockets[0]?.open();
    u.sockets[0]?.serverClose(4401);
    expect(u.last()?.error?.code).toBe("session_ended");
    expect(isUnexpectedDrop(u.last() as TunnelState)).toBe(false);
  });

  it("surfaces a refused session request without opening a socket", async () => {
    const t = setup(() => Promise.reject(new Error("The vault is locked")));
    await t.tunnel.connect(80, 24);
    expect(t.sockets).toHaveLength(0);
    expect(t.last()).toMatchObject({
      phase: "closed",
      error: { code: "request_failed", message: "The vault is locked" },
    });
  });

  it("close() ends the socket quietly", async () => {
    const t = setup();
    await t.tunnel.connect(80, 24);
    t.sockets[0]?.open();
    const count = t.states.length;
    t.tunnel.close();
    expect(t.sockets[0]?.closedWith).toBe(1000);
    expect(t.states).toHaveLength(count);
  });

  it("pings to keep idle tunnels alive", async () => {
    vi.useFakeTimers();
    try {
      const t = setup();
      await t.tunnel.connect(80, 24);
      t.sockets[0]?.open();
      vi.advanceTimersByTime(25_000);
      expect(t.sockets[0]?.text()).toContain(JSON.stringify({ type: "ping" }));
      t.tunnel.close();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("chunkInput", () => {
  it("leaves small input alone and splits big pastes without breaking surrogate pairs", () => {
    expect(chunkInput("abc")).toEqual(["abc"]);
    const emoji = "\u{1F600}";
    const text = `ab${emoji}cd`;
    const chunks = chunkInput(text, 3);
    expect(chunks.join("")).toBe(text);
    expect(chunks.every((c) => c.length <= 3)).toBe(true);
    for (const chunk of chunks) expect(chunk).not.toMatch(/[\uD800-\uDBFF]$/);
  });
});
