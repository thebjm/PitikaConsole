import { create } from "zustand";
import { ApiError, LoginRequiredDetailSchema } from "@pitikaconsole/shared";
import type {
  ConnectLogin,
  CreateSessionResponse,
  LoginRequiredDetail,
} from "@pitikaconsole/shared";
import { apiClient } from "./api";

// "Sign in with" on connections: when the server answers 409 login_required (Ask every time, an
// AD password it no longer holds, or a personal-vault connection with no login picked yet), a
// dialog asks for the login and the request is sent again. Typed logins are never stored by the
// browser; the server keeps them in memory only for the session they open.

export interface LoginAnswer {
  login?: ConnectLogin;
  personalCredentialId?: string;
}

export interface LoginRequest {
  /** Changes with every prompt (the dialog starts empty each time). */
  id: number;
  connectionId: string;
  title: string;
  detail: LoginRequiredDetail;
  message: string;
  resolve: (answer: LoginAnswer | null) => void;
}

interface LoginPromptState {
  pending: LoginRequest | null;
  ask: (request: Omit<LoginRequest, "resolve" | "id">) => Promise<LoginAnswer | null>;
  answer: (answer: LoginAnswer | null) => void;
}

let promptCounter = 0;

export const useLoginPromptStore = create<LoginPromptState>((set, get) => ({
  pending: null,
  ask: (request) =>
    new Promise<LoginAnswer | null>((resolve) => {
      // A newer prompt replaces an older one (the older request is cancelled).
      get().pending?.resolve(null);
      promptCounter += 1;
      set({ pending: { ...request, id: promptCounter, resolve } });
    }),
  answer: (answer) => {
    const pending = get().pending;
    set({ pending: null });
    pending?.resolve(answer);
  },
}));

/** The login_required details of an API error, or null for any other error. */
export function loginRequiredOf(error: unknown): LoginRequiredDetail | null {
  if (!(error instanceof ApiError) || error.code !== "login_required") return null;
  const parsed = LoginRequiredDetailSchema.safeParse(error.details);
  return parsed.success ? parsed.data : { reason: "ask", username: null, personal: false };
}

export class SignInCancelledError extends Error {
  override readonly name = "SignInCancelledError";
  constructor() {
    super("Sign-in was cancelled.");
  }
}

/**
 * Run `attempt`; while the server says a login is needed, ask for it and try again with it.
 * Throws SignInCancelledError when the person closes the dialog.
 */
export async function withSignIn<T>(
  connectionId: string,
  title: string,
  attempt: (answer: LoginAnswer) => Promise<T>,
): Promise<T> {
  let answer: LoginAnswer = {};
  for (let round = 0; round < 5; round++) {
    try {
      return await attempt(answer);
    } catch (error) {
      const detail = loginRequiredOf(error);
      if (detail === null) throw error;
      const next = await useLoginPromptStore.getState().ask({
        connectionId,
        title,
        detail,
        message: error instanceof Error ? error.message : "Enter a login for this connection.",
      });
      if (next === null) throw new SignInCancelledError();
      answer = next;
    }
  }
  throw new Error("Could not sign in to this connection.");
}

/** POST /sessions with the "Sign in with" prompt. */
export function createSessionWithSignIn(
  connectionId: string,
  title = "Sign in",
  create: (id: string, extra: LoginAnswer) => Promise<CreateSessionResponse> = (id, extra) =>
    apiClient.createSession(id, extra),
): Promise<CreateSessionResponse> {
  return withSignIn(connectionId, title, (answer) => create(connectionId, answer));
}
