import type { ApiErrorBody } from "@pitikaconsole/shared";

/** An error that maps directly onto an API error response. */
export class HttpError extends Error {
  override readonly name = "HttpError";

  constructor(
    readonly statusCode: number,
    readonly code: string,
    message: string,
    readonly headers: Record<string, string> = {},
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
  }

  toBody(): ApiErrorBody {
    return {
      error: {
        code: this.code,
        message: this.message,
        ...(this.details === undefined ? {} : { details: this.details }),
      },
    };
  }
}

export const badRequest = (message: string, code = "bad_request") =>
  new HttpError(400, code, message);
export const unauthorized = (message = "Sign in required", code = "unauthorized") =>
  new HttpError(401, code, message);
export const forbidden = (message = "Not allowed for your role", code = "forbidden") =>
  new HttpError(403, code, message);
export const notFound = (message = "Not found") => new HttpError(404, "not_found", message);
export const conflict = (message: string, code = "conflict") => new HttpError(409, code, message);
export const vaultLocked = () =>
  new HttpError(
    423,
    "vault_locked",
    "The vault is locked. Unlock it with your own master password first.",
  );
