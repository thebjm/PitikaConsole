import type { WsServerMessage } from "@pitikaconsole/shared";
import { randomToken, sha256Hex } from "../lib/ids.js";

/** The parts of a ws socket the hub needs (keeps it independent of the ws type version). */
export interface HubSocket {
  readonly readyState: number;
  readonly OPEN: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

interface HubClient {
  socket: HubSocket;
  sessionId: string;
  userId: string;
}

/** Fan-out of server events to every authenticated control-channel socket. */
/** A control socket or tunnel; tunnels also carry the device they are connected to. */
export interface ClientRef {
  sessionId: string;
  userId: string;
  deviceId?: string;
}

export class EventHub {
  private readonly clients = new Set<HubClient>();
  private readonly linked: ((predicate: (client: ClientRef) => boolean) => void)[] = [];

  /**
   * Other long-lived sockets (SSH tunnels) that must close together with the control channel
   * when a session ends or a user changes. closeWhere forwards its predicate to each of them.
   */
  link(closer: (predicate: (client: ClientRef) => boolean) => void): void {
    this.linked.push(closer);
  }

  add(socket: HubSocket, sessionId: string, userId: string): () => void {
    const client: HubClient = { socket, sessionId, userId };
    this.clients.add(client);
    return () => {
      this.clients.delete(client);
    };
  }

  get size(): number {
    return this.clients.size;
  }

  broadcast(message: WsServerMessage): void {
    const text = JSON.stringify(message);
    for (const client of this.clients) {
      if (client.socket.readyState === client.socket.OPEN) client.socket.send(text);
    }
  }

  /** Send to the control sockets of one browser session only (its vault state). */
  sendToSession(sessionId: string, message: WsServerMessage): void {
    const text = JSON.stringify(message);
    for (const client of this.clients) {
      if (client.sessionId === sessionId && client.socket.readyState === client.socket.OPEN) {
        client.socket.send(text);
      }
    }
  }

  /** Send to every client the filter accepts (device status: only allocated devices). */
  broadcastWhere(
    message: WsServerMessage,
    accept: (client: { sessionId: string; userId: string }) => boolean,
  ): void {
    const text = JSON.stringify(message);
    for (const client of this.clients) {
      if (client.socket.readyState === client.socket.OPEN && accept(client)) {
        client.socket.send(text);
      }
    }
  }

  /** Close sockets belonging to a session (logout) or a user (disabled, role change). */
  closeWhere(predicate: (client: ClientRef) => boolean): void {
    for (const client of [...this.clients]) {
      if (predicate(client)) {
        this.clients.delete(client);
        client.socket.close(4401, "session ended");
      }
    }
    for (const closer of this.linked) closer(predicate);
  }

  closeAll(): void {
    this.closeWhere(() => true);
  }
}

export interface WsTicket {
  sessionId: string;
  userId: string;
  expiresAt: number;
}

/**
 * Short-lived, single-use tickets for opening a WebSocket. Browsers cannot set headers on a
 * WebSocket handshake, so the client first proves its session (cookie + CSRF header) on
 * POST /ws/ticket, then passes the ticket in the URL. Only the ticket's hash is kept.
 */
export class WsTicketStore {
  private readonly tickets = new Map<string, WsTicket>();

  constructor(
    private readonly ttlMs = 30_000,
    private readonly now: () => number = Date.now,
  ) {}

  issue(sessionId: string, userId: string): { ticket: string; expiresAt: number } {
    this.purge();
    const ticket = randomToken(32);
    const expiresAt = this.now() + this.ttlMs;
    this.tickets.set(sha256Hex(ticket), { sessionId, userId, expiresAt });
    return { ticket, expiresAt };
  }

  /** Returns the ticket's binding once; any second use, or use after expiry, returns null. */
  consume(ticket: string): WsTicket | null {
    if (ticket.length < 32 || ticket.length > 100) return null;
    const key = sha256Hex(ticket);
    const found = this.tickets.get(key);
    if (found === undefined) return null;
    this.tickets.delete(key);
    return found.expiresAt > this.now() ? found : null;
  }

  private purge(): void {
    const now = this.now();
    for (const [key, value] of this.tickets) {
      if (value.expiresAt <= now) this.tickets.delete(key);
    }
  }
}
