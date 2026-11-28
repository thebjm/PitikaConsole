import { ApiError } from "@pitikaconsole/shared";

/** Human-readable message for an API or network error. */
export function errorMessage(error: unknown): string {
  if (error instanceof ApiError) return error.message;
  if (error instanceof TypeError) return "Cannot reach the server.";
  if (error instanceof Error) return error.message;
  return "Something went wrong.";
}

export function isApiError(error: unknown, status?: number, code?: string): error is ApiError {
  return (
    error instanceof ApiError &&
    (status === undefined || error.status === status) &&
    (code === undefined || error.code === code)
  );
}
