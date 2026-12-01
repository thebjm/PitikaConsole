import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Button, Dialog, SelectField, TextField } from "../../components/ui";
import { apiClient, queryKeys } from "../../lib/api";
import { useLoginPromptStore } from "../../lib/signIn";
import type { LoginRequest } from "../../lib/signIn";

const REASON_TITLE = {
  ask: "Sign in to this connection",
  ad_password_missing: "Enter your AD password",
  ad_not_directory_user: "Enter an AD login",
  personal_not_chosen: "Pick a login from your personal vault",
} as const;

/**
 * The connect-time login dialog for "Sign in with" connections (see lib/signIn.ts). Mounted once
 * in the app shell. What is typed here goes to the server for this one connection and is not
 * saved anywhere.
 */
export function LoginPromptHost() {
  const pending = useLoginPromptStore((state) => state.pending);
  if (pending === null) return null;
  // Keyed by prompt: every prompt starts with empty fields.
  return <LoginPrompt key={pending.id} pending={pending} />;
}

function LoginPrompt({ pending }: { pending: LoginRequest }) {
  const answer = useLoginPromptStore((state) => state.answer);
  const [username, setUsername] = useState(pending.detail.username ?? "");
  const [password, setPassword] = useState("");
  const [picked, setPicked] = useState("");
  const personal = pending.detail.personal;
  const saved = useQuery({
    queryKey: queryKeys.personalCredentials,
    queryFn: ({ signal }) => apiClient.listPersonalCredentials(signal),
    enabled: personal,
  });

  const title = `${REASON_TITLE[pending.detail.reason]} · ${pending.title}`;
  const typed = username.trim() !== "" && password !== "";
  const cancel = () => {
    setPassword("");
    answer(null);
  };
  const submit = () => {
    if (picked !== "") {
      answer({ personalCredentialId: picked });
    } else if (typed) {
      answer({ login: { username: username.trim(), password } });
    }
    setPassword("");
  };

  return (
    <Dialog open title={title} onClose={cancel}>
      <div className="space-y-3 text-sm" data-testid="login-prompt">
        <p className="text-xs text-slate-500">{pending.message}</p>
        {personal ? (
          <>
            <SelectField
              label="Saved login (My credentials)"
              value={picked}
              onChange={(e) => {
                setPicked(e.target.value);
              }}
            >
              <option value="">— type a login below —</option>
              {saved.data?.map((credential) => (
                <option key={credential.id} value={credential.id}>
                  {credential.label}
                  {credential.username ? ` (${credential.username})` : ""}
                </option>
              ))}
            </SelectField>
            {saved.isError ? (
              <p className="text-xs text-amber-700 dark:text-amber-400">
                Unlock the vault to pick a saved login, or type one below.
              </p>
            ) : null}
            <p className="text-xs text-slate-500">
              A saved login you pick is remembered for this connection (change it under My
              credentials).
            </p>
          </>
        ) : null}
        {picked === "" ? (
          <>
            <TextField
              label="Username"
              value={username}
              autoComplete="off"
              onChange={(e) => {
                setUsername(e.target.value);
              }}
            />
            <TextField
              label="Password"
              type="password"
              value={password}
              autoComplete="off"
              onChange={(e) => {
                setPassword(e.target.value);
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter") submit();
              }}
            />
            <p className="text-xs text-slate-500">
              {pending.detail.reason === "ad_password_missing" ||
              pending.detail.reason === "ad_not_directory_user"
                ? "Kept in server memory until you sign out, so other AD connections open without asking again. Never saved."
                : "Used for this connection only and kept in server memory, never saved."}
            </p>
          </>
        ) : null}
        <div className="flex justify-end gap-2">
          <Button onClick={cancel}>Cancel</Button>
          <Button variant="primary" onClick={submit} disabled={picked === "" && !typed}>
            Connect
          </Button>
        </div>
      </div>
    </Dialog>
  );
}
