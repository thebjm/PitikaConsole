import { z } from "zod";

/** Version prefix for every REST and WebSocket route. Native wrappers rely on it staying stable. */
export const API_PREFIX = "/api/v1";

export const API_ROUTES = {
  health: `${API_PREFIX}/health`,
  ws: `${API_PREFIX}/ws`,
} as const;

/** Roles from the spec. Enforced from Phase 1; exported now so client and server agree. */
export const RoleSchema = z.enum(["admin", "operator", "viewer"]);
export type Role = z.infer<typeof RoleSchema>;

/** Protocols a Connection can use (spec data model). */
export const ProtocolSchema = z.enum(["ssh", "rdp", "vnc", "telnet", "web", "winrm", "docker"]);
export type Protocol = z.infer<typeof ProtocolSchema>;

export const HealthResponseSchema = z.object({
  status: z.literal("ok"),
  name: z.literal("pitikaconsole"),
  version: z.string().min(1),
  apiVersion: z.literal("v1"),
  uptimeSeconds: z.number().nonnegative(),
  time: z.iso.datetime(),
});
export type HealthResponse = z.infer<typeof HealthResponseSchema>;

export const ApiErrorBodySchema = z.object({
  error: z.object({
    code: z.string().min(1),
    message: z.string(),
  }),
});
export type ApiErrorBody = z.infer<typeof ApiErrorBodySchema>;

/** Messages the browser may send on the control WebSocket. */
export const WsClientMessageSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("ping"),
    id: z.string().min(1).max(64),
  }),
]);
export type WsClientMessage = z.infer<typeof WsClientMessageSchema>;

/** Messages the server sends on the control WebSocket. */
export const WsServerMessageSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("hello"),
    apiVersion: z.literal("v1"),
    serverTime: z.iso.datetime(),
  }),
  z.object({
    type: z.literal("pong"),
    id: z.string(),
    serverTime: z.iso.datetime(),
  }),
  z.object({
    type: z.literal("error"),
    code: z.enum(["invalid_message", "message_too_large"]),
    message: z.string(),
  }),
]);
export type WsServerMessage = z.infer<typeof WsServerMessageSchema>;

/** Upper bound for a single control-channel message, enforced by the server. */
export const WS_MAX_MESSAGE_BYTES = 4096;

/** Parse an incoming WebSocket frame without throwing. */
export function parseWsClientMessage(
  raw: string,
): { ok: true; message: WsClientMessage } | { ok: false } {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return { ok: false };
  }
  const result = WsClientMessageSchema.safeParse(data);
  return result.success ? { ok: true, message: result.data } : { ok: false };
}
