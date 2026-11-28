import type { z } from "zod";
import { API_ROUTES, ApiErrorBodySchema, HealthResponseSchema } from "./schemas.js";
import type { HealthResponse } from "./schemas.js";

export class ApiError extends Error {
  override readonly name = "ApiError";

  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export interface ApiClientOptions {
  /**
   * Base URL of a PitikaConsole server, e.g. "https://pitika.home.arpa:8443".
   * An empty string means "same origin as the page", which is what the web app uses
   * when it is served by the server itself.
   */
  baseUrl: string;
  /** Injected for tests and for native wrappers that supply their own fetch. */
  fetch?: typeof globalThis.fetch;
}

export interface ApiClient {
  readonly baseUrl: string;
  getHealth(signal?: AbortSignal): Promise<HealthResponse>;
  /** Absolute ws:// or wss:// URL for a WebSocket route, resolved against baseUrl or the page origin. */
  wsUrl(path: string, pageOrigin?: string): string;
}

export function normalizeBaseUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim();
  if (trimmed === "") return "";
  const url = new URL(trimmed);
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`Server URL must use http or https, got ${url.protocol}`);
  }
  return url.origin + url.pathname.replace(/\/+$/, "");
}

export function createApiClient(options: ApiClientOptions): ApiClient {
  const baseUrl = normalizeBaseUrl(options.baseUrl);
  // Resolve the global fetch at call time so it can be replaced (tests, native shells) after import.
  const doFetch: typeof globalThis.fetch =
    options.fetch ?? ((input, init) => globalThis.fetch(input, init));

  async function getJson<S extends z.ZodType>(
    path: string,
    schema: S,
    signal?: AbortSignal,
  ): Promise<z.infer<S>> {
    const init: RequestInit = {
      method: "GET",
      headers: { accept: "application/json" },
      credentials: "same-origin",
    };
    if (signal) init.signal = signal;
    const response = await doFetch(`${baseUrl}${path}`, init);
    const body: unknown = await response.json().catch(() => undefined);
    if (!response.ok) {
      const parsed = ApiErrorBodySchema.safeParse(body);
      if (parsed.success) {
        throw new ApiError(response.status, parsed.data.error.code, parsed.data.error.message);
      }
      throw new ApiError(response.status, "http_error", `Request failed with ${response.status}`);
    }
    const parsed = schema.safeParse(body);
    if (!parsed.success) {
      throw new ApiError(response.status, "invalid_response", "Server returned an unexpected body");
    }
    return parsed.data;
  }

  return {
    baseUrl,
    getHealth: (signal) => getJson(API_ROUTES.health, HealthResponseSchema, signal),
    wsUrl(path, pageOrigin) {
      const origin = baseUrl !== "" ? baseUrl : pageOrigin;
      if (origin === undefined || origin === "") {
        throw new Error("wsUrl needs a baseUrl or the page origin");
      }
      const url = new URL(`${origin.replace(/\/+$/, "")}${path}`);
      url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
      return url.toString();
    },
  };
}
